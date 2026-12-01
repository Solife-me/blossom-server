import type { AppStoreServerAPIClient } from "@apple/app-store-server-library";
import type { Client } from "@libsql/client";
import { applyAppleNotification } from "./notifications.ts";
import { startAppleSubscriptionPolling } from "./subscription-polling.ts";
import type { AppleConfig, AppleVerifier } from "./verification.ts";

const DAY_MS = 86_400_000;
const OVERLAP_MS = 15 * 60_000;
const POLL_MS = 5 * 60_000;

type NotificationHistoryApi = Pick<AppStoreServerAPIClient, "getNotificationHistory">;

/** Recover missed signed notifications, including purchases never submitted by the client. */
export async function reconcileAppleNotifications(
  db: Client,
  apple: AppleConfig,
  verifier: AppleVerifier,
  api: NotificationHistoryApi,
  now = Date.now(),
) {
  const { rows: [cursor] } = await db.execute({
    sql: "SELECT through_ms FROM quota_apple_history_cursor WHERE environment = ?",
    args: [apple.environment],
  });
  const earliest = now - (apple.environment === "Sandbox" ? 29 : 179) * DAY_MS;
  const start = Math.max(earliest, cursor ? Number(cursor.through_ms) - OVERLAP_MS : earliest);
  const end = now - 60_000;
  if (start >= end) return;

  // Checkpoint each completed window. A failing page leaves that window
  // replayable, and applying the same signed event is safe.
  for (let startDate = start; startDate < end;) {
    const endDate = Math.min(end, startDate + 7 * DAY_MS);
    let page: string | null = null;
    do {
      const response = await api.getNotificationHistory(page, { startDate, endDate });
      for (const item of response.notificationHistory ?? []) {
        if (!item.signedPayload) throw new Error("Apple notification history item has no signed payload");
        await applyAppleNotification(db, apple, verifier, item.signedPayload);
      }
      if (response.hasMore && (!response.paginationToken || response.paginationToken === page)) {
        throw new Error("Apple notification history pagination stalled");
      }
      page = response.hasMore ? response.paginationToken! : null;
    } while (page);
    await db.execute({
      sql: `INSERT INTO quota_apple_history_cursor (environment, through_ms) VALUES (?, ?)
        ON CONFLICT (environment) DO UPDATE SET through_ms = MAX(through_ms, excluded.through_ms)`,
      args: [apple.environment, endDate],
    });
    startDate = endDate;
  }
}

export function startAppleReconciliation(
  db: Client,
  apple: AppleConfig,
  verifier: AppleVerifier,
  api: NotificationHistoryApi & Pick<AppStoreServerAPIClient, "getAllSubscriptionStatuses">,
) {
  const stopSubscriptionPolling = startAppleSubscriptionPolling(db, apple, verifier, api);
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  const run = async () => {
    try {
      await reconcileAppleNotifications(db, apple, verifier, api);
    } catch (err) {
      // The API client owns the credentials and request details.
      console.warn("[storage] App Store notification reconciliation failed:", err instanceof Error ? err.name : "unknown error");
    } finally {
      if (!stopped) timer = setTimeout(run, POLL_MS);
    }
  };
  timer = setTimeout(run, 1_000);
  return () => {
    stopped = true;
    clearTimeout(timer);
    stopSubscriptionPolling();
  };
}
