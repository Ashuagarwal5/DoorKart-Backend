-- A minimum order quantity per product. Every existing product gets 1, which means "no minimum",
-- so nothing changes for products or orders that exist today.
ALTER TABLE "Product" ADD COLUMN "minOrderQuantity" INTEGER NOT NULL DEFAULT 1;

-- Hand-written, as in the earlier migrations: Prisma cannot express CHECK constraints.
-- 100 is the most one order line may ask for (orders.schemas.ts), so a larger minimum could never be met.
ALTER TABLE "Product" ADD CONSTRAINT "Product_minOrderQuantity_range" CHECK ("minOrderQuantity" BETWEEN 1 AND 100);
