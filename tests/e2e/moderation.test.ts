import { assert, assertEquals } from "@std/assert";
import { encodeHex } from "@std/encoding/hex";
import { join } from "@std/path";
import { ConfigSchema } from "../../src/config/schema.ts";
import { initDb } from "../../src/db/client.ts";
import { deleteBlob, getBlob, insertBlob } from "../../src/db/blobs.ts";
import { enqueueModeration, getModerationByBlob } from "../../src/db/moderation.ts";
import { runModerationOnce } from "../../src/moderation/background.ts";
import { buildApp } from "../../src/server.ts";
import { LocalStorage } from "../../src/storage/local.ts";

async function putTestBlob(
  storage: LocalStorage,
  hash: string,
  ext: string,
  bytes: Uint8Array,
): Promise<void> {
  const source = join(await Deno.makeTempDir({ prefix: "blossom_mod_source_" }), `source.${ext}`);
  await Deno.writeFile(source, bytes);
  await storage.commitFile(source, hash, ext);
}

function basicAuth(username: string, password: string): string {
  return `Basic ${btoa(`${username}:${password}`)}`;
}

Deno.test("flagging quarantines public media and admin approval restores it", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "blossom_e2e_moderation_" });
  const db = await initDb({ path: join(tmpDir, "test.db") });
  const storage = new LocalStorage(join(tmpDir, "blobs"));
  await storage.setup();
  const config = ConfigSchema.parse({
    dashboard: { enabled: true, username: "admin", password: "secret", lookupRelays: [] },
    moderation: { enabled: true, threshold: 0.8, onFlag: "quarantine" },
  });
  const app = await buildApp(db, storage, config);
  const bytes = new TextEncoder().encode("pretend this is explicit image bytes");
  const hash = encodeHex(await crypto.subtle.digest("SHA-256", bytes));
  await putTestBlob(storage, hash, "png", bytes);
  await insertBlob(db, { sha256: hash, size: bytes.length, type: "image/png", uploaded: 1, nip94: null }, "a".repeat(64));
  await enqueueModeration(db, { blob: hash, pubkey: "a".repeat(64), type: "image/png" });

  try {
    let scanCalls = 0;
    const result = await runModerationOnce(db, storage, config.moderation, {
      scan: () => {
        scanCalls++;
        return Promise.resolve({
          score: 0.96,
          labels: [{ class: "FEMALE_GENITALIA_EXPOSED", score: 0.96 }],
          detail: "image",
        });
      },
    });
    assertEquals(scanCalls, 1);
    assertEquals(result.flagged, 1);
    assertEquals((await getModerationByBlob(db, hash))?.status, "flagged");

    const hidden = await app.fetch(new Request(`http://localhost/${hash}`));
    assertEquals(hidden.status, 404);

    const blockedPage = await app.fetch(
      new Request("http://localhost/admin/scanner", {
        headers: { Authorization: basicAuth("admin", "secret") },
      }),
    );
    assertEquals(blockedPage.status, 200);
    assert((await blockedPage.text()).includes("Background public-media scanner is active"));

    const record = await getModerationByBlob(db, hash);
    const review = await app.fetch(
      new Request(`http://localhost/admin/api/moderation/${record?.id}/media`, {
        headers: { Authorization: basicAuth("admin", "secret") },
      }),
    );
    assertEquals(review.status, 200);
    assertEquals(review.headers.get("Cache-Control"), "no-store");
    assertEquals((await review.arrayBuffer()).byteLength, bytes.length);

    const approve = await app.fetch(
      new Request(`http://localhost/admin/api/moderation/${record?.id}/approve`, {
        method: "POST",
        headers: { Authorization: basicAuth("admin", "secret") },
      }),
    );
    assertEquals(approve.status, 200);

    const visible = await app.fetch(new Request(`http://localhost/${hash}`));
    assertEquals(visible.status, 200);
    assertEquals(await visible.text(), new TextDecoder().decode(bytes));
  } finally {
    db.close();
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("encrypted and non-media blobs are skipped without invoking the scanner", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "blossom_e2e_moderation_skip_" });
  const db = await initDb({ path: join(tmpDir, "test.db") });
  const storage = new LocalStorage(join(tmpDir, "blobs"));
  await storage.setup();
  const config = ConfigSchema.parse({ moderation: { enabled: true } });

  try {
    const cases = [
      { hash: "b".repeat(64), type: "application/octet-stream", nip94: null },
      { hash: "c".repeat(64), type: "image/png", nip94: [["encryption", "nip44"]] as const },
    ];
    for (const item of cases) {
      const bytes = new TextEncoder().encode(item.hash);
      await putTestBlob(storage, item.hash, item.type === "image/png" ? "png" : "", bytes);
      await insertBlob(db, { sha256: item.hash, size: bytes.length, type: item.type, uploaded: 1, nip94: item.nip94 as never }, "d".repeat(64));
      await enqueueModeration(db, { blob: item.hash, pubkey: "d".repeat(64), type: item.type });
    }

    let scanCalls = 0;
    const first = await runModerationOnce(db, storage, config.moderation, {
      scan: () => {
        scanCalls++;
        return Promise.resolve({ score: 0, labels: [], detail: "must not run" });
      },
    });
    const second = await runModerationOnce(db, storage, config.moderation, {
      scan: () => {
        scanCalls++;
        return Promise.resolve({ score: 0, labels: [], detail: "must not run" });
      },
    });
    assertEquals(scanCalls, 0);
    assertEquals(first.skipped + second.skipped, 2);
    assertEquals((await getModerationByBlob(db, cases[0].hash))?.status, "approved");
    assertEquals((await getModerationByBlob(db, cases[1].hash))?.status, "approved");
  } finally {
    db.close();
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("auto-delete removes a newly flagged blob and its metadata", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "blossom_e2e_moderation_delete_" });
  const db = await initDb({ path: join(tmpDir, "test.db") });
  const storage = new LocalStorage(join(tmpDir, "blobs"));
  await storage.setup();
  const config = ConfigSchema.parse({ moderation: { enabled: true, onFlag: "delete" } });
  const hash = "e".repeat(64);
  const bytes = new TextEncoder().encode("new explicit image");
  await putTestBlob(storage, hash, "png", bytes);
  await insertBlob(db, { sha256: hash, size: bytes.length, type: "image/png", uploaded: 1, nip94: null }, "f".repeat(64));
  await enqueueModeration(db, { blob: hash, pubkey: "f".repeat(64), type: "image/png" });

  try {
    const result = await runModerationOnce(db, storage, config.moderation, {
      scan: () => Promise.resolve({ score: 1, labels: [{ class: "ANUS_EXPOSED", score: 1 }], detail: "image" }),
    });
    assertEquals(result.deleted, 1);
    assertEquals(await getBlob(db, hash), null);
    assertEquals(await getModerationByBlob(db, hash), null);
    assertEquals(await storage.has(hash, "png"), false);
    await deleteBlob(db, hash);
  } finally {
    db.close();
    await Deno.remove(tmpDir, { recursive: true });
  }
});
