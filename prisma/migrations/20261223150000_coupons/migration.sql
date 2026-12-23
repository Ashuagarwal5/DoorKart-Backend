-- Coupons the shop creates in the admin panel, and the coupon an order used.
-- One new table and two empty columns on "Order": no existing order changes.
CREATE TYPE "CouponType" AS ENUM ('AMOUNT', 'PERCENT');

CREATE TABLE "Coupon" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "type" "CouponType" NOT NULL,
    "amountPaise" INTEGER,
    "percent" INTEGER,
    "maxDiscountPaise" INTEGER,
    "minimumOrderPaise" INTEGER NOT NULL DEFAULT 0,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "maxUses" INTEGER NOT NULL,
    "usesPerCustomer" INTEGER NOT NULL DEFAULT 1,
    "firstOrderOnly" BOOLEAN NOT NULL DEFAULT false,
    "isPublic" BOOLEAN NOT NULL DEFAULT true,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdByAdminId" TEXT,
    "updatedByAdminId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Coupon_pkey" PRIMARY KEY ("id"),
    -- A fixed amount, or a percentage that always has a largest discount. Never both, never neither.
    CONSTRAINT "Coupon_discount_check" CHECK (
        ("type" = 'AMOUNT' AND "amountPaise" IS NOT NULL AND "amountPaise" > 0 AND "percent" IS NULL AND "maxDiscountPaise" IS NULL)
        OR ("type" = 'PERCENT' AND "percent" IS NOT NULL AND "percent" BETWEEN 1 AND 90 AND "maxDiscountPaise" IS NOT NULL AND "maxDiscountPaise" > 0 AND "amountPaise" IS NULL)
    ),
    CONSTRAINT "Coupon_limits_check" CHECK ("minimumOrderPaise" >= 0 AND "maxUses" > 0 AND "usesPerCustomer" > 0 AND "endsAt" > "startsAt")
);

CREATE UNIQUE INDEX "Coupon_code_key" ON "Coupon"("code");

ALTER TABLE "Order" ADD COLUMN "couponId" TEXT, ADD COLUMN "couponCode" TEXT;

CREATE INDEX "Order_couponId_idx" ON "Order"("couponId");

ALTER TABLE "Order" ADD CONSTRAINT "Order_couponId_fkey" FOREIGN KEY ("couponId") REFERENCES "Coupon"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
