import type { Client, InStatement } from "@libsql/client";
import type { AppleConfig } from "../apple/verification.ts";
import { STORAGE_DURATION_SECONDS, STORAGE_PRODUCT_ID } from "../apple/catalog.ts";
import { checkCheckoutCapacity } from "./billing.ts";
import { replayPrepaidPurchase } from "./purchase-history.ts";
import { nowSeconds, withBlobMutation } from "./storage.ts";

export async function bindAppleEnvironment(db: Client, apple?: AppleConfig) {
  if (apple) {
    await db.execute({
      sql: `INSERT OR IGNORE INTO quota_apple_environment (singleton, environment)
        SELECT 1, ? WHERE ? = 'Production' OR (
          NOT EXISTS (SELECT 1 FROM blobs) AND NOT EXISTS (SELECT 1 FROM quota_orders)
          AND NOT EXISTS (SELECT 1 FROM quota_grants) AND NOT EXISTS (SELECT 1 FROM quota_prepaid_storage)
        )`,
      args: [apple.environment, apple.environment],
    });
  }
  const state = await db.execute("SELECT environment FROM quota_apple_environment WHERE singleton = 1");
  const bound = state.rows[0]?.environment;
  if (!bound && apple?.environment === "Sandbox") throw new Error("App Store sandbox requires a fresh storage database");
  if (bound && bound !== (apple?.environment ?? "Production")) {
    throw new Error("The storage database is bound to a different App Store environment");
  }
}

export async function appleOffers(db: Client, apple: AppleConfig) {
  if (!apple.salesEnabled || apple.planId === undefined || apple.bytes === undefined) return [];
  const { planId, bytes } = apple;
  const { rows } = await db.execute({
    sql: `SELECT COALESCE(o.plan_name, t.name) AS name
      FROM quota_tiers AS t LEFT JOIN quota_apple_offer AS o ON o.product_id = ?
      WHERE t.id = ? AND t.bytes = ? AND (o.product_id IS NULL OR (o.plan_id = t.id AND o.bytes = t.bytes))`,
    args: [STORAGE_PRODUCT_ID, planId, bytes],
  });
  return rows.map((row) => ({
    productId: STORAGE_PRODUCT_ID,
    planId,
    planName: String(row.name),
    bytes,
    durationSeconds: STORAGE_DURATION_SECONDS,
  }));
}

export async function prepareAppleCheckout(db: Client, apple: AppleConfig, pubkey: string, productId: string, serverLimit?: number) {
  if (productId !== STORAGE_PRODUCT_ID || !apple.salesEnabled) return;
  const [offer] = await appleOffers(db, apple);
  if (!offer) return;
  await checkCheckoutCapacity(db, pubkey, offer.planId, offer.bytes, serverLimit);

  // The product's mapping is fixed on first checkout so even later restoration
  // with a stable account token can recover exactly the terms sold.
  const [, , account] = await db.batch([
    {
      sql: `INSERT OR IGNORE INTO quota_apple_offer (product_id, plan_id, plan_name, bytes, duration_seconds)
        SELECT ?, id, name, bytes, ? FROM quota_tiers WHERE id = ? AND bytes = ?`,
      args: [productId, offer.durationSeconds, offer.planId, offer.bytes],
    },
    {
      sql: `INSERT OR IGNORE INTO quota_apple_accounts (pubkey, token, created_at)
        SELECT ?, ?, ? FROM quota_apple_offer AS o JOIN quota_tiers AS t ON t.id = o.plan_id AND t.bytes = o.bytes
        WHERE o.product_id = ? AND o.plan_id = ? AND o.bytes = ?`,
      args: [pubkey, crypto.randomUUID(), Date.now(), productId, offer.planId, offer.bytes],
    },
    {
      sql: `SELECT a.token FROM quota_apple_accounts AS a
        JOIN quota_apple_offer AS o ON o.product_id = ?
        JOIN quota_tiers AS t ON t.id = o.plan_id AND t.bytes = o.bytes
        WHERE a.pubkey = ? AND o.plan_id = ? AND o.bytes = ?`,
      args: [productId, pubkey, offer.planId, offer.bytes],
    },
  ], "write");
  if (account.rows[0]) return { appAccountToken: String(account.rows[0].token) };
}

function refundState(transactionId: string, signedAt: number, revoked: boolean, pubkey?: string): InStatement {
  return {
    sql: `INSERT INTO quota_apple_refund_state (transaction_id, signed_at, revoked)
      SELECT ?, ?, ? ${
      pubkey
        ? `WHERE NOT EXISTS (
        SELECT 1 FROM quota_purchase_events WHERE provider = 'apple' AND purchase_id = ? AND pubkey != ?
      )`
        : ""
    }
      ON CONFLICT (transaction_id) DO UPDATE SET signed_at = excluded.signed_at, revoked = excluded.revoked
      WHERE excluded.signed_at > signed_at OR (excluded.signed_at = signed_at AND excluded.revoked > revoked)`,
    args: [transactionId, signedAt, Number(revoked), ...(pubkey ? [transactionId, pubkey] : [])],
  };
}

export async function applyAppleRefund(db: Client, transactionId: string, signedAt: number, revoked: boolean) {
  await withBlobMutation(db, () => db.batch([refundState(transactionId, signedAt, revoked), ...replayPrepaidPurchase("apple", transactionId)], "write"));
}

interface ApplePurchase {
  transactionId: string;
  appAccountToken: string;
  purchaseDate: number;
  revocationDate?: number;
}

export async function activateApplePurchase(db: Client, pubkey: string, purchase: ApplePurchase) {
  const { transactionId, appAccountToken, purchaseDate, revocationDate } = purchase;
  const account = await db.execute({
    sql: "SELECT pubkey, created_at FROM quota_apple_accounts WHERE token = ?",
    args: [appAccountToken],
  });
  if (!account.rows[0]) return { code: "invalid_transaction" } as const;
  if (account.rows[0].pubkey !== pubkey) return { code: "account_mismatch" } as const;
  // Apple and Blossom each timestamp the checkout. Allow small clock skew.
  if (purchaseDate < Number(account.rows[0].created_at) - 60_000) return { code: "invalid_transaction" } as const;

  const results = await withBlobMutation(db, () =>
    db.batch([
      // A revoked receipt may be the first report of a refund. Use the refund's
      // effective date so an old receipt cannot supersede a later reversal.
      ...(revocationDate === undefined ? [] : [refundState(transactionId, revocationDate, true, pubkey)]),
      {
        sql: `INSERT OR IGNORE INTO quota_purchase_events
        (provider, purchase_id, pubkey, plan_id, bytes, plan_name, duration_seconds, confirmed_at, in_prepaid)
        SELECT 'apple', ?, ?, plan_id, bytes, plan_name, duration_seconds, ?, 1
        FROM quota_apple_offer WHERE product_id = ? AND NOT EXISTS (
          SELECT 1 FROM quota_apple_refund_state WHERE transaction_id = ? AND revoked = 1
        )`,
        args: [transactionId, pubkey, nowSeconds(), STORAGE_PRODUCT_ID, transactionId],
      },
      ...replayPrepaidPurchase("apple", transactionId),
      {
        sql: `SELECT p.pubkey, s.paid_through, r.revoked
        FROM quota_apple_offer AS o
        LEFT JOIN quota_purchase_events AS p ON p.provider = 'apple' AND p.purchase_id = ?
        LEFT JOIN quota_prepaid_storage AS s ON s.pubkey = p.pubkey AND s.plan_id = p.plan_id AND s.bytes = p.bytes
        LEFT JOIN quota_apple_refund_state AS r ON r.transaction_id = ?
        WHERE o.product_id = ?`,
        args: [transactionId, transactionId, STORAGE_PRODUCT_ID],
      },
    ], "write"));
  const result = results.at(-1)!.rows[0];
  if (result?.pubkey && result.pubkey !== pubkey) return { code: "account_mismatch" } as const;
  if (result?.revoked === 1) return { code: "transaction_revoked" } as const;
  if (result?.paid_through == null) return { code: "invalid_transaction" } as const;
  return { transactionId, paidThrough: Number(result.paid_through) };
}
