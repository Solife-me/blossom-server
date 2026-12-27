import { Environment, InAppOwnershipType, NotificationTypeV2, TransactionReason, Type } from "@apple/app-store-server-library";
import type { JWSTransactionDecodedPayload, ResponseBodyV2DecodedPayload } from "@apple/app-store-server-library";
import { createClient } from "@libsql/client/sqlite3";
import type { Client } from "@libsql/client";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { encodeBase64 } from "@std/encoding/base64";
import { encodeHex } from "@std/encoding/hex";
import { join } from "@std/path";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { AppleVerifier } from "../../src/apple/verification.ts";
import { STORAGE_DURATION_SECONDS, STORAGE_PRODUCT_ID, TASKIFY_BUNDLE_ID } from "../../src/apple/catalog.ts";
import { ConfigSchema } from "../../src/config/schema.ts";
import { initDb } from "../../src/db/client.ts";
import { getOrder } from "../../src/quota/billing.ts";
import { APPLE_NOTIFICATIONS_PATH } from "../../src/routes/apple-notifications.ts";
import { buildApp } from "../../src/server.ts";
import { LocalStorage } from "../../src/storage/local.ts";

const ORIGIN = "https://blobs.example.com";
const API = ORIGIN + "/api/storage/v1";
const PLAN = "faceface-1234-4567-89ab-0123456789ab";
const BYTES = 500_000_000;
const TERM = STORAGE_DURATION_SECONDS;
const DAY = 86_400;
const HASH = "a".repeat(64);
const PENDING_INVOICE = "cbabcbab-1234-4567-89ab-0123456789ab";
const encoder = new TextEncoder();
const now = () => Math.floor(Date.now() / 1000);

function authorization(key: Uint8Array, kind: number, tags: string[][]) {
  const event = finalizeEvent({ kind, tags, content: "", created_at: now() }, key);
  return "Nostr " + encodeBase64(encoder.encode(JSON.stringify(event)));
}

async function storageRequest(path: string, key: Uint8Array, content?: object, method = content ? "POST" : "GET", tamper = false) {
  const url = API + path;
  const tags = [["u", url], ["method", method]];
  const body = content ? JSON.stringify(content) : undefined;
  if (body) {
    const digest = await crypto.subtle.digest("SHA-256", encoder.encode(body));
    tags.push(["payload", encodeHex(new Uint8Array(digest))]);
  }
  return new Request(url, { method, body: tamper ? body + " " : body, headers: { Authorization: authorization(key, 27235, tags) } });
}

async function seedStartOSRelease(db: Client, pubkey: string, baseline: number) {
  const directory = new URL("../../src/db/migrations/", import.meta.url);
  const files = [];
  for await (const entry of Deno.readDir(directory)) {
    if (entry.name.endsWith(".sql") && entry.name < "014_") files.push(entry.name);
  }
  for (const name of files.sort()) await db.executeMultiple(await Deno.readTextFile(new URL(name, directory)));
  await db.execute({
    sql: "INSERT INTO quota_tiers (id, name, bytes, monthly_price_usd_cents) VALUES (?, 'Taskify', ?, 425)",
    args: [PLAN, BYTES],
  });
  for (
    const [id, hash, paid, quantity] of [
      ["carried", "carried", baseline - TERM, null],
      ["overlapping", "overlapping", baseline - TERM - DAY, null],
      ["settled", "settled", baseline, 1],
      [PENDING_INVOICE, HASH, null, 1],
    ] as const
  ) {
    await db.execute({
      sql: `INSERT INTO quota_orders (id, pubkey, plan_id, plan_name, interval, price_usd_cents, bytes,
        duration_seconds, amount_sats, payment_hash, invoice, invoice_expires_at, paid_through, quantity)
        VALUES (?, ?, ?, 'Taskify', 'month', 425, ?, ?, 420, ?, 'test-invoice', ?, ?, ?)`,
      args: [id, pubkey, PLAN, BYTES, TERM, hash, now() + 300, paid, quantity],
    });
  }
  await db.execute({
    sql: "INSERT INTO quota_prepaid_storage VALUES (?, ?, ?, 'Taskify', ?, 'carried')",
    args: [pubkey, PLAN, BYTES, baseline],
  });
  await db.execute({ sql: "INSERT INTO quota_grants (pubkey, bytes) VALUES (?, 42)", args: [pubkey] });
}

Deno.test("Taskify Apple purchases share migrated Lightning time and reconcile signed refund snapshots", async () => {
  const dir = await Deno.makeTempDir();
  const path = join(dir, "test.db");
  const buyer = generateSecretKey();
  const other = generateSecretKey();
  const pubkey = getPublicKey(buyer);
  const baseline = now() + 2 * TERM;
  const before = createClient({ url: `file:${path}` });
  try {
    await seedStartOSRelease(before, pubkey, baseline);
  } finally {
    before.close();
  }
  let db = await initDb({ path });
  const storage = new LocalStorage(join(dir, "blobs"));
  await storage.setup();
  const config = ConfigSchema.parse({
    publicDomain: "blobs.example.com",
    landing: { enabled: false },
    storagePlans: {
      enabled: true,
      freeProtectedBytes: 0,
      freeTotalBytes: 10,
      serverLimitBytes: 100,
      lnbits: { url: "http://lnbits.internal", invoiceKey: "a".repeat(32) },
      apple: { appAppleId: 123456789, planId: PLAN, bytes: BYTES, salesEnabled: true },
    },
  });
  const transactions = new Map<string, JWSTransactionDecodedPayload>();
  const notifications = new Map<string, ResponseBodyV2DecodedPayload>();
  const appleVerifier: AppleVerifier = {
    verifyAndDecodeRenewalInfo() {
      return Promise.reject(new Error("Unexpected renewal info for pilot purchase"));
    },
    verifyAndDecodeTransaction(jws) {
      const payload = transactions.get(jws);
      return payload ? Promise.resolve(payload) : Promise.reject(new Error("Unknown test transaction"));
    },
    verifyAndDecodeNotification(jws) {
      const payload = notifications.get(jws);
      return payload ? Promise.resolve(payload) : Promise.reject(new Error("Unknown test notification"));
    },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => Promise.resolve(Response.json({ paid: true, details: { payment_hash: HASH, amount: 420_000 } }));

  try {
    const disabled = await buildApp(db, storage, { ...config, storagePlans: { ...config.storagePlans, apple: undefined } });
    const sandbox = { ...config.storagePlans.apple!, environment: "Sandbox" as const };
    const sandboxConfig = { ...config, storagePlans: { ...config.storagePlans, apple: sandbox } };
    await assertRejects(() => buildApp(db, storage, sandboxConfig, { appleVerifier }), Error, "requires a fresh storage database");
    const withoutApple = await (await disabled.fetch(await storageRequest("", buyer))).json();
    assert(!("appleOffers" in withoutApple));
    let app = await buildApp(db, storage, config, { appleVerifier });
    const request = async (...args: Parameters<typeof storageRequest>) => await app.fetch(await storageRequest(...args));
    const summary = async () => await (await request("", buyer)).json();
    const checkout = { productId: STORAGE_PRODUCT_ID };
    const activation = (jws: string, account = buyer) => request("/apple/transactions", account, { signedTransaction: jws });
    const webhook = (signedPayload: string) => app.request(ORIGIN + APPLE_NOTIFICATIONS_PATH, { method: "POST", body: JSON.stringify({ signedPayload }) });

    const start = await summary();
    assertEquals(start.checkoutVersion, 2);
    assertEquals(start.appleOffers, [{ ...checkout, planId: PLAN, planName: "Taskify", bytes: BYTES, durationSeconds: TERM }]);
    assertEquals(start.offers.length, 1);
    assertEquals(start.paidPlans.map((p: { paidThrough: number }) => p.paidThrough), [baseline, baseline - TERM - DAY]);
    assertEquals(start.total.limitBytes, 2 * BYTES + 52);
    assertEquals((await getOrder(db, pubkey, PENDING_INVOICE))?.paidThrough, null);
    assertEquals((await getOrder(db, pubkey, "settled"))?.paidThrough, baseline);

    assertEquals((await request("/apple/checkout", buyer, checkout, "POST", true)).status, 401);
    assertEquals(await (await request("/apple/checkout", buyer, { productId: "wrong" })).json(), { code: "checkout_unavailable" });
    const prepared = await request("/apple/checkout", buyer, checkout);
    assertEquals(prepared.status, 200);
    const { appAccountToken } = await prepared.json();
    assertEquals(await (await request("/apple/checkout", buyer, checkout)).json(), { appAccountToken });
    const one = "a".repeat(6000);
    const two = "apple-2";
    const purchase: JWSTransactionDecodedPayload = {
      bundleId: TASKIFY_BUNDLE_ID,
      productId: STORAGE_PRODUCT_ID,
      appAccountToken: appAccountToken.toUpperCase(),
      environment: Environment.PRODUCTION,
      type: Type.NON_RENEWING_SUBSCRIPTION,
      inAppOwnershipType: InAppOwnershipType.PURCHASED,
      transactionReason: TransactionReason.PURCHASE,
      quantity: 1,
      purchaseDate: Date.now(),
      transactionId: "90071992547409930001",
    };
    transactions.set(one, purchase);
    transactions.set(two, { ...purchase, transactionId: "90071992547409930002" });
    transactions.set("sandbox", { ...purchase, environment: Environment.SANDBOX });
    assertEquals((await activation("invalid-signature")).status, 400);
    assertEquals((await activation("sandbox")).status, 400);
    const mismatch = await activation(one, other);
    assertEquals(mismatch.status, 409);
    assertEquals(await mismatch.json(), { code: "account_mismatch" });
    assertEquals((await summary()).paidPlans[0].paidThrough, baseline);

    const blob = "b".repeat(64);
    await db.execute({ sql: "INSERT INTO blobs (sha256, size, type, uploaded) VALUES (?, 12, 'image/png', ?)", args: [blob, now()] });
    await db.execute({ sql: "INSERT INTO owners (blob, pubkey, protected_until) VALUES (?, ?, ?)", args: [blob, pubkey, now() + DAY] });
    config.storagePlans.serverLimitBytes = 12;
    const full = await request("/apple/checkout", other, checkout);
    assertEquals(full.status, 503);
    assertEquals((await full.json()).code, "server_capacity");

    config.storagePlans.apple!.salesEnabled = false;
    await db.execute({ sql: "UPDATE quota_tiers SET name = 'Edited', bytes = ? WHERE id = ?", args: [BYTES + 100, PLAN] });
    assertEquals((await summary()).appleOffers, []);
    assertEquals(await (await request("/apple/checkout", buyer, checkout)).json(), { code: "checkout_unavailable" });
    const [a, retry] = await Promise.all([activation(one), activation(one)]);
    for (const response of [a, retry]) {
      assertEquals(response.status, 200);
      assertEquals(await response.json(), { transactionId: purchase.transactionId, paidThrough: baseline + TERM });
    }
    const paid = await request("/orders/" + PENDING_INVOICE, buyer);
    assertEquals(paid.status, 200);
    assertEquals((await paid.json()).paidThrough, baseline + 2 * TERM);
    assertEquals((await summary()).paidPlans[0], {
      planId: PLAN,
      planName: "Taskify",
      bytes: BYTES,
      paidThrough: baseline + 2 * TERM,
      legacyOrderId: null,
    });

    const protect = await request(`/blobs/${blob}/protection`, buyer, undefined, "PUT");
    assertEquals(protect.status, 200);
    const { protectedUntil } = await protect.json();
    assertEquals(protectedUntil, baseline + 2 * TERM);
    const preflight = await app.request(ORIGIN + "/upload", {
      method: "HEAD",
      headers: {
        Authorization: authorization(buyer, 24242, [["t", "upload"], ["x", HASH], ["expiration", String(now() + 60)], ["server", "blobs.example.com"]]),
        "X-Content-Length": "1",
        "X-SHA-256": HASH,
      },
    });
    assertEquals(preflight.status, 503);

    const signedAt = Date.now();
    const addNotice = (key: string, jws: string, notificationType: NotificationTypeV2, date: number) => {
      notifications.set(key, { notificationType, signedDate: date, notificationUUID: crypto.randomUUID(), data: { signedTransactionInfo: jws } });
    };
    // Reverse the second purchase's refund before the first refund delivery arrives.
    addNotice("second-refund", two, NotificationTypeV2.REFUND, signedAt);
    addNotice("second-reversal", two, NotificationTypeV2.REFUND_REVERSED, signedAt + 1);
    assertEquals((await webhook("second-reversal")).status, 200);
    assertEquals((await webhook("second-refund")).status, 200);
    // The first purchase's refund reduces Apple time and the resulting automatic coverage.
    addNotice("first-refund", one, NotificationTypeV2.REFUND, signedAt);
    addNotice("first-reversal", one, NotificationTypeV2.REFUND_REVERSED, signedAt + 1);
    assertEquals((await webhook("unsigned")).status, 400);
    for (let i = 0; i < 2; i++) assertEquals((await webhook("first-refund")).status, 200);
    const refunded = await activation(one);
    assertEquals(refunded.status, 409);
    assertEquals(await refunded.json(), { code: "transaction_revoked" });
    assertEquals((await summary()).paidPlans[0].paidThrough, baseline + TERM);
    const listed = await request("/blobs", buyer);
    assertEquals((await listed.json()).blobs[0].protectedUntil, baseline + TERM);

    db.close();
    db = await initDb({ path });
    app = await buildApp(db, storage, config, { appleVerifier });
    assertEquals((await summary()).paidPlans[0].paidThrough, baseline + TERM);
    assertEquals((await webhook("first-reversal")).status, 200);
    assertEquals((await webhook("first-refund")).status, 200);
    assertEquals((await summary()).paidPlans[0].paidThrough, baseline + 2 * TERM);
    const second = await activation(two);
    assertEquals(second.status, 200);
    assertEquals(await second.json(), { transactionId: "90071992547409930002", paidThrough: baseline + 3 * TERM });
    const three = "apple-3";
    transactions.set(three, { ...purchase, transactionId: "90071992547409930003" });
    addNotice("third-refund", three, NotificationTypeV2.REFUND, signedAt);
    assertEquals((await webhook("third-refund")).status, 200);
    assertEquals((await activation(three)).status, 409);
    assertEquals((await summary()).paidPlans[0].paidThrough, baseline + 3 * TERM);

    const { rows } = await db.execute("SELECT provider, COUNT(*) AS count FROM quota_purchase_events GROUP BY provider ORDER BY provider");
    assertEquals(rows.map((row) => [row.provider, row.count]), [["apple", 2], ["lightning", 4]]);
    await assertRejects(
      () => buildApp(db, storage, sandboxConfig, { appleVerifier }),
      Error,
      "different App Store environment",
    );
  } finally {
    globalThis.fetch = originalFetch;
    db.close();
    await Deno.remove(dir, { recursive: true });
  }
});
