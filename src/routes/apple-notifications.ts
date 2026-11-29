import { NotificationTypeV2 } from "@apple/app-store-server-library";
import { Hono } from "@hono/hono";
import type { Client } from "@libsql/client";
import { z } from "zod";
import type { AppleVerifier } from "../apple/verification.ts";
import { APPLE_TRANSACTION_ID_RE, isTemporaryVerificationFailure, STORAGE_PRODUCT_ID } from "../apple/verification.ts";
import { applyAppleRefund } from "../quota/apple-purchases.ts";
import { byteCapGuard } from "../utils/streams.ts";

export const APPLE_NOTIFICATIONS_PATH = "/api/storage/apple/notifications";
const appleTransactionId = z.string().regex(APPLE_TRANSACTION_ID_RE);
const notificationBody = z.object({ signedPayload: z.string().min(1) });

export function buildAppleNotificationsRouter(db: Client, verifier: AppleVerifier) {
  const app = new Hono();
  app.post("/", async (ctx) => {
    const stream = ctx.req.raw.body;
    if (!stream) return ctx.json({ code: "invalid_notification" }, 400);
    let text: string;
    try {
      text = await new Response(stream.pipeThrough(byteCapGuard(64 * 1024))).text();
    } catch {
      return ctx.json({ code: "body_too_large" }, 413);
    }
    let refund: { transactionId: string; signedAt: number; revoked: boolean };
    try {
      const { signedPayload } = notificationBody.parse(JSON.parse(text));
      const notice = await verifier.verifyAndDecodeNotification(signedPayload);
      const revoked = notice.notificationType === NotificationTypeV2.REFUND;
      if (!revoked && notice.notificationType !== NotificationTypeV2.REFUND_REVERSED) return ctx.body(null, 200);
      const signedAt = z.number().int().positive().parse(notice.signedDate);
      const signedTransaction = z.string().min(1).parse(notice.data?.signedTransactionInfo);
      const transaction = await verifier.verifyAndDecodeTransaction(signedTransaction);
      if (transaction.productId !== STORAGE_PRODUCT_ID) return ctx.body(null, 200);
      refund = { transactionId: appleTransactionId.parse(transaction.transactionId), signedAt, revoked };
    } catch (err) {
      if (isTemporaryVerificationFailure(err)) return ctx.json({ code: "verification_unavailable" }, 503);
      return ctx.json({ code: "invalid_notification" }, 400);
    }
    await applyAppleRefund(db, refund.transactionId, refund.signedAt, refund.revoked);
    return ctx.body(null, 200);
  });
  return app;
}
