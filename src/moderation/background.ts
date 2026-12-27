import type { Client } from "@libsql/client";
import type { Config, ModerationConfig } from "../config/schema.ts";
import type { BlobRecord } from "../db/blobs.ts";
import { withBlobMutation } from "../quota/storage.ts";
import { deleteBlob, getBlob } from "../db/blobs.ts";
import { enqueueExistingMedia, enqueueModeration, listPendingModeration, updateModeration } from "../db/moderation.ts";
import type { IBlobStorage } from "../storage/interface.ts";
import { mimeToExt } from "../utils/mime.ts";
import { type BlobScanner, scanStoredBlob, shouldScanBlob } from "./scan.ts";

export interface ModerationRunResult {
  scanned: number;
  approved: number;
  flagged: number;
  deleted: number;
  skipped: number;
  errors: number;
}

export interface ModerationService {
  runOnce(): Promise<ModerationRunResult>;
  stop(): void;
}

export interface ModerationRunOptions {
  scan?: BlobScanner;
  onResult?: (result: ModerationRunResult) => void;
}

/** Queue an eligible blob without adding scanner work to the upload request. */
export function maybeEnqueueModeration(
  db: Client,
  config: ModerationConfig,
  blob: BlobRecord,
  pubkey: string,
): void {
  if (!shouldScanBlob(blob, config)) return;
  enqueueModeration(db, { blob: blob.sha256, pubkey, type: blob.type })
    .catch((err) => console.warn("[moderation] Failed to enqueue blob:", err));
}

async function processOne(
  db: Client,
  storage: IBlobStorage,
  config: ModerationConfig,
  record: Awaited<ReturnType<typeof listPendingModeration>>[number],
  scan: BlobScanner,
): Promise<Exclude<keyof ModerationRunResult, "scanned">> {
  const blob = await getBlob(db, record.blob);
  if (!blob) return "skipped";

  if (!shouldScanBlob(blob, config)) {
    await updateModeration(db, record.id, {
      status: "approved",
      detail: "Skipped: not public unencrypted image/video content",
    });
    return "skipped";
  }

  if (config.maxScanBytes > 0 && blob.size > config.maxScanBytes) {
    await updateModeration(db, record.id, {
      status: "approved",
      detail: `Skipped: ${blob.size} bytes exceeds moderation.maxScanBytes`,
    });
    return "skipped";
  }

  try {
    const result = await scan(storage, blob, config);
    const flagged = result.score >= config.threshold;
    if (!flagged) {
      await updateModeration(db, record.id, {
        status: "approved",
        score: result.score,
        labels: result.labels,
        detail: result.detail,
      });
      return "approved";
    }

    if (config.onFlag === "quarantine") {
      await updateModeration(db, record.id, {
        status: "flagged",
        score: result.score,
        labels: result.labels,
        detail: result.detail,
      });
      return "flagged";
    }

    await withBlobMutation(db, async () => {
      await storage.remove(blob.sha256, mimeToExt(blob.type)).catch((err) => {
        console.warn(`[moderation] Failed to remove flagged blob ${blob.sha256} from storage:`, err);
      });
      await deleteBlob(db, blob.sha256);
    });
    return "deleted";
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    await updateModeration(db, record.id, { status: "error", detail });
    return "errors";
  }
}

export async function runModerationOnce(
  db: Client,
  storage: IBlobStorage,
  config: ModerationConfig,
  options: ModerationRunOptions = {},
): Promise<ModerationRunResult> {
  const result: ModerationRunResult = {
    scanned: 0,
    approved: 0,
    flagged: 0,
    deleted: 0,
    skipped: 0,
    errors: 0,
  };
  if (!config.enabled) return result;

  const pending = await listPendingModeration(db, config.concurrency);
  result.scanned = pending.length;
  const scan = options.scan ?? scanStoredBlob;
  await Promise.all(pending.map(async (record) => {
    const outcome = await processOne(db, storage, config, record, scan);
    result[outcome]++;
  }));
  return result;
}

export function startModeration(
  db: Client,
  storage: IBlobStorage,
  config: Config,
  options: ModerationRunOptions = {},
): ModerationService {
  const moderation = config.moderation;
  let stopped = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;

  const schedule = (delay: number) => {
    if (stopped || !moderation.enabled) return;
    timeout = setTimeout(run, delay);
  };
  const run = async () => {
    let hadWork = false;
    try {
      const result = await runModerationOnce(db, storage, moderation, options);
      hadWork = result.scanned >= moderation.concurrency;
      options.onResult?.(result);
      if (result.scanned > 0) {
        console.log(
          `[moderation] scanned=${result.scanned} approved=${result.approved} flagged=${result.flagged} deleted=${result.deleted} skipped=${result.skipped} errors=${result.errors}`,
        );
      }
    } catch (err) {
      console.error("[moderation] Unexpected worker error:", err);
    }
    schedule(hadWork ? 100 : moderation.pollIntervalMs);
  };

  if (moderation.enabled) {
    enqueueExistingMedia(db)
      .then((queued) => {
        if (queued > 0) console.log(`[moderation] queued ${queued} existing public media blob(s)`);
      })
      .catch((err) => console.warn("[moderation] Failed to queue existing media:", err));
    schedule(0);
  }

  return {
    runOnce: () => runModerationOnce(db, storage, moderation, options),
    stop() {
      stopped = true;
      if (timeout !== undefined) clearTimeout(timeout);
    },
  };
}
