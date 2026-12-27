import { assert, assertEquals, assertFalse } from "@std/assert";
import { checkRuntimeSecurity, compareVersions, isVersionAtLeast, MINIMUM_DENO_VERSION } from "../../src/utils/runtime.ts";

Deno.test("compareVersions orders release versions numerically", () => {
  assert(compareVersions("2.9.8", "2.9.7") > 0);
  assert(compareVersions("2.9.7", "2.9.8") < 0);
  assertEquals(compareVersions("2.9.8", "2.9.8"), 0);
  assert(compareVersions("2.10.0", "2.9.8") > 0);
  assert(compareVersions("3.0.0", "2.9.8") > 0);
  assert(compareVersions("2.9.10", "2.9.9") > 0);
});

Deno.test("compareVersions treats a missing minor or patch as zero", () => {
  assert(compareVersions("2.10", "2.9.8") > 0);
  assert(compareVersions("2.9", "2.9.0") === 0);
});

Deno.test("compareVersions ignores build metadata and a leading v", () => {
  assertEquals(compareVersions("2.9.8+abc123", "2.9.8"), 0);
  assertEquals(compareVersions("v2.9.8", "2.9.8"), 0);
});

Deno.test("compareVersions sorts a prerelease before its release", () => {
  assert(compareVersions("2.9.8-rc.1", "2.9.8") < 0);
  assert(compareVersions("2.9.8-rc.1", "2.9.8-rc.2") < 0);
  assert(compareVersions("2.9.9-rc.1", "2.9.8") > 0);
});

Deno.test("isVersionAtLeast compares against the minimum", () => {
  assert(isVersionAtLeast("2.9.8", "2.9.8"));
  assert(isVersionAtLeast("2.9.9", "2.9.8"));
  assertFalse(isVersionAtLeast("2.9.7", "2.9.8"));
  assertFalse(isVersionAtLeast("2.9.6", "2.9.8"));
});

Deno.test("the required minimum covers the compromised eMudhra roots", () => {
  // Deno 2.9.8 is the first release whose compiled-in trust store drops the
  // emSign / Comodo roots affected by the October 2026 intermediate CA key
  // compromise. Lowering this constant would silently reintroduce the issue.
  assert(isVersionAtLeast(MINIMUM_DENO_VERSION, "2.9.8"));
});

Deno.test("checkRuntimeSecurity reports the running Deno", () => {
  const status = checkRuntimeSecurity();
  assertEquals(status.version, Deno.version.deno);
  assertEquals(status.minimum, MINIMUM_DENO_VERSION);
  assertEquals(status.ok, isVersionAtLeast(Deno.version.deno, MINIMUM_DENO_VERSION));
});
