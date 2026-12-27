import { assertEquals } from "@std/assert";
import { encodeBase64Url } from "@std/encoding/base64url";
import { join } from "@std/path";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { nip19 } from "nostr-tools";
import { ConfigSchema } from "../../src/config/schema.ts";
import { initDb } from "../../src/db/client.ts";
import { buildApp } from "../../src/server.ts";
import { LocalStorage } from "../../src/storage/local.ts";

const blockedSecretKey = generateSecretKey();
const blockedPubkey = getPublicKey(blockedSecretKey);

function authHeader(type: "upload" | "media"): string {
  const now = Math.floor(Date.now() / 1000);
  const event = finalizeEvent(
    {
      kind: 24242,
      created_at: now,
      tags: [["t", type], ["expiration", String(now + 600)]],
      content: `Blocked ${type} test`,
    },
    blockedSecretKey,
  );
  return `Nostr ${encodeBase64Url(new TextEncoder().encode(JSON.stringify(event)))}`;
}

Deno.test("blocked pubkey is rejected before upload, mirror, and media work", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "blossom_e2e_blocked_" });
  const db = await initDb({ path: join(tmpDir, "test.db") });
  const storage = new LocalStorage(join(tmpDir, "blobs"));
  await storage.setup();
  const config = ConfigSchema.parse({
    publicDomain: "localhost",
    upload: {
      enabled: true,
      requireAuth: true,
      blockedPubkeys: [nip19.npubEncode(blockedPubkey)],
    },
    mirror: { enabled: true, requireAuth: true },
    media: { enabled: true, requireAuth: true, requirePubkeyInRule: false },
  });
  const app = await buildApp(db, storage, config);

  try {
    const preflight = await app.fetch(
      new Request("http://localhost/upload", {
        method: "HEAD",
        headers: {
          Authorization: authHeader("upload"),
          "X-Content-Length": "3",
          "X-Content-Type": "application/octet-stream",
        },
      }),
    );
    assertEquals(preflight.status, 403);
    assertEquals(preflight.headers.get("X-Reason"), "Pubkey is blocked from uploading");

    let uploadCancelled = 0;
    const uploadBody = new ReadableStream<Uint8Array>({
      cancel() {
        uploadCancelled++;
      },
    });
    const upload = await app.fetch(
      new Request("http://localhost/upload", {
        method: "PUT",
        headers: {
          Authorization: authHeader("upload"),
          "Content-Length": "3",
          "Content-Type": "application/octet-stream",
        },
        body: uploadBody,
      }),
    );
    assertEquals(upload.status, 403);
    assertEquals(uploadCancelled, 1);

    const originalFetch = globalThis.fetch;
    let originFetches = 0;
    globalThis.fetch = () => {
      originFetches++;
      return Promise.reject(new Error("blocked mirror must not fetch"));
    };
    try {
      const mirror = await app.fetch(
        new Request("http://localhost/mirror", {
          method: "PUT",
          headers: {
            Authorization: authHeader("upload"),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ url: "https://example.com/blob" }),
        }),
      );
      assertEquals(mirror.status, 403);
      assertEquals(originFetches, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }

    const media = await app.fetch(
      new Request("http://localhost/media", {
        method: "HEAD",
        headers: {
          Authorization: authHeader("media"),
          "X-Content-Length": "3",
          "X-Content-Type": "image/png",
        },
      }),
    );
    assertEquals(media.status, 403);
  } finally {
    db.close();
    await Deno.remove(tmpDir, { recursive: true });
  }
});
