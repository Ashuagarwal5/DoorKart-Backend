-- Phase B of the platform enhancements: per-product delivery charges, return days and the open-box setting,
-- copied onto each order line at purchase, plus where an order's return windows start.
-- Every addition has a default or is nullable: existing products charge the area's delivery as today, use the
-- shop-wide return window, and promise no open-box delivery. Existing order lines keep null (the old rules).

CREATE TYPE "DeliveryChargeMode" AS ENUM ('DEFAULT', 'FREE', 'CUSTOM');

ALTER TABLE "Product" ADD COLUMN "deliveryChargeMode" "DeliveryChargeMode" NOT NULL DEFAULT 'DEFAULT',
ADD COLUMN "deliveryChargePaise" INTEGER,
ADD COLUMN "returnWindowDays" INTEGER,
ADD COLUMN "openBoxDelivery" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "OrderItem" ADD COLUMN "deliveryChargeMode" "DeliveryChargeMode",
ADD COLUMN "deliveryChargePaise" INTEGER,
ADD COLUMN "returnWindowDays" INTEGER,
ADD COLUMN "openBoxPromised" BOOLEAN;

ALTER TABLE "Order" ADD COLUMN "returnWindowStartsAt" TIMESTAMP(3);

-- Orders delivered before this existed start their windows at delivery, exactly as the code did until now.
UPDATE "Order" SET "returnWindowStartsAt" = "deliveredAt" WHERE "deliveredAt" IS NOT NULL;

-- Hand-written, as in the earlier migrations: Prisma cannot express CHECK constraints.
-- A custom charge has an amount of at least Rs 1 (100 paise, at most Rs 10,00,000); the other modes have none.
ALTER TABLE "Product" ADD CONSTRAINT "Product_deliveryCharge_valid" CHECK (
  ("deliveryChargeMode" = 'CUSTOM') = ("deliveryChargePaise" IS NOT NULL)
  AND ("deliveryChargePaise" IS NULL OR "deliveryChargePaise" BETWEEN 100 AND 100000000)
);
ALTER TABLE "Product" ADD CONSTRAINT "Product_returnWindowDays_range" CHECK ("returnWindowDays" IS NULL OR "returnWindowDays" BETWEEN 1 AND 60);
-- Line copies: an amount only with a CUSTOM mode, never negative; days in the same range.
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_deliveryCharge_valid" CHECK (
  ("deliveryChargePaise" IS NULL OR ("deliveryChargeMode" = 'CUSTOM' AND "deliveryChargePaise" >= 0))
  AND ("deliveryChargeMode" IS DISTINCT FROM 'CUSTOM' OR "deliveryChargePaise" IS NOT NULL)
);
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_returnWindowDays_range" CHECK ("returnWindowDays" IS NULL OR "returnWindowDays" BETWEEN 1 AND 60);
