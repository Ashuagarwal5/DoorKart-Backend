-- Rider app, Phase 1: every rider action that changes an order's status records its retry key and the
-- fingerprint of what it asked for on the status-history row it writes. A repeat of the same key is answered
-- from that row (exactly, even after the order moved on); the same key with other content is refused.
-- Additive: existing rows keep NULL in both columns, and nothing else changes.
ALTER TABLE "OrderStatusHistory" ADD COLUMN "requestId" TEXT, ADD COLUMN "requestFingerprint" TEXT;

-- One status change per retry key. PostgreSQL allows any number of NULLs in a unique index.
CREATE UNIQUE INDEX "OrderStatusHistory_requestId_key" ON "OrderStatusHistory"("requestId");

-- A key always comes with its fingerprint (a SHA-256 in lower-case hex), and a fingerprint never without a key.
ALTER TABLE "OrderStatusHistory" ADD CONSTRAINT "OrderStatusHistory_request_check" CHECK (
  ("requestId" IS NULL) = ("requestFingerprint" IS NULL)
  AND ("requestId" IS NULL OR length("requestId") BETWEEN 1 AND 200)
  AND ("requestFingerprint" IS NULL OR "requestFingerprint" ~ '^[0-9a-f]{64}$')
);
