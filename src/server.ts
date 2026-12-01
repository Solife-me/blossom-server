/**
 * Assembles the Hono application and wires all routes and middleware.
 * Called once at startup with a fully-loaded config.
 */

import { Hono } from "@hono/hono";
import type { MiddlewareHandler } from "@hono/hono";
import { serveStatic } from "@hono/hono/deno";
import type { Client } from "@libsql/client";
import type { IBlobStorage } from "./storage/interface.ts";
import type { Config } from "./config/schema.ts";

import { corsMiddleware } from "./middleware/cors.ts";
import { authMiddleware } from "./middleware/auth.ts";
import type { BlossomVariables } from "./middleware/auth.ts";
import { onError } from "./middleware/errors.ts";
import { requestLogger } from "./middleware/logger.ts";
import { envelopeAdmissionMiddleware } from "./middleware/envelope.ts";

import type { AppleVerifier } from "./apple/verification.ts";
import { createAppleVerifier } from "./apple/verification.ts";
import { bindAppleEnvironment } from "./quota/apple-purchases.ts";
import { APPLE_NOTIFICATIONS_PATH, buildAppleNotificationsRouter } from "./routes/apple-notifications.ts";
import { buildStoragePlansRouter } from "./routes/storage-plans.ts";
import { buildBlossomRouter } from "./routes/blossom-router.ts";
import { buildLandingRouter, PUBLIC_DIR, warnIfStylesheetMissing } from "./routes/landing.tsx";
import { isStaticCandidate } from "./utils/url.ts";

export interface BuildAppOptions {
  staticMiddleware?: MiddlewareHandler;
  appleVerifier?: AppleVerifier;
}

export async function buildApp(
  db: Client,
  storage: IBlobStorage,
  config: Config,
  options: BuildAppOptions = {},
): Promise<Hono<{ Variables: BlossomVariables }>> {
  const app = new Hono<{ Variables: BlossomVariables }>();

  // Global fallback error handler — preserves pre-built responses on
  // HTTPException (e.g. basicAuth's WWW-Authenticate header). Blossom-specific
  // X-Reason formatting is handled by the Blossom sub-app's own onError.
  app.onError(onError);

  // Request/response logging
  app.use("*", requestLogger);

  // BUD-01: CORS headers on all responses + OPTIONS preflight
  app.use("*", corsMiddleware);

  // BUD-02/05: reject encoded upload envelopes before auth or body processing
  app.use("*", envelopeAdmissionMiddleware());

  // BUD-11: parse auth header — populate ctx.var.auth (never blocks)
  const blossomAuth = authMiddleware(config.publicDomain);
  app.use("*", (ctx, next) => {
    const path = ctx.req.path;
    if (config.storagePlans.enabled && (path === "/api/storage/v1" || path.startsWith("/api/storage/v1/"))) return next();
    return blossomAuth(ctx, next);
  });

  // Serve any file from the public directory at its root-relative URL.
  // Requests that do not map to a file fall through to the app routes below.
  const staticMiddleware = options.staticMiddleware ?? serveStatic({ root: PUBLIC_DIR });
  app.use("*", (ctx, next) => {
    if (!isStaticCandidate(new URL(ctx.req.url).pathname)) return next();
    return staticMiddleware(ctx, next);
  });

  if (config.landing.enabled || config.dashboard.enabled) {
    await warnIfStylesheetMissing();
  }

  // Landing page: GET / and GET /client.js (disabled by default)
  // Mounted first so GET / is claimed before the Blossom blob catch-all.
  // buildLandingRouter is async — it loads the prebuilt client JS at startup.
  if (config.landing.enabled) {
    app.route("/", await buildLandingRouter(db, config));
  }

  // Admin dashboard — server-rendered Hono JSX, HTTP Basic Auth protected.
  // Dynamically imported so nostr-profile.ts (EventStore, RelayPool, loader)
  // is only initialised when the dashboard is actually enabled.
  if (config.dashboard.enabled) {
    const { buildAdminRouter } = await import("./routes/admin-router.tsx");
    app.route("/admin", buildAdminRouter(db, storage, config));
  }

  const apple = config.storagePlans.apple;
  await bindAppleEnvironment(db, apple);
  const appleVerifier = apple ? (options.appleVerifier ?? await createAppleVerifier(apple)) : undefined;
  if (apple && appleVerifier) app.route(APPLE_NOTIFICATIONS_PATH, buildAppleNotificationsRouter(db, apple, appleVerifier));
  if (config.storagePlans.enabled) app.route("/api/storage/v1", buildStoragePlansRouter(db, config, appleVerifier));

  // Blossom protocol routes (BUDs 01/02/04/05/06/09) — collected in a single
  // sub-app with its own BUD-01-compliant onError (text/plain + X-Reason).
  app.route("/", buildBlossomRouter(db, storage, config));

  return app;
}
