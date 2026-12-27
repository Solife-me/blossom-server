import { InAppOwnershipType, TransactionReason, Type } from "@apple/app-store-server-library";
import { Hono } from "@hono/hono";
import { decodeBase64 } from "@std/encoding/base64";
import { decodeBase64Url } from "@std/encoding/base64url";
import { encodeBase64Url } from "@std/encoding/base64url";
import { encodeHex } from "@std/encoding/hex";
import type { Client } from "@libsql/client";
import type { NostrEvent } from "nostr-tools";
import { validateEvent, verifyEvent } from "nostr-tools/pure";
import { z } from "zod";
import type { AppleVerifier } from "../apple/verification.ts";
import { appleAccountToken, appleEnvironment, appleTimestamp, appleTransactionId, STORAGE_PRODUCT_ID, TASKIFY_BUNDLE_ID } from "../apple/catalog.ts";
import { isTemporaryVerificationFailure } from "../apple/verification.ts";
import { activateApplePurchase, appleOffers, prepareAppleCheckout } from "../quota/apple-purchases.ts";
import {
  parseSubscriptionPeriod,
  prepareSubscriptionCheckout,
  recordSubscriptionPeriod,
  subscriptionOffers,
  subscriptionStatus,
} from "../quota/apple-subscriptions.ts";
import type { Config } from "../config/schema.ts";
import type { BlossomVariables } from "../middleware/auth.ts";
import { byteCapGuard } from "../utils/streams.ts";
import { getBaseUrl, getBlobUrl } from "../utils/url.ts";
import {
  BillingUnavailableError,
  CheckoutUpgradeRequiredError,
  createOrder,
  getOrder,
  InvalidCheckoutError,
  listOffers,
  listOrders,
  OFFER_INTERVALS,
  OrderConflictError,
  PLAN_ID_RE,
  refreshOrder,
} from "../quota/billing.ts";
import { HASH_RE, listStorageBlobs, nowSeconds, renewProtection, serverStorageLimit, StoragePolicyError, storageUsage } from "../quota/storage.ts";

const AUTH_MAX_AGE = 60;
const MAX_BODY_BYTES = 4096;
const MAX_APPLE_TRANSACTION_BYTES = 24 * 1024;
const appleCheckoutBody = z.object({ productId: z.string() });
const appleActivationBody = z.object({ signedTransaction: z.string().min(1) });
const applePurchase = z.object({
  bundleId: z.literal(TASKIFY_BUNDLE_ID),
  environment: appleEnvironment,
  productId: z.literal(STORAGE_PRODUCT_ID),
  type: z.literal(Type.NON_RENEWING_SUBSCRIPTION),
  inAppOwnershipType: z.literal(InAppOwnershipType.PURCHASED),
  transactionReason: z.literal(TransactionReason.PURCHASE).optional(),
  quantity: z.literal(1).optional(),
  transactionId: appleTransactionId,
  appAccountToken: appleAccountToken,
  purchaseDate: appleTimestamp,
  revocationDate: appleTimestamp.optional(),
});
const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

async function authorize(request: Request, url: string, body?: ArrayBuffer): Promise<string | undefined> {
  const match = request.headers.get("Authorization")?.match(/^Nostr ([A-Za-z0-9+/_=-]+)$/i);
  if (!match || match[1].length > 8192) return;
  try {
    const decode = /[-_]/.test(match[1]) ? decodeBase64Url : decodeBase64;
    const event: unknown = JSON.parse(textDecoder.decode(decode(match[1])));
    const now = nowSeconds();
    if (
      !validateEvent(event) || event.kind !== 27235 || !Number.isInteger(event.created_at) ||
      event.created_at < now - AUTH_MAX_AGE || event.created_at > now + 10
    ) return;
    const tag = (name: string) => event.tags.filter((tag) => tag[0] === name);
    const exactTag = (name: string, value: string) => {
      const matches = tag(name);
      return matches.length === 1 && matches[0][1] === value;
    };
    if (!exactTag("u", url) || !exactTag("method", request.method)) return;
    if (body && !exactTag("payload", encodeHex(new Uint8Array(await crypto.subtle.digest("SHA-256", body))))) return;
    const signed = event as Partial<NostrEvent>;
    if (typeof signed.id === "string" && typeof signed.sig === "string" && verifyEvent(event as NostrEvent)) return event.pubkey;
  } catch {
    return;
  }
}

const orderSchema = z.object({
  requestId: z.uuid(),
  planId: z.string().regex(PLAN_ID_RE).optional(),
  interval: z.enum(OFFER_INTERVALS),
  priceUsdCents: z.number().int().positive(),
  bytes: z.number().int().positive(),
  quantity: z.number().int().positive().optional(),
});
const cursorSchema = z.tuple([z.number().int().nonnegative(), z.string().regex(HASH_RE)]);

type StorageVariables = BlossomVariables & { account: string; bodyBytes?: ArrayBuffer };

export function buildStoragePlansRouter(db: Client, config: Config, appleVerifier?: AppleVerifier, currentRules?: () => Config["storage"]["rules"]) {
  const apple = config.storagePlans.apple;
  const app = new Hono<{ Variables: StorageVariables }>();

  app.onError((err, ctx) => {
    if (err instanceof StoragePolicyError) return ctx.json({ code: err.code, message: err.message }, err.code === "server_capacity" ? 503 : 429);
    if (err instanceof BillingUnavailableError) return ctx.json({ code: "billing_unavailable", message: err.message }, 503);
    if (err instanceof OrderConflictError) return ctx.json({ code: "checkout_conflict", message: err.message, openOrderId: err.openOrderId }, 409);
    if (err instanceof CheckoutUpgradeRequiredError) return ctx.json({ code: "checkout_upgrade_required", message: err.message }, 409);
    if (err instanceof InvalidCheckoutError) return ctx.json({ code: "invalid_checkout", message: err.message }, 400);
    console.error("Storage API error:", err);
    return ctx.json({ code: "internal_error" }, 500);
  });

  app.use("*", async (ctx, next) => {
    ctx.header("Cache-Control", "private, no-store");
    const raw = ctx.req.raw;
    const rawUrl = new URL(raw.url);
    const origin = config.storagePlans.signedRequestOrigin ?? getBaseUrl(raw, config.publicDomain);
    const url = origin + rawUrl.pathname + rawUrl.search;
    let body: ArrayBuffer | undefined;
    if (raw.body) {
      try {
        const limit = ctx.req.method === "POST" && rawUrl.pathname.endsWith("/apple/transactions") ? MAX_APPLE_TRANSACTION_BYTES : MAX_BODY_BYTES;
        body = await new Response(raw.body.pipeThrough(byteCapGuard(limit))).arrayBuffer();
      } catch {
        return ctx.json({ code: "body_too_large" }, 413);
      }
    }
    const account = await authorize(raw, url, body);
    if (!account) return ctx.json({ code: "authorization_required" }, 401);
    ctx.set("account", account);
    ctx.set("bodyBytes", body);
    await next();
  });

  app.get("/", async (ctx) => {
    const usage = await storageUsage(db, config, ctx.var.account);
    return ctx.json({
      ...usage,
      checkoutVersion: 2,
      ...(apple && appleVerifier ? { appleOffers: [...await appleOffers(db, apple), ...await subscriptionOffers(db, apple)] } : {}),
      offers: config.storagePlans.lnbits ? await listOffers(db) : [],
      standardRules: config.storage.rules.map(({ type, expiration }) => ({ type, expiration })),
    });
  });

  app.post("/apple/checkout", async (ctx) => {
    if (!apple || !appleVerifier || !apple.salesEnabled) return ctx.json({ code: "checkout_unavailable" }, 503);
    let productId: string;
    try {
      ({ productId } = appleCheckoutBody.parse(JSON.parse(textDecoder.decode(ctx.var.bodyBytes))));
    } catch {
      return ctx.json({ code: "checkout_unavailable" }, 400);
    }
    const prepare = productId === STORAGE_PRODUCT_ID ? prepareAppleCheckout : prepareSubscriptionCheckout;
    const checkout = await prepare(db, apple, ctx.var.account, productId, serverStorageLimit(config));
    return checkout ? ctx.json(checkout) : ctx.json({ code: "checkout_unavailable" }, 503);
  });

  app.post("/apple/transactions", async (ctx) => {
    if (!apple || !appleVerifier) return ctx.json({ code: "checkout_unavailable" }, 503);
    let activate;
    try {
      const { signedTransaction } = appleActivationBody.parse(JSON.parse(textDecoder.decode(ctx.var.bodyBytes)));
      const verified = await appleVerifier.verifyAndDecodeTransaction(signedTransaction);
      if (verified.environment !== apple.environment) return ctx.json({ code: "invalid_transaction" }, 400);
      if (verified.productId === STORAGE_PRODUCT_ID) {
        const purchase = applePurchase.parse(verified);
        activate = () => activateApplePurchase(db, ctx.var.account, purchase);
      } else {
        const period = parseSubscriptionPeriod(verified, apple);
        const status = subscriptionStatus(period);
        activate = () => recordSubscriptionPeriod(db, period, status, { source: "client", account: ctx.var.account });
      }
    } catch (err) {
      if (isTemporaryVerificationFailure(err)) return ctx.json({ code: "verification_unavailable" }, 503);
      return ctx.json({ code: "invalid_transaction" }, 400);
    }
    const activation = await activate();
    if (!activation) return ctx.json({ code: "invalid_transaction" }, 400);
    if ("code" in activation) return ctx.json({ code: activation.code }, activation.code === "invalid_transaction" ? 400 : 409);
    return ctx.json(activation);
  });

  app.get("/blobs", async (ctx) => {
    const limit = Number(ctx.req.query("limit") ?? 50);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return ctx.json({ code: "invalid_limit" }, 400);
    const cursorValue = ctx.req.query("cursor");
    let cursor: { uploaded: number; hash: string } | undefined;
    if (cursorValue !== undefined) {
      try {
        if (cursorValue.length > 128) throw new Error("Invalid cursor");
        const [uploaded, hash] = cursorSchema.parse(JSON.parse(textDecoder.decode(decodeBase64Url(cursorValue))));
        cursor = { uploaded, hash };
      } catch {
        return ctx.json({ code: "invalid_cursor" }, 400);
      }
    }

    const rows = await listStorageBlobs(db, config, ctx.var.account, limit + 1, cursor, currentRules?.());
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const baseUrl = getBaseUrl(ctx.req.raw, config.publicDomain);
    return ctx.json({
      blobs: page.map(({ type, ...blob }) => ({
        ...blob,
        type: type ?? "application/octet-stream",
        url: getBlobUrl(blob.sha256, type, baseUrl),
      })),
      nextCursor: rows.length > limit && last ? encodeBase64Url(textEncoder.encode(JSON.stringify([last.uploaded, last.sha256]))) : null,
    });
  });

  app.put("/blobs/:sha256/protection", async (ctx) => {
    const hash = ctx.req.param("sha256");
    if (!HASH_RE.test(hash)) return ctx.json({ code: "invalid_hash" }, 400);
    const result = await renewProtection(db, config, ctx.var.account, hash);
    if (!result) return ctx.json({ code: "blob_not_found" }, 404);
    return ctx.json(result);
  });

  app.get("/orders", async (ctx) => ctx.json({ orders: await listOrders(db, ctx.var.account) }));

  app.post("/orders", async (ctx) => {
    if (!config.storagePlans.lnbits) throw new BillingUnavailableError();
    let json: unknown;
    try {
      json = JSON.parse(textDecoder.decode(ctx.var.bodyBytes));
    } catch {
      return ctx.json({ code: "invalid_checkout" }, 400);
    }
    const input = orderSchema.safeParse(json);
    if (!input.success) return ctx.json({ code: "invalid_checkout" }, 400);
    const { requestId, ...offer } = input.data;
    return ctx.json(await createOrder(db, config.storagePlans.lnbits, ctx.var.account, requestId, offer, serverStorageLimit(config)));
  });

  app.get("/orders/:id", async (ctx) => {
    const id = ctx.req.param("id");
    if (!z.uuid().safeParse(id).success) return ctx.json({ code: "order_not_found" }, 404);
    const order = await getOrder(db, ctx.var.account, id);
    if (!order) return ctx.json({ code: "order_not_found" }, 404);
    if (!order.paidThrough && config.storagePlans.lnbits) {
      return ctx.json(await refreshOrder(db, config.storagePlans.lnbits, order));
    }
    return ctx.json(order);
  });

  return app;
}
