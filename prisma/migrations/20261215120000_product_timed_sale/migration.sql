-- A timed sale on a product: a lower price between two moments. All three columns are
-- optional, so every existing product simply has no sale.
ALTER TABLE "Product" ADD COLUMN "salePricePaise" INTEGER,
ADD COLUMN "saleStartsAt" TIMESTAMP(3),
ADD COLUMN "saleEndsAt" TIMESTAMP(3);

-- Hand-written, as in the earlier migrations: Prisma cannot express CHECK constraints.
-- A sale is all three values or none, and it must end after it starts.
ALTER TABLE "Product" ADD CONSTRAINT "Product_sale_complete" CHECK (
  ("salePricePaise" IS NULL AND "saleStartsAt" IS NULL AND "saleEndsAt" IS NULL) OR
  ("salePricePaise" IS NOT NULL AND "saleStartsAt" IS NOT NULL AND "saleEndsAt" IS NOT NULL)
);
ALTER TABLE "Product" ADD CONSTRAINT "Product_sale_window" CHECK ("saleEndsAt" IS NULL OR "saleEndsAt" > "saleStartsAt");
ALTER TABLE "Product" ADD CONSTRAINT "Product_salePrice_non_negative" CHECK ("salePricePaise" IS NULL OR "salePricePaise" >= 0);
