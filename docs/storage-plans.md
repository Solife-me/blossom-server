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
MB for the 500 MB, 1 GB, and 10 GB plans. Set a monthly price, a yearly price, or both, in USD. Each purchase adds the plan's storage to both per-account limits
for 30 days (monthly) or 365 days (yearly) from confirmed settlement. Active purchases add together. Renewal requires another payment.

**Active paid subscribers** shows one row per Nostr account with an active purchase, its `npub`, total active paid storage, and next paid expiry in UTC. To give
additional storage without payment, add a **Complimentary grant**. It stays active until an administrator removes it. When a grant or purchase ends, the
allowance changes immediately and existing protection dates are honored. Standard storage continues to use `storage.rules`.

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
- The free and complimentary protected allowance grants up to 365 days. If protection needs capacity from a paid plan, the promised date is limited by that
  capacity's paid-through date. An active protected blob retains the date already promised. After it expires, standard inactivity rules govern cleanup.

For `/api/storage/v1` use a fresh NIP-98 kind 27235 HTTP-auth event in `Authorization: Nostr <base64>`. Sign the exact public absolute URL including the query
string in the `u` tag and the HTTP method in the `method` tag. When sending a body, sign the SHA-256 of the exact body bytes in the `payload` tag. The server
scopes all results to the signing pubkey. Dates in this interface are Unix seconds.

| Endpoint                                       | Result                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/storage/v1`                          | `protected` and `total` each carry `usedBytes` and `limitBytes`. Also returns `permanentExtraBytes`, `paidStorage: [{bytes, paidThrough}]`, `protectionSeconds`, `renewalWindowSeconds`, `offers: [{planId, planName, interval, priceUsdCents, bytes, durationSeconds}]`, and `standardRules: [{type, expiration}]`.                                                      |
| `GET /api/storage/v1/blobs?limit=50&cursor=…`  | `{blobs, nextCursor}`. Each blob has `url`, `sha256`, `size`, `type`, `uploaded`, `lastAccessed`, `standardInactivitySeconds` (nullable), `tier`, and `protectedUntil` (nullable). Omit cursor on page one. Pass the opaque cursor unchanged on subsequent pages. The limit can be 1–100.                                                                                 |
| `PUT /api/storage/v1/blobs/:sha256/protection` | Bodyless request to protect an existing standard blob or renew it within 90 days of expiry. Returns `{tier, protectedUntil}` with the current or new date. The server returns 404 for missing or unowned blobs and 429 when protection will exceed the allowance.                                                                                                         |
| `POST /api/storage/v1/orders`                  | JSON body `{requestId, planId, interval, priceUsdCents, bytes}`. Generate a UUID and reuse it with the same offer snapshot on retry. Offers use `month` or `year`. The server returns the order with `id`, `planId`, `planName`, `interval`, `priceUsdCents`, `bytes`, `amountSats`, `paymentHash`, `invoice` (BOLT11), `invoiceExpiresAt`, and `paidThrough` (nullable). |
| `GET /api/storage/v1/orders/:id`               | The current order, with settlement checked as needed. A non-null `paidThrough` means the purchase was applied.                                                                                                                                                                                                                                                            |
| `GET /api/storage/v1/orders`                   | `{orders}` containing up to 100 recent orders so a client can resume checkout.                                                                                                                                                                                                                                                                                            |

For protected attachments, `protectedUntil` tells you when protection ends. Show the renewal action when the current Unix time in seconds reaches
`protectedUntil - renewalWindowSeconds`.

Group offers by `planId` and display `planName` in Taskify. Send the selected offer's `planId` and exact interval, USD cents, and bytes on checkout. Legacy
clients can omit `planId` if those terms match a single available plan. The checkout API can return `409 checkout_conflict` when an offer changed or an invoice
for the same plan and billing period is still open. Refresh the offers and show any open order before asking the user to create another. A
`503 billing_unavailable` is retryable. Keep existing checkout state and retry status with a fresh signature after wallet payment or on app return. Refresh
usage after settlement. Use standard `DELETE /:sha256` with BUD-11 delete authorization to remove the user's ownership and release the corresponding usage.
Other owners' references remain valid.

Blossom lists stored bytes and retention, while Taskify can join the inventory to locally decrypted attachment references using server and ciphertext SHA-256.
Filenames, previews, plaintext and encryption keys stay in Taskify. The inventory includes other clients' blobs uploaded under the same key. If there is no
local match, describe the blob as unmatched and avoid implying it is safe to delete.

See the [Blossom documents](https://github.com/hzrd149/blossom) and [NIP-98](https://github.com/nostr-protocol/nips/blob/master/98.md) for standard endpoint and
auth behavior.
