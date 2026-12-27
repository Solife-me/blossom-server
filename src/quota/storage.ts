import type { Client } from "@libsql/client";
import type { Config } from "../config/schema.ts";
import { type BlobRecord, getBlob, insertBlob, isOwner } from "../db/blobs.ts";
import { mimeMatchesRule, parseDuration } from "../prune/rules.ts";
import type { IBlobStorage } from "../storage/interface.ts";
import { mimeToExt } from "../utils/mime.ts";

export const HASH_RE = /^[0-9a-f]{64}$/;
export const MB = 1_000_000;
export const GB = 1_000 * MB;
export const DEFAULT_SERVER_LIMIT = 500 * GB;
const DAY = 86_400;
export const YEAR = 365 * DAY;
const RENEWAL_WINDOW = 90 * DAY;

export type RetentionMode = "standard" | "protected" | "prefer-protected";

export class StoragePolicyError extends Error {
  constructor(public readonly code: "quota_exceeded" | "protected_quota_exceeded" | "server_capacity" | "upload_retry") {
    super(
      {
        quota_exceeded: "Your total storage limit would be exceeded",
        protected_quota_exceeded: "This file does not fit in your protected storage",
        server_capacity: "The server has reached its storage capacity",
        upload_retry: "The blob changed during upload. Please retry",
      }[code],
    );
  }
}

const mutations = new WeakMap<Client, Promise<void>>();

export async function withBlobMutation<T>(db: Client, callback: () => Promise<T>): Promise<T> {
  const previous = mutations.get(db);
  const { promise, resolve } = Promise.withResolvers<void>();
  mutations.set(db, promise);
  try {
    await previous;
    return await callback();
  } finally {
    resolve();
    if (mutations.get(db) === promise) mutations.delete(db);
  }
}

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export function serverStorageLimit(config: Config): number | undefined {
  return config.storagePlans.serverLimitBytes ?? (config.storagePlans.enabled ? DEFAULT_SERVER_LIMIT : undefined);
}

interface Allowance {
  totalUsed: number;
  protectedUsed: number;
  permanentExtra: number;
  paid: { bytes: number; paidThrough: number }[];
  appleSubscription?: { productId: string; state: string; expiresAt: number; willAutoRenew: boolean | null };
  paidPlans: { planId: string; planName: string; bytes: number; paidThrough: number; legacyOrderId: string | null }[];
}

// Count fixed protection promises first, then cover previously protected files in upload order.
// Each paid date covers only the capacity still available through that date.
function paidProtection(scope: string): string {
  return `WITH params(now, free_bytes) AS (VALUES (?, ?)),
    paid_limits AS (
      SELECT p.pubkey, p.paid_through,
        params.free_bytes + COALESCE(g.bytes, 0)
          + SUM(p.bytes) OVER (PARTITION BY p.pubkey ORDER BY p.paid_through DESC) AS limit_bytes
      FROM quota_paid_capacity p LEFT JOIN quota_grants g ON g.pubkey = p.pubkey, params
      WHERE p.paid_through > params.now AND ${scope}
    ),
    protection_usage AS (
      SELECT o.pubkey, o.blob,
        SUM(b.size) OVER (PARTITION BY o.pubkey
          ORDER BY (o.protected_until > params.now) DESC, b.uploaded, o.blob) AS used_bytes
      FROM owners o JOIN blobs b ON b.sha256 = o.blob, params
      WHERE o.protected_until IS NOT NULL AND o.pubkey IN (SELECT pubkey FROM paid_limits)
    ),
    paid_protection AS (
      SELECT u.pubkey, u.blob, MAX(p.paid_through) AS paid_until
      FROM protection_usage u JOIN paid_limits p ON p.pubkey = u.pubkey AND p.limit_bytes >= u.used_bytes
      GROUP BY u.pubkey, u.blob
    )`;
}

const ACCOUNT_PROTECTION = paidProtection("p.pubkey = ?");
const EFFECTIVE_PROTECTION = "MAX(COALESCE(o.protected_until, 0), COALESCE(p.paid_until, 0))";

async function allowance(db: Client, pubkey: string, now: number, freeBytes: number, includePlanHistory = false): Promise<Allowance> {
  const [usage, grants, orders, subscriptions] = await db.batch([
    {
      sql: `${ACCOUNT_PROTECTION}
        SELECT COALESCE(SUM(b.size), 0) AS total_used,
          COALESCE(SUM(CASE WHEN ${EFFECTIVE_PROTECTION} > ? THEN b.size ELSE 0 END), 0) AS protected_used
        FROM owners o JOIN blobs b ON b.sha256 = o.blob
        LEFT JOIN paid_protection p ON p.pubkey = o.pubkey AND p.blob = o.blob WHERE o.pubkey = ?`,
      args: [now, freeBytes, pubkey, now, pubkey],
    },
    { sql: "SELECT bytes FROM quota_grants WHERE pubkey = ?", args: [pubkey] },
    {
      sql: includePlanHistory
        ? `WITH ranked AS (
          SELECT *, ROW_NUMBER() OVER (
            PARTITION BY plan_id, bytes ORDER BY legacy_order_id IS NOT NULL, paid_through DESC, legacy_order_id
          ) AS plan_rank
          FROM quota_prepaid_capacity WHERE pubkey = ?
        ) SELECT * FROM ranked WHERE plan_rank = 1 OR paid_through > ? ORDER BY paid_through DESC`
        : "SELECT bytes, paid_through FROM quota_paid_capacity WHERE pubkey = ? AND paid_through > ? ORDER BY paid_through DESC",
      args: [pubkey, now],
    },
    ...(includePlanHistory
      ? [{
        sql: "SELECT product_id, bytes, state, expires_at, will_auto_renew FROM quota_current_apple_subscription WHERE pubkey = ?",
        args: [pubkey],
      }]
      : []),
  ], "read");
  const paid = orders.rows.filter((row) => Number(row.paid_through) > now)
    .map((row) => ({ bytes: Number(row.bytes), paidThrough: Number(row.paid_through) }));
  const subscription = subscriptions?.rows[0];
  const expiresAt = Math.floor(Number(subscription?.expires_at ?? 0) / 1000);
  const subscribed = subscription?.state === "active" || subscription?.state === "grace_period";
  if (subscribed && expiresAt > now) {
    paid.push({ bytes: Number(subscription.bytes), paidThrough: expiresAt });
    paid.sort((a, b) => b.paidThrough - a.paidThrough);
  }
  return {
    totalUsed: Number(usage.rows[0].total_used),
    protectedUsed: Number(usage.rows[0].protected_used),
    permanentExtra: Number(grants.rows[0]?.bytes ?? 0),
    paid,
    appleSubscription: subscription
      ? {
        productId: String(subscription.product_id),
        state: subscribed && expiresAt <= now ? "expired" : String(subscription.state),
        expiresAt,
        willAutoRenew: subscription.will_auto_renew === null ? null : subscription.will_auto_renew === 1,
      }
      : undefined,
    paidPlans: includePlanHistory
      ? orders.rows.map((row) => ({
        planId: String(row.plan_id),
        planName: String(row.plan_name),
        bytes: Number(row.bytes),
        paidThrough: Number(row.paid_through),
        legacyOrderId: Number(row.plan_rank) === 1 ? null : String(row.legacy_order_id),
      }))
      : [],
  };
}

export const PROTECTED_UPLOAD_BACKFILL_ID = "protect-existing-uploads-v1";

export interface ProtectedUploadBackfillResult {
  status: "completed" | "already_completed" | "disabled";
  ownersProtected: number;
  bytesProtected: number;
}

/**
 * One-time migration for uploads created before protected storage became the
 * default. Newest uploads are considered first, and files that do not fit are
 * skipped without consuming allocation for older uploads.
 */
export async function backfillProtectedUploads(
  db: Client,
  config: Config,
  now = nowSeconds(),
): Promise<ProtectedUploadBackfillResult> {
  if (!config.storagePlans.enabled) {
    return { status: "disabled", ownersProtected: 0, bytesProtected: 0 };
  }

  const existing = await db.execute({
    sql: "SELECT 1 FROM quota_data_migrations WHERE id = ?",
    args: [PROTECTED_UPLOAD_BACKFILL_ID],
  });
  if (existing.rows.length > 0) {
    return { status: "already_completed", ownersProtected: 0, bytesProtected: 0 };
  }

  const candidates = await db.execute({
    sql: `SELECT o.pubkey, o.blob AS sha256, b.size
      FROM owners AS o JOIN blobs AS b ON b.sha256 = o.blob
      WHERE o.pubkey != 'anonymous' AND (o.protected_until IS NULL OR o.protected_until <= ?)
      ORDER BY o.pubkey, b.uploaded DESC, b.sha256`,
    args: [now],
  });

  let accountPubkey = "";
  let account: Allowance | undefined;
  let ownersProtected = 0;
  let bytesProtected = 0;

  for (const row of candidates.rows) {
    const pubkey = String(row.pubkey);
    const size = Number(row.size);
    if (pubkey !== accountPubkey) {
      accountPubkey = pubkey;
      account = await allowance(db, pubkey, now, config.storagePlans.freeProtectedBytes);
    }

    const date = protectionDate(config, account!, account!.protectedUsed + size, now);
    if (!date) continue;

    const updated = await db.execute({
      sql: `UPDATE owners SET protected_until = ?
        WHERE blob = ? AND pubkey = ? AND (protected_until IS NULL OR protected_until <= ?)`,
      args: [date, String(row.sha256), pubkey, now],
    });
    if (updated.rowsAffected === 0) continue;

    account!.protectedUsed += size;
    ownersProtected++;
    bytesProtected += size;
  }

  await db.execute({
    sql: "INSERT OR IGNORE INTO quota_data_migrations (id, completed_at) VALUES (?, ?)",
    args: [PROTECTED_UPLOAD_BACKFILL_ID, now],
  });
  return { status: "completed", ownersProtected, bytesProtected };
}

export async function storedBytes(db: Client): Promise<number> {
  const result = await db.execute("SELECT bytes AS used FROM stored_byte_counter WHERE id = 1");
  return Number(result.rows[0].used);
}

export async function storageUsage(db: Client, config: Config, pubkey: string, now = nowSeconds()) {
  const current = await allowance(db, pubkey, now, config.storagePlans.freeProtectedBytes, true);
  const extra = current.paid.reduce((sum, grant) => sum + grant.bytes, current.permanentExtra);
  return {
    protected: { usedBytes: current.protectedUsed, limitBytes: config.storagePlans.freeProtectedBytes + extra },
    total: { usedBytes: current.totalUsed, limitBytes: config.storagePlans.freeTotalBytes + extra },
    permanentExtraBytes: current.permanentExtra,
    paidStorage: current.paid,
    paidPlans: current.paidPlans,
    appleSubscription: current.appleSubscription,
    serverTime: now,
    protectionSeconds: YEAR,
    renewalWindowSeconds: RENEWAL_WINDOW,
  };
}

function protectionDate(config: Config, current: Allowance, requiredBytes: number, now: number): number | undefined {
  let available = config.storagePlans.freeProtectedBytes + current.permanentExtra;
  if (requiredBytes <= available) return now + YEAR;

  for (const grant of current.paid) {
    available += grant.bytes;
    if (requiredBytes <= available) return Math.max(now + YEAR, grant.paidThrough);
  }
}

async function ownership(db: Client, pubkey: string, hash: string, now: number, freeBytes: number) {
  const result = await db.execute({
    sql: `${ACCOUNT_PROTECTION}
      SELECT b.size, ${EFFECTIVE_PROTECTION} AS effective_until
      FROM owners o JOIN blobs b ON b.sha256 = o.blob
      LEFT JOIN paid_protection p ON p.pubkey = o.pubkey AND p.blob = o.blob WHERE o.pubkey = ? AND o.blob = ?`,
    args: [now, freeBytes, pubkey, pubkey, hash],
  });
  return result.rows[0];
}

const BLOB_PROTECTION = paidProtection("p.pubkey IN (SELECT pubkey FROM owners WHERE blob = ? AND protected_until IS NOT NULL)");

export async function hasActiveProtection(db: Client, hash: string, now: number, freeBytes?: number): Promise<boolean> {
  const result = await db.execute({
    sql: "SELECT 1 FROM owners WHERE blob = ? AND protected_until > ? LIMIT 1",
    args: [hash, now],
  });
  if (result.rows.length || freeBytes === undefined) return result.rows.length > 0;
  const paid = await db.execute({
    sql: `${BLOB_PROTECTION} SELECT 1 FROM paid_protection WHERE blob = ? LIMIT 1`,
    args: [now, freeBytes, hash, hash],
  });
  return paid.rows.length > 0;
}

export interface Retention {
  tier: "standard" | "protected";
  protectedUntil: number | null;
}

function retention(date?: number | null): Retention {
  return { tier: date ? "protected" : "standard", protectedUntil: date ?? null };
}

export async function checkUploadQuota(
  db: Client,
  config: Config,
  pubkey: string,
  size: number,
  existing: Pick<BlobRecord, "sha256" | "size"> | null,
  mode: RetentionMode,
): Promise<Retention & { newProtection?: number }> {
  const limit = serverStorageLimit(config);
  if (limit !== undefined && !existing && size > limit - await storedBytes(db)) throw new StoragePolicyError("server_capacity");
  if (!config.storagePlans.enabled) return retention();

  const now = nowSeconds();
  const freeBytes = config.storagePlans.freeProtectedBytes;
  const owner = existing && await ownership(db, pubkey, existing.sha256, now, freeBytes);
  if (owner && Number(owner.effective_until) > now) return retention(Number(owner.effective_until));
  if (owner && mode === "standard") return retention();
  const account = await allowance(db, pubkey, now, freeBytes);
  if (!owner) {
    const totalLimit = account.paid.reduce((sum, grant) => sum + grant.bytes, config.storagePlans.freeTotalBytes + account.permanentExtra);
    if (account.totalUsed + (existing?.size ?? size) > totalLimit) throw new StoragePolicyError("quota_exceeded");
  }
  if (mode === "standard") return retention();

  const date = protectionDate(config, account, account.protectedUsed + (existing?.size ?? size), now);
  if (!date && mode === "protected") throw new StoragePolicyError("protected_quota_exceeded");
  return { ...retention(date), newProtection: date };
}

export async function renewProtection(db: Client, config: Config, pubkey: string, hash: string): Promise<Retention | null> {
  return await withBlobMutation(db, async () => {
    const now = nowSeconds();
    const freeBytes = config.storagePlans.freeProtectedBytes;
    const owner = await ownership(db, pubkey, hash, now, freeBytes);
    if (!owner) return null;
    const effective = Number(owner.effective_until);
    if (effective > now + RENEWAL_WINDOW) return retention(effective);

    const account = await allowance(db, pubkey, now, freeBytes);
    const date = protectionDate(config, account, account.protectedUsed + (effective > now ? 0 : Number(owner.size)), now);
    if (!date) throw new StoragePolicyError("protected_quota_exceeded");
    await db.execute({ sql: "UPDATE owners SET protected_until = ? WHERE blob = ? AND pubkey = ?", args: [date, hash, pubkey] });
    return retention(Number((await ownership(db, pubkey, hash, now, freeBytes))?.effective_until ?? date));
  });
}

export async function saveBlob(
  db: Client,
  storage: IBlobStorage,
  config: Config,
  blob: BlobRecord,
  pubkey: string | undefined,
  options: { mode?: RetentionMode; commit?: (ext: string) => Promise<void>; discard?: () => Promise<unknown> } = {},
): Promise<{ blob: BlobRecord; existed: boolean; retention: Retention }> {
  if (serverStorageLimit(config) === undefined && !config.storagePlans.enabled) {
    if (options.commit) {
      await options.commit(mimeToExt(blob.type));
      await insertBlob(db, blob, pubkey ?? "anonymous");
    } else if (pubkey && !(await isOwner(db, blob.sha256, pubkey))) {
      await insertBlob(db, blob, pubkey);
    }
    return { blob, existed: !options.commit, retention: retention() };
  }

  // Serialize final admission and storage mutation. Verification and staging run outside this lock.
  return await withBlobMutation(db, async () => {
    const existing = await getBlob(db, blob.sha256);
    if (!existing && !options.commit) throw new StoragePolicyError("upload_retry");
    const record = existing ?? blob;
    const owner = pubkey ?? "anonymous";
    const decision = await checkUploadQuota(db, config, owner, record.size, existing, options.mode ?? "standard");
    const ext = mimeToExt(record.type);
    const write = !existing || (options.commit && !(await storage.has(record.sha256, ext)));
    if (write) await options.commit!(ext);
    else await options.discard?.();

    try {
      if (pubkey || !existing) await insertBlob(db, record, owner, decision.newProtection);
      if (existing && decision.newProtection) {
        await db.execute({
          sql: "UPDATE owners SET protected_until = MAX(COALESCE(protected_until, 0), ?) WHERE blob = ? AND pubkey = ?",
          args: [decision.newProtection, record.sha256, owner],
        });
      }
    } catch (err) {
      if (!existing && write) await storage.remove(record.sha256, ext).catch((error) => console.error("Failed to remove unindexed blob:", error));
      throw err;
    }
    let effective = decision.protectedUntil;
    if (decision.newProtection) {
      const current = await ownership(db, owner, record.sha256, nowSeconds(), config.storagePlans.freeProtectedBytes);
      effective = Number(current?.effective_until ?? decision.newProtection);
    }
    return { blob: record, existed: !!existing, retention: retention(effective) };
  });
}

export async function checkPhysicalCapacity(db: Client, config: Config, hash: string, size: number): Promise<void> {
  const limit = serverStorageLimit(config);
  if (limit !== undefined && !(await getBlob(db, hash)) && size > limit - await storedBytes(db)) {
    throw new StoragePolicyError("server_capacity");
  }
}

function configuredInactivity(expiration: string | undefined): number | null {
  if (!expiration) return null;
  try {
    return parseDuration(expiration);
  } catch {
    // The prune engine also skips invalid durations.
    return null;
  }
}

export async function listStorageBlobs(db: Client, config: Config, pubkey: string, limit: number, cursor?: { uploaded: number; hash: string }) {
  const now = nowSeconds();
  const result = await db.execute({
    sql: `${ACCOUNT_PROTECTION}
        SELECT b.sha256, b.size, b.type, b.uploaded, ${EFFECTIVE_PROTECTION} AS effective_until, a.timestamp,
        (SELECT GROUP_CONCAT(pubkey) FROM owners AS all_owners WHERE all_owners.blob = b.sha256) AS owner_keys
        FROM owners o JOIN blobs b ON b.sha256 = o.blob LEFT JOIN accessed a ON a.blob = b.sha256
        LEFT JOIN paid_protection p ON p.pubkey = o.pubkey AND p.blob = o.blob
        WHERE o.pubkey = ? ${cursor ? "AND (b.uploaded < ? OR (b.uploaded = ? AND b.sha256 > ?))" : ""}
        ORDER BY b.uploaded DESC, b.sha256 LIMIT ?`,
    args: [now, config.storagePlans.freeProtectedBytes, pubkey, pubkey, ...(cursor ? [cursor.uploaded, cursor.uploaded, cursor.hash] : []), limit],
  });
  return result.rows.map((row) => {
    const type = row.type === null ? null : String(row.type);
    const uploaded = Number(row.uploaded);
    const ownerKeys = String(row.owner_keys).split(",");
    const rule = config.storage.rules.find((rule) =>
      mimeMatchesRule(type, rule.type) && (!rule.pubkeys?.length || rule.pubkeys.some((key) => ownerKeys.includes(key)))
    );
    const protectedUntil = Number(row.effective_until);
    return {
      sha256: String(row.sha256),
      size: Number(row.size),
      type,
      uploaded,
      lastAccessed: Number(row.timestamp ?? uploaded),
      standardInactivitySeconds: configuredInactivity(rule?.expiration),
      ...retention(protectedUntil > now ? protectedUntil : null),
    };
  });
}
