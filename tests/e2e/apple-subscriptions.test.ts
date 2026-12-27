import { APIException, Environment, InAppOwnershipType, NotificationTypeV2, Status, Subtype, TransactionReason, Type } from "@apple/app-store-server-library";
import type {
  JWSRenewalInfoDecodedPayload,
  JWSTransactionDecodedPayload,
  LastTransactionsItem,
  ResponseBodyV2DecodedPayload,
  StatusResponse,
} from "@apple/app-store-server-library";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { encodeBase64 } from "@std/encoding/base64";
import { encodeHex } from "@std/encoding/hex";
import { join } from "@std/path";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { STORAGE_PRODUCT_ID, SUBSCRIPTION_PRODUCTS, TASKIFY_BUNDLE_ID } from "../../src/apple/catalog.ts";
import { reconcileAppleNotifications } from "../../src/apple/reconciliation.ts";
import { reconcileAppleSubscriptions } from "../../src/apple/subscription-polling.ts";
import type { AppleVerifier } from "../../src/apple/verification.ts";
import { ConfigSchema } from "../../src/config/schema.ts";
import { initDb } from "../../src/db/client.ts";
import { storageUsage } from "../../src/quota/storage.ts";
import { APPLE_NOTIFICATIONS_PATH } from "../../src/routes/apple-notifications.ts";
import { buildApp } from "../../src/server.ts";
import { LocalStorage } from "../../src/storage/local.ts";

const ORIGIN = "https://blossom.example.com";
const api = ORIGIN + "/api/storage/v1";
const prefix = TASKIFY_BUNDLE_ID + ".blossom.storage.";
const pro = prefix + "pro.monthly";
const large = prefix + "25gb.yearly";
const group = "12345678";
const day = 86_400_000;
const pilotPlan = "30000000-0000-4000-8000-000000000000";
const exactHash = async (body: string) => encodeHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body))));

async function nip98(path: string, key: Uint8Array, json?: object, tamper = false) {
  const url = api + path;
  const method = json ? "POST" : "GET";
  const body = json ? JSON.stringify(json) : undefined;
  const tags = [["u", url], ["method", method]];
  if (body) tags.push(["payload", await exactHash(body)]);
  const event = finalizeEvent({ kind: 27235, content: "", created_at: Math.floor(Date.now() / 1000), tags }, key);
  return new Request(url, { method, headers: { Authorization: "Nostr " + encodeBase64(JSON.stringify(event)) }, body: tamper ? body + " " : body });
}

function fixtures() {
  const transactions = new Map<string, JWSTransactionDecodedPayload>();
  const renewals = new Map<string, JWSRenewalInfoDecodedPayload>();
  const notices = new Map<string, ResponseBodyV2DecodedPayload>();
  function verified<T>(data: Map<string, T>, name: string) {
    const payload = data.get(name);
    return payload ? Promise.resolve(payload) : Promise.reject(new Error("Unsigned test payload"));
  }
  const verifier: AppleVerifier = {
    verifyAndDecodeTransaction: (jws) => verified(transactions, jws),
    verifyAndDecodeRenewalInfo: (jws) => verified(renewals, jws),
    verifyAndDecodeNotification: (jws) => verified(notices, jws),
  };
  return { verifier, transactions, notices, renewals };
}

Deno.test("recurring Taskify storage obeys Apple periods and coexists with the pilot and Lightning", async () => {
  const dir = await Deno.makeTempDir();
  const path = join(dir, "storage.db");
  let db = await initDb({ path });
  const storage = new LocalStorage(join(dir, "blobs"));
  const config = ConfigSchema.parse({
    publicDomain: "blossom.example.com",
    landing: { enabled: false },
    storagePlans: {
      enabled: true,
      freeProtectedBytes: 0,
      freeTotalBytes: 10,
      serverLimitBytes: 100,
      apple: {
        environment: "Sandbox",
        appAppleId: 123456789,
        planId: pilotPlan,
        bytes: 500_000_000,
        salesEnabled: true,
        subscriptions: { groupId: group, keyId: "ABCDEF1234", issuerId: crypto.randomUUID(), privateKeyPath: "/fixture-key.p8" },
      },
      lnbits: { url: "http://lnbits.internal", invoiceKey: "a".repeat(32) },
    },
  });
  const apple = config.storagePlans.apple!;
  const { verifier, notices, renewals, transactions } = fixtures();
  const buyer = generateSecretKey();
  const other = generateSecretKey();
  const pubkey = getPublicKey(buyer);
  const originalId = "999000000000000001";
  const t = Math.floor(Date.now() / 1000) * 1000;
  const validThrough = t + 3 * day;
  const lightningThrough = Math.floor((t + 20 * day) / 1000);
  const proPlan = SUBSCRIPTION_PRODUCTS.get(pro)!;

  const period = (transactionId: string, productId: string, purchaseDate: number, expiresDate: number): JWSTransactionDecodedPayload => ({
    transactionId,
    originalTransactionId: originalId,
    bundleId: TASKIFY_BUNDLE_ID,
    environment: Environment.SANDBOX,
    type: Type.AUTO_RENEWABLE_SUBSCRIPTION,
    inAppOwnershipType: InAppOwnershipType.PURCHASED,
    subscriptionGroupIdentifier: group,
    productId,
    purchaseDate,
    expiresDate,
    signedDate: purchaseDate,
    transactionReason: transactionId === originalId ? TransactionReason.PURCHASE : TransactionReason.RENEWAL,
  });

  function notify(
    name: string,
    signedTransactionInfo: string,
    notificationType: NotificationTypeV2,
    status: Status,
    signedDate: number,
    renewal?: Partial<JWSRenewalInfoDecodedPayload>,
    subtype?: Subtype,
  ) {
    if (renewal) renewals.set(name, { originalTransactionId: originalId, environment: Environment.SANDBOX, ...renewal });
    notices.set(name, {
      notificationType,
      signedDate,
      subtype,
      notificationUUID: crypto.randomUUID(),
      data: { signedTransactionInfo, status, signedRenewalInfo: renewal ? name : undefined },
    });
  }

  try {
    // Bind the dedicated sandbox database before it receives any paid capacity.
    let app = await buildApp(db, storage, config, { appleVerifier: verifier });
    const request = async (...args: Parameters<typeof nip98>) => await app.fetch(await nip98(...args));
    const summary = async () => await (await request("", buyer)).json();
    const checkout = (productId: string, key = buyer) => request("/apple/checkout", key, { productId });
    const activate = (signedTransaction: string, key = buyer) => request("/apple/transactions", key, { signedTransaction });
    const notice = (signedPayload: string) =>
      app.request(ORIGIN + APPLE_NOTIFICATIONS_PATH, {
        method: "POST",
        body: JSON.stringify({ signedPayload }),
      });

    for (const { planId, bytes, planName } of SUBSCRIPTION_PRODUCTS.values()) {
      await db.execute({
        sql: "INSERT OR IGNORE INTO quota_tiers (id, name, bytes, monthly_price_usd_cents) VALUES (?, ?, ?, 500)",
        args: [planId, planName, bytes],
      });
    }
    await db.execute({ sql: "INSERT INTO quota_tiers (id, name, bytes, yearly_price_usd_cents) VALUES (?, 'Pilot', 500000000, 500)", args: [pilotPlan] });
    let usage = await summary();
    assertEquals(usage.appleOffers.length, 7);
    assertEquals(usage.appleOffers[0], { productId: STORAGE_PRODUCT_ID, planId: pilotPlan, planName: "Pilot", bytes: 500_000_000, durationSeconds: 2592000 });
    for (const [productId, terms] of SUBSCRIPTION_PRODUCTS) {
      assertEquals(usage.appleOffers.find((offer: { productId: string }) => offer.productId === productId), { productId, ...terms });
    }
    assertEquals(usage.offers.length, 5);
    assertEquals((await request("/apple/checkout", buyer, { productId: pro }, true)).status, 401);
    const pilotCheckout = await checkout(STORAGE_PRODUCT_ID);
    assertEquals(pilotCheckout.status, 200);
    const { appAccountToken } = await pilotCheckout.json();
    assertEquals(await (await checkout(pro)).json(), { appAccountToken });
    assertEquals(await (await checkout(large)).json(), { appAccountToken });
    const otherToken = (await (await checkout(pro, other)).json()).appAccountToken;
    assert(otherToken !== appAccountToken);
    await db.execute({ sql: "UPDATE quota_tiers SET bytes = bytes + 1 WHERE id = ?", args: [proPlan.planId] });
    assertEquals((await checkout(pro)).status, 503);
    assertEquals((await summary()).appleOffers.length, 5);
    await db.execute({ sql: "UPDATE quota_tiers SET bytes = ? WHERE id = ?", args: [proPlan.bytes, proPlan.planId] });

    // Both types of paid storage can use the same plan and bytes.
    await db.execute({
      sql: "INSERT INTO quota_prepaid_storage VALUES (?, ?, ?, 'Pro', ?, NULL)",
      args: [pubkey, proPlan.planId, proPlan.bytes, lightningThrough],
    });
    transactions.set("pilot", {
      bundleId: TASKIFY_BUNDLE_ID,
      environment: Environment.SANDBOX,
      productId: STORAGE_PRODUCT_ID,
      type: Type.NON_RENEWING_SUBSCRIPTION,
      inAppOwnershipType: InAppOwnershipType.PURCHASED,
      transactionId: "177",
      purchaseDate: Date.now(),
      appAccountToken,
    });
    assertEquals((await activate("pilot")).status, 200);

    const initial = { ...period(originalId, pro, t - 10 * day, validThrough), appAccountToken };
    transactions.set("initial", initial);
    transactions.set("foreign", { ...initial, environment: Environment.PRODUCTION });
    transactions.set("wrong-group", { ...initial, subscriptionGroupIdentifier: "123" });
    transactions.set("unbound", { ...initial, appAccountToken: undefined, transactionReason: TransactionReason.RENEWAL });
    assertEquals((await activate("foreign")).status, 400);
    assertEquals((await activate("wrong-group")).status, 400);
    assertEquals((await activate("unbound")).status, 400);
    const delayed = period("999000000000000006", pro, t - 9 * day, t + 4 * day);
    transactions.set("before-binding", delayed);
    notify("before-binding-notice", "before-binding", NotificationTypeV2.DID_RENEW, Status.ACTIVE, t - 9 * day, { autoRenewStatus: 1 });
    assertEquals((await notice("before-binding-notice")).status, 200);
    assertEquals((await summary()).appleSubscription, undefined);
    assertEquals((await activate("before-binding")).status, 400);

    const wrong = await activate("initial", other);
    assertEquals(wrong.status, 409);
    assertEquals(await wrong.json(), { code: "account_mismatch" });
    const [first, duplicate] = await Promise.all([activate("initial"), activate("initial")]);
    for (const response of [first, duplicate]) {
      assertEquals(response.status, 200);
      assertEquals(await response.json(), { transactionId: originalId, paidThrough: validThrough / 1000 });
    }
    usage = await summary();
    assertEquals(usage.total.limitBytes, 20_500_000_010);
    assertEquals(usage.paidPlans.find((plan: { planId: string }) => plan.planId === proPlan.planId).paidThrough, lightningThrough);
    assertEquals(usage.appleSubscription, { productId: pro, state: "active", expiresAt: (t + 4 * day) / 1000, willAutoRenew: true });

    const hash = "f".repeat(64);
    await db.execute({ sql: "INSERT INTO blobs (sha256, size, type, uploaded) VALUES (?, 100, 'image/png', ?)", args: [hash, t / 1000] });
    await db.execute({ sql: "INSERT INTO owners (blob, pubkey, protected_until) VALUES (?, ?, ?)", args: [hash, pubkey, t / 1000 + 300] });
    assertEquals((await (await checkout(large)).json()).code, "server_capacity");
    assertEquals((await checkout(pro)).status, 200);

    apple.salesEnabled = false;
    assertEquals((await checkout(pro)).status, 503);
    assertEquals((await summary()).appleOffers, []);
    const otherId = "900000000000000001";
    transactions.set("closed-initial", {
      ...period(otherId, pro, t - day, t + day),
      originalTransactionId: otherId,
      transactionReason: TransactionReason.PURCHASE,
      appAccountToken: otherToken,
    });
    notify("subscribed", "closed-initial", NotificationTypeV2.SUBSCRIBED, Status.ACTIVE, t - day);
    assertEquals((await notice("subscribed")).status, 200);
    assertEquals((await (await request("", other)).json()).appleSubscription.productId, pro);
    assertEquals((await activate("closed-initial")).status, 409);

    transactions.set("renewal", period("999000000000000002", pro, t - 8 * day, t + 7 * day));
    notify("renewed", "renewal", NotificationTypeV2.DID_RENEW, Status.ACTIVE, t - 8 * day, { autoRenewStatus: 1 });
    for (let i = 0; i < 2; i++) assertEquals((await notice("renewed")).status, 200);
    assertEquals((await summary()).appleSubscription, { productId: pro, state: "active", expiresAt: (t + 7 * day) / 1000, willAutoRenew: true });
    assertEquals((await activate("renewal", other)).status, 409);
    assertEquals((await activate("renewal")).status, 200);

    transactions.set("upgrade", period("999000000000000003", large, t - 6 * day, t + 8 * day));
    notify("upgraded", "upgrade", NotificationTypeV2.DID_CHANGE_RENEWAL_PREF, Status.ACTIVE, t - 6 * day, { autoRenewStatus: 1 }, Subtype.UPGRADE);
    assertEquals((await notice("upgraded")).status, 200);
    assertEquals((await notice("renewed")).status, 200);
    assertEquals((await summary()).total.limitBytes, 35_500_000_010);
    assertEquals((await summary()).appleSubscription.productId, large);

    notify("scheduled-downgrade", "upgrade", NotificationTypeV2.DID_CHANGE_RENEWAL_PREF, Status.ACTIVE, t - 5 * day - 1, {
      autoRenewProductId: pro,
      autoRenewStatus: 1,
    }, Subtype.DOWNGRADE);
    assertEquals((await notice("scheduled-downgrade")).status, 200);
    assertEquals((await summary()).appleSubscription.productId, large);

    notify("cancelled", "upgrade", NotificationTypeV2.DID_CHANGE_RENEWAL_STATUS, Status.ACTIVE, t - 5 * day, { autoRenewStatus: 0 });
    assertEquals((await notice("cancelled")).status, 200);
    assertEquals((await notice("upgraded")).status, 200);
    assertEquals((await summary()).appleSubscription, { productId: large, state: "active", expiresAt: (t + 8 * day) / 1000, willAutoRenew: false });

    const expiring = period("999000000000000004", large, t - 2 * day, t - 120_000);
    transactions.set("expiring", expiring);
    notify("grace", "expiring", NotificationTypeV2.DID_FAIL_TO_RENEW, Status.BILLING_GRACE_PERIOD, t - 110_000, {
      autoRenewStatus: 1,
      gracePeriodExpiresDate: t + day,
    });
    assertEquals((await notice("grace")).status, 200);
    assertEquals((await summary()).appleSubscription, { productId: large, state: "grace_period", expiresAt: (t + day) / 1000, willAutoRenew: true });
    assertEquals((await storageUsage(db, config, pubkey, (t + day) / 1000)).appleSubscription?.state, "expired");
    assertEquals((await storageUsage(db, config, pubkey, (t + day) / 1000)).total.limitBytes, 10_500_000_010);
    assertEquals(await (await activate("expiring")).json(), { transactionId: expiring.transactionId, paidThrough: (t + day) / 1000 });

    notify("retry", "expiring", NotificationTypeV2.GRACE_PERIOD_EXPIRED, Status.BILLING_RETRY, t - 100_000);
    assertEquals((await notice("retry")).status, 200);
    assertEquals((await summary()).appleSubscription.state, "billing_retry");
    notify("expired", "expiring", NotificationTypeV2.EXPIRED, Status.EXPIRED, t - 90_000, { autoRenewStatus: 0 });
    assertEquals((await notice("expired")).status, 200);
    assertEquals((await summary()).appleSubscription.state, "expired");
    assertEquals(await (await activate("expiring")).json(), { transactionId: expiring.transactionId, paidThrough: expiring.expiresDate! / 1000 });

    const recovered = period("999000000000000005", pro, t - 88_000, t + 2 * day);
    transactions.set("recovered", recovered);
    notify("recovered-notice", "recovered", NotificationTypeV2.DID_RENEW, Status.ACTIVE, t - 86_000, { autoRenewStatus: 1 });
    const suspect = async () =>
      await reconcileAppleNotifications(db, apple, verifier, {
        async getNotificationHistory() {
          return await Promise.reject(new Error("Simulated history outage"));
        },
      }, t);
    await assertRejects(suspect, Error, "Simulated history outage");
    const firstApiPage: (string | null)[] = [];
    await reconcileAppleNotifications(db, apple, verifier, {
      getNotificationHistory(page, req) {
        firstApiPage.push(page);
        const recent = req.endDate === t - 60_000;
        return Promise.resolve(
          recent
            ? page ? { notificationHistory: [{ signedPayload: "recovered-notice" }], hasMore: false } : { hasMore: true, paginationToken: "next" }
            : { hasMore: false },
        );
      },
    }, t);
    assertEquals(firstApiPage.at(-1), "next");
    assertEquals((await summary()).appleSubscription.productId, pro);
    assertEquals((await summary()).total.limitBytes, 20_500_000_010);

    notify("refund", "recovered", NotificationTypeV2.REFUND, Status.REVOKED, t - 83_000);
    notify("reversal", "recovered", NotificationTypeV2.REFUND_REVERSED, Status.ACTIVE, t - 82_000);
    assertEquals((await notice("refund")).status, 200);
    assertEquals((await summary()).appleSubscription.state, "revoked");
    assertEquals((await summary()).total.limitBytes, 10_500_000_010);
    assertEquals((await notice("reversal")).status, 200);
    assertEquals((await notice("refund")).status, 200);
    assertEquals((await summary()).total.limitBytes, 20_500_000_010);
    assertEquals(Number((await db.execute("SELECT protected_until FROM owners")).rows[0].protected_until), t / 1000 + 300);

    db.close();
    db = await initDb({ path });
    app = await buildApp(db, storage, config, { appleVerifier: verifier });
    assertEquals((await summary()).appleSubscription.state, "active");
    assertEquals((await summary()).paidPlans.find((plan: { planId: string }) => plan.planId === proPlan.planId).paidThrough, lightningThrough);
    assertEquals((await db.execute("SELECT COUNT(*) AS count FROM quota_apple_subscription_periods")).rows[0].count, 7);
    assertEquals((await db.execute("SELECT through_ms FROM quota_apple_history_cursor")).rows[0].through_ms, t - 60_000);
    await assertRejects(
      () =>
        buildApp(db, storage, {
          ...config,
          storagePlans: { ...config.storagePlans, apple: { ...apple, environment: "Production" } },
        }, { appleVerifier: verifier }),
      Error,
      "different App Store environment",
    );
  } finally {
    db.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("known Apple subscriptions renew through outbound status polling with no webhook", async () => {
  const dir = await Deno.makeTempDir();
  const db = await initDb({ path: join(dir, "storage.db") });
  const storage = new LocalStorage(join(dir, "blobs"));
  const config = ConfigSchema.parse({
    publicDomain: "blossom.example.com",
    landing: { enabled: false },
    storagePlans: {
      enabled: true,
      freeProtectedBytes: 0,
      freeTotalBytes: 10,
      apple: {
        environment: "Sandbox",
        appAppleId: 123456789,
        salesEnabled: true,
        subscriptions: { groupId: group, keyId: "ABCDEF1234", issuerId: crypto.randomUUID(), privateKeyPath: "/fixture-key.p8" },
      },
    },
  });
  const apple = config.storagePlans.apple!;
  const { verifier, transactions, notices, renewals } = fixtures();
  const buyer = generateSecretKey();
  const pubkey = getPublicKey(buyer);
  const originalId = "900000000000010000";
  const now = Math.floor(Date.now() / 1000) * 1000;
  const minute = 60_000;
  let clock = now;

  function transaction(transactionId: string, productId: string, purchased: number, expiry: number): JWSTransactionDecodedPayload {
    return {
      bundleId: TASKIFY_BUNDLE_ID,
      environment: Environment.SANDBOX,
      productId,
      transactionId,
      originalTransactionId: originalId,
      type: Type.AUTO_RENEWABLE_SUBSCRIPTION,
      inAppOwnershipType: InAppOwnershipType.PURCHASED,
      subscriptionGroupIdentifier: group,
      purchaseDate: purchased,
      expiresDate: expiry,
      signedDate: purchased,
      transactionReason: transactionId === originalId ? TransactionReason.PURCHASE : TransactionReason.RENEWAL,
    };
  }

  function item(
    name: string,
    signedTransaction: JWSTransactionDecodedPayload,
    status: Status,
    renewal: Partial<JWSRenewalInfoDecodedPayload>,
  ): LastTransactionsItem {
    transactions.set(name, signedTransaction);
    renewals.set(name, { originalTransactionId: originalId, environment: Environment.SANDBOX, ...renewal });
    return { originalTransactionId: originalId, status, signedTransactionInfo: name, signedRenewalInfo: name };
  }

  const response = (entries: LastTransactionsItem[], groupId = group): StatusResponse => ({
    bundleId: TASKIFY_BUNDLE_ID,
    environment: Environment.SANDBOX,
    data: [{ subscriptionGroupIdentifier: groupId, lastTransactions: entries }],
  });
  let statusResponse = response([]);
  let failure: Error | undefined;
  const calls: string[] = [];
  const statusAPI = {
    getAllSubscriptionStatuses(id: string) {
      calls.push(id);
      return failure ? Promise.reject(failure) : Promise.resolve(statusResponse);
    },
  };
  const poll = (advance = minute) => reconcileAppleSubscriptions(db, apple, verifier, statusAPI, clock += advance);

  try {
    const app = await buildApp(db, storage, config, { appleVerifier: verifier });
    const request = async (path: string, body?: object) => await app.fetch(await nip98(path, buyer, body));
    const summary = async () => await (await request("")).json();
    const plan = SUBSCRIPTION_PRODUCTS.get(pro)!;
    await db.execute({
      sql: "INSERT INTO quota_tiers (id, name, bytes, monthly_price_usd_cents) VALUES (?, ?, ?, 500)",
      args: [plan.planId, plan.planName, plan.bytes],
    });
    const { appAccountToken } = await (await request("/apple/checkout", { productId: pro })).json();
    await poll();
    assertEquals(calls, []);
    transactions.set("client-activation", { ...transaction(originalId, pro, now - 4 * day, now + day), appAccountToken });
    assertEquals((await request("/apple/transactions", { signedTransaction: "client-activation" })).status, 200);
    apple.salesEnabled = false;
    assertEquals((await summary()).appleOffers, []);

    const lightningExpiry = (now + 20 * day) / 1000;
    await db.execute({
      sql: "INSERT INTO quota_prepaid_storage VALUES (?, ?, ?, 'Pro', ?, NULL)",
      args: [pubkey, plan.planId, plan.bytes, lightningExpiry],
    });

    const renewal = transaction("900000000000010001", pro, now - 3 * day, now + 2 * day);
    const renewed = item("renewed-outbound", renewal, Status.ACTIVE, { signedDate: now - 3 * day, autoRenewStatus: 1 });
    statusResponse = response([renewed], "999");
    await poll();
    assertEquals(calls, [originalId]);
    assertEquals((await summary()).appleSubscription.expiresAt, (now + day) / 1000);
    const mismatched = item("other-owner-outbound", renewal, Status.ACTIVE, {
      signedDate: now - 3 * day,
      autoRenewStatus: 1,
      appAccountToken: crypto.randomUUID(),
    });
    statusResponse = response([mismatched]);
    await poll();
    assertEquals((await summary()).appleSubscription.expiresAt, (now + day) / 1000);
    statusResponse = response([renewed]);
    const beforeDue = calls.length;
    await poll(1);
    assertEquals(calls.length, beforeDue);
    await poll();
    assertEquals((await summary()).appleSubscription, { productId: pro, state: "active", expiresAt: (now + 2 * day) / 1000, willAutoRenew: true });
    await poll();
    assertEquals((await db.execute("SELECT COUNT(*) AS count FROM quota_apple_subscription_periods")).rows[0].count, 2);

    const larger = transaction("900000000000010002", large, now - 2 * day, now + 3 * day);
    const changed = item("upgraded-outbound", larger, Status.ACTIVE, { signedDate: now - 2 * day, autoRenewStatus: 1 });
    statusResponse = response([changed]);
    await poll();
    assertEquals((await summary()).total.limitBytes, 35_000_000_010);
    statusResponse = response([renewed]);
    await poll();
    assertEquals((await summary()).appleSubscription.productId, large);

    const cancelled = item("cancelled-outbound", larger, Status.ACTIVE, { signedDate: now - day, autoRenewStatus: 0 });
    statusResponse = response([cancelled]);
    await poll();
    assertEquals((await summary()).appleSubscription, { productId: large, state: "active", expiresAt: (now + 3 * day) / 1000, willAutoRenew: false });
    assertEquals((await storageUsage(db, config, pubkey, (now + 3 * day) / 1000)).total.limitBytes, 10_000_000_010);
    statusResponse = response([changed]);
    await poll();
    assertEquals((await summary()).appleSubscription.willAutoRenew, false);

    const expiring = transaction("900000000000010003", large, now - day, now - minute);
    const grace = item("grace-outbound", expiring, Status.BILLING_GRACE_PERIOD, {
      signedDate: now - minute,
      gracePeriodExpiresDate: now + day,
      autoRenewStatus: 1,
    });
    statusResponse = response([grace]);
    await poll();
    assertEquals((await summary()).appleSubscription, { productId: large, state: "grace_period", expiresAt: (now + day) / 1000, willAutoRenew: true });
    statusResponse = response([]);
    await poll();
    failure = new APIException(503);
    assertEquals(await poll(), { rateLimited: false, failures: 1 });
    assertEquals((await summary()).appleSubscription.state, "grace_period");
    assertEquals((await storageUsage(db, config, pubkey, (now + day) / 1000)).appleSubscription?.state, "expired");
    assertEquals((await storageUsage(db, config, pubkey, (now + day) / 1000)).total.limitBytes, 10_000_000_010);
    failure = undefined;

    // Reject a cached response with a stale transaction despite a newer renewal
    // signature. A client refresh advances the transaction watermark.
    transactions.set("client-refresh", { ...expiring, signedDate: now - 3_000 });
    assertEquals((await request("/apple/transactions", { signedTransaction: "client-refresh" })).status, 200);
    const stale = item("stale-outbound", expiring, Status.REVOKED, { signedDate: now - 2_000, autoRenewStatus: 0 });
    statusResponse = response([stale]);
    await poll(5 * minute);
    assertEquals((await summary()).appleSubscription.state, "grace_period");

    const expired = item("expired-outbound", { ...expiring, signedDate: now - 2_000 }, Status.EXPIRED, { signedDate: now - 1_000, autoRenewStatus: 0 });
    statusResponse = response([expired]);
    await poll();
    assertEquals((await summary()).appleSubscription.state, "expired");

    // A later V2 event wins over a cached API payload, even if the latter is
    // retrieved afterward and supplies a different unsigned status.
    notices.set("newer-v2", {
      notificationType: NotificationTypeV2.REFUND,
      signedDate: now,
      data: { signedTransactionInfo: "expired-outbound", signedRenewalInfo: "expired-outbound", status: Status.REVOKED },
    });
    const webhook = await app.request(ORIGIN + APPLE_NOTIFICATIONS_PATH, { method: "POST", body: JSON.stringify({ signedPayload: "newer-v2" }) });
    assertEquals(webhook.status, 200);
    await poll();
    assertEquals((await summary()).appleSubscription.state, "revoked");
    assertEquals((await summary()).total.limitBytes, 10_000_000_010);
    assertEquals((await summary()).paidPlans[0].paidThrough, lightningExpiry);

    // Bound work and stop the round on HTTP 429.
    for (let i = 0; i < 12; i++) {
      await db.execute({
        sql: "INSERT INTO quota_apple_subscription_owners VALUES ('Sandbox', ?, ?)",
        args: [String(800_000 + i), pubkey],
      });
    }
    statusResponse = response([]);
    calls.length = 0;
    await poll();
    assertEquals(calls.length, 5);
    failure = new APIException(429);
    calls.length = 0;
    assertEquals(await poll(), { rateLimited: true, failures: 1 });
    assertEquals(calls.length, 1);
  } finally {
    db.close();
    await Deno.remove(dir, { recursive: true });
  }
});
