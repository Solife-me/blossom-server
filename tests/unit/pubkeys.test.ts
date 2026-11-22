import { assertEquals } from "@std/assert";
import { nip19 } from "nostr-tools";
import { isPubkeyBlocked, normalizeNostrPubkey } from "../../src/utils/pubkeys.ts";

Deno.test("normalizeNostrPubkey accepts hex and npub encodings", () => {
  const hex = "ff1a68c42082105d852c425bcb783c99e3c8fccafa6a93a22f3829e0ec9831cf";
  assertEquals(normalizeNostrPubkey(hex.toUpperCase()), hex);
  assertEquals(normalizeNostrPubkey(nip19.npubEncode(hex)), hex);
  assertEquals(normalizeNostrPubkey("nprofile1qqspinvalid"), null);
});

Deno.test("isPubkeyBlocked matches normalized authenticated pubkeys", () => {
  const blocked = "ff1a68c42082105d852c425bcb783c99e3c8fccafa6a93a22f3829e0ec9831cf";
  assertEquals(isPubkeyBlocked(blocked, [blocked]), true);
  assertEquals(isPubkeyBlocked(undefined, [blocked]), false);
  assertEquals(isPubkeyBlocked("0".repeat(64), [blocked]), false);
});
