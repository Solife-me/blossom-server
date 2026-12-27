import type { Context } from "@hono/hono";
import type { NostrEvent } from "nostr-tools";
import type { Config } from "../config/schema.ts";
import type { Retention, RetentionMode } from "./storage.ts";

export function retentionMode(auth?: NostrEvent): RetentionMode {
  const mode = auth?.tags.find((tag) => tag[0] === "retention")?.[1];
  if (mode === "protected" || mode === "prefer-protected" || mode === "standard") return mode;
  return "prefer-protected";
}

export function setRetentionHeaders(ctx: Context, config: Config, mode: RetentionMode, result: Retention): void {
  if (!config.storagePlans.enabled || mode === "standard") return;
  ctx.header("Cache-Control", "private, no-store");
  ctx.header("X-Blossom-Retention", result.tier);
  if (result.protectedUntil) ctx.header("X-Blossom-Protected-Until", String(result.protectedUntil));
}
