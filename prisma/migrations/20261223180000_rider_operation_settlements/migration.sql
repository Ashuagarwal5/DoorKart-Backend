-- Rider app, Phase 3: a money update the server refused, sent to the shop by the rider (REPORT) and closed by the
-- shop (SETTLEMENT). Neither ever moves money: a settlement points at money recorded in the usual way, or says that
-- none moved. One new table; no existing table or row changes.
CREATE TYPE "RiderOperationRecordKind" AS ENUM ('REPORT', 'SETTLEMENT');
CREATE TYPE "RiderOperationAction" AS ENUM ('DELIVERED', 'PICKED_UP');
CREATE TYPE "RiderOperationResolution" AS ENUM ('PAYMENT_RECORDED', 'REFUND_RECORDED', 'CORRECTION_RECORDED', 'NO_MONEY_MOVED');

CREATE TABLE "RiderOperationSettlement" (
  "id" TEXT NOT NULL,
  "kind" "RiderOperationRecordKind" NOT NULL,
  "riderId" TEXT NOT NULL,
  "operationRequestId" TEXT NOT NULL,
  "action" "RiderOperationAction" NOT NULL,
  "orderId" TEXT NOT NULL,
  "returnCaseId" TEXT,
  "phoneAmountPaise" INTEGER NOT NULL,
  "receiptNumber" TEXT,
  "refusalCode" TEXT,
  "phoneTime" TIMESTAMP(3),
  "reportId" TEXT,
  "resolution" "RiderOperationResolution",
  "orderPaymentId" TEXT,
  "cashEntryId" TEXT,
  "recordedAmountPaise" INTEGER,
  "reason" TEXT,
  "requestId" TEXT,
  "requestFingerprint" TEXT NOT NULL,
  "recordedById" TEXT NOT NULL,
  "recordedByName" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RiderOperationSettlement_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "RiderOperationSettlement_amount_check" CHECK ("phoneAmountPaise" > 0 AND ("recordedAmountPaise" IS NULL OR "recordedAmountPaise" > 0)),
  CONSTRAINT "RiderOperationSettlement_fingerprint_check" CHECK ("requestFingerprint" ~ '^[0-9a-f]{64}$'),
  -- A pickup always names its return case; a delivery never does.
  CONSTRAINT "RiderOperationSettlement_task_check" CHECK (("action" = 'PICKED_UP') = ("returnCaseId" IS NOT NULL)),
  -- A report carries nothing the shop decides; a settlement always closes one report, with a decision and a reason.
  CONSTRAINT "RiderOperationSettlement_kind_check" CHECK (
    ("kind" = 'REPORT' AND "reportId" IS NULL AND "resolution" IS NULL AND "orderPaymentId" IS NULL AND "cashEntryId" IS NULL
      AND "recordedAmountPaise" IS NULL AND "reason" IS NULL AND "requestId" IS NULL)
    OR ("kind" = 'SETTLEMENT' AND "reportId" IS NOT NULL AND "resolution" IS NOT NULL AND "requestId" IS NOT NULL
      AND "reason" IS NOT NULL AND length(trim("reason")) >= 5)
  ),
  -- Each decision points at exactly the kind of record it names, for the kind of update it can close.
  CONSTRAINT "RiderOperationSettlement_link_check" CHECK (
    "resolution" IS NULL
    OR ("resolution" = 'PAYMENT_RECORDED' AND "action" = 'DELIVERED' AND "orderPaymentId" IS NOT NULL AND "cashEntryId" IS NULL AND "recordedAmountPaise" IS NOT NULL)
    OR ("resolution" = 'REFUND_RECORDED' AND "action" = 'PICKED_UP' AND "cashEntryId" IS NOT NULL AND "orderPaymentId" IS NULL AND "recordedAmountPaise" IS NOT NULL)
    OR ("resolution" = 'CORRECTION_RECORDED' AND "cashEntryId" IS NOT NULL AND "orderPaymentId" IS NULL AND "recordedAmountPaise" IS NOT NULL)
    OR ("resolution" = 'NO_MONEY_MOVED' AND "orderPaymentId" IS NULL AND "cashEntryId" IS NULL AND "recordedAmountPaise" IS NULL)
  )
);
-- One report and one settlement per phone update; one settlement per report, payment and cash entry.
CREATE UNIQUE INDEX "RiderOperationSettlement_riderId_operationRequestId_kind_key" ON "RiderOperationSettlement"("riderId", "operationRequestId", "kind");
CREATE UNIQUE INDEX "RiderOperationSettlement_reportId_key" ON "RiderOperationSettlement"("reportId");
CREATE UNIQUE INDEX "RiderOperationSettlement_orderPaymentId_key" ON "RiderOperationSettlement"("orderPaymentId");
CREATE UNIQUE INDEX "RiderOperationSettlement_cashEntryId_key" ON "RiderOperationSettlement"("cashEntryId");
CREATE UNIQUE INDEX "RiderOperationSettlement_requestId_key" ON "RiderOperationSettlement"("requestId");
CREATE INDEX "RiderOperationSettlement_riderId_kind_createdAt_id_idx" ON "RiderOperationSettlement"("riderId", "kind", "createdAt", "id");
ALTER TABLE "RiderOperationSettlement" ADD CONSTRAINT "RiderOperationSettlement_riderId_fkey" FOREIGN KEY ("riderId") REFERENCES "AdminUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RiderOperationSettlement" ADD CONSTRAINT "RiderOperationSettlement_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RiderOperationSettlement" ADD CONSTRAINT "RiderOperationSettlement_returnCaseId_fkey" FOREIGN KEY ("returnCaseId") REFERENCES "ReturnCase"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RiderOperationSettlement" ADD CONSTRAINT "RiderOperationSettlement_reportId_fkey" FOREIGN KEY ("reportId") REFERENCES "RiderOperationSettlement"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RiderOperationSettlement" ADD CONSTRAINT "RiderOperationSettlement_orderPaymentId_fkey" FOREIGN KEY ("orderPaymentId") REFERENCES "OrderPayment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RiderOperationSettlement" ADD CONSTRAINT "RiderOperationSettlement_cashEntryId_fkey" FOREIGN KEY ("cashEntryId") REFERENCES "RiderCashEntry"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TRIGGER "RiderOperationSettlement_permanent" BEFORE UPDATE OR DELETE ON "RiderOperationSettlement"
  FOR EACH ROW EXECUTE FUNCTION "forbid_row_change"();
