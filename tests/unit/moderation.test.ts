import { assertEquals, assertThrows } from "@std/assert";
import { ConfigSchema } from "../../src/config/schema.ts";
import { hasEncryptionMarker, parseScannerOutput, shouldScanBlob } from "../../src/moderation/scan.ts";

const config = ConfigSchema.parse({ moderation: { enabled: true } }).moderation;

Deno.test("moderation config defaults to background-safe quarantine", () => {
  assertEquals(config.enabled, true);
  assertEquals(config.threshold, 0.8);
  assertEquals(config.scanImages, true);
  assertEquals(config.scanVideos, true);
  assertEquals(config.concurrency, 1);
  assertEquals(config.onFlag, "quarantine");
});

Deno.test("moderation scans only public image and video MIME types", () => {
  assertEquals(shouldScanBlob({ type: "image/png", nip94: null }, config), true);
  assertEquals(shouldScanBlob({ type: "video/mp4", nip94: null }, config), true);
  assertEquals(shouldScanBlob({ type: "application/octet-stream", nip94: null }, config), false);
  assertEquals(shouldScanBlob({ type: null, nip94: null }, config), false);
  assertEquals(shouldScanBlob({ type: "audio/mpeg", nip94: null }, config), false);
  assertEquals(shouldScanBlob({ type: "text/plain", nip94: null }, config), false);
});

Deno.test("encrypted media markers and disabled media classes pass through", () => {
  const encrypted = { type: "image/png", nip94: [["encryption", "nip44"]] as [string, string][] };
  assertEquals(hasEncryptionMarker(encrypted.nip94), true);
  assertEquals(shouldScanBlob(encrypted, config), false);

  assertEquals(shouldScanBlob({ type: "image/png", nip94: null }, { ...config, scanImages: false }), false);
  assertEquals(shouldScanBlob({ type: "video/mp4", nip94: null }, { ...config, scanVideos: false }), false);
  assertEquals(shouldScanBlob({ type: "image/png", nip94: null }, { ...config, enabled: false }), false);
});

Deno.test("scanner output parsing validates and sorts labels", () => {
  const result = parseScannerOutput(JSON.stringify({
    score: 0.91,
    labels: [
      { class: "FEMALE_BREAST_EXPOSED", score: 0.71 },
      { class: "FEMALE_GENITALIA_EXPOSED", score: 0.91 },
    ],
    detail: "image",
  }));
  assertEquals(result.score, 0.91);
  assertEquals(result.labels[0].class, "FEMALE_GENITALIA_EXPOSED");
  assertEquals(result.detail, "image");
});

Deno.test("scanner output parsing rejects malformed scores", () => {
  assertThrows(() => parseScannerOutput("not json"), Error, "invalid JSON");
  assertThrows(() => parseScannerOutput('{"score":1.2}'), Error, "between 0 and 1");
  assertThrows(() => parseScannerOutput('{"score":"high"}'), Error, "between 0 and 1");
});
