/** @jsxImportSource @hono/hono/jsx */
// Mounted after the shared admin authentication and same-origin guards.
import { bodyLimit } from "@hono/hono/body-limit";
import { decode } from "nostr-tools/nip19";
import { listPaidSubscribers, listTiers, PLAN_ID_RE, removeTier, saveTier } from "../quota/billing.ts";
import { HASH_RE, MB, serverStorageLimit, storedBytes, withBlobMutation } from "../quota/storage.ts";
import { getBaseUrl } from "../utils/url.ts";
import { StoragePlansPage } from "../admin/storage-plans-page.tsx";
import { Hono } from "@hono/hono";
import type { Client } from "@libsql/client";
import type { IBlobStorage } from "../storage/interface.ts";
import type { Config } from "../config/schema.ts";
import { mimeToExt } from "../utils/mime.ts";
import { getBlob } from "../db/blobs.ts";
import { approveModeration, countModeration, getModeration, listModeration, type ModerationStatus, retryModeration } from "../db/moderation.ts";
import { ModerationPage } from "../admin/moderation-page.tsx";

export function buildAdminRouter(
  db: Client,
  storage: IBlobStorage,
  config: Config,
  forceDelete: (hash: string) => Promise<void>,
): Hono {
  const app = new Hono();

  app.use("/storage/*", bodyLimit({ maxSize: 4096 }));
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

  app.get("/scanner", async (c) => {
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
    await forceDelete(record.blob);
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
