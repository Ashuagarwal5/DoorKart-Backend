# Security Part 3: logs, unconfirmed orders, public limits, hashed tokens, audit and headers

## What it adds

**Error logs and error references (backend)**
- An unexpected error is never logged whole. The log line keeps the error's class, its code (for a database
  error also the table and field names), the first line of its message with personal data and credentials
  masked, and the stack frames. Masked: quoted values, `Key (...)=(value)`, emails, phone-like numbers, long
  tokens, credentials in URLs, bearer tokens, `password=`/`token=`-style values, private keys. This applies in
  every environment (`src/lib/safe-log.ts`).
- Every 500 response carries `details.reference`, an 8-character code that is also on the log line
  (`[error] ref=…`). Production shows `Something went wrong. Reference: ….`; development shows the masked
  summary.
- The same masking is used for the health check, the rate-limit store, background jobs and the push
  notification worker (including the error text stored on a notification). Staff appear in info log lines
  by id, not email.

**Automatic cancellation of unconfirmed orders (backend, admin panel)**
- Settings → Orders: on by default, after 48 hours (6 to 720). An order still waiting for confirmation is
  cancelled the way the shop would cancel it: stock released (one `RELEASE` per product, with a note), a
  history entry marked `isAutomatic` with the reason, and the customer's usual cancellation notification.
- Never cancelled automatically: an order with any money recorded against it, now or ever (even if later
  refunded or reversed).
- The clock starts when the feature is deployed (the migration writes the internal setting
  `orders.autoCancelSince`) and restarts whenever either setting changes. Deploying it, switching it on or
  lowering the hours therefore never cancels anything at once: waiting orders get the full time from then.
- Runs every 10 minutes on every server. Each order is handled in its own transaction: the order row is
  locked with `FOR UPDATE SKIP LOCKED` (the lock payment recording and return cases take), and the status
  change re-checks every condition in the `UPDATE` itself. So of any number of servers, the shop confirming
  it, the customer cancelling it, or a payment being recorded at the same moment, exactly one wins; stock is
  released once and one notification is queued (its de-duplication key is the history entry).
- A payment recorded first stops the cancellation. A payment tried after it is refused (as for any cancelled
  order), so money is never attached to an order this cancelled. There is no payment gateway today; when one
  is added, its callback must take the same order lock (see "Limits").
- The panel shows "Cancelled automatically" in the order list, the order page ("by Automatic") and the
  customer page, and offers it in the "Closed by" filters. The customer app sees a cancellation by the shop,
  with the reason in the order history.

**Public request limits (backend)**
- Catalogue (categories, brands, products, product reviews, shop, website home page, delivery areas): 300 requests a minute per
  address, counted **in each server's memory** (`CATALOG_RATE_LIMIT_PER_MINUTE`, 0 switches it off).
- Coupon codes (`POST /checkout/quote` with a `couponCode`): needs a customer sign-in, and 15 **wrong** codes per
  15 minutes per account, counted in PostgreSQL.
- Tracking links (`GET /orders/:orderNumber`, `POST /orders/:orderNumber/cancel`): 30 **failed** lookups per
  15 minutes per address, counted in PostgreSQL like the sign-in limits (shared by servers, kept across
  restarts). Successful lookups do not count.
- Every list's page number is capped at 10,000 (400 beyond it).

**Hashed tracking tokens (backend)**
- The database keeps only `trackingTokenHash`, the SHA-256 (hex) of each order's tracking token. The API
  hashes the token it is given and compares in constant time. A copy of the database no longer opens or
  cancels orders.
- The migration hashed every existing token with the same function, so links customers already hold keep
  working (verified on the development database: all 26 orders).
- A token is returned only in the response that creates the order. A retried request (same
  `clientRequestId`) cannot repeat it, so it gets a fresh token that replaces the previous one. Only the
  same account sending the same purchase can do this; the app keeps no token for account orders.

**Audit (backend, admin panel)**
- New entries: `SETTINGS_CHANGED` (which settings changed; values only for on/off and number settings;
  secrets marked "(secret)" and never valued; text settings never valued), `NOTIFICATION_PROVIDER_CHANGED`
  (credentials saved or replaced, with the Firebase project id only; push switched on or off),
  `STAFF_LOGIN_UNLOCKED`. Saving a setting to the value it already has records nothing.
- Each entry is written in the same transaction as the change.

**Staff sign-in unlock (backend, admin panel)**
- The staff list shows "Sign-in locked until …" for an account locked after too many failed sign-ins.
- A super admin can unlock it, with their own password (rate-limited like the other confirmations), and the
  unlock is audited. Only the per-email failure count (from any address) is cleared; the per-address and
  per-address-and-email counts stay, so whoever was guessing is still held back where they were guessing.

**Admin panel browser headers**
- Every response (pages, the `/api/v1/admin` and `/uploads` proxies): `Content-Security-Policy`,
  `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy:
  strict-origin-when-cross-origin`, `Permissions-Policy` (no camera, microphone, location, payment, USB),
  and in production `Strict-Transport-Security: max-age=31536000` and `upgrade-insecure-requests`.
- CSP (production): scripts and styles from the panel (inline allowed, see "Limits"); pictures and videos
  from the panel or any HTTPS address; requests to the panel only; no plugins; no `<base>` changes; forms to
  the panel only; no framing by other sites. Development also allows `eval` and websockets (Next.js tools).

**Customer app**
- Android backup is off (`android.allowBackup: false`): nothing the app stores is copied to Google Drive.
  Takes effect with the next app build.
- Signing out or deleting the account removes everything the customer left on the phone (cart, wishlist,
  saved addresses, checkout details, guest order links, an unsent order, pre-server local orders) and keeps
  only the theme and the random install id. Everything holding that data in memory is taken down while it is
  removed and mounted fresh, so nothing of the previous customer stays on screen or in the back stack.
- An order that may not have reached the shop is never removed silently: sign-out and account deletion stop
  and ask first ("An order has not reached the shop yet"). A session that merely expired clears nothing.

## Migration `20261218120000_security_part_3`

1. `ALTER TABLE "Order" RENAME COLUMN "trackingToken" TO "trackingTokenHash"`, then every value replaced by
   `encode(sha256(convert_to(value, 'UTF8')), 'hex')`. **One-way.**
2. `ALTER TABLE "OrderStatusHistory" ADD COLUMN "isAutomatic" BOOLEAN NOT NULL DEFAULT false`.
3. `ALTER TYPE "SecurityAuditAction" ADD VALUE` `STAFF_LOGIN_UNLOCKED`, `SETTINGS_CHANGED`,
   `NOTIFICATION_PROVIDER_CHANGED`.
4. Inserts the internal setting `orders.autoCancelSince` = the migration time.

No data is deleted. Applied to the development database on 2026-12-18 after a verified backup; every other
table's data was checked unchanged, and each stored hash equals the SHA-256 of the token it replaced.

## Backup before applying

Production: `pg_dump --format=custom --file=doorkart-before-security-part-3.dump "$DATABASE_URL"`, check it
with `pg_restore --list`, and keep it off the server. **This backup is the only way back to the original
tracking tokens.** Development: `C:\Ashu\projects\BuyNest-backups\before-security-part-3-2026-12-18` (with
`RESTORE.txt`).

## Applying

```
npx prisma migrate deploy --config prisma7.config.ts
```
with the role that owns the tables. Deploy the backend and the admin panel together.

## Rollback

Take a backup of the current state first.

**A. Back to the Part 2 code, keeping all data.** The Part 2 code needs the column back. Run as the owner:

```sql
BEGIN;
ALTER TABLE "Order" RENAME COLUMN "trackingTokenHash" TO "trackingToken";
-- The original tokens cannot be recovered from their hashes. Every order gets a new random token
-- (gen_random_uuid is cryptographically random, built into PostgreSQL 13+).
UPDATE "Order" SET "trackingToken" = replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
COMMIT;
```

Then redeploy the Part 2 backend and admin panel. Everything else may stay: the Part 2 code ignores
`OrderStatusHistory.isAutomatic` and the `orders.*` setting rows. The migration record stays too, so the
migration is not re-run by mistake. To go forward to Part 3 again, run step 1 of the migration by hand
(rename back and hash), then deploy the Part 3 code.

What A costs:
- **Every tracking link issued so far stops working**, for orders placed before the migration and for orders
  placed after it alike: nobody holds the new random tokens. Orders placed with an account are not affected
  (the app reads them through the account); only guest-era links on phones stop opening their orders.
- Automatic cancellation stops; past automatic cancellations show as "Cancelled by customer" in the Part 2
  panel (it does not know the flag).
- The Part 2 panel's Security activity page fails to load while entries with the new action types are among
  those it lists: PostgreSQL cannot remove enum values, and audit entries cannot be deleted until they are 30
  days old and past retention. Filtering by one of the Part 2 actions still works.

**B. Full restore** of the backup taken before the migration: brings back the original tokens, but loses
everything written since (orders, payments, audit entries).

There is no rollback that both keeps orders created after the migration and keeps their tracking links: their
tokens were only ever handed to customers, never stored.

## Limits

- **Catalogue limit is per server, in memory.** Two servers allow twice the rate; a restart resets the count.
  It only slows a single noisy address; it is not a defence against a distributed flood, which belongs in
  front of the API (reverse proxy or CDN). Customers behind one mobile-network address share the 300 a minute.
- **CSP keeps inline scripts allowed** (`'unsafe-inline'`). Next.js writes inline bootstrap scripts into
  pre-built pages; removing that needs a per-request nonce, which would make every page render per request.
  The protection against injected scripts is therefore React's escaping (no page writes raw HTML), with CSP
  still blocking scripts from other sites, framing, plugins, `<base>` and cross-site requests.
- **The production CSP and HSTS assume HTTPS.** Production already requires it (the sign-in cookie is
  HTTPS-only). HSTS has no `includeSubDomains`/`preload`, so other subdomains are not affected.
- **A retried order gets a new tracking token** that replaces the first. Two copies of the same request in
  flight at once can therefore leave the earlier response's token unusable. The app keeps no token for
  account orders, so it is not affected.
- **Automatic cancellation and future online payments:** today all payments are recorded by staff under the
  order lock. A payment gateway's callback must take the same lock and treat a cancelled order as "refund",
  never as "paid".
- **Deliberate lockouts** (Part 2) can now be ended by a super admin, but still happen: anyone who knows a
  staff email can lock it for up to an hour.

## Still to check: customer app on an Android device

Pending for future development testing. The sign-out cleanup could not run in the web build (no secure store
for the sign-in token), so it is covered by unit tests and code review only. On the next Android development
build (not a store build):

1. Sign in, fill the cart and wishlist, save an address, then **Sign out**: all of it is gone, the theme stays,
   and Back does not show the previous customer's screens.
2. With the phone offline, place an order so it stays unsent, then **Sign out**: the app asks first ("An order
   has not reached the shop yet"). Cancel keeps everything; confirming clears it.
3. Repeat step 2 with **Delete account**.
4. Reinstall the app: nothing from before comes back (`allowBackup` is off).
