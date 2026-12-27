import type { InStatement } from "@libsql/client";

/**
 * Rebuild one capacity bucket in the same write batch as its purchase or
 * refund. A bucket is keyed by plan and bytes, as in the original Lightning
 * checkout. Attachment protection timestamps are independent commitments.
 */
export function replayPrepaidPurchase(provider: "lightning" | "apple", purchaseId: string): InStatement[] {
  return [
    {
      // Existing buckets were captured at migration. For a new bucket, carry
      // the best legacy grant just as the original prepaid checkout did.
      sql: `INSERT OR IGNORE INTO quota_prepaid_baseline (pubkey, plan_id, bytes, plan_name, paid_through, carried_order_id)
        SELECT p.pubkey, p.plan_id, p.bytes, p.plan_name, COALESCE(legacy.paid_through, 0), legacy.id
        FROM quota_purchase_events AS p
        LEFT JOIN quota_orders AS legacy ON legacy.pubkey = p.pubkey AND legacy.id = (
          SELECT id FROM quota_orders
          WHERE pubkey = p.pubkey AND plan_id = p.plan_id AND bytes = p.bytes
            AND quantity IS NULL AND paid_through IS NOT NULL
          ORDER BY paid_through DESC, id LIMIT 1
        )
        WHERE p.provider = ? AND p.purchase_id = ? AND p.in_prepaid = 1`,
      args: [provider, purchaseId],
    },
    {
      sql: `WITH RECURSIVE
        baseline AS (
          SELECT b.* FROM quota_prepaid_baseline AS b
          JOIN quota_purchase_events AS p USING (pubkey, plan_id, bytes)
          WHERE p.provider = ? AND p.purchase_id = ? AND p.in_prepaid = 1
        ),
        active AS (
          SELECT p.plan_name, p.confirmed_at, p.duration_seconds,
            ROW_NUMBER() OVER (ORDER BY p.confirmed_at, p.id) AS position
          FROM quota_purchase_events AS p
          JOIN baseline USING (pubkey, plan_id, bytes)
          LEFT JOIN quota_apple_refund_state AS r ON p.provider = 'apple' AND r.transaction_id = p.purchase_id
          WHERE p.in_prepaid = 1 AND COALESCE(r.revoked, 0) = 0
        ),
        timeline(position, plan_name, paid_through) AS (
          SELECT 0, plan_name, paid_through FROM baseline
          UNION ALL
          SELECT a.position, a.plan_name, MAX(t.paid_through, a.confirmed_at) + a.duration_seconds
          FROM timeline AS t JOIN active AS a ON a.position = t.position + 1
        )
        INSERT INTO quota_prepaid_storage (pubkey, plan_id, bytes, plan_name, paid_through, carried_order_id)
        SELECT b.pubkey, b.plan_id, b.bytes, t.plan_name, t.paid_through, b.carried_order_id
        FROM baseline AS b CROSS JOIN timeline AS t ORDER BY t.position DESC LIMIT 1
        ON CONFLICT (pubkey, plan_id, bytes) DO UPDATE SET plan_name = excluded.plan_name, paid_through = excluded.paid_through`,
      args: [provider, purchaseId],
    },
  ];
}
