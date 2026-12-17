-- Rider cash: who physically took each cash payment, and a permanent per-rider ledger of cash collected,
-- refunds handed out, cash handed to the shop and Super Admin corrections. Additive; no existing rows change
-- (orders paid so far were taken by shop staff, so they have no rider).
CREATE TYPE "RiderCashEntryType" AS ENUM ('COD_COLLECTED', 'REFUND_PAID', 'HANDOVER', 'CORRECTION');

-- Adding a column is not a row change, so the payments' "permanent" trigger does not object.
ALTER TABLE "OrderPayment" ADD COLUMN "collectedByRiderId" TEXT;
ALTER TABLE "OrderPayment" ADD CONSTRAINT "OrderPayment_collectedByRiderId_fkey" FOREIGN KEY ("collectedByRiderId") REFERENCES "AdminUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- A rider only ever carries cash.
ALTER TABLE "OrderPayment" ADD CONSTRAINT "OrderPayment_rider_cash_check" CHECK ("collectedByRiderId" IS NULL OR "method" = 'CASH');

CREATE TABLE "RiderCashEntry" (
  "id" TEXT NOT NULL,
  "riderId" TEXT NOT NULL,
  "type" "RiderCashEntryType" NOT NULL,
  "amountPaise" INTEGER NOT NULL,
  "orderId" TEXT,
  "returnCaseId" TEXT,
  "orderPaymentId" TEXT,
  "note" TEXT,
  "requestId" TEXT NOT NULL,
  "requestFingerprint" TEXT NOT NULL,
  "recordedByAdminId" TEXT,
  "recordedByName" TEXT NOT NULL,
  "happenedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RiderCashEntry_pkey" PRIMARY KEY ("id"),
  -- Each type moves cash in one direction only; a correction may go either way but never by zero.
  CONSTRAINT "RiderCashEntry_sign_check" CHECK (
    ("type" = 'COD_COLLECTED' AND "amountPaise" > 0) OR
    ("type" IN ('REFUND_PAID', 'HANDOVER') AND "amountPaise" < 0) OR
    ("type" = 'CORRECTION' AND "amountPaise" <> 0)
  ),
  -- Collected cash always points at its payment; a handover or correction always says why or what.
  CONSTRAINT "RiderCashEntry_source_check" CHECK ("type" <> 'COD_COLLECTED' OR "orderPaymentId" IS NOT NULL),
  CONSTRAINT "RiderCashEntry_note_check" CHECK ("type" <> 'CORRECTION' OR length(trim(coalesce("note", ''))) >= 5)
);
CREATE UNIQUE INDEX "RiderCashEntry_orderPaymentId_key" ON "RiderCashEntry"("orderPaymentId");
CREATE UNIQUE INDEX "RiderCashEntry_requestId_key" ON "RiderCashEntry"("requestId");
CREATE INDEX "RiderCashEntry_riderId_happenedAt_id_idx" ON "RiderCashEntry"("riderId", "happenedAt", "id");
CREATE INDEX "RiderCashEntry_type_happenedAt_idx" ON "RiderCashEntry"("type", "happenedAt");
ALTER TABLE "RiderCashEntry" ADD CONSTRAINT "RiderCashEntry_riderId_fkey" FOREIGN KEY ("riderId") REFERENCES "AdminUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RiderCashEntry" ADD CONSTRAINT "RiderCashEntry_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RiderCashEntry" ADD CONSTRAINT "RiderCashEntry_returnCaseId_fkey" FOREIGN KEY ("returnCaseId") REFERENCES "ReturnCase"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RiderCashEntry" ADD CONSTRAINT "RiderCashEntry_orderPaymentId_fkey" FOREIGN KEY ("orderPaymentId") REFERENCES "OrderPayment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TRIGGER "RiderCashEntry_permanent" BEFORE UPDATE OR DELETE ON "RiderCashEntry"
  FOR EACH ROW EXECUTE FUNCTION "forbid_row_change"();
