# Storage plans

Enable `storagePlans.enabled` to apply the per-account limits and serve the private Storage API. Enabled upload, media, and mirror endpoints must require BUD-11
authorization. The protected allowance starts at 100 MB within a 500 MB total allowance per Nostr pubkey. All sizes use decimal units. Existing owners count
toward total usage. Use `storagePlans.freeProtectedBytes` and `storagePlans.freeTotalBytes` to change these allowances. In StartOS, set them under **Actions →
Configure Blossom Server → Storage**. Protection is opt-in on upload or through the protection endpoint.

The server cap starts at 500 GB with plans enabled. Set `storagePlans.serverLimitBytes` explicitly to apply a different cap or to enable the cap independently
of per-account plans. The cap counts unique indexed blob payloads, including generated thumbnails. Allow separate disk headroom for staged uploads, filesystem
overhead, the database, and backups. Lowering the cap stops new physical writes when the server is over budget. Existing blobs remain subject to their
protection dates and normal deletion policy. Run one Blossom process per backing storage and database to serialize storage mutations.

Enable the Basic Auth dashboard and open **Storage plans**. Add a named plan for each amount you want to sell. For example, enter 500 MB, 1,000 MB, and 10,000
MB for the 500 MB, 1 GB, and 10 GB plans. Set a monthly price, a yearly price, or both, in USD. Each plan adds its storage to both per-account limits while it
is active. A payment adds up to 12 months (30 days each) or 5 years (365 days each) to the same plan. Unused time carries forward, so buying one month with 15
days left gives the account 45 days of that same capacity. For an expired or new plan, the purchased time begins when Blossom confirms settlement.

Different plans can be active together and their capacity adds up. Plan capacity is identified by the plan ID and purchased byte amount. An administrator can
change prices without affecting paid time. Editing the byte amount makes future purchases of that amount a separate capacity. Previously issued invoices retain
their original terms. At the first prepaid purchase for a matching plan and capacity, the latest settled legacy grant supplies the starting date. Other legacy
grants stay active until their original expiration. A server at its physical capacity can still accept top-ups to an active plan.

**Active paid subscribers** shows one row per Nostr account with an active purchase, its `npub`, total active paid storage, and time to its next paid expiry
along with that timestamp in UTC. To give additional storage without payment, add a **Complimentary grant**. It stays active until an administrator removes it.
When a grant or purchase ends, the allowance changes immediately and existing fixed protection dates are honored. Standard storage continues to use
`storage.rules`.

An active paid plan automatically continues protection for previously protected uploads that fit in the account's protected allowance. Paying for more time
extends that coverage without a per-file request. When capacity is insufficient, existing fixed protection takes priority, then previously protected files are
covered in upload order as capacity allows. Files with expired protection follow the standard inactivity rules until they have coverage again.

Authenticated uploads default to protected storage when they fit the account's protected allowance. An explicit `standard` retention request remains standard.
On the first startup after the protected-upload backfill is installed with storage plans enabled, Blossom protects eligible existing standard uploads newest
first. Files that do not fit are skipped and the remaining allocation can be used by older files. Existing protected dates are never shortened, and the backfill
is recorded so it does not run again.

Configure `storagePlans.lnbits.url` and `invoiceKey` for a dedicated LNbits wallet. LNbits converts USD to sats when it creates a 15-minute invoice. It needs a
Lightning funding source and USD exchange-rate support. Checkout activates on server-confirmed settlement. The server periodically reconciles recent orders and
checks an order on demand when its status is requested.

## Taskify client contract

Send BUD-11 authorization for the standard Blossom endpoints. For `HEAD /upload` and `PUT /upload` use a signed kind 24242 event with the `t=upload`, `x` for
the ciphertext SHA-256, `expiration`, and a `server` tag scoped to the server hostname. Use the same hash in `X-SHA-256`. For HEAD send `X-Content-Type` and
`X-Content-Length`. For PUT send the raw ciphertext and its content type, with `Content-Length` set by the HTTP client.

- Add `["retention","protected"]` to require protected storage. Use `["retention","prefer-protected"]` once the user accepts automatic fallback. Omit the tag
  for a standard upload.
- A tagged success returns `X-Blossom-Retention` (`protected` or `standard`) and, for protected uploads, `X-Blossom-Protected-Until` (Unix seconds). The
  standard JSON blob descriptor still carries the reference. HEAD is a forecast. Read the authoritative headers from the successful PUT before showing a
  protection date. Submit the PUT even if the hash already exists so the authenticated owner and protection can be registered.
- On a policy rejection, use `X-Blossom-Storage-Error`. `protected_quota_exceeded` and `quota_exceeded` are HTTP 429. `server_capacity` and `upload_retry` are
  HTTP 503. Use `X-Reason` only as human-readable context.
- The free and complimentary protected allowance grants up to 365 days. If protection needs capacity from a paid plan, the fixed protection date is the later of
  365 days and that capacity's paid-through date. While a paid plan is active, the reported date also reflects automatic coverage through the applicable
  paid-through date.

For `/api/storage/v1` use a fresh NIP-98 kind 27235 HTTP-auth event in `Authorization: Nostr <base64>`. Sign the exact public absolute URL including the query
string in the `u` tag and the HTTP method in the `method` tag. When sending a body, sign the SHA-256 of the exact body bytes in the `payload` tag. The server
scopes all results to the signing pubkey. Dates in this interface are Unix seconds.

| Endpoint                                       | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/storage/v1`                          | Returns `checkoutVersion: 2`, `serverTime`, `paidPlans: [{planId, planName, bytes, paidThrough, legacyOrderId}]`, and `offers: [{planId, planName, interval, priceUsdCents, bytes, durationSeconds, maxQuantity}]`. `protected` and `total` each carry `usedBytes` and `limitBytes`. Also returns `permanentExtraBytes`, `paidStorage: [{bytes, paidThrough}]` (active capacity), `protectionSeconds`, `renewalWindowSeconds`, and `standardRules: [{type, expiration}]`. |
| `GET /api/storage/v1/blobs?limit=50&cursor=…`  | `{blobs, nextCursor}`. Each blob has `url`, `sha256`, `size`, `type`, `uploaded`, `lastAccessed`, `standardInactivitySeconds` (nullable), `tier`, and `protectedUntil` (nullable). Omit cursor on page one. Pass the opaque cursor unchanged on subsequent pages. The limit can be 1–100.                                                                                                                                                                                 |
| `PUT /api/storage/v1/blobs/:sha256/protection` | Bodyless request to protect an existing standard blob or renew it within 90 days of expiry. Returns `{tier, protectedUntil}` with the current or new date. The server returns 404 for missing or unowned blobs and 429 when protection will exceed the allowance.                                                                                                                                                                                                         |
| `POST /api/storage/v1/orders`                  | JSON body `{requestId, planId, interval, priceUsdCents, bytes, quantity}`. Generate a UUID and reuse it with the same offer and quantity on retry. Returns the order with `id`, `planId`, `planName`, `interval`, `priceUsdCents` (unit price), `bytes`, `quantity`, `totalPriceUsdCents`, `durationSeconds` (total purchased time), `amountSats`, `paymentHash`, `invoice` (BOLT11), `invoiceExpiresAt`, and `paidThrough` (nullable).                                   |
| `GET /api/storage/v1/orders/:id`               | The current order, with settlement checked as needed. A non-null `paidThrough` is the date granted when this order was applied. Fetch the storage summary for the plan's current expiry.                                                                                                                                                                                                                                                                                  |
| `GET /api/storage/v1/orders`                   | `{orders}` containing up to 100 recent orders so a client can resume checkout.                                                                                                                                                                                                                                                                                                                                                                                            |

For protected attachments, `protectedUntil` is the current effective date. Refresh the inventory after checkout to get updated protection dates. For manual
renewal, show the action when the current Unix time in seconds reaches `protectedUntil - renewalWindowSeconds`.

Use `paidPlans` for the current and expired plan cards, keyed by `planId` and `bytes`. A row with a non-null `legacyOrderId` is independently expiring legacy
capacity. Show it separately and exclude it from renewal estimates. The primary row for a plan has `legacyOrderId: null`. Match it to offers by both `planId`
and `bytes`. Estimate a top-up expiry as `max(serverTime, currentPaidThrough) + quantity * offer.durationSeconds` using the primary row's date, or server time
for a new plan. The date is confirmed at settlement and may change if another invoice settles first or the plan expires while checkout is open.

Group offers by `planId` and display `planName` in Taskify. Send the offer's exact interval (`month` or `year`), unit price in USD cents, and bytes. Quantity
must be a positive integer up to the offer's `maxQuantity`. A new checkout without quantity gets `409 checkout_upgrade_required`; existing request IDs and
already issued invoices can still be recovered with their original terms. A `409 checkout_conflict` with `openOrderId` identifies an existing invoice for the
same plan ID and interval, even if a different quantity was requested. Resume that invoice with its original terms. For other checkout conflicts refresh the
available offers before retrying. A `503 billing_unavailable` is retryable. Keep existing checkout state and retry status with a fresh signature after wallet
payment or on app return. Refresh usage after settlement.

Use standard `DELETE /:sha256` with BUD-11 delete authorization to remove the user's ownership and release the corresponding usage. Other owners' references
remain valid.

Blossom lists stored bytes and retention, while Taskify can join the inventory to locally decrypted attachment references using server and ciphertext SHA-256.
Filenames, previews, plaintext and encryption keys stay in Taskify. The inventory includes other clients' blobs uploaded under the same key. If there is no
local match, describe the blob as unmatched and avoid implying it is safe to delete.

See the [Blossom documents](https://github.com/hzrd149/blossom) and [NIP-98](https://github.com/nostr-protocol/nips/blob/master/98.md) for standard endpoint and
auth behavior.

## Taskify App Store purchases

Taskify can sell one non-renewing product, `solife.me.Taskify.Native.blossom.storage.30days`, for the app bundle `solife.me.Taskify.Native`. Each purchase adds
2,592,000 seconds to the mapped plan. Apple and Lightning top-ups for the same plan ID and byte amount carry forward unused time. A first-time Apple activation
starts its term when Blossom confirms the grant, or at the end of any remaining time in that bucket. Retrying a transaction does not add time.

In StartOS, open **Actions → Configure Blossom Server → Storage** and enable storage plans. Create the plan in Blossom Admin, then copy its displayed ID and
exact byte amount along with Taskify's numeric App Store app ID. Leave **Enable New Taskify App Store Sales** off initially. In a YAML installation the
equivalent settings are under `storagePlans.apple` in [config.example.yml](../config.example.yml). The product mapping is saved on the first successful
checkout. Changing the plan ID or its capacity disables new checkouts for this product while existing purchases retain the original terms. Use a separate
product for a different capacity. Disable the sales toggle to pause new sales while keeping activation, restore, and notifications online.

Register `https://<blossom-host>/api/storage/apple/notifications` as the **App Store Server Notifications V2** URL in App Store Connect. The endpoint
authenticates Apple's signed payload and nested transaction. The server pins Apple Root CA G3 and performs online certificate revocation checks, so allow
outbound access to Apple's OCSP responder. Signed-data verification requires no App Store Connect private key. Keep any credentials used for App Store Connect
operations or notification history on the operator side. [Apple PKI](https://www.apple.com/certificateauthority/) and
[App Store Server Notifications](https://developer.apple.com/documentation/appstoreservernotifications).

### Run the sandbox alongside production in StartOS

1. Under **Actions → Configure Blossom Server → Storage**, configure the Taskify App Store app ID and product settings. **Enable New Taskify App Store Sales**
   controls sales on the primary instance.
2. Turn on **Enable Taskify App Store Sandbox Server** and enter a separate HTTPS origin in **Taskify App Store Sandbox URL**, such as
   `https://blossom-sandbox.example.com`. Route that hostname through StartOS or your reverse proxy to the **Taskify Sandbox** API interface (internal port
   3001), forwarding `X-Forwarded-Proto: https`. Keep the existing production origin routed to the primary API. The sandbox uses the same Apple product
   configuration and automatically seeds its plan catalog.
3. Set `https://blossom-sandbox.example.com/api/storage/apple/notifications` as the **Sandbox Server URL** for V2 notifications in App Store Connect. Keep a
   dedicated Production Server URL there. Set `TASKIFY_BLOSSOM_TESTFLIGHT_ORIGIN` in the Taskify archive used for TestFlight or App Review to the sandbox
   origin. The origin must be reachable by review devices over trusted HTTPS.
   [App Store Connect notification URLs](https://developer.apple.com/help/app-store-connect/configure-in-app-purchase-settings/enter-server-urls-for-app-store-server-notifications).
4. Turn off **Enable Taskify App Store Sandbox Server** after review, or leave it running for future tests. Its dedicated SQLite database and blobs are cleared
   when you disable it or after 30 days of retention. Re-enabling or reaching the retention cutoff starts a clean test environment. Use a fresh sandbox purchase
   after a reset. The sandbox stores up to 1 GB of blobs, accepts uploads up to 100 MiB, and uses one upload worker. Service backups contain the production
   volume only.

An existing standalone test installation can keep **Legacy Standalone App Store Sandbox** enabled to continue using its original test database. YAML
installations can run a dedicated test process with `storagePlans.apple.environment: Sandbox` and separate database and blob paths. Each database remains bound
to its Apple environment.

### Rollout

1. Back up the StartOS service volume, including its SQLite database, and verify the upgrade on a copy. The migration preserves existing paid-through dates,
   pending LNbits invoices, and complimentary grants. Refunds affect future capacity calculations while the server honors protection timestamps it already
   issued to individual attachments.
2. Smoke-test the packaged service using the Taskify Sandbox interface. Run a purchase, restore it with the same Nostr identity, check wrong-account rejection,
   and deliver a V2 test notification. Confirm Apple's refund and reversal delivery and verify both the storage summary and existing attachment protection
   dates. Confirm the instance can reach Apple's OCSP responder.
3. Configure production with sales paused, register the production V2 URL, verify delivery, and check the existing Lightning storage summary and invoices.
   Enable sales only after Taskify's production App Store product and the Blossom mapping have been verified.
4. If sales need to stop, turn off the sales toggle and preserve the database and notification URL. Keep the upgraded server online to honor paid receipts. If
   notifications were missed, recover their signed payloads from Apple's notification history and replay them through the configured endpoint.
   [Apple notification delivery and recovery](https://developer.apple.com/documentation/appstoreservernotifications/responding-to-app-store-server-notifications).

## Taskify auto-renewable subscriptions

The App Store products for `solife.me.Taskify.Native` share one subscription group. These suffixes follow `solife.me.Taskify.Native.blossom.storage.`.

| Product suffix    | Billing period |          Bytes | Blossom plan ID                        |
| ----------------- | -------------- | -------------: | -------------------------------------- |
| `standard.yearly` | Year           |  1,000,000,000 | `7ed795c3-c10a-44fc-9e35-2011b45b7a65` |
| `plus.yearly`     | Year           |  5,000,000,000 | `f9c6d33e-a5aa-4f45-9d2c-099945ef9520` |
| `pro.monthly`     | Month          | 10,000,000,000 | `2710c881-a736-4c3f-8ff9-c70564c024fc` |
| `pro.yearly`      | Year           | 10,000,000,000 | `2710c881-a736-4c3f-8ff9-c70564c024fc` |
| `25gb.monthly`    | Month          | 25,000,000,000 | `bfbd2328-5b22-4e47-a441-a3c71e5e3bf9` |
| `25gb.yearly`     | Year           | 25,000,000,000 | `bfbd2328-5b22-4e47-a441-a3c71e5e3bf9` |

Blossom checks the plan ID and exact byte amount before advertising or preparing a sale. Existing renewals and restores use the product's fixed mapping even if
an operator edits the plan. GET `/api/storage/v1` advertises `billingPeriod` for subscriptions and `durationSeconds` for the existing 500 MB pilot.
`appleSubscription` shows the current verified product, state, and cutoff. `willAutoRenew` is null until Blossom receives a verified renewal setting. When sales
are paused, `appleOffers` is empty and the subscription status remains available.

A verified period adds one recurring allowance to the account's Lightning and pilot capacity. An effective tier change replaces that recurring allowance.
Cancellation switches off auto-renewal and preserves the paid period. Verified grace time extends the cutoff, while billing retry without grace grants no
recurring capacity. Changes to capacity preserve attachment protection dates already issued.

### StartOS subscription configuration

1. To offer subscriptions without the pilot, leave the pilot plan ID blank and its byte amount at zero. Enable storage plans and leave new production sales
   paused during setup.
2. In **Actions → Configure Blossom Server → Storage**, set **Taskify App Store App ID**, **Taskify App Store Subscription Group ID**, **App Store Server API
   Issuer ID**, and **App Store Server API Key ID**. Use the app's numeric Apple ID, the numeric ID of the group containing all six products, and the
   credentials for an In-App Purchase API key. For YAML installations use the `storagePlans.apple.subscriptions` settings in
   [config.example.yml](../config.example.yml).
3. Store the matching `.p8` private key in the Blossom service volume at `start9/taskify-app-store-key.p8` so the container can read
   `/data/start9/taskify-app-store-key.p8`. Restrict access to the service and authorized operators. Register `/api/storage/apple/notifications` with App Store
   Connect for hosts reachable by Apple. A private Sandbox test can use outbound reconciliation after initial activation. Allow outbound access to Apple's OCSP
   responder and the App Store Server API for the configured environment.
4. Verify plan IDs and exact capacities in Blossom Admin, the six products and group in App Store Connect, and an actual renewal in sandbox while Taskify is
   closed. Confirm that cancellation, grace, and expiry match the Apple subscription status, then verify recovery with sales paused. Set the sales toggle only
   as a separate rollout step.

Blossom polls signed notification history every five minutes, including when sales are paused. Each completed history window persists its checkpoint.
Overlapping reads recover delayed results and reuse the signed-notification processor. Apple retains notification history for 180 days in production and 30 days
in sandbox. Check reconciliation logs after configuring the API key.
[Apple notification history](https://developer.apple.com/documentation/appstoreserverapi/get-notification-history).

### Test renewals on a private Sandbox host

1. Configure a standalone Blossom instance with **Legacy Standalone App Store Sandbox**, the subscription group, and the App Store Server API key. Keep the
   Blossom origin private and reachable by the test device over trusted HTTPS. For a development build of Taskify, set its Sandbox origin through
   `TASKIFY_BLOSSOM_SANDBOX_ORIGIN` or the build's `TaskifyBlossomSandboxOrigin` setting. Use Apple's App Store sandbox for the purchase and leave the public
   Sandbox V2 URL unset for this test.
2. Temporarily enable new sales on the Sandbox instance and complete one subscription purchase in Taskify. Confirm that the NIP-98-authenticated
   `GET /api/storage/v1` shows `appleSubscription`. Initial activation binds the original transaction to the test Nostr identity. Record the product and
   `expiresAt`.
3. Pause sales and close Taskify. When Apple renews the Sandbox purchase, leave the app closed and query the storage summary with a separate NIP-98 client using
   the same test identity. Confirm that the cutoff moves to the signed period end and `appleOffers` remains empty. A single Sandbox subscription is normally
   polled about once a minute. You can also change the tier or cancel from Apple's subscription management and check that only the current tier adds recurring
   capacity and that cancellation preserves the paid cutoff.
4. To check outage behavior, temporarily block outbound access to the Sandbox App Store Server API on the test instance. Confirm that the last verified cutoff
   still applies and that recurring access ends when that cutoff passes. Restore outbound access and verify that a newer signed status is applied. Lightning and
   pilot time and existing attachment protection dates are independent of this test.

The outbound lookup uses only original transaction IDs already bound in Blossom. It checks the configured group and verifies both signed payloads before
updating a subscription. Checks run serially in batches of up to five for Sandbox and ten for production. Production checks each due subscription at most once
every five minutes. Failed lookups are retried separately, and HTTP 429 stops the batch and backs off subsequent rounds. Status polling runs alongside the V2
handler and notification-history reconciliation, including while sales are paused.
[Apple subscription status API](https://developer.apple.com/documentation/appstoreserverapi/get-all-subscription-statuses).
