/** @jsxImportSource @hono/hono/jsx */
import type { FC } from "@hono/hono/jsx";
import { npubEncode } from "nostr-tools/nip19";
import type { StorageTier } from "../quota/billing.ts";
import { GB, MB, nowSeconds } from "../quota/storage.ts";
import { AdminLayout, PageHeader, Pagination, Table, Tbody, Td, Th, Thead } from "./layout.tsx";

interface Props {
  enabled: boolean;
  billingEnabled: boolean;
  physicalUsed: number;
  physicalLimit?: number;
  tiers: StorageTier[];
  subscribers: { pubkey: string; bytes: number; nextExpiry: number }[];
  subscriberCount: number;
  subscriberPage: number;
  subscriberPageSize: number;
  grants: { pubkey: string; bytes: number }[];
  saved: boolean;
  error?: string;
}

const fieldClass = "mt-1 w-full rounded border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-white";
const buttonClass = "rounded bg-purple-700 px-3 py-2 text-sm font-medium text-white hover:bg-purple-600";

const TierForm: FC<{ tier?: StorageTier }> = ({ tier }) => (
  <form method="post" action={`/admin/storage/plans/${tier?.id ?? "new"}`} class="grid gap-3 rounded border border-gray-800 p-4">
    {tier
      ? (
        <p class="break-all text-sm text-gray-400">
          Plan ID <code>{tier.id}</code> · {tier.bytes.toLocaleString("en-US")} bytes
        </p>
      )
      : <h3 class="font-semibold">Add a plan</h3>}
    <label>
      Plan name
      <input type="text" name="name" maxlength={60} required value={tier?.name ?? ""} placeholder="1 GB" class={fieldClass} />
    </label>
    <label>
      Additional storage (MB)
      <input type="number" name="megabytes" min="1" step="1" required value={tier ? tier.bytes / MB : ""} placeholder="1000" class={fieldClass} />
    </label>
    <label>
      Monthly price (USD)
      <input type="number" name="monthlyUsd" min="0.01" step="0.01" value={usd(tier?.monthlyPriceUsdCents)} class={fieldClass} />
    </label>
    <label>
      Yearly price (USD)
      <input type="number" name="yearlyUsd" min="0.01" step="0.01" value={usd(tier?.yearlyPriceUsdCents)} class={fieldClass} />
    </label>
    <div class="flex gap-3">
      <button class={buttonClass} type="submit">{tier ? "Save plan" : "Add plan"}</button>
      {tier && <button class="text-sm text-gray-300" name="remove" value="1" type="submit" formnovalidate>Remove plan</button>}
    </div>
  </form>
);

function usd(cents: number | null | undefined): string {
  return cents == null ? "" : (cents / 100).toFixed(2);
}

function formatStorage(bytes: number): string {
  return bytes >= GB ? `${(bytes / GB).toLocaleString("en-US")} GB` : `${(bytes / MB).toLocaleString("en-US")} MB`;
}

const dateFormat = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });

function timeRemaining(expiry: number): string {
  const days = Math.floor((expiry - nowSeconds()) / 86_400);
  return days < 1 ? "Less than a day" : `${days} ${days === 1 ? "day" : "days"}`;
}

export const StoragePlansPage: FC<Props> = (
  { enabled, billingEnabled, physicalUsed, physicalLimit, tiers, subscribers, subscriberCount, subscriberPage, subscriberPageSize, grants, saved, error },
) => (
  <AdminLayout title="Storage plans" section="storage">
    <PageHeader title="Storage plans" subtitle="Set Lightning prices and grant additional storage by Nostr public key." />
    <p class="mb-4 text-sm text-gray-300">
      {(physicalUsed / GB).toLocaleString("en-US", { maximumFractionDigits: 3 })} GB stored
      {physicalLimit === undefined ? "" : ` of ${physicalLimit / GB} GB`}
    </p>
    {saved && <p role="status" class="mb-4 text-green-400">Storage settings saved.</p>}
    {error && <p role="alert" class="mb-4 text-red-400">{error}</p>}
    {enabled
      ? (
        <>
          <h2 class="mb-2 text-lg font-semibold">Lightning offers</h2>
          <p class="mb-4 text-sm text-gray-400">
            {billingEnabled
              ? "LNbits converts the USD price to sats at checkout. Purchases of the same plan and capacity extend its paid time."
              : "Configure an LNbits invoice wallet in server settings to accept payments."}
          </p>
          <p class="mb-4 text-sm text-gray-400">
            Set a monthly price, a yearly price, or both. Leave a price blank to skip that billing period. Changing the storage amount creates a separate
            capacity for new purchases. Existing purchases keep their original storage amount.
          </p>
          <div class="mb-8 grid gap-4 sm:grid-cols-2">
            {tiers.map((tier) => <TierForm key={tier.id} tier={tier} />)}
            <TierForm />
          </div>
          <h2 class="mb-2 text-lg font-semibold">Complimentary grants</h2>
          <p class="mb-4 text-sm text-gray-400">
            A grant adds to both limits until removed. Existing protection dates are honored after removal.
          </p>
          <form method="post" action="/admin/storage/grants" class="mb-4 grid gap-3 rounded border border-gray-800 p-4 sm:grid-cols-2">
            <label>
              Nostr public key
              <input name="pubkey" type="text" placeholder="npub1…" maxlength={64} required class={fieldClass} />
            </label>
            <label>
              Additional storage (MB)
              <input type="number" name="megabytes" min="1" step="1" required class={fieldClass} />
            </label>
            <div>
              <button type="submit" class={buttonClass}>Save grant</button>
            </div>
          </form>
          {grants.length > 0 && (
            <Table>
              <Thead>
                <tr>
                  <Th>Nostr public key</Th>
                  <Th>Additional storage</Th>
                  <Th>Actions</Th>
                </tr>
              </Thead>
              <Tbody>
                {grants.map(({ pubkey, bytes }) => (
                  <tr key={pubkey}>
                    <Td label="Nostr public key" mono>{npubEncode(pubkey)}</Td>
                    <Td label="Additional storage">{bytes / MB} MB</Td>
                    <Td label="Actions">
                      <form method="post" action="/admin/storage/grants">
                        <input type="hidden" name="pubkey" value={pubkey} />
                        <button type="submit" name="remove" value="1" class="text-red-400 hover:text-red-300">Remove grant</button>
                      </form>
                    </Td>
                  </tr>
                ))}
              </Tbody>
            </Table>
          )}
        </>
      )
      : <p class="mb-8 text-sm text-gray-400">Enable storage plans in the server settings to manage offers and grants.</p>}
    <section class="my-8" aria-labelledby="subscribers-heading">
      <h2 id="subscribers-heading" class="mb-2 text-lg font-semibold">Active paid subscribers</h2>
      {subscriberCount > 0
        ? (
          <>
            <Table>
              <Thead>
                <tr>
                  <Th>Nostr public key</Th>
                  <Th>Paid storage</Th>
                  <Th>Time to next expiry</Th>
                  <Th>Next plan expiry (UTC)</Th>
                </tr>
              </Thead>
              <Tbody>
                {subscribers.map(({ pubkey, bytes, nextExpiry }) => (
                  <tr key={pubkey}>
                    <Td label="Nostr public key" mono>
                      <a href={`/admin/users/${pubkey}`} class="break-all text-purple-300 hover:underline">{npubEncode(pubkey)}</a>
                    </Td>
                    <Td label="Paid storage">{formatStorage(bytes)}</Td>
                    <Td label="Time to next expiry">{timeRemaining(nextExpiry)}</Td>
                    <Td label="Next plan expiry (UTC)">{dateFormat.format(new Date(nextExpiry * 1000))}</Td>
                  </tr>
                ))}
              </Tbody>
            </Table>
            <Pagination page={subscriberPage} total={subscriberCount} pageSize={subscriberPageSize} baseUrl="/admin/storage" />
          </>
        )
        : <p class="text-sm text-gray-400">There are no active paid subscribers.</p>}
    </section>
  </AdminLayout>
);
