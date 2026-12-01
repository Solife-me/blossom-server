import { InAppOwnershipType, Status, TransactionReason, Type } from "@apple/app-store-server-library";
import type { Client } from "@libsql/client";
import { z } from "zod";
import { appleAccountToken, appleEnvironment, appleTimestamp, appleTransactionId, SUBSCRIPTION_PRODUCTS, TASKIFY_BUNDLE_ID } from "../apple/catalog.ts";
import type { AppleConfig } from "../apple/verification.ts";
import { nowSeconds, StoragePolicyError, storedBytes, withBlobMutation } from "./storage.ts";

const periodSchema = z.object({
  bundleId: z.literal(TASKIFY_BUNDLE_ID),
  environment: appleEnvironment,
  productId: z.string(),
  type: z.literal(Type.AUTO_RENEWABLE_SUBSCRIPTION),
  inAppOwnershipType: z.literal(InAppOwnershipType.PURCHASED),
  subscriptionGroupIdentifier: z.string(),
  quantity: z.literal(1).optional(),
  transactionReason: z.enum(TransactionReason).optional(),
  transactionId: appleTransactionId,
  originalTransactionId: appleTransactionId,
  appAccountToken: appleAccountToken.optional(),
  purchaseDate: appleTimestamp,
  signedDate: appleTimestamp,
  expiresDate: appleTimestamp,
  isUpgraded: z.boolean().optional(),
  revocationDate: appleTimestamp.optional(),
}).refine((period) => period.expiresDate > period.purchaseDate);

const renewalSchema = z.object({
  environment: appleEnvironment,
  originalTransactionId: appleTransactionId,
  appAccountToken: appleAccountToken.optional(),
  autoRenewStatus: z.union([z.literal(0), z.literal(1)]).optional(),
  gracePeriodExpiresDate: appleTimestamp.optional(),
});

type Period = z.infer<typeof periodSchema>;
type State = "active" | "grace_period" | "billing_retry" | "expired" | "revoked";

export function parseSubscriptionPeriod(input: unknown, apple: AppleConfig) {
  const period = periodSchema.parse(input);
  if (
    period.environment !== apple.environment || period.subscriptionGroupIdentifier !== apple.subscriptions?.groupId ||
    !SUBSCRIPTION_PRODUCTS.has(period.productId)
  ) throw new Error("Unexpected Apple subscription identity");
  return period;
}

export async function subscriptionOffers(db: Client, apple: AppleConfig) {
  if (!apple.subscriptions || !apple.salesEnabled) return [];
  const planIds = [...new Set([...SUBSCRIPTION_PRODUCTS.values()].map((product) => product.planId))];
  const { rows } = await db.execute({
    sql: `SELECT id, name, bytes FROM quota_tiers WHERE id IN (${planIds.map(() => "?").join(", ")})`,
    args: planIds,
  });
  return [...SUBSCRIPTION_PRODUCTS].flatMap(([productId, product]) => {
    const plan = rows.find((row) => row.id === product.planId && row.bytes === product.bytes);
    return plan ? [{ productId, ...product, planName: String(plan.name) }] : [];
  });
}

export async function prepareSubscriptionCheckout(db: Client, apple: AppleConfig, pubkey: string, productId: string, serverLimit?: number) {
  const offer = (await subscriptionOffers(db, apple)).find((item) => item.productId === productId);
  if (!offer) return;
  if (serverLimit !== undefined && await storedBytes(db) >= serverLimit) {
    const { rows: [current] } = await db.execute({
      sql: `SELECT bytes FROM quota_current_apple_subscription WHERE pubkey = ?
        AND state IN ('active', 'grace_period') AND expires_at / 1000 > ?`,
      args: [pubkey, nowSeconds()],
    });
    if (Number(current?.bytes ?? 0) < offer.bytes) throw new StoragePolicyError("server_capacity");
  }
  const [, account] = await db.batch([
    {
      sql: `INSERT OR IGNORE INTO quota_apple_accounts (pubkey, token, created_at)
        SELECT ?, ?, ? FROM quota_tiers WHERE id = ? AND bytes = ?`,
      args: [pubkey, crypto.randomUUID(), Date.now(), offer.planId, offer.bytes],
    },
    {
      sql: `SELECT a.token FROM quota_apple_accounts AS a JOIN quota_tiers AS t ON t.id = ? AND t.bytes = ?
        WHERE a.pubkey = ?`,
      args: [offer.planId, offer.bytes, pubkey],
    },
  ], "write");
  if (account.rows[0]) return { appAccountToken: String(account.rows[0].token) };
}

interface SubscriptionStatus {
  state: State;
  signedAt: number;
  expiresAt: number;
  willAutoRenew: number | null;
}

export function subscriptionStatus(
  period: Period,
  status?: { signedAt: number; value: Status; renewal: unknown; refundReversed?: boolean },
): SubscriptionStatus {
  const renewal = status?.renewal === undefined ? undefined : renewalSchema.parse(status.renewal);
  if (
    renewal && (renewal.originalTransactionId !== period.originalTransactionId || renewal.environment !== period.environment ||
      (renewal.appAccountToken && period.appAccountToken && renewal.appAccountToken !== period.appAccountToken))
  ) throw new Error("Apple renewal info does not match the subscription transaction");

  let state: State = "active";
  let expiresAt = period.expiresDate;
  let signedAt = status?.signedAt ?? 0;
  if (period.revocationDate && !status?.refundReversed || status?.value === Status.REVOKED) {
    state = "revoked";
    signedAt = status?.signedAt ?? period.revocationDate ?? period.signedDate;
    expiresAt = Math.min(expiresAt, period.revocationDate ?? signedAt);
  } else if (period.isUpgraded) {
    state = "expired";
    signedAt = status?.signedAt ?? period.signedDate;
    expiresAt = Math.min(expiresAt, period.signedDate);
  } else if (status?.value === Status.BILLING_GRACE_PERIOD) {
    if (renewal?.gracePeriodExpiresDate === undefined || renewal.gracePeriodExpiresDate < expiresAt) {
      throw new Error("Apple grace period has no verified cutoff");
    }
    state = "grace_period";
    expiresAt = renewal.gracePeriodExpiresDate;
  } else if (status?.value === Status.BILLING_RETRY) {
    state = "billing_retry";
  } else if (status?.value === Status.EXPIRED) {
    state = "expired";
  }
  return { state, signedAt, expiresAt, willAutoRenew: renewal?.autoRenewStatus ?? null };
}

/**
 * Bind a lineage and record its verified period in a single database write.
 * Tokenless notifications can arrive before binding. Until then their periods
 * have no owner and never appear in the current-allowance view.
 */
export async function recordSubscriptionPeriod(
  db: Client,
  period: Period,
  status: SubscriptionStatus,
  caller?: { source: "client" | "poll"; account: string },
) {
  const source = caller?.source ?? "notification";
  const account = caller?.account ?? null;
  const { environment, originalTransactionId: originalId, transactionId, appAccountToken: token } = period;
  const product = SUBSCRIPTION_PRODUCTS.get(period.productId)!;

  const results = await withBlobMutation(db, () =>
    db.batch([
      {
        sql: `INSERT OR IGNORE INTO quota_apple_subscription_owners (environment, original_id, pubkey)
        SELECT ?, ?, pubkey FROM quota_apple_accounts WHERE token = ? AND ? != 'poll' AND (? IS NULL OR pubkey = ?)`,
        args: [environment, originalId, token ?? null, source, account, account],
      },
      {
        sql: `INSERT INTO quota_apple_subscription_periods
        (environment, transaction_id, original_id, product_id, plan_id, plan_name, bytes, purchased_at,
         transaction_signed_at, status_signed_at, state, expires_at, will_auto_renew)
        SELECT :environment, :transactionId, :originalId, :productId, :planId,
          COALESCE((SELECT name FROM quota_tiers WHERE id = :planId AND bytes = :bytes), :planName),
          :bytes, :purchaseDate, :transactionSignedAt, :statusSignedAt, :state, :expiresAt, :willAutoRenew
        WHERE CASE WHEN :token IS NOT NULL THEN EXISTS (
          SELECT 1 FROM quota_apple_accounts AS a JOIN quota_apple_subscription_owners AS o USING (pubkey)
          WHERE a.token = :token AND o.environment = :environment AND o.original_id = :originalId
            AND (:account IS NULL OR a.pubkey = :account)
        ) WHEN :account IS NOT NULL THEN (:source = 'poll' OR :isRenewal) AND EXISTS (
          SELECT 1 FROM quota_apple_subscription_owners
          WHERE environment = :environment AND original_id = :originalId AND pubkey = :account
        ) ELSE 1 END
        ON CONFLICT (environment, transaction_id) DO UPDATE SET
          transaction_signed_at = MAX(transaction_signed_at, excluded.transaction_signed_at),
          status_signed_at = excluded.status_signed_at,
          state = excluded.state,
          expires_at = excluded.expires_at,
          will_auto_renew = COALESCE(excluded.will_auto_renew, will_auto_renew)
        WHERE original_id = excluded.original_id AND product_id = excluded.product_id
          AND CASE WHEN :source = 'poll' THEN
            excluded.status_signed_at > status_signed_at
            AND excluded.status_signed_at >= transaction_signed_at
            AND excluded.transaction_signed_at >= transaction_signed_at
          ELSE
            excluded.status_signed_at > status_signed_at
            OR (excluded.status_signed_at = status_signed_at AND excluded.state = 'revoked' AND state != 'revoked')
            OR (status_signed_at = 0 AND excluded.status_signed_at = 0 AND excluded.transaction_signed_at > transaction_signed_at)
          END`,
        args: {
          environment,
          transactionId,
          originalId,
          productId: period.productId,
          planId: product.planId,
          planName: product.planName,
          bytes: product.bytes,
          purchaseDate: period.purchaseDate,
          transactionSignedAt: period.signedDate,
          statusSignedAt: status.signedAt,
          state: status.state,
          expiresAt: status.expiresAt,
          willAutoRenew: status.willAutoRenew,
          token: token ?? null,
          account,
          source,
          isRenewal: Number(period.transactionReason === TransactionReason.RENEWAL),
        },
      },
      // A client may submit a newer copy of the transaction without renewal
      // information. Preserve that observation even when lifecycle state wins.
      ...(source === "client"
        ? [{
          sql: `UPDATE quota_apple_subscription_periods SET transaction_signed_at = :signedAt
        WHERE environment = :environment AND transaction_id = :transactionId
          AND original_id = :originalId AND product_id = :productId AND transaction_signed_at < :signedAt
          AND EXISTS (
            SELECT 1 FROM quota_apple_subscription_owners AS o JOIN quota_apple_accounts AS a USING (pubkey)
            WHERE o.environment = :environment AND o.original_id = :originalId AND o.pubkey = :account
              AND (a.token = :token OR (:token IS NULL AND :isRenewal))
          )`,
          args: {
            environment,
            transactionId,
            originalId,
            productId: period.productId,
            signedAt: period.signedDate,
            account,
            token: token ?? null,
            isRenewal: Number(period.transactionReason === TransactionReason.RENEWAL),
          },
        }]
        : []),
      {
        sql: `SELECT o.pubkey AS owner, a.pubkey AS token_owner, p.expires_at FROM (SELECT 1)
        LEFT JOIN quota_apple_subscription_owners AS o ON o.environment = ? AND o.original_id = ?
        LEFT JOIN quota_apple_accounts AS a ON a.token = ?
        LEFT JOIN quota_apple_subscription_periods AS p ON p.environment = ? AND p.transaction_id = ? AND p.original_id = ?`,
        args: [environment, originalId, token ?? null, environment, transactionId, originalId],
      },
    ], "write"));
  if (source !== "client") return;
  const row = results.at(-1)!.rows[0];
  if ((row.owner && row.owner !== account) || (row.token_owner && row.token_owner !== account)) return { code: "account_mismatch" } as const;
  if (row.owner !== account || (token ? row.token_owner !== account : period.transactionReason !== TransactionReason.RENEWAL) || row.expires_at === null) {
    return { code: "invalid_transaction" } as const;
  }
  return { transactionId, paidThrough: Math.floor(Number(row.expires_at) / 1000) };
}
