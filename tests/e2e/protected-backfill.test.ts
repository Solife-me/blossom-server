import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { ConfigSchema } from "../../src/config/schema.ts";
import { initDb } from "../../src/db/client.ts";
import { backfillProtectedUploads, PROTECTED_UPLOAD_BACKFILL_ID, YEAR } from "../../src/quota/storage.ts";

Deno.test("protected upload backfill is newest-first, allocation-aware, and one-time", async () => {
  const dir = await Deno.makeTempDir();
  const db = await initDb({ path: join(dir, "test.db") });
  const now = 1_800_000_000;
  const paidThrough = now + 2 * YEAR;
  const existingProtection = now + 3 * YEAR;
  const paidPlanId = "11111111-1111-4111-8111-111111111111";
  const alice = getPublicKey(generateSecretKey());
  const bob = getPublicKey(generateSecretKey());
  const config = ConfigSchema.parse({
    storagePlans: {
      enabled: true,
      freeProtectedBytes: 5,
      freeTotalBytes: 100,
    },
  });

  const insert = async (pubkey: string, name: string, size: number, uploaded: number, protectedUntil?: number) => {
    const hash = name.repeat(64).slice(0, 64);
    await db.execute({ sql: "INSERT INTO blobs (sha256, size, uploaded) VALUES (?, ?, ?)", args: [hash, size, uploaded] });
    await db.execute({
      sql: "INSERT INTO owners (blob, pubkey, protected_until) VALUES (?, ?, ?)",
      args: [hash, pubkey, protectedUntil ?? null],
    });
    return hash;
  };

  try {
    await db.execute({
      sql: "INSERT INTO quota_prepaid_storage (pubkey, plan_id, bytes, plan_name, paid_through) VALUES (?, ?, 10, 'Paid', ?)",
      args: [alice, paidPlanId, paidThrough],
    });
    const alreadyProtected = await insert(alice, "a", 2, now - 80, existingProtection);
    const newest = await insert(alice, "b", 7, now - 1);
    const next = await insert(alice, "c", 2, now - 2);
    const older = await insert(alice, "d", 4, now - 3);
    const noRoom = await insert(alice, "e", 1, now - 4);
    const bobNewest = await insert(bob, "f", 4, now - 1);
    const bobNoRoom = await insert(bob, "1", 3, now - 2);

    assertEquals(await backfillProtectedUploads(db, config, now), {
      status: "completed",
      ownersProtected: 4,
      bytesProtected: 17,
    });

    const protection = async (hash: string) => {
      const { rows } = await db.execute({ sql: "SELECT protected_until FROM owners WHERE blob = ?", args: [hash] });
      return rows[0].protected_until;
    };
    assertEquals(Number(await protection(alreadyProtected)), existingProtection);
    for (const hash of [newest, next, older]) assertEquals(Number(await protection(hash)), paidThrough);
    assertEquals(await protection(noRoom), null);
    assertEquals(Number(await protection(bobNewest)), now + YEAR);
    assertEquals(await protection(bobNoRoom), null);

    // Changing the allocation after completion must not replay the migration.
    config.storagePlans.freeProtectedBytes = 500;
    assertEquals(await backfillProtectedUploads(db, config, now + 86_400), {
      status: "already_completed",
      ownersProtected: 0,
      bytesProtected: 0,
    });
    assertEquals(await protection(noRoom), null);
    assertEquals(await protection(bobNoRoom), null);
    assertEquals(
      Number(
        (await db.execute({
          sql: "SELECT completed_at FROM quota_data_migrations WHERE id = ?",
          args: [PROTECTED_UPLOAD_BACKFILL_ID],
        })).rows[0].completed_at,
      ),
      now,
    );
  } finally {
    db.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("protected upload backfill waits until storage plans are enabled", async () => {
  const dir = await Deno.makeTempDir();
  const db = await initDb({ path: join(dir, "test.db") });
  try {
    const disabled = ConfigSchema.parse({ storagePlans: { enabled: false } });
    assertEquals(await backfillProtectedUploads(db, disabled, 1_800_000_000), {
      status: "disabled",
      ownersProtected: 0,
      bytesProtected: 0,
    });
    assertEquals((await db.execute("SELECT 1 FROM quota_data_migrations")).rows.length, 0);
  } finally {
    db.close();
    await Deno.remove(dir, { recursive: true });
  }
});
