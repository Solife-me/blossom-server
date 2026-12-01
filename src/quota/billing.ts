import type { Client, Row } from "@libsql/client";
import { z } from "zod";
import type { Config } from "../config/schema.ts";
import { nowSeconds, StoragePolicyError, storedBytes, withBlobMutation, YEAR } from "./storage.ts";

export const OFFER_INTERVALS = ["month", "year"] as const;
export type OfferInterval = typeof OFFER_INTERVALS[number];
export const PLAN_ID_RE = /^(?:legacy-[1-9][0-9]{0,15}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

const MONTH = 30 * 86_400;
const MAX_QUANTITY = { month: 12, year: 5 };
const INVOICE_LIFETIME = 900;
const RECHECK_WINDOW = 7 * 86_400;

export interface StorageTier {
  id: string;
  name: string;
  bytes: number;
  monthlyPriceUsdCents: number | null;
  yearlyPriceUsdCents: number | null;
}

interface OfferTerms {
  interval: OfferInterval;
  priceUsdCents: number;
  bytes: number;
}

interface OfferedPlan extends OfferTerms {
  planId: string;
  planName: string;
}

interface StorageOffer extends OfferedPlan {
  durationSeconds: number;
  maxQuantity: number;
}

type RequestedOffer = OfferTerms & { planId?: string; quantity?: number };

export interface StorageOrder extends OfferedPlan {
  id: string;
  quantity: number;
  totalPriceUsdCents: number;
  durationSeconds: number;
  amountSats: number;
  paymentHash: string;
  invoice: string;
  invoiceExpiresAt: number;
  paidThrough: number | null;
}

type LNbitsConfig = NonNullable<Config["storagePlans"]["lnbits"]>;

export class BillingUnavailableError extends Error {
  constructor() {
    super("Lightning checkout is temporarily unavailable");
  }
}

function orderFromRow(row: Row): StorageOrder {
  const priceUsdCents = Number(row.price_usd_cents);
  const quantity = Number(row.quantity ?? 1);
  return {
    planId: String(row.plan_id),
    planName: String(row.plan_name),
    interval: row.interval as OfferInterval,
    priceUsdCents,
    bytes: Number(row.bytes),
    id: String(row.id),
    quantity,
    totalPriceUsdCents: priceUsdCents * quantity,
    durationSeconds: Number(row.duration_seconds),
    amountSats: Number(row.amount_sats),
    paymentHash: String(row.payment_hash),
    invoice: String(row.invoice),
    invoiceExpiresAt: Number(row.invoice_expires_at),
    paidThrough: row.paid_through === null ? null : Number(row.paid_through),
  };
}

export async function listTiers(db: Client): Promise<StorageTier[]> {
  const result = await db.execute("SELECT * FROM quota_tiers ORDER BY bytes, name, id");
  return result.rows.map((row) => ({
    id: String(row.id),
    name: String(row.name),
    bytes: Number(row.bytes),
    monthlyPriceUsdCents: row.monthly_price_usd_cents === null ? null : Number(row.monthly_price_usd_cents),
    yearlyPriceUsdCents: row.yearly_price_usd_cents === null ? null : Number(row.yearly_price_usd_cents),
  }));
}

export async function listOffers(db: Client): Promise<StorageOffer[]> {
  return (await listTiers(db)).flatMap((tier) =>
    OFFER_INTERVALS.flatMap((interval) => {
      const priceUsdCents = interval === "month" ? tier.monthlyPriceUsdCents : tier.yearlyPriceUsdCents;
      if (priceUsdCents === null) return [];
      return [{
        planId: tier.id,
        planName: tier.name,
        bytes: tier.bytes,
        interval,
        priceUsdCents,
        durationSeconds: interval === "month" ? MONTH : YEAR,
        maxQuantity: MAX_QUANTITY[interval],
      }];
    })
  );
}

export async function saveTier(db: Client, plan: StorageTier, create: boolean): Promise<boolean> {
  const result = await db.execute({
    sql: create
      ? "INSERT INTO quota_tiers (name, bytes, monthly_price_usd_cents, yearly_price_usd_cents, id) VALUES (?, ?, ?, ?, ?)"
      : "UPDATE quota_tiers SET name = ?, bytes = ?, monthly_price_usd_cents = ?, yearly_price_usd_cents = ? WHERE id = ?",
    args: [plan.name, plan.bytes, plan.monthlyPriceUsdCents, plan.yearlyPriceUsdCents, plan.id],
  });
  return result.rowsAffected > 0;
}

export async function removeTier(db: Client, id: string): Promise<boolean> {
  const result = await db.execute({ sql: "DELETE FROM quota_tiers WHERE id = ?", args: [id] });
  return result.rowsAffected > 0;
}

export async function listPaidSubscribers(db: Client, page: number, pageSize: number) {
  const now = nowSeconds();
  const [subscribers, count] = await db.batch([
    {
      sql: `SELECT pubkey, SUM(bytes) AS bytes, MIN(paid_through) AS next_expiry
        FROM quota_paid_capacity WHERE paid_through > ? GROUP BY pubkey
        ORDER BY next_expiry, pubkey LIMIT ? OFFSET ?`,
      args: [now, pageSize, (page - 1) * pageSize],
    },
    { sql: "SELECT COUNT(DISTINCT pubkey) AS total FROM quota_paid_capacity WHERE paid_through > ?", args: [now] },
  ], "read");
  return {
    subscribers: subscribers.rows.map((row) => ({ pubkey: String(row.pubkey), bytes: Number(row.bytes), nextExpiry: Number(row.next_expiry) })),
    total: Number(count.rows[0].total),
  };
}

export async function getOrder(db: Client, pubkey: string, id: string): Promise<StorageOrder | null> {
  const result = await db.execute({ sql: "SELECT * FROM quota_orders WHERE pubkey = ? AND id = ?", args: [pubkey, id] });
  return result.rows[0] ? orderFromRow(result.rows[0]) : null;
}

export async function listOrders(db: Client, pubkey: string): Promise<StorageOrder[]> {
  const result = await db.execute({
    sql: "SELECT * FROM quota_orders WHERE pubkey = ? ORDER BY invoice_expires_at DESC, id LIMIT 100",
    args: [pubkey],
  });
  return result.rows.map(orderFromRow);
}

async function requestLNbits(config: LNbitsConfig, path: string, body?: object): Promise<unknown> {
  try {
    const response = await fetch(`${config.url.replace(/\/$/, "")}/api/v1/payments${path}`, {
      method: body ? "POST" : "GET",
      headers: { "X-Api-Key": config.invoiceKey, ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new BillingUnavailableError();
    }
    return await response.json();
  } catch {
    throw new BillingUnavailableError();
  }
}

const invoiceSchema = z.object({
  payment_hash: z.string().regex(/^[0-9a-f]{64}$/),
  bolt11: z.string().regex(/^ln[a-z0-9]{20,}$/i).max(16_384).optional(),
  payment_request: z.string().regex(/^ln[a-z0-9]{20,}$/i).max(16_384).optional(),
  amount: z.number().int().positive().refine((value) => value % 1000 === 0),
});

const statusSchema = z.object({
  paid: z.boolean(),
  details: z.object({
    payment_hash: z.string(),
    amount: z.number().int().positive(),
  }).optional(),
});

export class OrderConflictError extends Error {
  constructor(message: string, public readonly openOrderId?: string) {
    super(message);
  }
}

export class CheckoutUpgradeRequiredError extends Error {
  constructor() {
    super("Update your client to buy prepaid storage time");
  }
}

export class InvalidCheckoutError extends Error {}

// One invoice creation per account at a time, including retries with a different signed event.
const pendingCreation = new WeakMap<Client, Map<string, Promise<StorageOrder>>>();

export async function createOrder(
  db: Client,
  config: LNbitsConfig,
  pubkey: string,
  id: string,
  requested: RequestedOffer,
  serverLimit?: number,
): Promise<StorageOrder> {
  const requests = pendingCreation.get(db) ?? new Map<string, Promise<StorageOrder>>();
  pendingCreation.set(db, requests);
  const previous = requests.get(pubkey);
  if (previous) {
    await previous.catch(() => {});
    return await createOrder(db, config, pubkey, id, requested, serverLimit);
  }

  const operation = createInvoiceOrder(db, config, pubkey, id, requested, serverLimit);
  requests.set(pubkey, operation);
  try {
    return await operation;
  } finally {
    requests.delete(pubkey);
  }
}

async function createInvoiceOrder(
  db: Client,
  config: LNbitsConfig,
  pubkey: string,
  id: string,
  requested: RequestedOffer,
  serverLimit: number | undefined,
): Promise<StorageOrder> {
  const sameOffer = (offer: OfferedPlan) =>
    (requested.planId === undefined || offer.planId === requested.planId) &&
    offer.interval === requested.interval && offer.priceUsdCents === requested.priceUsdCents && offer.bytes === requested.bytes;
  const previous = await getOrder(db, pubkey, id);
  if (previous && sameOffer(previous) && previous.quantity === (requested.quantity ?? 1)) return previous;
  if (previous) throw new OrderConflictError("This checkout ID was already used for a different offer");
  const { quantity } = requested;
  if (quantity === undefined) throw new CheckoutUpgradeRequiredError();
  const [offer, ambiguous] = (await listOffers(db)).filter(sameOffer);
  if (!offer || ambiguous) throw new OrderConflictError("This offer changed. Refresh storage pricing and try again");
  const totalPriceUsdCents = quantity * offer.priceUsdCents;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > offer.maxQuantity || !Number.isSafeInteger(totalPriceUsdCents)) {
    throw new InvalidCheckoutError(`Choose between 1 and ${offer.maxQuantity} periods at a supported price`);
  }
  const durationSeconds = quantity * offer.durationSeconds;

  const now = nowSeconds();
  const { rows } = await db.execute({
    sql: `SELECT * FROM quota_orders WHERE pubkey = ? AND plan_id = ? AND interval = ? AND paid_through IS NULL
      AND invoice_expires_at > ? ORDER BY invoice_expires_at DESC LIMIT 1`,
    args: [pubkey, offer.planId, offer.interval, now],
  });
  if (rows[0]) {
    const pending = await refreshOrder(db, config, orderFromRow(rows[0]));
    if (!pending.paidThrough) {
      throw new OrderConflictError("An invoice for this offer is already open. Wait for it to expire or pay it", pending.id);
    }
  }

  if (serverLimit !== undefined && await storedBytes(db) >= serverLimit) {
    // Renewing active time for this capacity does not grant more bytes.
    const current = await db.execute({
      sql: `SELECT paid_through FROM quota_paid_capacity WHERE pubkey = ? AND plan_id = ? AND bytes = ?
        ORDER BY legacy_order_id IS NOT NULL, paid_through DESC LIMIT 1`,
      args: [pubkey, offer.planId, offer.bytes],
    });
    if (Number(current.rows[0]?.paid_through ?? 0) <= nowSeconds()) throw new StoragePolicyError("server_capacity");
  }

  const invoiceData = invoiceSchema.safeParse(
    await requestLNbits(config, "", {
      out: false,
      unit: "USD",
      amount: totalPriceUsdCents / 100,
      expiry: INVOICE_LIFETIME,
      memo: `Blossom storage for ${durationSeconds / 86_400} days`,
    }),
  );
  if (!invoiceData.success) throw new BillingUnavailableError();
  const invoice = invoiceData.data.bolt11 ?? invoiceData.data.payment_request;
  if (!invoice) throw new BillingUnavailableError();

  const result: StorageOrder = {
    planId: offer.planId,
    planName: offer.planName,
    interval: offer.interval,
    priceUsdCents: offer.priceUsdCents,
    bytes: offer.bytes,
    id,
    quantity,
    totalPriceUsdCents,
    durationSeconds,
    invoice,
    paymentHash: invoiceData.data.payment_hash,
    amountSats: invoiceData.data.amount / 1000,
    invoiceExpiresAt: now + INVOICE_LIFETIME,
    paidThrough: null,
  };
  await db.execute({
    sql: `INSERT INTO quota_orders
      (id, pubkey, plan_id, plan_name, interval, price_usd_cents, bytes, duration_seconds, amount_sats, payment_hash, invoice, invoice_expires_at, quantity)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      id,
      pubkey,
      offer.planId,
      offer.planName,
      offer.interval,
      offer.priceUsdCents,
      offer.bytes,
      result.durationSeconds,
      result.amountSats,
      result.paymentHash,
      invoice,
      result.invoiceExpiresAt,
      result.quantity,
    ],
  });
  return result;
}

export async function refreshOrder(db: Client, config: LNbitsConfig, order: StorageOrder): Promise<StorageOrder> {
  if (order.paidThrough) return order;
  const status = statusSchema.safeParse(await requestLNbits(config, `/${order.paymentHash}`));
  if (!status.success) throw new BillingUnavailableError();
  if (!status.data.paid) return order;
  const details = status.data.details;
  if (!details || details.payment_hash !== order.paymentHash || details.amount !== order.amountSats * 1000) {
    throw new BillingUnavailableError();
  }
  const confirmedAt = nowSeconds();
  // Both statements run in one write transaction. A repeated check sees a settled
  // order and leaves the entitlement and the order's original result intact.
  const [, result] = await withBlobMutation(db, () =>
    db.batch([
      {
        sql: `INSERT INTO quota_prepaid_storage (pubkey, plan_id, bytes, plan_name, paid_through, carried_order_id)
        SELECT pending.pubkey, pending.plan_id, pending.bytes, pending.plan_name,
          MAX(?, COALESCE(legacy.paid_through, 0)) + pending.duration_seconds, legacy.id
        FROM quota_orders AS pending
        LEFT JOIN quota_orders AS legacy ON legacy.pubkey = pending.pubkey AND legacy.id = (
          SELECT id FROM quota_orders
          WHERE pubkey = pending.pubkey AND plan_id = pending.plan_id AND bytes = pending.bytes
            AND quantity IS NULL AND paid_through IS NOT NULL
          ORDER BY paid_through DESC, id LIMIT 1
        )
        WHERE pending.payment_hash = ? AND pending.quantity IS NOT NULL AND pending.paid_through IS NULL
        ON CONFLICT (pubkey, plan_id, bytes) DO UPDATE SET
          paid_through = MAX(quota_prepaid_storage.paid_through, ?) +
            (SELECT duration_seconds FROM quota_orders WHERE payment_hash = ?),
          plan_name = excluded.plan_name`,
        args: [confirmedAt, order.paymentHash, confirmedAt, order.paymentHash],
      },
      {
        sql: `UPDATE quota_orders AS o
        SET paid_through = CASE
          WHEN o.quantity IS NULL THEN COALESCE(o.paid_through, ? + o.duration_seconds)
          ELSE COALESCE(o.paid_through, (
            SELECT p.paid_through FROM quota_prepaid_storage AS p
            WHERE p.pubkey = o.pubkey AND p.plan_id = o.plan_id AND p.bytes = o.bytes
          ))
        END
        WHERE o.payment_hash = ? RETURNING paid_through`,
        args: [confirmedAt, order.paymentHash],
      },
    ], "write"));
  return { ...order, paidThrough: Number(result.rows[0].paid_through) };
}

/** Reconcile recent invoices even when a client closes checkout or the server restarts. */
export async function reconcileOrders(db: Client, config: LNbitsConfig, cursor?: { expires: number; hash: string }) {
  const result = await db.execute({
    sql: `SELECT * FROM quota_orders WHERE paid_through IS NULL AND invoice_expires_at > ?
          ${cursor ? "AND (invoice_expires_at > ? OR (invoice_expires_at = ? AND payment_hash > ?))" : ""}
          ORDER BY invoice_expires_at, payment_hash LIMIT 25`,
    args: [nowSeconds() - RECHECK_WINDOW, ...(cursor ? [cursor.expires, cursor.expires, cursor.hash] : [])],
  });
  for (const row of result.rows) {
    await refreshOrder(db, config, orderFromRow(row)).catch((err) => {
      if (!(err instanceof BillingUnavailableError)) throw err;
    });
  }
  const last = result.rows.at(-1);
  return result.rows.length === 25 && last ? { expires: Number(last.invoice_expires_at), hash: String(last.payment_hash) } : undefined;
}
