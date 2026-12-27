import { nip19 } from "nostr-tools";

const HEX_PUBKEY_RE = /^[0-9a-f]{64}$/;

/** Normalize a hex pubkey or NIP-19 npub to lowercase 64-character hex. */
export function normalizeNostrPubkey(value: string): string | null {
  const candidate = value.trim();
  const hex = candidate.toLowerCase();
  if (HEX_PUBKEY_RE.test(hex)) return hex;

  try {
    const decoded = nip19.decode(candidate);
    if (decoded.type !== "npub" || typeof decoded.data !== "string") {
      return null;
    }
    const normalized = decoded.data.toLowerCase();
    return HEX_PUBKEY_RE.test(normalized) ? normalized : null;
  } catch {
    return null;
  }
}

export function isPubkeyBlocked(
  pubkey: string | undefined,
  blockedPubkeys: readonly string[],
): boolean {
  return pubkey !== undefined && blockedPubkeys.includes(pubkey.toLowerCase());
}
