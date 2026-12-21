import { unprocessable } from '../../lib/errors.js';

/** The largest minimum a product may have: the most one order line may ask for (see orders.schemas.ts). */
export const MAX_MIN_ORDER_QUANTITY = 100;

export type MinimumQuantityLine = {
  productId: string;
  /** Lines of this product in the order: packs of `unitsPerPack` pieces (1 for a plain line or a combo). */
  quantity: number;
  unitsPerPack: number;
};

export type MinimumQuantityShortfall = { productId: string; minimumQuantity: number; orderedPieces: number };

/**
 * The one place a product's minimum order quantity is checked. Order placement uses it, and so must any later
 * quote, server cart, reorder or website checkout, so the rule can never differ between them.
 *
 * Pieces are added up per product across all its lines: a plain line counts its quantity, a pack line counts
 * quantity x unitsPerPack. Products inside a combo are not counted here: a combo line counts only toward the
 * combo's own minimum. Products with no line in the order are not checked.
 */
export function minimumQuantityShortfalls(
  lines: MinimumQuantityLine[],
  minimumOf: (productId: string) => number
): MinimumQuantityShortfall[] {
  const pieces = new Map<string, number>();
  for (const line of lines) pieces.set(line.productId, (pieces.get(line.productId) ?? 0) + line.quantity * line.unitsPerPack);
  return [...pieces]
    .map(([productId, orderedPieces]) => ({ productId, minimumQuantity: minimumOf(productId), orderedPieces }))
    .filter((entry) => entry.orderedPieces < entry.minimumQuantity)
    .sort((a, b) => (a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0));
}

/** Refuses an order below any product's minimum. Throws before anything is reserved or written. */
export function assertMinimumQuantities(
  lines: MinimumQuantityLine[],
  products: { id: string; name: string; minOrderQuantity: number }[]
): void {
  const byId = new Map(products.map((product) => [product.id, product]));
  const shortfalls = minimumQuantityShortfalls(lines, (productId) => byId.get(productId)?.minOrderQuantity ?? 1);
  const first = shortfalls[0];
  if (!first) return;
  const name = byId.get(first.productId)?.name ?? 'A product';
  throw unprocessable(
    'BELOW_MINIMUM_QUANTITY',
    `${name} has a minimum order of ${first.minimumQuantity}. You have ${first.orderedPieces}.`,
    { ...first, shortfalls }
  );
}
