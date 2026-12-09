import type { Client } from "@libsql/client";
import { join } from "@std/path";
import type { Config } from "../config/schema.ts";
import { SUBSCRIPTION_PRODUCTS } from "./catalog.ts";
import type { AppleConfig } from "./verification.ts";

const STATE_DIR = "/sandbox/state";
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export function checkStartOSSandboxConfig(config: Config) {
  if (
    config.storagePlans.apple?.environment !== "Sandbox" ||
    config.database.url || config.database.path !== join(STATE_DIR, "sqlite.db") ||
    config.storage.backend !== "local" || config.storage.local?.dir !== join(STATE_DIR, "blobs")
  ) {
    throw new Error("StartOS Apple Sandbox requires its dedicated local database and blob directory");
  }
}

export async function prepareSandboxState(stateDir = STATE_DIR, now = Date.now()): Promise<number> {
  const marker = join(stateDir, ".expires-at");
  let expiresAt: number | undefined;
  try {
    expiresAt = Number(await Deno.readTextFile(marker));
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) throw err;
  }
  if (expiresAt !== undefined && Number.isSafeInteger(expiresAt) && expiresAt > now && expiresAt <= now + RETENTION_MS) {
    return expiresAt;
  }

  // The daemon has exclusive use of this disposable volume. Reset before
  // opening SQLite or starting workers so metadata and blobs expire together.
  try {
    await Deno.remove(stateDir, { recursive: true });
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) throw err;
  }
  await Deno.mkdir(stateDir, { recursive: true });
  expiresAt = now + RETENTION_MS;
  await Deno.writeTextFile(marker, String(expiresAt));
  return expiresAt;
}

export function scheduleSandboxReset(expiresAt: number, restart: () => void): () => void {
  let timer: ReturnType<typeof setTimeout>;
  const schedule = () => {
    const delay = Math.min(expiresAt - Date.now(), MAX_TIMEOUT_MS);
    if (delay <= 0) restart();
    else timer = setTimeout(schedule, delay);
  };
  // Defer even an overdue reset until the caller has installed shutdown hooks.
  timer = setTimeout(schedule, 0);
  return () => clearTimeout(timer);
}

export async function seedSandboxApplePlans(db: Client, apple: AppleConfig) {
  const plans = new Map<string, { name: string; bytes: number }>();
  if (apple.subscriptions) {
    for (const { planId, planName, bytes } of SUBSCRIPTION_PRODUCTS.values()) {
      plans.set(planId, { name: planName, bytes });
    }
  }
  if (apple.planId && apple.bytes && !plans.has(apple.planId)) {
    plans.set(apple.planId, { name: "Taskify Storage", bytes: apple.bytes });
  }

  // quota_tiers requires a positive price. Apple supplies the actual StoreKit
  // prices, and the sandbox has no LNbits connection.
  await db.batch(
    [...plans].map(([id, { name, bytes }]) => ({
      sql: `INSERT INTO quota_tiers (id, name, bytes, monthly_price_usd_cents)
      VALUES (?, ?, ?, 1) ON CONFLICT (id) DO UPDATE SET name = excluded.name, bytes = excluded.bytes`,
      args: [id, name, bytes],
    })),
    "write",
  );
}
