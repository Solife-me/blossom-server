import { NotificationTypeV2, Status, Subtype } from "@apple/app-store-server-library";
import type { Client } from "@libsql/client";
import { z } from "zod";
import { appleTimestamp, appleTransactionId, STORAGE_PRODUCT_ID, SUBSCRIPTION_PRODUCTS } from "./catalog.ts";
import type { AppleConfig, AppleVerifier } from "./verification.ts";
import { applyAppleRefund } from "../quota/apple-purchases.ts";
import { parseSubscriptionPeriod, recordSubscriptionPeriod, subscriptionStatus } from "../quota/apple-subscriptions.ts";

export class InvalidAppleNotification extends Error {}

async function decodeNotification(apple: AppleConfig, verifier: AppleVerifier, signedPayload: string) {
  const notice = await verifier.verifyAndDecodeNotification(signedPayload);
  const signedTransaction = notice.data?.signedTransactionInfo;
  if (!signedTransaction) return;
  const isRefund = notice.notificationType === NotificationTypeV2.REFUND;
  const refundReversed = notice.notificationType === NotificationTypeV2.REFUND_REVERSED;
  if (!apple.subscriptions && !isRefund && !refundReversed) return;

  const transaction = await verifier.verifyAndDecodeTransaction(signedTransaction);
  if (transaction.productId === STORAGE_PRODUCT_ID && (isRefund || refundReversed)) {
    return {
      kind: "pilot",
      transactionId: appleTransactionId.parse(transaction.transactionId),
      signedAt: appleTimestamp.parse(notice.signedDate),
      revoked: isRefund,
    } as const;
  }
  if (!apple.subscriptions || !transaction.productId || !SUBSCRIPTION_PRODUCTS.has(transaction.productId)) return;

  const period = parseSubscriptionPeriod(transaction, apple);
  let status = notice.data?.status;
  if (isRefund || notice.notificationType === NotificationTypeV2.REVOKE) status = Status.REVOKED;
  if (refundReversed && status === undefined) status = Status.ACTIVE;
  const verifiedStatus = z.enum(Status).parse(status);
  const signedRenewal = notice.data?.signedRenewalInfo;
  const renewal = signedRenewal ? await verifier.verifyAndDecodeRenewalInfo(signedRenewal) : undefined;
  const result = subscriptionStatus(period, {
    signedAt: appleTimestamp.parse(notice.signedDate),
    value: verifiedStatus,
    renewal,
    refundReversed,
  });
  if (result.willAutoRenew === null && notice.notificationType === NotificationTypeV2.DID_CHANGE_RENEWAL_STATUS) {
    if (notice.subtype === Subtype.AUTO_RENEW_DISABLED) result.willAutoRenew = 0;
    if (notice.subtype === Subtype.AUTO_RENEW_ENABLED) result.willAutoRenew = 1;
  }
  return { kind: "subscription", period, status: result } as const;
}

export async function applyAppleNotification(db: Client, apple: AppleConfig, verifier: AppleVerifier, signedPayload: string) {
  let event: Awaited<ReturnType<typeof decodeNotification>>;
  try {
    event = await decodeNotification(apple, verifier, signedPayload);
  } catch (err) {
    throw new InvalidAppleNotification("Invalid App Store Server notification", { cause: err });
  }

  if (event?.kind === "pilot") await applyAppleRefund(db, event.transactionId, event.signedAt, event.revoked);
  if (event?.kind === "subscription") await recordSubscriptionPeriod(db, event.period, event.status);
}
