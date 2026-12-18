# DoorKart Security Part 2: implementation report

**Date:** 18 Dec 2026.

**Branch:** `security/part-2-hardening` in all three repos.

**Status:** implemented, tested and committed on `security/part-2-hardening`. The migration is applied to the **development database only**. Not merged into `main`, pushed or deployed at the time of writing.

**Related:** `docs/security-part-2.md` covers what the migration adds, backup, applying it and the rollback SQL.

---

## 1. Change summary

### Rate limits that persist and are shared
- Every limiter (8 in all) now counts in the database table `RateLimitBucket`, not in memory. Counts survive restarts and are shared by all API instances. The limiters cover:
  - staff sign-in per address, per address and email, and per email;
  - password re-entry;
  - customer sign-in codes;
  - orders;
  - reviews;
  - test notifications.
- **Atomic counting.** Each hit is one `INSERT … ON CONFLICT DO UPDATE`. Concurrent requests each count exactly once, and a window that has ended restarts inside the same statement.
- **Keyed digests only.** Keys are HMAC-SHA256 under a key derived from `SECRETS_KEY` (HKDF, purpose `rate-limit`). No IP address or email is stored. The database also refuses any key that isn't 64 hex characters.
- **Fails closed.** If the table can't be reached, the request is refused with 503 `SERVICE_UNAVAILABLE`. It is never let through.
- **Cleanup.** Expired counters are swept every 10 minutes, using the `resetAt` index.

### Staff sign-in
- Limits:
  - 10 failures per address and email per 15 minutes;
  - 100 per address per 15 minutes;
  - **30 per email per hour from any address** (choice C).
- The admin panel and rider app share these counts.
- Unknown emails get the same answers as real ones, including the same password-hashing time (about 340 ms per failure).
- The first lockout of an hour for a real staff email is written to the audit log.

### Password re-entry (choice D)
- These actions need the super admin's own `currentPassword`:
  - creating staff;
  - changing a role;
  - switching a login off **or on**;
  - resetting a password.
- Renaming does not need it.
- Answers:
  - missing password: 400 `REAUTH_REQUIRED`;
  - wrong password: 422 `INVALID_CREDENTIALS`, audited as `REAUTH_FAILED`.
- **Wrong passwords are rate-limited:** 10 per 15 minutes per account, counted together with "change my password".

### Sessions end at once
- Role change, switching off and password reset delete every session of that account **in the same transaction** as the change. That covers admin panel cookies and rider app tokens alike.
- Changing your own password signs out your other devices.

### Last super admin
- Role and on/off changes lock every super admin row (`FOR UPDATE`, in id order) before checking.
- Two super admins demoting or switching off each other at the same instant can't leave the shop without one.

### Security audit log (`SecurityAuditEvent`)
- **Actions recorded:**
  - staff created;
  - role changed (from/to);
  - switched off;
  - switched on;
  - password reset;
  - own password changed;
  - wrong password when confirming;
  - sign-in locked.
- **Fields recorded:** who, their role, which account, IP address, user agent and time.
- **No credentials:** entries have fixed fields only, and a detail key that looks like a credential (`pass|otp|code|token|secret|hash|key|cookie|session`) is refused in code.
- **Database protection:**
  - UPDATE is always refused.
  - DELETE is refused unless the retention sweep switches it on for its own transaction, and even then only for rows older than 30 days.
  - TRUNCATE is always refused. There is no switch an application role could turn on. The test suite empties its throwaway database as a superuser, with `session_replication_role = replica`, which PostgreSQL refuses to ordinary roles.
- **Retention:** `AUDIT_RETENTION_DAYS`, default 365, range 30–3650, swept daily.
- **API:** `GET /api/v1/admin/security-events`. Super admins only, not cached. Supports:
  - `page`, `limit`;
  - `from`/`to` (shop days, IST);
  - `action`;
  - `staffId` (as actor or target).

### Customer sign-in codes (choice B)
- At most 20 wrong codes per email in any 24 hours, counted across all codes, so resending does not reset the count.
- Past that, asking for **and** checking codes are refused: 429 with `details.reason = DAILY_CODE_LIMIT`.

### Email enumeration
- Registration answers identically whether or not the email has an account: same status, same body and the same work, including the email send.
- The owner of an existing account gets a "you already have an account" email, without a code.
- Verifying a registration code for an existing email gets the ordinary "code not correct" answer.

### Production fails safe (choice A)
- `NODE_ENV` has no default, so the API refuses to start without it.
- Production refuses to start without `CORS_ORIGINS` and `SECRETS_KEY`.
- A `[config]` summary line prints at start, without secrets, plus a loud warning in development.
- Docker publishes the API on `127.0.0.1` unless `API_BIND` says otherwise, and the development default stays.

### Admin panel
- **"Your password" field** in:
  - Add staff login;
  - Reset password;
  - role change;
  - deactivate;
  - activate (activating used to be a one-click action and now has a dialog).
- **Password errors:** a wrong or missing password is shown under the field, and only your own password is cleared. Rate-limit messages appear as an alert.
- **New "Security activity" section** on the Staff page, for super admins only:
  - read-only;
  - date range, action and staff filters with Clear;
  - pagination;
  - refreshes after each staff change.

### Customer app
- After the daily code lockout, the sign-in screen stays on the email step and shows the message. The ordinary "asked too soon" refusal still opens the code box as before.

### API docs (Swagger)
- Registration no longer lists the removed `409 ACCOUNT_EXISTS`.
- The sign-in code endpoints describe the daily limit.
- Staff endpoints were never in the Swagger docs and still aren't.

---

## 2. Modified files

Only Part 2 files are listed. Other people's work is excluded.

### Backend (DoorKart-Backend)

**Changed (25 files, +412 / −113):**
- **Config and Docker:** `.env.example`, `.env.docker.example`, `compose.yaml`, `docs/docker.md`
- **Schema:** `prisma/schema.prisma`
- **App code:**
  - `src/config/env.ts`, `src/server.ts`, `src/docs/openapi.ts`
  - `src/lib/errors.ts`, `src/lib/secrets.ts`
  - `src/modules/accounts/accounts.routes.ts`, `src/modules/accounts/otp.service.ts`
  - `src/modules/admin/admin.routes.ts`, `src/modules/admin/auth/admin-auth.routes.ts`
  - `src/modules/admin/notifications/admin-notifications.routes.ts`
  - `src/modules/admin/staff/admin-staff.routes.ts`
  - `src/modules/orders/orders.routes.ts`, `src/modules/reviews/reviews.routes.ts`
  - `src/modules/rider-app/rider-app.routes.ts`
- **Tests:** `tests/helpers.ts`, `tests/manual-auth.test.ts`, `tests/admin-staff-and-corrections.test.ts`, `tests/riders.test.ts`, `tests/rider-actions.test.ts`, `tests/rider-cash.test.ts`

**New:**
- `prisma/migrations/20261218090000_security_rate_limits_and_audit/migration.sql`
- `src/lib/rate-limit-store.ts`
- `src/modules/admin/auth/password-limits.ts`
- `src/modules/security/audit.service.ts`
- `src/modules/security/maintenance.ts`
- `src/modules/security/security-events.routes.ts`
- `tests/security-part-2.test.ts`
- `docs/security-part-2.md`

**Excluded:** `scripts/catalog-seed-data.ts` (your uncommitted change).

### Admin panel (DoorKart-Frontend)

**Changed (3 files, +95 / −40):**
- `src/features/staff/staff-dialogs.jsx`
- `src/features/staff/staff-page.jsx`
- `src/services/api/admin-api.js`

**New:**
- `src/features/staff/password-confirm-dialog.jsx`
- `src/features/staff/security-activity.jsx`

**Excluded:**
- `src/components/products/media-manager.jsx`: modified by someone else, untouched by me.
- The generated `src/.next/` and `src/node_modules/` folders.

### BuyNest root repo

It tracks the same Backend and Admin files above as ordinary files, plus one more:
- `App/BuyNest/src/features/auth/sign-in-screen.tsx` (+3 / −1).

**Excluded:** the same two files as above, plus the generated folders.

---

## 3. Database migration

**Name:** `20261218090000_security_rate_limits_and_audit`

**Effect:** purely additive. No existing table, column or row changes.

| Object | Details |
|---|---|
| `RateLimitBucket` | `key text PK`, `hits int`, `resetAt timestamp`. Checks: `hits >= 0`, `key ~ '^[0-9a-f]{64}$'`. Index on `resetAt`. |
| enum `SecurityAuditAction` | `STAFF_CREATED`, `STAFF_ROLE_CHANGED`, `STAFF_DEACTIVATED`, `STAFF_REACTIVATED`, `STAFF_PASSWORD_RESET`, `OWN_PASSWORD_CHANGED`, `REAUTH_FAILED`, `STAFF_LOGIN_LOCKED` |
| `SecurityAuditEvent` | `id`, `action`, `actorId/Name/Role`, `targetId/Name/Email`, `details jsonb`, `ipAddress`, `userAgent`, `createdAt`. Indexes: `(createdAt,id)`, `(action,createdAt)`, `(actorId,createdAt)`, `(targetId,createdAt)`. |
| `security_audit_guard_row` + trigger `SecurityAuditEvent_permanent` | Row-level BEFORE UPDATE OR DELETE. |
| `security_audit_guard_truncate` + trigger `SecurityAuditEvent_no_truncate` | Statement-level BEFORE TRUNCATE. |

### Applied to the development database

1. **Backup:** a full copy of `Backend\.pgdata`, taken with the database stopped, to `C:\Ashu\projects\BuyNest-backups\before-security-part-2-2026-12-18`.
   - Verified: 1,532 files and 71,103,023 bytes, every file's SHA-256 identical to the source.
   - It contains `RESTORE.txt`.
2. **Migration:** applied with `prisma migrate deploy`. 19 → 20 migrations; only this one was pending.
3. **Existing data:** all 36 existing tables have the same row count and the same content hash before and after the migration, and again after all the dev checks. No existing enum changed.
4. **New tables:** created exactly as above, and both are empty.
5. **Drift:** `prisma migrate diff` (database vs `schema.prisma`) shows an empty migration, so there is no drift.
6. **Guard fix and re-apply:** the first version let TRUNCATE through when a session switch was on, and an app-level role could turn that switch on (see section 5). Before committing, the guard was changed to refuse always. The dev database was then brought in line, while both new tables were still empty:
   - the documented rollback SQL ran as written, removing the tables, enum, functions and migration record;
   - `prisma migrate deploy` re-applied the corrected migration;
   - existing tables were still unchanged, and there was still no drift.

   This also exercised the rollback procedure for real.

---

## 4. Automated test results

| Project | Check | Result |
|---|---|---|
| Backend | `tsc --noEmit` | clean |
| Backend | `eslint .` | clean |
| Backend | `vitest run` (throwaway PostgreSQL) | **697 / 697 passed, 50 files**. That is 679 before Part 2, plus 18 new security tests. |
| Backend | `openapi.test.ts` after the docs fix | 5 / 5 passed |
| Admin | `eslint src` | 0 errors. 1 old warning, not from Part 2: unused `PageHeader` import in another file. |
| Admin | `vitest run` | 87 / 87 passed |
| Admin | `next build` | compiled successfully |
| App | `tsc --noEmit` | clean |
| App | `npm run lint` | 0 errors. 1 old warning, not from Part 2. |

One failure appeared during the work: a test-helper change of mine (interactive transaction, 5-second limit) timed out in the full run. It was fixed by switching to a batch transaction, and the full suite was rerun: 697 passed.

---

## 5. Security and concurrency test results

### Automated, on real PostgreSQL with the same migration (`tests/security-part-2.test.ts`)
- **40 simultaneous hits** counted exactly 1…40, with a final count of 40.
- **Keys:** 64-hex HMAC digests only, different per limiter; no email or address appears.
- **Windows and sweep:** an ended window restarts at 1; the sweep removes only ended windows.
- **Restart:** a fresh app instance is still blocked by the earlier failures.
- **Fail closed:** with the counter table unreachable, sign-in gets 503 and no session cookie.
- **Per-email limit:**
  - blocks even the correct password once over the limit;
  - an unknown email gets the identical answer;
  - exactly one lockout audit entry;
  - the panel and rider app share the count.
- **Daily code limit:**
  - 4 codes × 5 wrong = 20;
  - asking for and checking codes are then refused with `DAILY_CODE_LIMIT`;
  - after the failures age past 24 hours, sign-in works again.
- **Super admin race:** two super admins demoting each other at the same instant, and switching each other off, each run 3 rounds. Every time exactly one request succeeds and exactly one active super admin remains.
- **Password re-entry:**
  - required for create, role, off, on and reset; not for a rename;
  - a wrong password gets 422 and an audit entry;
  - after 10 wrong (shared with change-password), even the right password is refused with 429.
- **Session revocation:**
  - a role change ends the panel cookie **and** the rider app token (401 on the next request), with 0 sessions left;
  - a reset ends sessions, and switching off ends them too.
- **Audit content:**
  - all 6 actions recorded in order, with from/to details;
  - no password (old, new, reset) and no session token hash appears anywhere in the stored entries.
- **Audit protection:**
  - UPDATE, DELETE and TRUNCATE are refused;
  - the sweep can't remove entries newer than 30 days;
  - a 365-day sweep removes only the 400-day-old entry;
  - a 5-day setting is raised to 30.
- **Security events API:**
  - a rider gets 403 and an ordinary admin gets 403;
  - pagination, action, staff and date filters work;
  - an invalid action gets 400;
  - responses are sent with `Cache-Control: no-store`.
- **Registration:** an existing email gets the same status and body as a new one, and the email it receives contains no code.
- **Startup:**
  - no `NODE_ENV`: refuses to start;
  - production without `CORS_ORIGINS`/`SECRETS_KEY`: refuses, without printing the database password;
  - a complete production config starts.

### On the real development database and running API
- `GET /security-events` without signing in: 401.
- Sign-in with a made-up email (matching no account):
  - 10 × 401, then 429 with Retry-After of about 15 minutes;
  - **after restarting the backend, still 429** (the counts were 12, 12 and 10);
  - 3 counters stored, all 64-hex digests, with no email or address in them;
  - no audit entry, correctly, since no account matched;
  - the counters were removed afterwards.
- **Tampering with the audit log**, inside a transaction that was always rolled back:
  - edit: refused;
  - delete a new entry: refused;
  - delete an old entry without the sweep switch: refused;
  - truncate: refused;
  - sweep switch on, new entry: refused;
  - sweep switch on, 400-day-old entry: allowed.
  - 0 entries were left.
- **As an application-level role.** This used a temporary role with all privileges on the two tables, but not owner and not superuser, like a production runtime role. It was created inside the transaction and rolled back.
  - TRUNCATE with the old test switch turned on: refused. **The first version allowed this; it was fixed before committing.**
  - `session_replication_role = replica`: refused (permission denied).
  - `ALTER TABLE … DISABLE TRIGGER`: refused (must be owner).
  - Deleting a new entry with the sweep switch on: refused.
  - So production credentials cannot use the test-suite reset or any other way to empty or edit the log, as long as they don't belong to the owner or a superuser.

### Browser checks

**Admin panel:** run with a stubbed `fetch`, made-up staff and made-up passwords, never a real one.
- **All five password dialogs** were tested: add staff, role change, deactivate, activate, reset.
  - Empty: nothing sent, and "Enter your password to confirm." shown.
  - Wrong: "Your password is not correct." under the field, only your own password cleared, nothing changed.
  - 429: the server's "Too many wrong passwords…" message.
  - Correct: the change is made, the toast mentions the sign-out, and the list and activity refresh.
  - Every request carried `currentPassword`.
- **Security activity:**
  - newest first, with readable labels, role from → to, actor, account and address;
  - page 2 and 10 rows per page work;
  - the action filter, staff filter, From/To dates (To can't be before From) and their combination work;
  - Clear resets them.
  - A made-up plain admin sees "Super admins only", no Security activity, and no request is made.
- **Console:** no errors, apart from the expected 401 from the real `/auth/me` before the stub was installed.

**Customer app (web):** with a stubbed `fetch` and a made-up email.
- The daily lockout keeps the email step with the message.
- An ordinary "asked too soon" 429 still opens the code box.

### Not exercised on the development database
These are covered only by the automated suite on a real PostgreSQL:
- session revocation;
- the super admin race;
- fail-closed;
- the daily code limit;
- password re-entry against the real API.

Exercising them on dev would need either your real password, or test staff accounts whose audit entries cannot be removed for 30 days (by design). Breaking the dev counter table to test fail-closed was also avoided.

The Docker `compose.yaml` change was not validated, because Docker isn't installed here.

---

## 6. Performance impact

- **Counter write:** median 0.37 ms and 95th percentile 0.68 ms on the dev database (500 runs, rolled back). Each limited request makes one write per limiter:
  - staff sign-in: 3;
  - customer sign-in code, order, review or test notification: 1;
  - staff password checks: 1.
- **Unlimited requests:** browsing, product lists and most admin pages are unchanged.
- **Audit inserts:** one per staff access change, inside the same transaction. These are rare.
- **Refused requests stay cheap:** a refused sign-in answered in 3 ms, before any password hashing.
- **Background work:**
  - one indexed `DELETE` every 10 minutes for expired counters;
  - one indexed `DELETE` a day for audit retention.
- **Table growth:**
  - `RateLimitBucket` holds only active windows, a few rows per active client.
  - `SecurityAuditEvent` grows only with staff changes; a small shop should expect a few hundred rows a year.
- **Role and on/off changes** briefly lock the super admin rows. That's a handful of rows, and it's rare.

---

## 7. Remaining security risks

1. **Database owner can bypass audit protection.**
   - An application role (not owner, not superuser) can't edit, truncate or switch off the protection.
   - A superuser, or the role that owns the table, can still disable triggers or drop it.
   - The development database runs as the `postgres` superuser, which also owns the tables.
   - Any role with DELETE privilege can use the retention sweep's switch, which is how the API runs the sweep. It can only remove entries older than 30 days.

   Recommendation for production:
   - a separate migration-owner role, and a runtime role that owns nothing and has no ALTER/DROP/TRIGGER;
   - optionally, ship audit entries to an external log store.
2. **Deliberate lockouts are possible (accepted trade-off).**
   - Anyone who knows a staff email can block that email's sign-in for up to an hour (30 failures), and the panel has no unlock button yet.
   - Anyone who knows a customer email can block code sign-in for a day; Google sign-in still works.
3. **A database outage blocks limited requests.** Sign-in, orders and reviews get 503 rather than being let through. That is fail-closed by design, but a database outage now also blocks those requests.
4. **Timing is equalised, not constant-time.** Unknown-email sign-ins and registrations do the same work, but tiny differences (such as which email template is sent) could in theory be measured.
5. **No `SECRETS_KEY` in development.** The counters then use a random per-process key, which resets on restart. Production refuses to start without `SECRETS_KEY`.
6. **The audit log stores personal data.** It keeps IP addresses and user agents for 365 days, which should be mentioned in the privacy notice.
7. **Not audited yet:**
   - changes to settings and secrets (SMTP, Firebase);
   - customer account events;
   - catalogue and order actions.
8. **Behind a proxy, IPs depend on `TRUST_PROXY_HOPS`.** If it is wrong, every client looks like the proxy. Per-address limits would then hit everyone together, and audit IPs would be wrong.
9. **Older admin panel builds lose staff management.** They can still sign in and work, but adding or changing staff now needs the new panel. Deploy the panel together with the backend. The rider app and customer app need no update to keep working.
10. **Advisories carried over from Part 1:** the Prisma CLI `effect` advisory (a development tool) and the app's 3 moderate Expo advisories.

**Noticed, not changed (it predates Part 2):** when a dialog opens, keyboard focus starts on its close (×) button, not the first field. This affects all admin dialogs.

---

## 8. Production deployment and rollback checklist

### Before
1. Approve and merge the three branches into `main`, then deploy from `main`.
2. Back up production:
   - `pg_dump --format=custom --file=doorkart-before-security-part-2.dump "$DATABASE_URL"`;
   - check the dump with `pg_restore --list`;
   - keep it off the server.
3. Set the environment:
   - `NODE_ENV=production`;
   - `CORS_ORIGINS` (the admin panel's address);
   - `SECRETS_KEY`: **keep the current value if one is set**, because changing it makes saved SMTP/Firebase secrets unreadable;
   - `TRUST_PROXY_HOPS` (the number of reverse proxies in front);
   - `AUDIT_RETENTION_DAYS` (default 365);
   - with Docker, `API_BIND=127.0.0.1` behind a reverse proxy.
4. Recommended: create a runtime database role without schema privileges, and run migrations with the owner role.

### Deploy
5. `npx prisma migrate deploy --config prisma7.config.ts`, using the owner role.
6. Start the new backend.
7. Check the `[config]` line:
   - `mode=production`;
   - the expected `trustedProxies`;
   - `allowedOrigins` ≥ 1;
   - `secretsKey=set`.
8. Deploy the admin panel straight after the backend.
9. The rider app needs no release. Ship the customer app change in its next release; until then the old app works, but after the daily lockout it opens an empty code box.

### After
10. Sign in to the admin panel. The Staff page should show "Security activity".
11. In the database, check that `RateLimitBucket` rows appear with 64-hex keys after sign-ins.
12. Optionally, make a harmless confirmed change (for example, deactivate then reactivate a test login) and check that two audit entries appear.
13. Watch for 503 `SERVICE_UNAVAILABLE` and unusual 429 rates in the first days.

### Rollback
- **A. Code only** (keeps all data): redeploy the previous backend and admin panel. The new tables can stay; old code ignores them.
- **B. Schema too:** after A, run the rollback SQL in `Backend/docs/security-part-2.md`. It drops the triggers, functions, both tables and the enum, and removes the migration record. **This deletes the audit history.**
- **C. Full restore:** restore the `pg_dump` from step 2. This loses anything written since.
- **Development database:** follow `RESTORE.txt` in `C:\Ashu\projects\BuyNest-backups\before-security-part-2-2026-12-18`.

---

## 9. Safeguards requested, and where they are met

| Requirement | Status |
|---|---|
| A. Docker stays development, API on 127.0.0.1 | Done: `API_BIND`, compose and docs. Not run, because Docker isn't installed. |
| B. 20 wrong codes per email per 24h | Done and tested |
| C. 30 staff sign-in failures per email per hour | Done and tested |
| D. Password re-entry for create / role / on-off / reset | Done and tested: API and UI |
| Combined per-IP and per-email limits | Done: address, address+email, email |
| Resend doesn't reset failure counters | Done: the daily count spans all codes. Tested. |
| Limits persist across restarts and instances | Done: database store. Tested, also on dev with a real restart. |
| Audit log for sensitive staff actions | Done: 8 actions |
| Session revocation on reset, deactivation, privilege change | Done, in the same transaction. Tested for panel and rider app. |
| Email enumeration protection | Done: registration and staff sign-in. Tested. |
| Tests: concurrent super admins, rate limiting, re-entry | Done: 18 new tests |
| Backward compatibility | Rider app and customer app: unchanged contracts, apart from fewer registration error cases. Admin panel: deploy together with the backend. |
| Indexes and atomic counting | Done |
| Keyed HMAC-SHA256 identifiers | Done, with a database check |
| Expired counter cleanup | Done: every 10 minutes |
| Configurable retention, default 365 | Done: 30–3650 |
| Database-level audit protection | Done: triggers. See risk 1. |
| Security Activity super admins only | Done: API 403, UI hidden |
| Pagination, date, action and staff filters | Done and checked in the browser |
| No credentials in audit | Done: fixed fields, credential-like detail keys refused. Tested. |
| No bypass during database failure or concurrency | Done: fail closed, atomic upsert. Tested. |
| Registration identical by content, status, timing | Done. Timing equalised (see risk 4). |
| Immediate invalidation on role change, panel and rider | Done and tested |
| Backup and rollback procedure | Done: verified backup, `RESTORE.txt`, rollback SQL in the docs |
| Password re-entry attempts rate-limited | Done: 10 per 15 minutes, shared with change-password |
