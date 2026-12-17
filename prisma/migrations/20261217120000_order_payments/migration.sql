-- Payments become permanent entries per order, so an order can be paid in advance, in parts, and by different
-- methods. paymentStatus keeps its meaning (COLLECTED = fully paid), so existing reports stay correct.
CREATE TYPE "PaymentEntryMethod" AS ENUM ('CASH', 'UPI', 'BANK_TRANSFER', 'CARD', 'OTHER');
CREATE TYPE "PaymentEntryKind" AS ENUM ('RECEIVED', 'REFUNDED', 'REVERSED');

ALTER TABLE "Order" ADD COLUMN "amountPaidPaise" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "ReturnCase" ADD COLUMN "refundMethod" "PaymentEntryMethod" NOT NULL DEFAULT 'CASH';

CREATE TABLE "OrderPayment" (
  "id" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "kind" "PaymentEntryKind" NOT NULL,
  "method" "PaymentEntryMethod" NOT NULL,
  "amountPaise" INTEGER NOT NULL,
  "reference" TEXT,
  "note" TEXT,
  "requestId" TEXT NOT NULL,
  "requestFingerprint" TEXT NOT NULL,
  "reversesId" TEXT,
  "recordedByAdminId" TEXT,
  "recordedByName" TEXT NOT NULL,
  "happenedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "OrderPayment_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "OrderPayment_amount_check" CHECK ("amountPaise" > 0),
  CONSTRAINT "OrderPayment_reversal_check" CHECK (("kind" = 'REVERSED') = ("reversesId" IS NOT NULL))
);
CREATE UNIQUE INDEX "OrderPayment_requestId_key" ON "OrderPayment"("requestId");
CREATE UNIQUE INDEX "OrderPayment_reversesId_key" ON "OrderPayment"("reversesId");
CREATE INDEX "OrderPayment_orderId_happenedAt_id_idx" ON "OrderPayment"("orderId", "happenedAt", "id");
CREATE INDEX "OrderPayment_method_happenedAt_idx" ON "OrderPayment"("method", "happenedAt");
ALTER TABLE "OrderPayment" ADD CONSTRAINT "OrderPayment_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "OrderPayment" ADD CONSTRAINT "OrderPayment_reversesId_fkey" FOREIGN KEY ("reversesId") REFERENCES "OrderPayment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Backfill: every order already marked collected was paid in full, in cash, when it was marked.
INSERT INTO "OrderPayment" ("id", "orderId", "kind", "method", "amountPaise", "note", "requestId", "requestFingerprint",
                            "recordedByAdminId", "recordedByName", "happenedAt", "createdAt")
SELECT 'backfill_' || o."id", o."id", 'RECEIVED', 'CASH', o."grandTotalPaise", 'Recorded before payment entries existed',
       'backfill-' || o."id", 'backfill', h."adminUserId", COALESCE(a."name", 'Shop'),
       COALESCE(o."paymentCollectedAt", o."updatedAt"), CURRENT_TIMESTAMP
FROM "Order" o
LEFT JOIN LATERAL (
  SELECT p."adminUserId" FROM "PaymentStatusHistory" p
  WHERE p."orderId" = o."id" AND p."toStatus" = 'COLLECTED'
  ORDER BY p."createdAt" DESC LIMIT 1
) h ON TRUE
LEFT JOIN "AdminUser" a ON a."id" = h."adminUserId"
WHERE o."paymentStatus" = 'COLLECTED' AND o."grandTotalPaise" > 0;
UPDATE "Order" SET "amountPaidPaise" = "grandTotalPaise" WHERE "paymentStatus" = 'COLLECTED';

-- The running total never goes below zero or above the order total, and "collected" means fully paid.
ALTER TABLE "Order" ADD CONSTRAINT "Order_amount_paid_check" CHECK (
  "amountPaidPaise" BETWEEN 0 AND "grandTotalPaise" AND ("paymentStatus" <> 'COLLECTED' OR "amountPaidPaise" = "grandTotalPaise")
);

-- Money records are permanent. Shared by later ledgers (rider cash). TRUNCATE (test/dev resets) is not a row change.
CREATE FUNCTION "forbid_row_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% rows are permanent: record a correcting entry instead', TG_TABLE_NAME;
END;
$$;
CREATE TRIGGER "OrderPayment_permanent" BEFORE UPDATE OR DELETE ON "OrderPayment"
  FOR EACH ROW EXECUTE FUNCTION "forbid_row_change"();
