#!/usr/bin/env -S deno run

/**
 * Fail when the running Deno is older than the minimum required for a safe
 * outbound TLS trust store.
 *
 * Deno validates TLS against the certificate roots compiled into the binary.
 * Deno 2.9.8 is the first release that drops the roots whose intermediate CA
 * private keys were compromised in October 2026. Running an older Deno leaves
 * every outbound connection open to interception, so CI refuses to build or
 * test with one.
 */

import { checkRuntimeSecurity, describeRuntimeSecurity } from "../src/utils/runtime.ts";

const status = checkRuntimeSecurity();

if (!status.ok) {
  console.error(describeRuntimeSecurity(status));
  Deno.exit(1);
}

console.log(`Deno ${status.version} satisfies the minimum ${status.minimum}.`);
