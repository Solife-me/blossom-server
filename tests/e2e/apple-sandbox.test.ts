import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { prepareSandboxState, seedSandboxApplePlans } from "../../src/apple/sandbox.ts";
import { ConfigSchema } from "../../src/config/schema.ts";
import { initDb } from "../../src/db/client.ts";
import { appleOffers, bindAppleEnvironment, prepareAppleCheckout } from "../../src/quota/apple-purchases.ts";
import { subscriptionOffers } from "../../src/quota/apple-subscriptions.ts";
import { STORAGE_PRODUCT_ID } from "../../src/apple/catalog.ts";

Deno.test("isolated sandbox starts with Apple offers and its reset leaves production intact", async () => {
  const root = await Deno.makeTempDir();
  const sandboxState = join(root, "sandbox");
  const productionPath = join(root, "production.db");
  const sandboxPath = join(sandboxState, "sandbox.db");
  const { storagePlans: { apple } } = ConfigSchema.parse({
    storagePlans: {
      enabled: true,
      apple: {
        environment: "Sandbox",
        appAppleId: 123456789,
        planId: "legacy-500000000",
        bytes: 500_000_000,
        salesEnabled: true,
        subscriptions: {
          groupId: "123456789",
          issuerId: "c9cfa415-0058-42aa-a9e6-ac0cb475a715",
          keyId: "ABCDEF1234",
          privateKeyPath: "unused.p8",
        },
      },
    },
  });
  const productionApple = { ...apple!, environment: "Production" as const };
  const production = await initDb({ path: productionPath });
  try {
    await bindAppleEnvironment(production, productionApple);
    const now = Date.now();
    const expiresAt = await prepareSandboxState(sandboxState, now);
    const sandbox = await initDb({ path: sandboxPath });
    try {
      await bindAppleEnvironment(sandbox, apple);
      await seedSandboxApplePlans(sandbox, apple!);
      assertEquals((await subscriptionOffers(sandbox, apple!)).length, 6);
      assertEquals((await appleOffers(sandbox, apple!)).length, 1);
      await prepareAppleCheckout(sandbox, apple!, "a".repeat(64), STORAGE_PRODUCT_ID);
      assertEquals((await sandbox.execute("SELECT token FROM quota_apple_accounts")).rows.length, 1);
      await assertRejects(() => bindAppleEnvironment(production, apple), Error, "different App Store environment");
      await assertRejects(() => bindAppleEnvironment(sandbox, productionApple), Error, "different App Store environment");
    } finally {
      sandbox.close();
    }

    const sampleBlob = join(sandboxState, "test-blob");
    await Deno.writeTextFile(sampleBlob, "sandbox");
    assertEquals(await prepareSandboxState(sandboxState, expiresAt - 1), expiresAt);
    assertEquals(await Deno.readTextFile(sampleBlob), "sandbox");

    await prepareSandboxState(sandboxState, expiresAt);
    await assertRejects(() => Deno.stat(sandboxPath), Deno.errors.NotFound);
    await assertRejects(() => Deno.stat(sampleBlob), Deno.errors.NotFound);
    const reset = await initDb({ path: sandboxPath });
    try {
      await bindAppleEnvironment(reset, apple);
      await seedSandboxApplePlans(reset, apple!);
      assertEquals((await reset.execute("SELECT token FROM quota_apple_accounts")).rows.length, 0);
      assertEquals((await subscriptionOffers(reset, apple!)).length, 6);
      assertEquals((await production.execute("SELECT environment FROM quota_apple_environment")).rows[0].environment, "Production");
    } finally {
      reset.close();
    }
  } finally {
    production.close();
    await Deno.remove(root, { recursive: true });
  }
});
