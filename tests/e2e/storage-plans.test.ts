import { createClient } from "@libsql/client/sqlite3";
import { assert, assertEquals } from "@std/assert";
import { encodeBase64 } from "@std/encoding/base64";
import { encodeBase64Url } from "@std/encoding/base64url";
import { encodeHex } from "@std/encoding/hex";
import { join } from "@std/path";
import { npubEncode } from "nostr-tools/nip19";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { ConfigSchema } from "../../src/config/schema.ts";
import { getBlob } from "../../src/db/blobs.ts";
import { initDb } from "../../src/db/client.ts";
import { pruneStorage } from "../../src/prune/prune.ts";
import { getOrder, listPaidSubscribers, listTiers, removeTier } from "../../src/quota/billing.ts";
import { buildApp } from "../../src/server.ts";
import { LocalStorage } from "../../src/storage/local.ts";
import { initPool } from "../../src/workers/pool.ts";

const ORIGIN = "https://blobs.example.com";
const NOW = () => Math.floor(Date.now() / 1000);
const encoder = new TextEncoder();

async function digest(bytes: Uint8Array<ArrayBuffer>) {
  return encodeHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

function authorization(key: Uint8Array, kind: number, tags: string[][], content = ""): string {
  const event = finalizeEvent({ kind, tags, content, created_at: NOW() - 1 }, key);
  const encoded = encoder.encode(JSON.stringify(event));
  return "Nostr " + (kind === 27235 ? encodeBase64(encoded) : encodeBase64Url(encoded));
}

Deno.test({
  name: "storage plans enforce quota, protect shared blobs, and settle admin-configured Lightning offers",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const dir = await Deno.makeTempDir();
    const path = join(dir, "test.db");
    const db = await initDb({ path });
    const storage = new LocalStorage(join(dir, "blobs"));
    await storage.setup();
    const pool = initPool(1, 4, 500, db, { path });
    const config = ConfigSchema.parse({
      publicDomain: "blobs.example.com",
      storagePlans: {
        enabled: true,
        freeProtectedBytes: 5,
        freeTotalBytes: 12,
        serverLimitBytes: 20_000_000_000,
        lnbits: { url: "http://lnbits.internal", invoiceKey: "a".repeat(32) },
      },
      dashboard: { enabled: true, username: "admin", password: "test-only" },
    });
    const auth = generateSecretKey();
    const second = generateSecretKey();
    const unpaid = generateSecretKey();
    const app = await buildApp(db, storage, config);
    const api = async (key: Uint8Array, method: string, path: string, json?: object) => {
      const url = ORIGIN + "/api/storage/v1" + path;
      const tags = [["u", url], ["method", method]];
      const body = json ? JSON.stringify(json) : undefined;
      if (body) tags.push(["payload", await digest(encoder.encode(body))]);
      return await app.request(url, { method, body, headers: { Authorization: authorization(key, 27235, tags) } });
    };
    const upload = async (key: Uint8Array, text: string, mode?: string, method = "PUT") => {
      const bytes = encoder.encode(text);
      const hash = await digest(bytes);
      const tags = [["t", "upload"], ["x", hash], ["expiration", String(NOW() + 60)], ["server", "blobs.example.com"]];
      if (mode) tags.push(["retention", mode]);
      return await app.request(ORIGIN + "/upload", {
        method,
        body: method === "PUT" ? bytes : undefined,
        headers: {
          Authorization: authorization(key, 24242, tags, "Upload stored file"),
          "X-SHA-256": hash,
          "X-Content-Length": String(bytes.length),
          "Content-Length": String(bytes.length),
        },
      });
    };
    const admin = (path: string, fields: Record<string, string>, origin = ORIGIN) =>
      app.request(ORIGIN + "/admin/storage" + path, {
        method: "POST",
        headers: { Authorization: "Basic " + btoa("admin:test-only"), Origin: origin },
        body: new URLSearchParams(fields),
      });

    const originalFetch = globalThis.fetch;
    const paymentHash = "a".repeat(64);
    let settle = false;
    let invoiceCount = 0;
    try {
      assertEquals((await app.request(ORIGIN + "/api/storage/v1")).status, 401);
      assertEquals((await api(auth, "GET", "")).status, 200);

      const preflight = await upload(auth, "first", "protected", "HEAD");
      assertEquals(preflight.status, 200);
      assertEquals(preflight.headers.get("X-Blossom-Retention"), "protected");
      const { total: preflightUsage, renewalWindowSeconds } = await (await api(auth, "GET", "")).json();
      assertEquals(preflightUsage.usedBytes, 0);
      assertEquals(renewalWindowSeconds, 90 * 86_400);

      const protectedUpload = await upload(auth, "first", "protected");
      assertEquals(protectedUpload.status, 201);
      const protectedUntil = protectedUpload.headers.get("X-Blossom-Protected-Until");
      const { sha256 } = await protectedUpload.json();
      assert(Number(protectedUntil) > NOW() + 364 * 86_400);

      const duplicate = await upload(auth, "first", "protected");
      assertEquals(duplicate.status, 200);
      assertEquals(duplicate.headers.get("X-Blossom-Protected-Until"), protectedUntil);
      assertEquals((await upload(second, "first")).status, 200);

      const protectionPath = `/blobs/${sha256}/protection`;
      const setProtection = (key: Uint8Array, until: number) =>
        db.execute({ sql: "UPDATE owners SET protected_until = ? WHERE blob = ? AND pubkey = ?", args: [until, sha256, getPublicKey(key)] });
      const tooEarly = NOW() + 91 * 86_400;
      await setProtection(auth, tooEarly);
      assertEquals(await (await api(auth, "PUT", protectionPath)).json(), { tier: "protected", protectedUntil: tooEarly });
      const windowOpens = NOW();
      await setProtection(auth, windowOpens + 90 * 86_400);
      const renewal = await api(auth, "PUT", protectionPath);
      assertEquals(renewal.status, 200);
      const renewed = await renewal.json();
      assertEquals(renewed.tier, "protected");
      assert(renewed.protectedUntil >= windowOpens + 365 * 86_400);

      const refused = await upload(auth, "second", "protected");
      assertEquals(refused.status, 429);
      assertEquals(refused.headers.get("X-Blossom-Storage-Error"), "protected_quota_exceeded");
      const fallback = await upload(auth, "second", "prefer-protected");
      assertEquals(fallback.status, 201);
      assertEquals(fallback.headers.get("X-Blossom-Retention"), "standard");
      assertEquals((await upload(auth, "xx")).headers.get("X-Blossom-Storage-Error"), "quota_exceeded");
      const standardHash = (await fallback.json()).sha256;
      const quotaRefusal = await api(auth, "PUT", `/blobs/${standardHash}/protection`);
      assertEquals(quotaRefusal.status, 429);
      assertEquals((await quotaRefusal.json()).code, "protected_quota_exceeded");

      const list = await (await api(auth, "GET", "/blobs?limit=1")).json();
      assertEquals(list.blobs.length, 1);
      const lastPage = await (await api(auth, "GET", "/blobs?limit=1&cursor=" + list.nextCursor)).json();
      assertEquals(lastPage.blobs.length, 1);
      assertEquals(lastPage.nextCursor, null);
      assertEquals((await (await api(second, "GET", "/blobs")).json()).blobs.length, 1);
      const wrongURL = authorization(auth, 27235, [["u", ORIGIN + "/api/storage/v1/blobs"], ["method", "GET"]]);
      assertEquals((await app.request(ORIGIN + "/api/storage/v1/blobs?limit=1", { headers: { Authorization: wrongURL } })).status, 401);

      const entry = { name: "500 MB", monthlyUsd: "4.25", yearlyUsd: "40", megabytes: "500" };
      assertEquals((await admin("/plans/new", entry, "https://wrong.example.com")).status, 403);
      assertEquals((await admin("/plans/new", { ...entry, monthlyUsd: "", yearlyUsd: "" })).headers.get("Location"), "/admin/storage?error=plan");
      assertEquals((await admin("/plans/new", entry)).status, 303);
      assertEquals((await admin("/plans/new", { name: "1 GB", monthlyUsd: "8.75", megabytes: "1000" })).status, 303);
      assertEquals((await admin("/plans/new", { name: "10 GB", yearlyUsd: "100", megabytes: "10000" })).status, 303);
      assertEquals((await admin("/grants", { pubkey: npubEncode(getPublicKey(auth)), megabytes: "1" })).status, 303);
      const usage = await (await api(auth, "GET", "")).json();
      assertEquals(usage.total, { usedBytes: 11, limitBytes: 1_000_012 });
      const [small, smallYearly, medium, large] = usage.offers;
      assertEquals(usage.offers, [
        { planId: small.planId, planName: "500 MB", interval: "month", priceUsdCents: 425, bytes: 500_000_000, durationSeconds: 2_592_000 },
        { planId: small.planId, planName: "500 MB", interval: "year", priceUsdCents: 4000, bytes: 500_000_000, durationSeconds: 31_536_000 },
        { planId: medium.planId, planName: "1 GB", interval: "month", priceUsdCents: 875, bytes: 1_000_000_000, durationSeconds: 2_592_000 },
        { planId: large.planId, planName: "10 GB", interval: "year", priceUsdCents: 10000, bytes: 10_000_000_000, durationSeconds: 31_536_000 },
      ]);
      assertEquals(new Set([small.planId, medium.planId, large.planId]).size, 3);

      const mediumHash = "b".repeat(64);
      const yearlyHash = "c".repeat(64);
      globalThis.fetch = ((input, init) => {
        assertEquals(new Headers(init?.headers).get("X-Api-Key"), "a".repeat(32));
        if (String(input).endsWith("/api/v1/payments")) {
          invoiceCount++;
          const body = JSON.parse(String(init?.body));
          assertEquals({ out: body.out, unit: body.unit, amount: body.amount }, {
            out: false,
            unit: "USD",
            amount: [4.25, 8.75, 40][invoiceCount - 1],
          });
          const hash = [paymentHash, mediumHash, yearlyHash][invoiceCount - 1];
          return Promise.resolve(Response.json({ bolt11: "lnbc" + "a".repeat(25), payment_hash: hash, amount: 420_000 }));
        }
        const hash = String(input).split("/").at(-1);
        assert(hash === paymentHash || hash === mediumHash || hash === yearlyHash);
        return Promise.resolve(Response.json({ paid: settle && hash === paymentHash, details: { payment_hash: hash, amount: 420_000 } }));
      }) as typeof fetch;
      const orderRequest = {
        planId: small.planId,
        interval: small.interval,
        priceUsdCents: small.priceUsdCents,
        bytes: small.bytes,
        requestId: crypto.randomUUID(),
      };
      assertEquals((await api(second, "POST", "/orders", { ...orderRequest, planId: medium.planId })).status, 409);
      const order = await (await api(second, "POST", "/orders", orderRequest)).json();
      assertEquals(order.planId, small.planId);
      assertEquals(order.planName, "500 MB");
      assertEquals(order.amountSats, 420);
      assertEquals(order.paidThrough, null);
      assertEquals((await (await api(second, "POST", "/orders", orderRequest)).json()).id, order.id);
      const { interval, priceUsdCents, bytes } = medium;
      const mediumOrder = await (await api(second, "POST", "/orders", { interval, priceUsdCents, bytes, requestId: crypto.randomUUID() })).json();
      assertEquals(mediumOrder.planId, medium.planId);
      assertEquals(mediumOrder.paymentHash, mediumHash);
      assertEquals((await api(second, "POST", "/orders", { ...orderRequest, requestId: crypto.randomUUID() })).status, 409);
      assertEquals(
        (await api(unpaid, "POST", "/orders", {
          planId: smallYearly.planId,
          interval: smallYearly.interval,
          priceUsdCents: smallYearly.priceUsdCents,
          bytes: smallYearly.bytes,
          requestId: crypto.randomUUID(),
        })).status,
        200,
      );
      assertEquals(invoiceCount, 3);
      assertEquals((await api(auth, "GET", "/orders/" + order.id)).status, 404);
      assertEquals((await admin("/plans/" + small.planId, { remove: "1" })).status, 303);
      assertEquals((await (await api(second, "POST", "/orders", orderRequest)).json()).id, order.id);
      settle = true;
      const [firstSettlement, secondSettlement] = await Promise.all([
        api(second, "GET", "/orders/" + order.id),
        api(second, "GET", "/orders/" + order.id),
      ]);
      const purchase = await firstSettlement.json();
      assert(purchase.paidThrough > NOW());
      assertEquals((await secondSettlement.json()).paidThrough, purchase.paidThrough);
      const secondUsage = await (await api(second, "GET", "")).json();
      assertEquals(secondUsage.protected.limitBytes, 500_000_005);
      config.storagePlans.freeProtectedBytes = 0;
      await setProtection(second, NOW() + 5 * 86_400);
      const paidProtection = await api(second, "PUT", protectionPath);
      assertEquals(paidProtection.status, 200);
      assertEquals(await paidProtection.json(), { tier: "protected", protectedUntil: purchase.paidThrough });
      config.storagePlans.freeProtectedBytes = 5;
      assertEquals((await app.request(ORIGIN + "/admin/storage")).status, 401);
      const dashboard = await app.request(ORIGIN + "/admin/storage", {
        headers: { Authorization: "Basic " + btoa("admin:test-only") },
      });
      assertEquals(dashboard.headers.get("Cache-Control"), "no-store");
      const html = await dashboard.text();
      const heading = html.indexOf('id="subscribers-heading"');
      assert(heading > 0);
      const subscribers = html.slice(heading);
      assert(subscribers.includes(npubEncode(getPublicKey(second))));
      assert(subscribers.includes("500 MB"));
      assert(!subscribers.includes(npubEncode(getPublicKey(auth))));
      assert(!subscribers.includes(npubEncode(getPublicKey(unpaid))));

      const old = NOW() - 14 * 86_400;
      await db.execute({ sql: "UPDATE accessed SET timestamp = ?", args: [old] });
      await pruneStorage(db, storage, config.storage.rules, false);
      assert(await getBlob(db, sha256));
      await db.execute({ sql: "UPDATE owners SET protected_until = ? WHERE blob = ?", args: [old, sha256] });
      await pruneStorage(db, storage, config.storage.rules, false);
      assertEquals(await getBlob(db, sha256), null);

      config.storagePlans.serverLimitBytes = 2;
      const race = await Promise.all([upload(second, "aa"), upload(second, "bb")]);
      assertEquals(race.map((response) => response.status).sort(), [201, 503]);
    } finally {
      globalThis.fetch = originalFetch;
      pool.shutdown();
      db.close();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test("existing offers and orders migrate once and active subscriber storage survives plan removal", async () => {
  const dir = await Deno.makeTempDir();
  const path = join(dir, "test.db");
  const now = NOW();
  const buyer = getPublicKey(generateSecretKey());
  const expired = getPublicKey(generateSecretKey());
  const legacy = createClient({ url: `file:${path}` });
  try {
    for (const name of ["001_initial.sql", "008_storage_plans.sql"]) {
      await legacy.executeMultiple(await Deno.readTextFile(new URL(`../../src/db/migrations/${name}`, import.meta.url)));
    }
    await legacy.execute(`INSERT INTO quota_offers VALUES ('month', 425, 500000000), ('year', 4000, 500000000)`);
    for (
      const [pubkey, id, bytes, through] of [
        [buyer, "settled", 500_000_000, now + 100],
        [buyer, "another", 1_000_000_000, now + 250],
        [expired, "expired", 500_000_000, now - 100],
      ] as const
    ) {
      await legacy.execute({
        sql: `INSERT INTO quota_orders (id, pubkey, interval, price_usd_cents, bytes, duration_seconds, amount_sats,
          payment_hash, invoice, invoice_expires_at, paid_through) VALUES (?, ?, 'month', 425, ?, 2592000, 420, ?, 'invoice', ?, ?)`,
        args: [id, pubkey, bytes, id, now - 150, through],
      });
    }
    legacy.close();

    const upgraded = await initDb({ path });
    try {
      assertEquals(await listTiers(upgraded), [{
        id: "legacy-500000000",
        name: "500 MB",
        monthlyPriceUsdCents: 425,
        yearlyPriceUsdCents: 4000,
        bytes: 500_000_000,
      }]);
      const order = await getOrder(upgraded, buyer, "settled");
      assertEquals(order?.planId, "legacy-500000000");
      assertEquals(order?.paidThrough, now + 100);
      assert(await removeTier(upgraded, "legacy-500000000"));
    } finally {
      upgraded.close();
    }

    const restarted = await initDb({ path });
    try {
      assertEquals(await listTiers(restarted), []);
      assertEquals(await listPaidSubscribers(restarted, 1, 50), {
        total: 1,
        subscribers: [{ pubkey: buyer, bytes: 1_500_000_000, nextExpiry: now + 100 }],
      });
      assertEquals((await getOrder(restarted, buyer, "settled"))?.planName, "500 MB");
    } finally {
      restarted.close();
    }
  } finally {
    if (!legacy.closed) legacy.close();
    await Deno.remove(dir, { recursive: true });
  }
});
