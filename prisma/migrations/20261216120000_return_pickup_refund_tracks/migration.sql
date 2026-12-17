-- Return cases get two tracks next to the existing decision status: where the goods are (pickup) and when the
-- refund was paid (at the door or at the shop). Additive; existing cases are backfilled below.
CREATE TYPE "ReturnGoodsStage" AS ENUM ('NOT_NEEDED', 'WAITING', 'PICKUP_SCHEDULED', 'PICKED_UP', 'RECEIVED');
CREATE TYPE "ReturnRefundTiming" AS ENUM ('AT_PICKUP', 'AFTER_INSPECTION');

ALTER TABLE "ReturnCase" ADD COLUMN "goodsStage" "ReturnGoodsStage" NOT NULL DEFAULT 'WAITING',
ADD COLUMN "refundTiming" "ReturnRefundTiming" NOT NULL DEFAULT 'AFTER_INSPECTION',
ADD COLUMN "pickupScheduledFor" TIMESTAMP(3),
ADD COLUMN "pickupSlot" TEXT,
ADD COLUMN "pickupAssigneeName" TEXT,
ADD COLUMN "pickupAttempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "pickedUpAt" TIMESTAMP(3),
ADD COLUMN "pickedUpByName" TEXT,
ADD COLUMN "refundPaidAt" TIMESTAMP(3),
ADD COLUMN "refundPaidByName" TEXT;

ALTER TABLE "ReturnCaseEvent" ADD COLUMN "performedByName" TEXT,
ADD COLUMN "performedAt" TIMESTAMP(3);

-- Backfill: refund-only cases never move goods; inspected cases already hold the goods.
UPDATE "ReturnCase" SET "goodsStage" = 'NOT_NEEDED' WHERE "kind" = 'REFUND_ONLY';
UPDATE "ReturnCase" SET "goodsStage" = 'RECEIVED' WHERE "kind" <> 'REFUND_ONLY' AND "receivedAt" IS NOT NULL;
-- Completed cash refunds were paid when the case completed.
UPDATE "ReturnCase" SET "refundPaidAt" = "completedAt"
WHERE "status" = 'COMPLETED' AND "completedAt" IS NOT NULL AND COALESCE("approvedAmountPaise", 0) > 0;

CREATE INDEX "ReturnCase_refundPaidAt_idx" ON "ReturnCase"("refundPaidAt");
CREATE INDEX "ReturnCase_goodsStage_pickupScheduledFor_idx" ON "ReturnCase"("goodsStage", "pickupScheduledFor");

-- History may now hold the pickup and refund steps.
ALTER TABLE "ReturnCaseEvent" DROP CONSTRAINT "ReturnCaseEvent_action_check";
ALTER TABLE "ReturnCaseEvent" ADD CONSTRAINT "ReturnCaseEvent_action_check" CHECK ("action" IN (
  'REQUEST','APPROVE','REJECT','SCHEDULE_PICKUP','PICKUP_FAILED','PICK_UP','RECEIVE','RESTOCK','PAY_REFUND','COMPLETE'
));

-- A return with a refund may have its refund lowered to nothing at inspection (goods came back used or damaged).
-- Refund-only cases still need a positive amount; return-only cases still carry none.
ALTER TABLE "ReturnCase" DROP CONSTRAINT "ReturnCase_amount_check";
ALTER TABLE "ReturnCase" ADD CONSTRAINT "ReturnCase_amount_check" CHECK (
  "requestedAmountPaise" >= 0 AND ("approvedAmountPaise" IS NULL OR "approvedAmountPaise" BETWEEN 0 AND "requestedAmountPaise") AND
  (("kind" = 'RETURN_ONLY' AND "requestedAmountPaise" = 0 AND ("approvedAmountPaise" IS NULL OR "approvedAmountPaise" = 0)) OR
   ("kind" = 'REFUND_ONLY' AND "requestedAmountPaise" > 0 AND ("approvedAmountPaise" IS NULL OR "approvedAmountPaise" > 0)) OR
   ("kind" = 'RETURN_REFUND' AND "requestedAmountPaise" > 0))
);

-- Completion now means: goods back (unless refund-only) and any refund owed handed back with a receipt.
ALTER TABLE "ReturnCase" DROP CONSTRAINT "ReturnCase_state_check";
ALTER TABLE "ReturnCase" ADD CONSTRAINT "ReturnCase_state_check" CHECK (
  ("status" NOT IN ('APPROVED','COMPLETED') OR ("approvedAmountPaise" IS NOT NULL AND "approvedAt" IS NOT NULL)) AND
  ("status" <> 'REJECTED' OR "rejectedAt" IS NOT NULL) AND
  ("status" <> 'COMPLETED' OR ("completedAt" IS NOT NULL AND ("kind" = 'REFUND_ONLY' OR "receivedAt" IS NOT NULL) AND
    ("approvedAmountPaise" = 0 OR "refundPaidAt" IS NOT NULL))) AND
  -- A paid refund always has a receipt and an amount.
  ("refundPaidAt" IS NULL OR ("payoutReference" IS NOT NULL AND length(trim("payoutReference")) > 0 AND "approvedAmountPaise" > 0))
);

-- The goods track stays consistent with the case type and the inspection record.
ALTER TABLE "ReturnCase" ADD CONSTRAINT "ReturnCase_goods_check" CHECK (
  ("goodsStage" = 'NOT_NEEDED') = ("kind" = 'REFUND_ONLY') AND
  ("goodsStage" = 'RECEIVED') = ("receivedAt" IS NOT NULL) AND
  ("goodsStage" <> 'PICKUP_SCHEDULED' OR "pickupScheduledFor" IS NOT NULL) AND
  ("goodsStage" <> 'PICKED_UP' OR "pickedUpAt" IS NOT NULL) AND
  "pickupAttempts" >= 0 AND
  ("refundTiming" = 'AFTER_INSPECTION' OR "kind" = 'RETURN_REFUND')
);
