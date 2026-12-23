/**
 * The one place order amounts are calculated. Everything is integer paise, so there is
 * no floating point money arithmetic anywhere. Inputs always come from the database,
 * never from the client.
 */

type PricedLine = {
  unitPricePaise: number;
  quantity: number;
  /** The product's part in the delivery charge. Missing (old callers, old lines) means DEFAULT. */
  deliveryChargeMode?: DeliveryChargeMode | null;
  /** Only for CUSTOM. */
  deliveryChargePaise?: number | null;
};

export type DeliveryChargeMode = 'DEFAULT' | 'FREE' | 'CUSTOM';

type DeliveryRule = {
  deliveryChargePaise: number;
  freeDeliveryThresholdPaise: number | null;
};

/** How the order's one delivery charge was reached, for the quote and the checkout. */
export type DeliveryBreakdown = {
  /** What the order pays for delivery: the highest that applies, once. */
  chargePaise: number;
  /** The area's charge, when some item uses it and the free-delivery threshold is not reached; else 0. */
  areaChargePaise: number;
  /** The highest custom charge among the items; 0 when none has one. */
  customChargePaise: number;
  /** True when the threshold waived the area's charge (custom charges are never waived). */
  freeByThreshold: boolean;
  /** True when every item delivers free. */
  allItemsFree: boolean;
  /** How much more would waive the area's charge, while it applies; null otherwise. */
  amountToFreeDeliveryPaise: number | null;
};

/**
 * The order's delivery charge: one charge per order, never per item or per unit.
 * - Every item FREE: nothing.
 * - Otherwise the highest of: the area's charge (when an item uses it and the subtotal is below the free-delivery
 *   threshold) and the highest CUSTOM charge. The threshold waives only the area's charge: a custom charge, set for
 *   a bulky or special item, stays.
 * Lines without a mode (callers from before modes existed) count as DEFAULT, which gives the old result exactly.
 */
export function calculateDeliveryBreakdown(subtotalPaise: number, rule: DeliveryRule, lines: PricedLine[]): DeliveryBreakdown {
  const modes = lines.map((line) => line.deliveryChargeMode ?? 'DEFAULT');
  const allItemsFree = lines.length > 0 && modes.every((mode) => mode === 'FREE');
  const usesArea = lines.length === 0 || modes.includes('DEFAULT');
  const reachesThreshold = rule.freeDeliveryThresholdPaise !== null && subtotalPaise >= rule.freeDeliveryThresholdPaise;
  const areaChargePaise = usesArea && !reachesThreshold ? assertPaise(rule.deliveryChargePaise, 'Delivery charge') : 0;
  const customChargePaise = lines.reduce(
    (highest, line) => (line.deliveryChargeMode === 'CUSTOM' ? Math.max(highest, assertPaise(line.deliveryChargePaise ?? 0, 'Custom delivery charge')) : highest),
    0
  );
  const chargePaise = allItemsFree ? 0 : Math.max(areaChargePaise, customChargePaise);
  return {
    chargePaise,
    areaChargePaise: allItemsFree ? 0 : areaChargePaise,
    customChargePaise: allItemsFree ? 0 : customChargePaise,
    freeByThreshold: usesArea && !allItemsFree && reachesThreshold && rule.deliveryChargePaise > 0,
    allItemsFree,
    amountToFreeDeliveryPaise:
      areaChargePaise > 0 && rule.freeDeliveryThresholdPaise !== null ? rule.freeDeliveryThresholdPaise - subtotalPaise : null,
  };
}

export type OrderTotals = {
  subtotalPaise: number;
  deliveryChargePaise: number;
  discountPaise: number;
  grandTotalPaise: number;
};

function assertPaise(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer number of paise, got ${value}`);
  }
  return value;
}

export function calculateLineTotal(unitPricePaise: number, quantity: number): number {
  return assertPaise(unitPricePaise * quantity, 'Line total');
}

export function calculateSubtotal(lines: PricedLine[]): number {
  return assertPaise(
    lines.reduce((sum, line) => sum + calculateLineTotal(line.unitPricePaise, line.quantity), 0),
    'Subtotal'
  );
}

export function calculateDeliveryCharge(subtotalPaise: number, rule: DeliveryRule): number {
  const isFree =
    rule.freeDeliveryThresholdPaise !== null && subtotalPaise >= rule.freeDeliveryThresholdPaise;
  return isFree ? 0 : assertPaise(rule.deliveryChargePaise, 'Delivery charge');
}

/**
 * `discountPaise` is what a coupon takes off the items (see modules/coupons). The delivery charge is worked out on
 * the subtotal before it, so a coupon never takes free delivery away.
 */
export function calculateOrderTotals(lines: PricedLine[], rule: DeliveryRule, discountPaise = 0): OrderTotals {
  const subtotalPaise = calculateSubtotal(lines);
  const deliveryChargePaise = calculateDeliveryBreakdown(subtotalPaise, rule, lines).chargePaise;
  if (assertPaise(discountPaise, 'Discount') > subtotalPaise) throw new Error('A discount cannot be more than the items cost');

  return {
    subtotalPaise,
    deliveryChargePaise,
    discountPaise,
    grandTotalPaise: assertPaise(subtotalPaise + deliveryChargePaise - discountPaise, 'Grand total'),
  };
}

type SaleFields = {
  sellingPricePaise: number;
  salePricePaise: number | null;
  saleStartsAt: Date | null;
  saleEndsAt: Date | null;
};

export type SaleStatus = 'NONE' | 'SCHEDULED' | 'ACTIVE' | 'ENDED';

/** Where a product's timed sale stands at `now`. A sale that is not below the regular price counts as none. */
export function saleStatus(product: SaleFields, now: Date = new Date()): SaleStatus {
  if (product.salePricePaise === null || product.saleStartsAt === null || product.saleEndsAt === null) return 'NONE';
  if (product.salePricePaise >= product.sellingPricePaise) return 'NONE';
  if (now < product.saleStartsAt) return 'SCHEDULED';
  return now < product.saleEndsAt ? 'ACTIVE' : 'ENDED';
}

/** What one unit costs a customer right now: the sale price during a sale, otherwise the regular price. */
export function currentPricePaise(product: SaleFields, now: Date = new Date()): number {
  return saleStatus(product, now) === 'ACTIVE' ? (product.salePricePaise as number) : product.sellingPricePaise;
}
