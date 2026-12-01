import { APIException, Status } from "@apple/app-store-server-library";
import type { AppStoreServerAPIClient, LastTransactionsItem } from "@apple/app-store-server-library";
import type { Client } from "@libsql/client";
import { z } from "zod";
import { parseSubscriptionPeriod, recordSubscriptionPeriod, subscriptionStatus } from "../quota/apple-subscriptions.ts";
import { appleAccountToken, appleTimestamp, TASKIFY_BUNDLE_ID } from "./catalog.ts";
import type { AppleConfig, AppleVerifier } from "./verification.ts";

const BATCH_SIZE = { Sandbox: 5, Production: 10 };
const MINUTE_MS = 60_000;
const RETRY_MS = 5 * MINUTE_MS;
const statusSchema = z.enum(Status);
const accountToken = appleAccountToken.optional();
type SubscriptionStatusApi = Pick<AppStoreServerAPIClient, "getAllSubscriptionStatuses">;

async function applySubscriptionStatus(
  db: Client,
  apple: AppleConfig,
  verifier: AppleVerifier,
  originalId: string,
  account: string,
  item: LastTransactionsItem,
) {
  if (item.originalTransactionId !== originalId || !item.signedTransactionInfo || !item.signedRenewalInfo) return;
  const period = parseSubscriptionPeriod(await verifier.verifyAndDecodeTransaction(item.signedTransactionInfo), apple);
  if (period.originalTransactionId !== originalId) return;
  const renewal = await verifier.verifyAndDecodeRenewalInfo(item.signedRenewalInfo);
  const status = subscriptionStatus(period, {
    signedAt: appleTimestamp.parse(renewal.signedDate),
    value: statusSchema.parse(item.status),
    renewal,
  });

  // The renewal JWS can contain the account token when the transaction JWS
  // omits it. Either signed token must agree with the existing binding.
  const token = period.appAccountToken ?? accountToken.parse(renewal.appAccountToken);
  await recordSubscriptionPeriod(db, { ...period, appAccountToken: token }, status, { source: "poll", account });
}

/** Poll one bounded batch of due lineages. Empty or failed lookups leave access untouched. */
export async function reconcileAppleSubscriptions(
  db: Client,
  apple: AppleConfig,
  verifier: AppleVerifier,
  api: SubscriptionStatusApi,
  now = Date.now(),
) {
  const groupId = apple.subscriptions?.groupId;
  if (!groupId) return { rateLimited: false, failures: 0 };
  const { rows } = await db.execute({
    sql: `SELECT o.original_id, o.pubkey
      FROM quota_apple_subscription_owners AS o
      LEFT JOIN quota_apple_subscription_polling AS p USING (environment, original_id)
      WHERE o.environment = ? AND COALESCE(p.next_check_ms, 0) <= ?
      ORDER BY COALESCE(p.next_check_ms, 0), o.original_id LIMIT ?`,
    args: [apple.environment, now, BATCH_SIZE[apple.environment]],
  });

  const interval = apple.environment === "Sandbox" ? MINUTE_MS : 5 * MINUTE_MS;
  let failures = 0;
  for (const row of rows) {
    const originalId = String(row.original_id);
    let nextCheck = now + interval;
    let rateLimited = false;
    try {
      const response = await api.getAllSubscriptionStatuses(originalId);
      if (
        response.environment !== apple.environment || response.bundleId !== TASKIFY_BUNDLE_ID ||
        (apple.environment === "Production" && response.appAppleId !== apple.appAppleId)
      ) throw new Error("Mismatched App Store subscription response");
      for (const group of response.data ?? []) {
        if (group.subscriptionGroupIdentifier !== groupId) continue;
        for (const item of group.lastTransactions ?? []) {
          await applySubscriptionStatus(db, apple, verifier, originalId, String(row.pubkey), item);
        }
      }
    } catch (err) {
      failures++;
      nextCheck = now + RETRY_MS;
      rateLimited = err instanceof APIException && err.httpStatusCode === 429;
    }
    await db.execute({
      sql: `INSERT INTO quota_apple_subscription_polling (environment, original_id, next_check_ms) VALUES (?, ?, ?)
        ON CONFLICT (environment, original_id) DO UPDATE SET next_check_ms = MAX(next_check_ms, excluded.next_check_ms)`,
      args: [apple.environment, originalId, nextCheck],
    });
    if (rateLimited) return { rateLimited, failures };
  }
  return { rateLimited: false, failures };
}

export function startAppleSubscriptionPolling(db: Client, apple: AppleConfig, verifier: AppleVerifier, api: SubscriptionStatusApi) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  let delay = MINUTE_MS;
  const run = async () => {
    try {
      const result = await reconcileAppleSubscriptions(db, apple, verifier, api);
      delay = result.rateLimited ? Math.min(delay * 2, 30 * MINUTE_MS) : MINUTE_MS;
      if (result.rateLimited) {
        console.warn(`[storage] App Store subscription status polling rate limited; retrying in ${delay / MINUTE_MS} minutes`);
      } else if (result.failures) {
        console.warn(`[storage] App Store subscription status lookups failed: ${result.failures}`);
      }
    } catch {
      console.warn("[storage] App Store subscription status polling failed");
    } finally {
      if (!stopped) timer = setTimeout(run, delay);
    }
  };
  timer = setTimeout(run, 1_000);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
