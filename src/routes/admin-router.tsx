/**
 * Admin dashboard router — runs on the main thread with direct database access.
 *
 * Owns all /admin/* SSR pages and JSON action endpoints.
 * HTTP Basic Auth gates the entire /admin/* namespace.
 *
 * Mounted at /admin in the parent app. Internal paths are relative to that prefix:
 *   GET  /admin                              → redirect to /admin/blobs
 *   GET  /admin/blobs                        → BlobsPage SSR
 *   GET  /admin/blobs/:sha256                → BlobDetailPage SSR
 *   GET  /admin/users                        → UsersPage SSR
 *   GET  /admin/users/:pubkey                → UserDetailPage SSR
 *   GET  /admin/rules                        → RulesPage SSR
 *   GET  /admin/reports                      → ReportsPage SSR
 *   GET  /admin/reports/:id                  → ReportDetailPage SSR
 *   GET  /admin/moderation                   → ModerationPage SSR
 *   DELETE /admin/api/blobs/:sha256          → force-delete blob
 *   DELETE /admin/api/users/:pubkey          → delete all blobs owned by pubkey
 *   POST   /admin/api/reports/:id/dismiss    → dismiss report
 *   POST   /admin/api/reports/:id/delete-blob → delete blob + all reports for it
 *   GET    /admin/api/moderation/:id/media   → review media behind Basic Auth
 *   POST   /admin/api/moderation/:id/approve → approve and unquarantine
 *   POST   /admin/api/moderation/:id/retry   → requeue scan
 *   POST   /admin/api/moderation/:id/delete-blob → delete media
 */

import { bodyLimit } from "@hono/hono/body-limit";
import { decode } from "nostr-tools/nip19";
import { listPaidSubscribers, listTiers, PLAN_ID_RE, removeTier, saveTier } from "../quota/billing.ts";
import { HASH_RE, MB, serverStorageLimit, storedBytes, withBlobMutation } from "../quota/storage.ts";
import { getBaseUrl } from "../utils/url.ts";
import { StoragePlansPage } from "../admin/storage-plans-page.tsx";
import { Hono } from "@hono/hono";
import { basicAuth } from "@hono/hono/basic-auth";
import type { Client } from "@libsql/client";
import type { IBlobStorage } from "../storage/interface.ts";
import type { Config } from "../config/schema.ts";
import { mimeToExt } from "../utils/mime.ts";
import { deleteBlob, getBlob, listBlobsByPubkeyAdmin } from "../db/blobs.ts";
import { deleteReport, deleteReportsByBlob, getReport } from "../db/reports.ts";
import { approveModeration, countModeration, getModeration, listModeration, type ModerationStatus, retryModeration } from "../db/moderation.ts";
import { DirectDbHandle } from "../db/direct.ts";
import { BlobsPage } from "../admin/blobs-page.tsx";
import { BlobDetailPage } from "../admin/blob-detail-page.tsx";
import { UsersPage } from "../admin/users-page.tsx";
import { UserDetailPage } from "../admin/user-detail-page.tsx";
import { RulesPage } from "../admin/rules-page.tsx";
import { ReportsPage } from "../admin/reports-page.tsx";
import { ReportDetailPage } from "../admin/report-detail-page.tsx";
import { ModerationPage } from "../admin/moderation-page.tsx";
import { lookupRelays$ } from "../admin/nostr-profile.ts";

export function buildAdminRouter(
  db: Client,
  storage: IBlobStorage,
  config: Config,
): Hono {
  // Push the configured relay list into the subject — the event loader will
  // immediately start using these relays. Can be updated later by calling
  // lookupRelays$.next(newRelays) from anywhere that imports this module.
  lookupRelays$.next(config.dashboard.lookupRelays);

  const dbHandle = new DirectDbHandle(db);
  const app = new Hono();

  // HTTP Basic Auth gate — covers all routes on this sub-app.
  // The "*" pattern matches everything because this router is mounted at /admin.
  app.use(
    "*",
    basicAuth({
      username: config.dashboard.username,
      password: config.dashboard.password,
    }),
  );

  app.use("/storage/*", bodyLimit({ maxSize: 4096 }));
  app.use("/api/*", async (c, next) => {
    if (c.req.method === "DELETE" || c.req.path.endsWith("/delete-blob")) {
      await withBlobMutation(db, next);
    } else {
      await next();
    }
  });

  app.get("/storage", async (c) => {
    const pageSize = 50;
    const requestedPage = Number(c.req.query("page"));
    const page = Number.isSafeInteger(requestedPage * pageSize) && requestedPage >= 1 && Number.isInteger(requestedPage) ? requestedPage : 1;
    const [tiers, grants, physicalUsed, paid] = await Promise.all([
      listTiers(db),
      db.execute("SELECT pubkey, bytes FROM quota_grants ORDER BY pubkey"),
      storedBytes(db),
      listPaidSubscribers(db, page, pageSize),
    ]);
    const error = c.req.query("error");
    c.header("Cache-Control", "no-store");
    return c.html(
      <StoragePlansPage
        enabled={config.storagePlans.enabled}
        billingEnabled={!!config.storagePlans.lnbits}
        physicalUsed={physicalUsed}
        physicalLimit={serverStorageLimit(config)}
        tiers={tiers}
        subscribers={paid.subscribers}
        subscriberCount={paid.total}
        subscriberPage={page}
        subscriberPageSize={pageSize}
        grants={grants.rows.map((row) => ({ pubkey: String(row.pubkey), bytes: Number(row.bytes) }))}
        saved={c.req.query("saved") === "1"}
        error={error === "plan"
          ? "Enter a plan name, a storage amount within the server cap, and at least one valid price."
          : error === "grant"
          ? "Enter a valid Nostr public key and a storage amount within the server cap."
          : undefined}
      />,
    );
  });

  app.post("/storage/plans/:id", async (c) => {
    if (!config.storagePlans.enabled) return c.text("Storage plans are disabled", 404);
    if (c.req.header("Origin") !== getBaseUrl(c.req.raw, "")) return c.text("Invalid request origin", 403);
    const id = c.req.param("id");
    const create = id === "new";
    if (!create && !PLAN_ID_RE.test(id)) return c.text("Unknown plan", 404);
    const form = await c.req.parseBody();
    if (form.remove === "1") {
      if (create || !(await removeTier(db, id))) return c.text("Unknown plan", 404);
    } else {
      const name = typeof form.name === "string" ? form.name.trim() : "";
      const bytes = megabytesToBytes(form.megabytes, config);
      const monthlyPriceUsdCents = readPrice(form.monthlyUsd);
      const yearlyPriceUsdCents = readPrice(form.yearlyUsd);
      if (
        !name || name.length > 60 || !bytes || monthlyPriceUsdCents === undefined || yearlyPriceUsdCents === undefined ||
        (monthlyPriceUsdCents === null && yearlyPriceUsdCents === null)
      ) {
        return c.redirect("/admin/storage?error=plan", 303);
      }
      const saved = await saveTier(db, { id: create ? crypto.randomUUID() : id, name, bytes, monthlyPriceUsdCents, yearlyPriceUsdCents }, create);
      if (!saved) return c.text("Unknown plan", 404);
    }
    return c.redirect("/admin/storage?saved=1", 303);
  });

  app.post("/storage/grants", async (c) => {
    if (!config.storagePlans.enabled) {
      return c.text("Storage plans are disabled", 404);
    }
    if (c.req.header("Origin") !== getBaseUrl(c.req.raw, "")) {
      return c.text("Invalid request origin", 403);
    }
    const form = await c.req.parseBody();
    const pubkey = typeof form.pubkey === "string" ? parseGrantPubkey(form.pubkey) : null;
    if (!pubkey) return c.redirect("/admin/storage?error=grant", 303);
    const bytes = form.remove === "1" ? null : megabytesToBytes(form.megabytes, config);
    if (bytes === undefined) return c.redirect("/admin/storage?error=grant", 303);
    await withBlobMutation(db, async () => {
      if (bytes === null) {
        await db.execute({
          sql: "DELETE FROM quota_grants WHERE pubkey = ?",
          args: [pubkey],
        });
        return;
      }
      await db.execute({
        sql: "INSERT INTO quota_grants (pubkey, bytes) VALUES (?, ?) ON CONFLICT (pubkey) DO UPDATE SET bytes = excluded.bytes",
        args: [pubkey, bytes],
      });
    });
    return c.redirect("/admin/storage?saved=1", 303);
  });

  // ── SSR pages ───────────────────────────────────────────────────────────────

  app.get("/", (c) => c.redirect("/admin/blobs", 301));

  app.get("/blobs", (c) => {
    const page = Math.max(1, parseInt(c.req.query("page") ?? "1", 10));
    const q = c.req.query("q") ?? "";
    const host = c.req.header("host") ?? "localhost";
    return c.html(
      <BlobsPage db={dbHandle} config={config} host={host} page={page} q={q} />,
    );
  });

  app.get("/blobs/:sha256", (c) => {
    const sha256 = c.req.param("sha256");
    const host = c.req.header("host") ?? "localhost";
    return c.html(
      <BlobDetailPage
        db={dbHandle}
        config={config}
        host={host}
        sha256={sha256}
      />,
    );
  });

  app.get("/users", (c) => {
    const page = Math.max(1, parseInt(c.req.query("page") ?? "1", 10));
    const q = c.req.query("q") ?? "";
    return c.html(<UsersPage db={dbHandle} page={page} q={q} />);
  });

  app.get("/users/:pubkey", (c) => {
    const pubkey = c.req.param("pubkey");
    const page = Math.max(1, parseInt(c.req.query("page") ?? "1", 10));
    return c.html(<UserDetailPage db={dbHandle} pubkey={pubkey} page={page} />);
  });

  app.get("/rules", (c) => {
    return c.html(<RulesPage config={config} />);
  });

  app.get("/reports", (c) => {
    const page = Math.max(1, parseInt(c.req.query("page") ?? "1", 10));
    const typeFilter = c.req.query("type") ?? "";
    return c.html(
      <ReportsPage db={dbHandle} page={page} typeFilter={typeFilter} />,
    );
  });

  app.get("/reports/:id", (c) => {
    const id = parseInt(c.req.param("id"), 10);
    if (isNaN(id)) return c.json({ error: "Invalid report id" }, 400);
    return c.html(<ReportDetailPage db={dbHandle} reportId={id} />);
  });

  app.get("/moderation", async (c) => {
    const page = Math.max(1, parseInt(c.req.query("page") ?? "1", 10));
    const rawStatus = c.req.query("status") ?? "";
    const allowed = new Set<ModerationStatus>([
      "pending",
      "flagged",
      "approved",
      "error",
    ]);
    const statusFilter = allowed.has(rawStatus as ModerationStatus) ? rawStatus as ModerationStatus : "";
    const pageSize = 50;
    const offset = (page - 1) * pageSize;
    const [records, total, pending, flagged, approved, errors] = await Promise
      .all([
        listModeration(db, {
          status: statusFilter || undefined,
          limit: pageSize,
          offset,
        }),
        countModeration(db, statusFilter || undefined),
        countModeration(db, "pending"),
        countModeration(db, "flagged"),
        countModeration(db, "approved"),
        countModeration(db, "error"),
      ]);
    return c.html(
      <ModerationPage
        records={records}
        total={total}
        page={page}
        statusFilter={statusFilter}
        counts={{ pending, flagged, approved, error: errors }}
        enabled={config.moderation.enabled}
        threshold={config.moderation.threshold}
      />,
    );
  });

  // ── JSON action endpoints ───────────────────────────────────────────────────

  app.delete("/api/blobs/:sha256", async (c) => {
    const sha256 = c.req.param("sha256");
    const blob = await getBlob(db, sha256);
    const ext = blob ? mimeToExt(blob.type) : "";

    await deleteBlob(db, sha256);

    await storage
      .remove(sha256, ext)
      .catch((err) =>
        console.warn(
          `[admin] Failed to remove blob ${sha256} from storage:`,
          err,
        )
      );

    return c.json({ success: true }, 200);
  });

  // DELETE /api/users/:pubkey — delete all blobs owned by a pubkey
  app.delete("/api/users/:pubkey", async (c) => {
    const pubkey = c.req.param("pubkey");

    // Fetch all blobs for this pubkey (large limit — admin operation)
    const blobs = await listBlobsByPubkeyAdmin(db, pubkey, { limit: 10_000 });

    let deleted = 0;
    for (const blob of blobs) {
      const ext = mimeToExt(blob.type);
      await deleteBlob(db, blob.sha256);
      await storage
        .remove(blob.sha256, ext)
        .catch((err) =>
          console.warn(
            `[admin] Failed to remove blob ${blob.sha256} from storage:`,
            err,
          )
        );
      deleted++;
    }

    return c.json({ success: true, deleted }, 200);
  });

  // POST /api/reports/:id/dismiss — dismiss report only (keep blob)
  app.post("/api/reports/:id/dismiss", async (c) => {
    const id = parseInt(c.req.param("id"), 10);
    if (isNaN(id)) return c.json({ error: "Invalid report id" }, 400);

    const deleted = await deleteReport(db, id);
    if (!deleted) return c.json({ error: "Report not found" }, 404);

    return c.json({ success: true }, 200);
  });

  // POST /api/reports/:id/delete-blob — delete blob + dismiss all its reports
  app.post("/api/reports/:id/delete-blob", async (c) => {
    const id = parseInt(c.req.param("id"), 10);
    if (isNaN(id)) return c.json({ error: "Invalid report id" }, 400);

    const report = await getReport(db, id);
    if (!report) return c.json({ error: "Report not found" }, 404);

    const blobHash = report.blob;
    const blob = await getBlob(db, blobHash);
    const ext = blob ? mimeToExt(blob.type) : "";

    await deleteBlob(db, blobHash);

    await storage
      .remove(blobHash, ext)
      .catch((err) =>
        console.warn(
          `[admin] Failed to remove blob ${blobHash} from storage:`,
          err,
        )
      );

    await deleteReportsByBlob(db, blobHash);

    return c.json({ success: true }, 200);
  });

  app.get("/api/moderation/:id/media", async (c) => {
    const id = parseInt(c.req.param("id"), 10);
    if (isNaN(id)) return c.json({ error: "Invalid moderation id" }, 400);
    const record = await getModeration(db, id);
    if (!record) return c.json({ error: "Moderation record not found" }, 404);
    const blob = await getBlob(db, record.blob);
    if (!blob) return c.json({ error: "Blob not found" }, 404);
    const stream = await storage.read(blob.sha256, mimeToExt(blob.type));
    if (!stream) return c.json({ error: "Blob missing from storage" }, 404);
    return new Response(stream, {
      headers: {
        "Content-Type": blob.type ?? "application/octet-stream",
        "Content-Length": String(blob.size),
        "Content-Disposition": "inline",
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow, noarchive",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });

  app.post("/api/moderation/:id/approve", async (c) => {
    const id = parseInt(c.req.param("id"), 10);
    if (isNaN(id)) return c.json({ error: "Invalid moderation id" }, 400);
    const updated = await approveModeration(db, id);
    if (!updated) return c.json({ error: "Moderation record not found" }, 404);
    return c.json({ success: true }, 200);
  });

  app.post("/api/moderation/:id/retry", async (c) => {
    const id = parseInt(c.req.param("id"), 10);
    if (isNaN(id)) return c.json({ error: "Invalid moderation id" }, 400);
    const updated = await retryModeration(db, id);
    if (!updated) return c.json({ error: "Moderation record not found" }, 404);
    return c.json({ success: true }, 200);
  });

  app.post("/api/moderation/:id/delete-blob", async (c) => {
    const id = parseInt(c.req.param("id"), 10);
    if (isNaN(id)) return c.json({ error: "Invalid moderation id" }, 400);
    const record = await getModeration(db, id);
    if (!record) return c.json({ error: "Moderation record not found" }, 404);
    const blob = await getBlob(db, record.blob);
    await deleteBlob(db, record.blob);
    await storage.remove(record.blob, blob ? mimeToExt(blob.type) : "").catch(
      (err) => {
        console.warn(
          `[admin] Failed to remove moderated blob ${record.blob}:`,
          err,
        );
      },
    );
    return c.json({ success: true }, 200);
  });

  return app;
}

function readPrice(value: unknown): number | null | undefined {
  if (value === undefined || value === "") return null;
  if (typeof value !== "string" || !/^\d{1,6}(?:\.\d{1,2})?$/.test(value)) return;
  const cents = Math.round(Number(value) * 100);
  if (cents > 0) return cents;
}

function megabytesToBytes(value: unknown, config: Config): number | undefined {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return;
  const bytes = Number(value) * MB;
  if (
    bytes > 0 && Number.isSafeInteger(bytes) &&
    bytes <= (serverStorageLimit(config) ?? Number.MAX_SAFE_INTEGER)
  ) return bytes;
}

function parseGrantPubkey(input: string): string | null {
  const key = input.trim().toLowerCase();
  if (HASH_RE.test(key)) return key;
  try {
    const result = decode(key);
    return result.type === "npub" && HASH_RE.test(result.data) ? result.data : null;
  } catch {
    return null;
  }
}
