-- Security Part 3. Backup, rollback and their limits: docs/security-part-3.md.

-- 1. Order tracking tokens: keep only their SHA-256. The column is renamed so that code from before this
--    change fails loudly instead of comparing a token with a hash. Links customers already hold keep
--    working: the API hashes the token it is given the same way (SHA-256 of the UTF-8 text, lowercase hex).
--    This cannot be undone: the original tokens are not kept anywhere.
ALTER TABLE "Order" RENAME COLUMN "trackingToken" TO "trackingTokenHash";
UPDATE "Order" SET "trackingTokenHash" = encode(sha256(convert_to("trackingTokenHash", 'UTF8')), 'hex');

-- 2. Order history entries made by the server itself (automatic cancellation of unconfirmed orders).
ALTER TABLE "OrderStatusHistory" ADD COLUMN "isAutomatic" BOOLEAN NOT NULL DEFAULT false;

-- 3. New security audit actions.
ALTER TYPE "SecurityAuditAction" ADD VALUE 'STAFF_LOGIN_UNLOCKED';
ALTER TYPE "SecurityAuditAction" ADD VALUE 'SETTINGS_CHANGED';
ALTER TYPE "SecurityAuditAction" ADD VALUE 'NOTIFICATION_PROVIDER_CHANGED';

-- 4. Automatic cancellation counts from now, not from when each waiting order was placed: deploying it must
--    not cancel, at once, orders that are already waiting. Changing the setting later restarts the clock too.
INSERT INTO "Setting" ("key", "value", "isSecret", "updatedAt")
VALUES ('orders.autoCancelSince', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), false, now())
ON CONFLICT ("key") DO NOTHING;
