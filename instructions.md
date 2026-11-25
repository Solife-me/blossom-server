# About

Blossom Server is a content-addressed blob server for the Blossom protocol. This StartOS package runs the Deno implementation from `hzrd149` with local blob
storage on the StartOS data volume and StartOS-managed actions.

# Access

Use the addresses shown in the service Interfaces section. The Web UI interface opens the landing page. API clients use the same base URL for endpoints such as
`/upload`, `/mirror`, `/:sha256`, and `/report`.

# Configuration

Use the `Configure Blossom Server` action to:

1. Set an optional public domain override for blob descriptor URLs and BUD-11 `server` tag validation.
2. Tune upload, mirror, list, media, report, and prune behavior.
3. Edit storage retention rules. An empty rule list accepts any MIME type with no expiry.
4. Set the total storage cap under **Storage**. The default is 500 GB.
5. Enable the admin dashboard and set credentials. If you leave the dashboard password blank, StartOS generates one.

Keep `Require Pubkey Match` enabled for media uploads unless you intentionally want any authenticated user to consume image/video optimization resources.

Use the `Show Dashboard Credentials` action to view the current admin dashboard username and password.

# Storage Plans

Enable **Storage Plans** in **Configure Blossom Server → Storage** to offer per-account limits and renewable protection. The free allowance starts at 100 MB
protected within 500 MB total per Nostr pubkey. Set both amounts in **Storage**. Enable authentication on each upload, mirror, and media endpoint you use.

For paid plans, create a dedicated wallet in the LNbits service on this StartOS server and enter its invoice key in the configuration action. In Blossom Admin,
open **Storage plans** and add a named tier for each amount you want to sell, with a monthly price, a yearly price, or both. LNbits converts the USD price to
sats at checkout. Users can buy multiple months or years in one payment. Renewing a plan adds the purchased time to any time remaining on the same plan. Use
**Active paid subscribers** to find subscriber npubs and expiry dates, and **Complimentary grants** to give additional storage by npub.

# Storage and Backups

This package uses local storage only. Blob data, the SQLite database, generated credentials, and generated service configuration are stored in the main StartOS
data volume and included in normal StartOS backups.
