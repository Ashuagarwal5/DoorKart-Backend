# DoorKart Security Part 3: implementation report

Branches: `security/part-3-hardening` in DoorKart-Backend, DoorKart-Frontend and BuyNest (from `main` at
d21d5c8, 629f14a and adfba75). Nothing committed, pushed or deployed. The migration is applied to the
development database only. How it works, the migration, rollback and limits: `docs/security-part-3.md`.

Choices approved: A, automatic cancellation after 48 hours, configurable with Off. B, catalogue limit in memory;
authentication and tracking limits in PostgreSQL. C, hashed tracking tokens. D, staff unlock. E, fixed CSP
rules, pages stay pre-built. F, sign-out and account deletion clear everything except non-personal preferences.

---

## 1. Change summary

**Error logs and references.**
- Unexpected errors are logged only as a masked one-line summary and stack frames, in every environment.
- Each 500 carries `details.reference`, which is also on the log line.
- The same masking covers the health check, the rate-limit store, background jobs and the push worker,
  including the error text it stores on notifications.
- Info log lines name staff by id, not email.

**Automatic cancellation.**
- Settings → Orders (on, 48 h, 6 to 720, Off switch).
- Only unpaid, never-paid orders that are waiting for confirmation are cancelled.
- The order lock is taken with `SKIP LOCKED`, and every condition is re-checked in the `UPDATE` itself:
  - stock is released once;
  - one history entry is marked automatic;
  - one notification is queued.
- The clock starts at deployment and restarts on every setting change.
- In the panel it shows as "Cancelled automatically" (filters, order page, customer page, dashboard).
  Customers see a cancellation by the shop, with the reason.

**Public limits.**
- Catalogue: 300 requests a minute per address, in memory.
- Tracking links: 30 failed lookups per 15 minutes per address, in PostgreSQL.
- Page numbers are capped at 10,000.

**Hashed tracking tokens.**
- Only the SHA-256 is stored.
- Existing links keep working.
- A retried order placement gets a fresh token.

**Audit.**
- `SETTINGS_CHANGED`: setting names; values only for on/off and numbers.
- `NOTIFICATION_PROVIDER_CHANGED`: saved or replaced, with the project id; on or off.
- `STAFF_LOGIN_UNLOCKED`.
- Each entry is written in the same transaction as the change. No-op saves record nothing.

**Staff unlock.**
- The staff list shows how long a lock lasts.
- Unlocking is for super admins only, needs their password and is audited.
- It clears only the per-email count, never per-address counts.

**Admin panel headers.**
- CSP, `X-Frame-Options`, `nosniff`, `Referrer-Policy` and `Permissions-Policy`.
- HSTS and `upgrade-insecure-requests` in production.
- Every page is still pre-built.

**Customer app.**
- Android backup is off.
- Sign-out and account deletion remove all the customer's data from storage and from memory (a fresh
  mount, so nothing is left in the back stack). Only the theme and the install id stay.
- An unsent order is removed only after the customer confirms.

## 2. Modified files

### Backend (DoorKart-Backend): 38 changed, 9 new (+ the two docs)
- **New:**
  - `src/lib/safe-log.ts`;
  - `src/middleware/public-rate-limits.ts`;
  - `src/modules/admin/auth/login-lockout.ts`;
  - `src/modules/orders/auto-cancel.ts`;
  - `prisma/migrations/20261218120000_security_part_3/migration.sql`;
  - `tests/security-part-3.test.ts` (21 tests);
  - `tests/customer-data-cleanup.test.ts` (3 tests, app logic);
  - `docs/security-part-3.md`;
  - `docs/security-part-3-report.md`.
- **Changed:**
  - **schema and config:** `prisma/schema.prisma`, `src/app.ts`, `src/server.ts`, `src/config/env.ts`, `src/docs/openapi.ts`;
  - **shared code:** `src/lib/{order-cancel,pagination,rate-limit-store}.ts`, `src/middleware/error-handler.ts`;
  - **admin auth and staff:** `src/modules/admin/admin.routes.ts`, `auth/admin-auth.routes.ts`, `staff/admin-staff.routes.ts`;
  - **admin reports:** `customers/admin-customers.module.ts`, `dashboard/dashboard-insights.ts`, `insights/admin-insights.module.ts`;
  - **admin orders, settings and notifications:** `orders/admin-orders.{schemas,service}.ts`, `settings/admin-settings.routes.ts`, `notifications/admin-notifications.routes.ts`;
  - **catalogue and health:** `src/modules/catalog/catalog.schemas.ts`, `health/health.routes.ts`;
  - **notifications:** `notifications/{context,dispatcher,emitters,provider-config.service,variables}.ts`;
  - **orders:** `orders/{order-lifecycle,order-number,orders.service}.ts`;
  - **security:** `security/{audit.service,maintenance}.ts`;
  - **settings:** `settings/{settings.registry,settings.service}.ts`;
  - **existing tests updated:**
    - `tests/orders.test.ts`, `account-orders.test.ts`, `delivery-pincode.test.ts` (a replay now carries a fresh token);
    - `cancel-and-return-views.test.ts` (the new `EXPIRED` attribution).

### Admin panel (DoorKart-Frontend): 12 changed, 1 new
- **New:** `src/services/api/security-headers.test.js`.
- **Changed:**
  - **config:** `next.config.mjs`;
  - **constants and API calls:** `src/constants/status.js`, `src/services/api/admin-api.js`;
  - **staff:** `src/features/staff/{staff-page,security-activity}.jsx`;
  - **settings:** `src/features/settings/{app-settings,settings-page}.jsx`;
  - **orders:** `src/features/orders/{order-timeline.js,order-timeline.test.js,orders-page.jsx}`;
  - **customers and dashboard:** `src/features/customers/customer-detail-page.jsx`, `src/features/dashboard/dashboard-insights.jsx`.

### BuyNest root
- The same Backend and Admin/Frontend files: they are one working tree, tracked by both repositories.
- **App changes** (root only):
  - `App/BuyNest/app.json`, `src/app/_layout.tsx`;
  - `src/features/account/components/account-card.tsx`, `src/features/auth/auth-context.tsx`;
  - `src/services/api/api-error.ts`, `src/services/storage.ts`;
  - new `src/features/auth/customer-data.ts`.

**Untouched**, SHA-256 checked before and after:
- `Backend/scripts/catalog-seed-data.ts` (3e21a652…);
- `Admin/Frontend/src/components/products/media-manager.jsx` (24cc39b8…).

## 3. Database migration

`20261218120000_security_part_3`:
- the tracking-token column is renamed to `trackingTokenHash` and hashed in place;
- `OrderStatusHistory.isAutomatic` is added (default false);
- three `SecurityAuditAction` values are added;
- the internal setting `orders.autoCancelSince` is written.

Development database:
- **Backup:**
  - taken with the database stopped;
  - `C:\Ashu\projects\BuyNest-backups\before-security-part-3-2026-12-18`;
  - 1,545 files, 71,225,704 bytes, every file's SHA-256 identical to the source;
  - `RESTORE.txt` is included.
- **Applied** with `prisma migrate deploy`.
- **Checked after:**
  - all 39 tables: row counts and contents unchanged apart from the intended changes and the migration record;
  - all 26 orders: the stored hash equals the SHA-256 of the token it replaced;
  - 82 history entries, none automatic;
  - `prisma migrate diff`: empty.
- **Rollback SQL** (documented): dry-run in a rolled-back transaction, which produced 26 distinct 64-character
  tokens and left the database unchanged.
- **On the development database:** the clock started at 2026-12-18 14:21 IST. Its 2 old unconfirmed test
  orders (from October) will be cancelled automatically from about **20 Dec 14:22 IST**, unless you confirm or
  cancel them first or switch the setting off.

## 4. Automated test results

| Project | Result |
|---|---|
| Backend: `tsc --noEmit`, `eslint .` | clean |
| Backend: full `vitest run` (real PostgreSQL, same migrations) | **721 / 721** in 52 files (697 before Part 3; 24 new). One earlier run, made while the admin panel was building, had a single interactive-transaction timeout in `admin-orders.test.ts`; that file passed alone (33/33) and the full rerun passed |
| Admin panel: `eslint` | 0 errors (1 old warning: unused `PageHeader` in orders-page.jsx) |
| Admin panel: `vitest run` | 91 / 91 (4 new) |
| Admin panel: `next build` | OK; every page still pre-built; headers present in the standalone build's manifest |
| Customer app: `tsc --noEmit`, `eslint src` | clean, 0 errors (1 old warning: unused `MinTouchTarget`) |
| Customer app: `expo config --type introspect` | `android:allowBackup="false"` in the generated manifest |

## 5. Security and concurrency test results

### Automated (`tests/security-part-3.test.ts`, `tests/customer-data-cleanup.test.ts`)
**Logs:**
- Masking removes names, emails, phone numbers, tokens, URL passwords, bearer tokens and `password=` values,
  and keeps class, code and table/field names.
- A real duplicate-email database error is masked.
- A forced 500 answers with a reference matching its single log line, and neither the response nor the log
  contains the customer's email, phone or token.

**Limits:**
- Page 10,001 is refused (400) on public and admin lists.
- The catalogue is limited after 3 requests (test limit) on catalogue paths only; it writes nothing to the
  database, and a new process counts afresh.
- Tracking links: 5 correct lookups are not counted; 3 misses, then 429, also for a fresh instance (database
  store, one 64-hex key); placing orders is not affected.

**Tokens:**
- Only the SHA-256 is stored.
- The token still reads and cancels the order; the hash itself is refused.
- A token hashed by the migration's exact SQL still works.
- Admin responses never contain the token or its hash.

**Automatic cancellation:**
- Correct order, stock, release note, history flag, a single notification, admin `EXPIRED`, customer `SHOP`
  with the reason, the filter, and a second run doing nothing.
- Never touches an order with any payment, including one fully reversed.
- Settings: Off, the hours, the clock restart, the 6–720 bounds.
- The deployment clock is respected.
- **Concurrency:**
  - 6 sweeps at once cancel once (one release, one history entry, one notification);
  - 3 rounds racing the sweep against confirming, recording a payment and the customer's cancellation:
    always exactly one outcome, never a cancelled order holding money, never a double release, and the
    reserved stock adds up at the end.

**Audit:**
- A settings change records names and number/on-off values, never the secret or the text value.
- A no-op save records nothing.
- Switching push on records one entry, with nothing from the credential.

**Unlock:**
- The lock shows in the list.
- No password: 400. Wrong password: 422, audited.
- Correct password: unlocked and audited (`wasLocked`, attempt count), and sign-in works.
- Only the per-email counter is removed: the per-address counters keep their counts.
- Plain admins get 403.

**App:**
- Exactly the theme and install id are kept; every other key is cleared in one call.
- A refusal by the phone is reported.
- An unsent order, or a phone that cannot tell, requires consent.

**Audit against an application role:** a non-owner, non-superuser role with all table rights cannot update,
delete, truncate, switch to replica mode, disable triggers or drop the table. Only the retention sweep removes
an entry older than 30 days.

### On the development database and running API
**Audit (application-role probe, rolled back):**
- Refused: editing a new `SETTINGS_CHANGED` entry, deleting a new `STAFF_LOGIN_UNLOCKED` entry (also with the
  sweep switch), TRUNCATE, replica mode, DISABLE TRIGGER, dropping the guard function, dropping the table.
- Allowed: only the sweep on a 400-day-old entry.
- No role or entry was left behind.

**API:**
- `/health` 200; page 10,001 gets 400.
- Tracking links: 30 misses got 404, the 31st 429; one 64-hex counter, which I removed afterwards.
- Catalogue: 300 allowed, then 429 (policy `300;w=60`); no database counter; admin paths not counted.
- The backend restarted on the migrated database and cancelled nothing, as designed.

### Browser checks (production build on port 3100; API answers stubbed with made-up values, never a real password)
- **Headers:** the production headers are all present; the dev server shows the development variant.
- **Pages:** pre-built pages, scripts, styles and fonts load; no HTTPS upgrade on localhost.
- **Media and API:**
  - uploaded product pictures through `/uploads`, an outside HTTPS picture, blob and data pictures all load;
  - the real API through the proxy answers (401 when signed out);
  - zero CSP violations in normal use.
- **CSP blocks what it should:** an outside script, requests to another site and `<object>`.
- **Staff:**
  - lock badge and unlock button;
  - empty password: message, no request; wrong: "Your password is not correct."; right: unlocked, list and
    Security activity refreshed;
  - new Security activity entries readable.
- **Settings:** the Orders group; saving sends exactly the two changed keys; the status line updates.
- **Orders:** the "Cancelled automatically" filter, badge, order banner, and "by Automatic" in the timeline.
- **Customer app (web build):** renders with the new data scope and no console errors.
  - Sign-out cannot run on web, which has no secure store for the sign-in token.
  - The sign-out flow and the unsent-order dialog are covered by unit tests and code review only.
  - **They need a check on an Android development build.**

## 6. Performance impact

| Item | Cost |
|---|---|
| Auto-cancel candidate query (every 10 minutes, per server) | 0.75 ms on the development data; uses the existing `(orderStatus, createdAt)` index |
| Auto-cancel when nothing is due | one settings read; returns before any order query during the clock's grace period |
| Tracking-link lookup | +2 µs to hash the token; +1 database counter write per failed lookup (0.37 ms median, Part 2 measurement); successful lookups add one write and one decrement |
| Catalogue limit | in-memory counter; no database work |
| Staff list | +1 query for lock status (0.07 ms) |
| Masked error summary | 17 µs, only when an unexpected error happens |
| Settings save | one extra read inside the same transaction |
| Admin panel | headers are static config; pages stay pre-built |

## 7. Backward compatibility

- **Customer app (current release):**
  - order creation, account orders and the tracking routes are unchanged in shape;
  - `trackingToken` is still a string in the create response (a fresh one on a replay; the app does not keep
    tokens for account orders);
  - `cancelledBy` stays `CUSTOMER`/`SHOP`;
  - the 500 response only gains `details.reference`.
- **Rider app:** no change. A staff unlock also covers rider sign-in (shared limiter).
- **Admin panel:**
  - deploy together with the backend;
  - an older panel works with the new backend except for the new bits (unlock button, labels, Settings → Orders);
  - the new panel needs the new backend for those bits.
- **Old guest tracking links** keep working (verified on all 26 development orders).
- **Swagger** documents the 429s, the token handling, the error reference and the automatic cancellation.

## 8. Remaining security risks

1. **Inline scripts stay allowed** in the admin panel's CSP. The defence against injected scripts is React's
   escaping (no raw HTML anywhere). A per-request nonce would close it, at the cost of rendering every page
   per request.
2. **The catalogue limit is per server and resets on restart.** It is not a flood defence. A proxy or CDN
   limit is recommended in production.
3. **Shared mobile addresses:** customers behind one carrier address share the 300-a-minute catalogue budget,
   and the 30-miss tracking budget.
4. **Rolling back loses tracking links** (one-way hashing). See `security-part-3.md`.
5. **A retried order replaces its tracking token**; two copies of the same request in flight at once can leave
   one token unusable. The app is unaffected.
6. **Automatic cancellation of real but slow orders:** an order the shop simply did not get to within 48 hours
   is cancelled, and the customer is told. Before closures, raise the hours or switch it off.
7. **Future payment gateway:** its callback must take the order lock and treat a cancelled order as a refund.
8. **Customer data on the phone:**
   - an Android device backup made before the next app build may already hold app data;
   - clearing depends on the phone accepting the removal: if not, the customer is told to clear the app's
     storage;
   - not checked on a device yet.
9. **Carried over from Part 2:**
   - a database owner or superuser can still bypass the audit protection: use a separate runtime role in
     production;
   - deliberate lockouts still happen, but can now be ended;
   - the audit log keeps IP addresses for 365 days: mention it in the privacy notice;
   - `TRUST_PROXY_HOPS` must be right.

## 9. Production deployment and rollback checklist

### Before
1. Approve, commit, fast-forward `main` and push. Deploy from `main`.
2. Back up production:
   - `pg_dump --format=custom` and check it with `pg_restore --list`;
   - keep it off the server;
   - it is the only way back to the original tracking tokens.
3. Environment, as for Part 2, plus:
   - optional `CATALOG_RATE_LIMIT_PER_MINUTE` (default 300, 0 for off);
   - keep `SECRETS_KEY`;
   - set `TRUST_PROXY_HOPS`.
4. The admin panel must be served over HTTPS. This was already required for its sign-in cookie.

### Deploy
5. `npx prisma migrate deploy --config prisma7.config.ts`, with the owner role.
6. Start the new backend. The `[config]` line shows `catalogLimit=300/min`.
7. Deploy the new admin panel straight after.
8. The customer app change (backup off, sign-out cleanup) ships with the next app build. The rider app needs
   nothing.

### After
9. In Settings → Orders, check the hours; switch it off before planned closures.
10. Open an order's tracking link from a phone that holds one: it still opens.
11. Check the response headers of the admin panel (CSP present, HSTS over HTTPS).
12. Watch the first days for 429s on catalogue and tracking paths, and for `[error] ref=` lines.
13. Expect no automatic cancellation in the first 48 hours (the clock starts at deployment).

### Rollback
- **A. Part 2 code, keep data:** the SQL in `security-part-3.md`. Every tracking link stops working; account
  orders are unaffected.
- **B. Full restore** of the backup: loses everything written since.
- **Development:** `RESTORE.txt` in the backup folder above.

## 10. Requirements and where they are met

| # | Requirement | Where |
|---|---|---|
| 1 | Sanitize credentials and sensitive data in production and development error logs | `safe-log.ts`, used by the error handler, health check, rate-limit store, jobs and push worker; tests |
| 2 | Safe error reference IDs | `details.reference` and `ref=` on the log line; test |
| 3 | Auto-cancel transaction-safe and idempotent | one transaction per order, lock with `SKIP LOCKED`, conditional `UPDATE`; repeat-run and parallel tests |
| 4 | Never cancel paid or partly paid; pending payments and delayed callbacks | requires `amountPaidPaise = 0`, `PENDING` and no payment rows ever; same lock as payment recording; a late payment is refused; gateway note in Limits; tests |
| 5 | No duplicate stock restoration or notifications | release only after the winning `UPDATE`; notification de-duplicated by history id; tests |
| 6 | Safe across several backend instances | `SKIP LOCKED` and conditional `UPDATE`; 6 parallel sweeps test |
| 7 | Existing tracking links preserved | migration hashes with the API's function; verified on 26 development orders; test |
| 8 | Tokens never in logs, error responses or analytics | not logged (paths only, masked); not in any response except creation; masked in error text; the app has no analytics; tests |
| 9 | Rollback limitations for hashed tokens documented | `security-part-3.md` → Rollback |
| 10 | Unlock: super admin, password, audit | route and tests |
| 11 | Only the target's counters; shared IP limits intact | per-email key only; test compares every other counter |
| 12 | Audit settings and credentials without sensitive values | `SETTINGS_CHANGED`, `NOTIFICATION_PROVIDER_CHANGED`; tests |
| 13 | Headers do not break media, API or the panel | production build in the browser: media, proxy API, pages, zero violations |
| 14 | Data cleanup: sign-out, deletion, unsent orders; consent | `customer-data.ts`, `auth-context.tsx`, `account-card.tsx`; unit tests; the device check is still open |
| 15 | In-memory limit and fixed-CSP limits documented | `security-part-3.md` → Limits; this report §8 |
| 16 | App role cannot alter or delete audit records outside retention | automated test and development probe |
