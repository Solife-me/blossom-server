import { join } from "@std/path";
import type { ModerationConfig } from "../config/schema.ts";
import type { BlobRecord } from "../db/blobs.ts";
import type { ModerationLabel } from "../db/moderation.ts";
import type { IBlobStorage } from "../storage/interface.ts";
import { mimeToExt } from "../utils/mime.ts";

const ENCRYPTION_TAGS = new Set([
  "encryption",
  "encrypted",
  "decryption-key",
  "decryption-nonce",
  "decryption-tag",
]);

export interface ScanResult {
  score: number;
  labels: ModerationLabel[];
  detail: string;
}

export type BlobScanner = (storage: IBlobStorage, blob: BlobRecord, config: ModerationConfig) => Promise<ScanResult>;

export function hasEncryptionMarker(nip94: BlobRecord["nip94"]): boolean {
  return nip94?.some((tag) => ENCRYPTION_TAGS.has(tag[0]?.toLowerCase() ?? "")) ?? false;
}

/** True only for public media whose stored type is explicitly image/* or video/*. */
export function shouldScanBlob(blob: Pick<BlobRecord, "type" | "nip94">, config: ModerationConfig): boolean {
  if (!config.enabled || hasEncryptionMarker(blob.nip94 ?? null)) return false;
  const type = blob.type?.split(";", 1)[0].trim().toLowerCase() ?? "";
  if (type.startsWith("image/")) return config.scanImages;
  if (type.startsWith("video/")) return config.scanVideos;
  return false;
}

export function parseScannerOutput(stdout: string): ScanResult {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error("Scanner returned no output");

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Permit incidental logging before the final JSON line.
    const lastLine = trimmed.split(/\r?\n/).at(-1) ?? "";
    try {
      parsed = JSON.parse(lastLine);
    } catch {
      throw new Error(`Scanner returned invalid JSON: ${trimmed.slice(0, 300)}`);
    }
  }

  if (!parsed || typeof parsed !== "object") throw new Error("Scanner JSON must be an object");
  const record = parsed as Record<string, unknown>;
  const score = record.score;
  if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) {
    throw new Error("Scanner JSON score must be a number between 0 and 1");
  }

  const labels: ModerationLabel[] = [];
  if (Array.isArray(record.labels)) {
    for (const item of record.labels) {
      if (!item || typeof item !== "object") continue;
      const label = item as Record<string, unknown>;
      if (typeof label.class !== "string" || typeof label.score !== "number") continue;
      labels.push({
        class: label.class,
        score: label.score,
        ...(typeof label.frame === "number" ? { frame: label.frame } : {}),
      });
    }
  }

  return {
    score,
    labels: labels.sort((a, b) => b.score - a.score),
    detail: typeof record.detail === "string" ? record.detail : "scanned",
  };
}

async function runCommand(command: string, args: string[], timeoutMs: number): Promise<Uint8Array> {
  const child = new Deno.Command(command, {
    args,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).spawn();

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      child.kill("SIGKILL");
    } catch {
      // Process already exited.
    }
  }, timeoutMs);

  try {
    const output = await child.output();
    if (timedOut) throw new Error(`Command timed out after ${timeoutMs}ms: ${command}`);
    if (!output.success) {
      const stderr = new TextDecoder().decode(output.stderr).trim();
      throw new Error(`${command} exited with ${output.code}${stderr ? `: ${stderr.slice(0, 500)}` : ""}`);
    }
    return output.stdout;
  } finally {
    clearTimeout(timer);
  }
}

async function scanFiles(paths: string[], config: ModerationConfig): Promise<ScanResult> {
  const stdout = await runCommand(
    config.scanner.command,
    [...config.scanner.args, ...paths],
    config.timeoutMs,
  );
  return parseScannerOutput(new TextDecoder().decode(stdout));
}

async function materializeBlob(
  storage: IBlobStorage,
  blob: BlobRecord,
  dir: string,
): Promise<{ path: string; borrowed: boolean }> {
  const ext = mimeToExt(blob.type);
  const localPath = storage.localPath?.(blob.sha256, ext);
  if (localPath) {
    try {
      await Deno.stat(localPath);
      return { path: localPath, borrowed: true };
    } catch {
      // Fall through to the generic storage read path.
    }
  }

  const stream = await storage.read(blob.sha256, ext);
  if (!stream) throw new Error("Blob is missing from storage");
  const path = join(dir, `source${ext ? `.${ext}` : ".bin"}`);
  const file = await Deno.create(path);
  await stream.pipeTo(file.writable);
  return { path, borrowed: false };
}

async function videoDuration(path: string, timeoutMs: number): Promise<number> {
  const stdout = await runCommand(
    "ffprobe",
    ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", path],
    timeoutMs,
  );
  const duration = Number.parseFloat(new TextDecoder().decode(stdout).trim());
  return Number.isFinite(duration) && duration > 0 ? duration : 0;
}

async function extractFrames(path: string, dir: string, config: ModerationConfig): Promise<string[]> {
  const duration = await videoDuration(path, config.timeoutMs);
  const interval = duration > 0 ? Math.max(1, duration / (config.videoFrames + 1)) : 10;
  const pattern = join(dir, "frame-%03d.jpg");
  await runCommand(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      path,
      "-vf",
      `fps=1/${interval.toFixed(3)},scale=min(1280\\,iw):-2`,
      "-frames:v",
      String(config.videoFrames),
      "-q:v",
      "2",
      pattern,
    ],
    config.timeoutMs,
  );

  const frames: string[] = [];
  for await (const entry of Deno.readDir(dir)) {
    if (entry.isFile && /^frame-\d+\.jpg$/.test(entry.name)) frames.push(join(dir, entry.name));
  }
  frames.sort();
  return frames;
}

export const scanStoredBlob: BlobScanner = async (storage, blob, config) => {
  const type = blob.type?.split(";", 1)[0].trim().toLowerCase() ?? "";
  const tmpDir = await Deno.makeTempDir({ prefix: "blossom-moderation-" });
  try {
    const source = await materializeBlob(storage, blob, tmpDir);
    if (type.startsWith("image/")) {
      const result = await scanFiles([source.path], config);
      return { ...result, detail: result.detail === "scanned" ? "image" : result.detail };
    }
    if (!type.startsWith("video/")) throw new Error(`Unsupported scan type: ${blob.type ?? "unknown"}`);
    const frames = await extractFrames(source.path, tmpDir, config);
    if (frames.length === 0) throw new Error("ffmpeg produced no frames");
    const result = await scanFiles(frames, config);
    return {
      ...result,
      detail: `video: scored ${frames.length} representative frame${frames.length === 1 ? "" : "s"}`,
    };
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
};
