# Security Part 2: rate limits, audit log and staff protections

## What it adds

- **Shared, persistent rate limits.** Every limiter keeps its counts in the `RateLimitBucket` table, so counts are shared by all API instances and survive restarts.
  - Covers staff sign-in (per address, per address and email, per email), password re-entry, customer sign-in per address, orders, reviews, and test notifications.
  - Each hit is a single atomic `INSERT ... ON CONFLICT DO UPDATE`.
  - Keys are HMAC-SHA256 digests under a key derived from `SECRETS_KEY`, so no raw IP or email is ever stored.
  - If the table cannot be reached the request is refused with 503, never let through.
  - Expired counters are swept every 10 minutes.
- **Security audit log** (`SecurityAuditEvent`). Records:
  - staff logins created;
  - role changes;
  - logins switched off or on;
  - password resets;
  - own password changes;
  - wrong passwords when confirming a change;
  - the first sign-in lockout of a window.

  Each entry has who, what, to whom, when, IP address and user agent. Never a password, code or token: entries have fixed fields, and a deny-list refuses credential-like detail keys.
- **Database protection for the audit log:**
  - row edits are always refused;
  - deletion is refused unless the retention sweep switches it on for its own transaction, and even then only for rows older than 30 days;
  - TRUNCATE is always refused. The test suite empties its throwaway database as a superuser, with `session_replication_role = replica`, which PostgreSQL refuses to ordinary roles.
- **Retention:** `AUDIT_RETENTION_DAYS` (default 365, minimum 30), swept daily.
- **Password re-entry:** creating staff, changing a role, switching a login off or on, and resetting a password need the super admin's current password (`currentPassword`). Wrong passwords are limited to 10 per 15 minutes per account, together with "change my password".
- **Sessions end in the same transaction** when an account's role changes, it is switched off, or its password is reset. This covers panel cookies and rider-app tokens.
- **Last super admin:** role and on/off changes lock every super-admin row first, so two super admins cannot remove each other at the same instant.
- **Customer sign-in codes:**
  - at most 20 wrong codes per email in any 24 hours, counted across all codes, so asking for a new one does not reset it;
  - registration answers the same whether or not an account exists (same status, body and work), and an existing owner gets a "you already have an account" email instead of a code.
- **Production fails safe:**
  - `NODE_ENV` has no default;
  - production refuses to start without `CORS_ORIGINS` and `SECRETS_KEY`;
  - a `[config]` line is printed at start;
  - Docker publishes the API on `127.0.0.1` unless `API_BIND` says otherwise.
- **API:** `GET /api/v1/admin/security-events` (super admins only), with `page`, `limit`, `from`, `to` (IST days), `action` and `staffId`.

## Migration `20261218090000_security_rate_limits_and_audit`

It is additive: two new tables, one enum and two trigger functions. No existing table or row changes.

| Object | Purpose |
|---|---|
| `RateLimitBucket(key PK, hits, resetAt)` + index on `resetAt` | Counters. Checks: `hits >= 0`, `key` is 64 hex characters. |
| enum `SecurityAuditAction` | The 8 recorded actions. |
| `SecurityAuditEvent` + indexes `(createdAt,id)`, `(action,createdAt)`, `(actorId,createdAt)`, `(targetId,createdAt)` | The log. |
| `security_audit_guard_row` + trigger `SecurityAuditEvent_permanent` | Refuses UPDATE; DELETE only via the sweep, only for rows older than 30 days. |
| `security_audit_guard_truncate` + trigger `SecurityAuditEvent_no_truncate` | Always refuses TRUNCATE. |

## Backup before applying

Stop the API and the database, then copy the whole data folder and compare it, as before Phase 2.

For a server with `pg_dump`:
```
pg_dump --format=custom --file=doorkart-before-security-part-2.dump "$DATABASE_URL"
```

## Applying

1. Back up first.
2. Then:
   ```
   npx prisma migrate deploy --config prisma7.config.ts
   ```
3. Restart the API, and check its `[config]` line.

## Rollback

1. Deploy the previous code first, so nothing uses the new tables.
2. Then drop the new objects (this permanently removes the audit history):
   ```sql
   BEGIN;
   DROP TRIGGER IF EXISTS "SecurityAuditEvent_no_truncate" ON "SecurityAuditEvent";
   DROP TRIGGER IF EXISTS "SecurityAuditEvent_permanent" ON "SecurityAuditEvent";
   DROP FUNCTION IF EXISTS "security_audit_guard_truncate"();
   DROP FUNCTION IF EXISTS "security_audit_guard_row"();
   DROP TABLE IF EXISTS "SecurityAuditEvent";
   DROP TYPE IF EXISTS "SecurityAuditAction";
   DROP TABLE IF EXISTS "RateLimitBucket";
   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261218090000_security_rate_limits_and_audit';
   COMMIT;
   ```
3. Alternatively, restore the backup taken before applying.

Leaving the tables in place after rolling back the code is also safe: old code ignores them.

## Limits of database-level protection

The triggers stop the application, bugs and anyone using the application's normal queries. A database superuser or the owner role can still disable triggers or drop the table.

For tamper-evidence against a database administrator, the production setup should:
- run the API with a role that cannot alter the schema (migrations done with a separate owner role);
- ship audit entries to an external log store.
