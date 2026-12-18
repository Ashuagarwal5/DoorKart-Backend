-- Security Part 2. Additive only: two new tables, no change to existing tables or rows.

-- Shared, persistent rate-limit counters (keys are HMAC-SHA256 digests, never raw IPs or emails).
CREATE TABLE "RateLimitBucket" (
  "key" TEXT NOT NULL,
  "hits" INTEGER NOT NULL,
  "resetAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "RateLimitBucket_pkey" PRIMARY KEY ("key"),
  CONSTRAINT "RateLimitBucket_hits_check" CHECK ("hits" >= 0),
  CONSTRAINT "RateLimitBucket_key_check" CHECK ("key" ~ '^[0-9a-f]{64}$')
);
CREATE INDEX "RateLimitBucket_resetAt_idx" ON "RateLimitBucket"("resetAt");

-- Append-only security audit log.
CREATE TYPE "SecurityAuditAction" AS ENUM (
  'STAFF_CREATED', 'STAFF_ROLE_CHANGED', 'STAFF_DEACTIVATED', 'STAFF_REACTIVATED', 'STAFF_PASSWORD_RESET',
  'OWN_PASSWORD_CHANGED', 'REAUTH_FAILED', 'STAFF_LOGIN_LOCKED'
);
CREATE TABLE "SecurityAuditEvent" (
  "id" TEXT NOT NULL,
  "action" "SecurityAuditAction" NOT NULL,
  "actorId" TEXT,
  "actorName" TEXT,
  "actorRole" TEXT,
  "targetId" TEXT,
  "targetName" TEXT,
  "targetEmail" TEXT,
  "details" JSONB,
  "ipAddress" TEXT,
  "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SecurityAuditEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "SecurityAuditEvent_createdAt_id_idx" ON "SecurityAuditEvent"("createdAt", "id");
CREATE INDEX "SecurityAuditEvent_action_createdAt_idx" ON "SecurityAuditEvent"("action", "createdAt");
CREATE INDEX "SecurityAuditEvent_actorId_createdAt_idx" ON "SecurityAuditEvent"("actorId", "createdAt");
CREATE INDEX "SecurityAuditEvent_targetId_createdAt_idx" ON "SecurityAuditEvent"("targetId", "createdAt");

-- Rows can never be changed. Deletion only by the retention sweep, which sets
-- doorkart.audit_retention_sweep = 'on' for its own transaction, and only for rows older than 30 days.
CREATE FUNCTION "security_audit_guard_row"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'SecurityAuditEvent rows are permanent and cannot be changed';
  END IF;
  IF coalesce(current_setting('doorkart.audit_retention_sweep', true), '') <> 'on'
     OR OLD."createdAt" >= (now() AT TIME ZONE 'UTC') - interval '30 days' THEN
    RAISE EXCEPTION 'SecurityAuditEvent rows can only be removed by the retention sweep, after 30 days';
  END IF;
  RETURN OLD;
END
$$;
CREATE TRIGGER "SecurityAuditEvent_permanent" BEFORE UPDATE OR DELETE ON "SecurityAuditEvent"
  FOR EACH ROW EXECUTE FUNCTION "security_audit_guard_row"();

-- TRUNCATE bypasses row triggers, so it is refused separately, always: there is no switch an
-- application role could turn on. (The test suite empties its throwaway database as a superuser,
-- with session_replication_role = replica, which PostgreSQL refuses to ordinary roles.)
CREATE FUNCTION "security_audit_guard_truncate"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'SecurityAuditEvent cannot be truncated';
END
$$;
CREATE TRIGGER "SecurityAuditEvent_no_truncate" BEFORE TRUNCATE ON "SecurityAuditEvent"
  FOR EACH STATEMENT EXECUTE FUNCTION "security_audit_guard_truncate"();
