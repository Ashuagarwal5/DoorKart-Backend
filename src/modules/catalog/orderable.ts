import { Prisma } from '../../generated/prisma/client.js';

/**
 * Whether a product (aliased `p`) can be ordered in its minimum quantity right now. The one SQL version of
 * `offerAvailability(product) >= minOrderQuantity`, for the "in stock" filter and back-in-stock alerts.
 */
export const orderableSql = Prisma.sql`(
  (p."kind" = 'STANDARD' AND (p."allowBackorder" OR p."stockQuantity" - p."reservedQuantity" >= p."minOrderQuantity")) OR
  (p."kind" = 'COMBO' AND (SELECT count(*) FROM "ComboComponent" c WHERE c."comboId" = p."id") >= 2
   AND NOT EXISTS (SELECT 1 FROM "ComboComponent" c JOIN "Product" b ON b."id" = c."productId" JOIN "Category" cat ON cat."id" = b."categoryId"
     WHERE c."comboId" = p."id" AND (b."kind" <> 'STANDARD' OR NOT b."isActive" OR NOT cat."isActive" OR (NOT b."allowBackorder" AND b."stockQuantity" - b."reservedQuantity" < c."quantity" * p."minOrderQuantity"))))
)`;
