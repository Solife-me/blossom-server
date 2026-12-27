import type { Client } from "@libsql/client";

export type ModerationStatus = "pending" | "flagged" | "approved" | "error";

export interface ModerationLabel {
  class: string;
  score: number;
  frame?: number;
}

export interface ModerationRecord {
  id: number;
  blob: string;
  pubkey: string;
  type: string | null;
  status: ModerationStatus;
  score: number | null;
  labels: ModerationLabel[] | null;
  detail: string | null;
  created: number;
  updated: number;
}

function parseLabels(value: unknown): ModerationLabel[] | null {
  if (typeof value !== "string" || value.length === 0) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return null;
    const labels = parsed.filter((entry): entry is ModerationLabel => {
      if (!entry || typeof entry !== "object") return false;
      const record = entry as Record<string, unknown>;
      return typeof record.class === "string" && typeof record.score === "number" &&
        (record.frame === undefined || typeof record.frame === "number");
    });
    return labels.length > 0 ? labels : null;
  } catch {
    return null;
  }
}

function rowToRecord(row: unknown[]): ModerationRecord {
  return {
    id: row[0] as number,
    blob: row[1] as string,
    pubkey: row[2] as string,
    type: row[3] as string | null,
    status: row[4] as ModerationStatus,
    score: row[5] as number | null,
    labels: parseLabels(row[6]),
    detail: row[7] as string | null,
    created: row[8] as number,
    updated: row[9] as number,
  };
}

const RECORD_COLUMNS = "id, blob, pubkey, type, status, score, labels, detail, created, updated";

export async function enqueueModeration(
  db: Client,
  input: { blob: string; pubkey: string; type: string | null },
): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000);
  const result = await db.execute({
    sql: `INSERT OR IGNORE INTO moderation_queue
          (blob, pubkey, type, status, created, updated)
          VALUES (?, ?, ?, 'pending', ?, ?)`,
    args: [input.blob, input.pubkey, input.type, now, now],
  });
  return (result.rowsAffected ?? 0) > 0;
}

/** Queue every image/video blob that predates moderation or was skipped by an older scan. */
export async function enqueueExistingMedia(db: Client): Promise<number> {
  const now = Math.floor(Date.now() / 1000);
  const result = await db.execute({
    sql: `INSERT OR IGNORE INTO moderation_queue
            (blob, pubkey, type, status, created, updated)
          SELECT b.sha256, COALESCE(MIN(o.pubkey), 'anonymous'), b.type, 'pending', ?, ?
          FROM blobs b
          LEFT JOIN owners o ON o.blob = b.sha256
          WHERE (LOWER(b.type) LIKE 'image/%' OR LOWER(b.type) LIKE 'video/%')
          GROUP BY b.sha256, b.type`,
    args: [now, now],
  });
  return result.rowsAffected ?? 0;
}

export async function listPendingModeration(db: Client, limit: number): Promise<ModerationRecord[]> {
  const rs = await db.execute({
    sql: `SELECT ${RECORD_COLUMNS}
          FROM moderation_queue
          WHERE status = 'pending'
          ORDER BY created ASC, id ASC
          LIMIT ?`,
    args: [limit],
  });
  return rs.rows.map((row) => rowToRecord(row as unknown as unknown[]));
}

export async function listModeration(
  db: Client,
  opts: { status?: ModerationStatus; limit?: number; offset?: number } = {},
): Promise<ModerationRecord[]> {
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 1000);
  const offset = Math.max(opts.offset ?? 0, 0);
  const rs = opts.status
    ? await db.execute({
      sql: `SELECT ${RECORD_COLUMNS}
            FROM moderation_queue WHERE status = ?
            ORDER BY CASE status WHEN 'flagged' THEN 0 WHEN 'error' THEN 1 WHEN 'pending' THEN 2 ELSE 3 END,
                     updated DESC, id DESC LIMIT ? OFFSET ?`,
      args: [opts.status, limit, offset],
    })
    : await db.execute({
      sql: `SELECT ${RECORD_COLUMNS}
            FROM moderation_queue
            ORDER BY CASE status WHEN 'flagged' THEN 0 WHEN 'error' THEN 1 WHEN 'pending' THEN 2 ELSE 3 END,
                     updated DESC, id DESC LIMIT ? OFFSET ?`,
      args: [limit, offset],
    });
  return rs.rows.map((row) => rowToRecord(row as unknown as unknown[]));
}

export async function countModeration(db: Client, status?: ModerationStatus): Promise<number> {
  const rs = status
    ? await db.execute({ sql: "SELECT COUNT(*) FROM moderation_queue WHERE status = ?", args: [status] })
    : await db.execute("SELECT COUNT(*) FROM moderation_queue");
  return (rs.rows[0]?.[0] as number) ?? 0;
}

export async function getModeration(db: Client, id: number): Promise<ModerationRecord | null> {
  const rs = await db.execute({
    sql: `SELECT ${RECORD_COLUMNS} FROM moderation_queue WHERE id = ?`,
    args: [id],
  });
  return rs.rows[0] ? rowToRecord(rs.rows[0] as unknown as unknown[]) : null;
}

export async function getModerationByBlob(db: Client, blob: string): Promise<ModerationRecord | null> {
  const rs = await db.execute({
    sql: `SELECT ${RECORD_COLUMNS} FROM moderation_queue WHERE blob = ?`,
    args: [blob],
  });
  return rs.rows[0] ? rowToRecord(rs.rows[0] as unknown as unknown[]) : null;
}

export async function isBlobQuarantined(db: Client, blob: string): Promise<boolean> {
  const rs = await db.execute({
    sql: "SELECT 1 FROM moderation_queue WHERE blob = ? AND status = 'flagged' LIMIT 1",
    args: [blob],
  });
  return rs.rows.length > 0;
}

export async function updateModeration(
  db: Client,
  id: number,
  input: {
    status: ModerationStatus;
    score?: number | null;
    labels?: ModerationLabel[] | null;
    detail?: string | null;
  },
): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000);
  const result = await db.execute({
    sql: `UPDATE moderation_queue
          SET status = ?, score = ?, labels = ?, detail = ?, updated = ?
          WHERE id = ?`,
    args: [
      input.status,
      input.score ?? null,
      input.labels && input.labels.length > 0 ? JSON.stringify(input.labels) : null,
      input.detail ?? null,
      now,
      id,
    ],
  });
  return (result.rowsAffected ?? 0) > 0;
}

export async function approveModeration(db: Client, id: number, detail = "Approved by admin"): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000);
  const result = await db.execute({
    sql: `UPDATE moderation_queue SET status = 'approved', detail = ?, updated = ? WHERE id = ?`,
    args: [detail, now, id],
  });
  return (result.rowsAffected ?? 0) > 0;
}

export async function retryModeration(db: Client, id: number): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000);
  const result = await db.execute({
    sql: `UPDATE moderation_queue
          SET status = 'pending', score = NULL, labels = NULL, detail = NULL, updated = ?
          WHERE id = ?`,
    args: [now, id],
  });
  return (result.rowsAffected ?? 0) > 0;
}
