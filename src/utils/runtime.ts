/**
 * Runtime version guard.
 *
 * Deno compiles its TLS trust store into the binary — the Mozilla CA bundle
 * shipped by `webpki-roots` — instead of reading the operating system CA
 * store. Deno 2.9.8 is the first release that drops the roots whose
 * intermediate CA private keys were compromised in October 2026 (emSign ECC
 * Root CA - G3, emSign Root TLS CA - G3, and AAA Certificate Services).
 *
 * A server running an older Deno still accepts certificate chains that an
 * attacker holding one of the compromised intermediate keys could forge, which
 * exposes every outbound TLS connection the server makes: mirror fetches, S3
 * storage endpoints, remote libSQL/Turso, and Nostr relays.
 *
 * The operating system CA bundle is irrelevant here: Deno only consults it
 * when `DENO_TLS_CA_STORE=system` is set, and the default is the compiled-in
 * store. Upgrading the Deno binary is therefore the only fix.
 */

/** First Deno release whose compiled-in trust store drops the compromised roots. */
export const MINIMUM_DENO_VERSION = "2.9.8";

interface ParsedVersion {
  release: number[];
  prerelease: string;
}

/**
 * Split a Deno version string into its numeric release parts and its
 * prerelease suffix. Build metadata (`+…`) is ignored, matching semver.
 */
function parseVersion(version: string): ParsedVersion {
  const withoutBuild = version.trim().replace(/^v/, "").split("+")[0];
  const [core, ...prereleaseParts] = withoutBuild.split("-");
  const release = core.split(".").map((part) => {
    const numeric = Number.parseInt(part, 10);
    return Number.isNaN(numeric) ? 0 : numeric;
  });
  return { release, prerelease: prereleaseParts.join("-") };
}

/**
 * Compare two version strings.
 *
 * Returns a negative number when `a` is older than `b`, zero when they are
 * equal, and a positive number when `a` is newer. A prerelease (`2.9.8-rc.1`)
 * sorts before the matching release (`2.9.8`).
 */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  const length = Math.max(left.release.length, right.release.length);

  for (let index = 0; index < length; index++) {
    const leftPart = left.release[index] ?? 0;
    const rightPart = right.release[index] ?? 0;
    if (leftPart !== rightPart) return leftPart - rightPart;
  }

  if (left.prerelease === right.prerelease) return 0;
  if (left.prerelease === "") return 1;
  if (right.prerelease === "") return -1;
  return left.prerelease < right.prerelease ? -1 : 1;
}

/** Whether `version` is at least `minimum`. */
export function isVersionAtLeast(version: string, minimum: string): boolean {
  return compareVersions(version, minimum) >= 0;
}

export interface RuntimeSecurityStatus {
  /** Whether the running Deno is new enough to distrust the compromised roots. */
  ok: boolean;
  /** The running Deno version. */
  version: string;
  /** The lowest Deno version that drops the compromised roots. */
  minimum: string;
}

/**
 * Check the running Deno against the minimum version required for a safe
 * outbound TLS trust store.
 */
export function checkRuntimeSecurity(): RuntimeSecurityStatus {
  const version = Deno.version.deno;
  return {
    ok: isVersionAtLeast(version, MINIMUM_DENO_VERSION),
    version,
    minimum: MINIMUM_DENO_VERSION,
  };
}

/** Human-readable explanation shown when the runtime is too old. */
export function describeRuntimeSecurity(status: RuntimeSecurityStatus): string {
  return `Deno ${status.version} is older than the required ${status.minimum}.

Deno ${status.minimum} is the first release that drops the certificate roots whose intermediate CA keys
were compromised in October 2026 (emSign ECC Root CA - G3, emSign Root TLS CA - G3, and
AAA Certificate Services). Outbound TLS — mirror fetches, S3 storage endpoints, remote
libSQL/Turso, and Nostr relays — can be intercepted by anyone holding one of those keys.

The operating system CA bundle does not help: Deno validates TLS against the trust store compiled
into the binary unless DENO_TLS_CA_STORE=system is set. Upgrade the Deno runtime — rebuilding the
container with a Deno >= ${status.minimum} image is enough.`;
}
