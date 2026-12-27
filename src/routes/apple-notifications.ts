import { Hono } from "@hono/hono";
import type { Client } from "@libsql/client";
import { z } from "zod";
import { applyAppleNotification, InvalidAppleNotification } from "../apple/notifications.ts";
import type { AppleConfig, AppleVerifier } from "../apple/verification.ts";
import { isTemporaryVerificationFailure } from "../apple/verification.ts";
import { byteCapGuard } from "../utils/streams.ts";

export const APPLE_NOTIFICATIONS_PATH = "/api/storage/apple/notifications";
const notificationBody = z.object({ signedPayload: z.string().min(1) });

export function buildAppleNotificationsRouter(db: Client, apple: AppleConfig, verifier: AppleVerifier) {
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
    let signedPayload: string;
    try {
      ({ signedPayload } = notificationBody.parse(JSON.parse(text)));
    } catch {
      return ctx.json({ code: "invalid_notification" }, 400);
    }
    try {
      await applyAppleNotification(db, apple, verifier, signedPayload);
    } catch (err) {
      if (!(err instanceof InvalidAppleNotification)) throw err;
      if (isTemporaryVerificationFailure(err.cause)) return ctx.json({ code: "verification_unavailable" }, 503);
      return ctx.json({ code: "invalid_notification" }, 400);
    }
    return ctx.body(null, 200);
  });
  return app;
}
