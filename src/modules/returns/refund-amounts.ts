/**
 * What a customer's return request is worth. Worked out only on the server, only from the order's own
 * purchase snapshot (never from current prices or from anything the app sends), in integer paise.
 *
 * - Each line is worth its line total minus its share of the order discount. The discount is split over the
 *   lines in proportion to their totals; the paise left over go to the largest remainders, so the shares add up
 *   to the discount exactly.
 * - Units are valued cumulatively: returning units [from, from + n) of a line is worth
 *   value(from + n) - value(from), with value(all units) = the line's whole net amount. However the units are
 *   split over cases, they add up to the line's net amount, never more.
 * - The delivery charge is refunded only by the case that brings back every remaining unit of the order, and
 *   only if no earlier (not rejected or withdrawn) case already refunded it.
 * - The result never exceeds what the customer paid minus what was already refunded or approved.
 *
 * The shop may still approve less after checking the goods (the staff APPROVE and RECEIVE steps).
 */

export type RefundLine = {
  id: string;
  /** Units bought. */
  quantity: number;
  lineTotalPaise: number;
  /** Units already in earlier cases that were not rejected or withdrawn. */
  alreadyReturned: number;
  /** Units in this request (0 for lines not included). */
  returning: number;
};

export type RefundOrder = {
  subtotalPaise: number;
  discountPaise: number;
  deliveryChargePaise: number;
  /** Money received for the order (net of advance refunds). */
  amountPaidPaise: number;
};

export type RefundQuote = {
  /** The returned units, after their share of the discount. */
  itemsPaise: number;
  /** The delivery charge, when this request refunds it. */
  deliveryPaise: number;
  /** What is asked for: items + delivery, capped at what is still refundable. */
  refundPaise: number;
  /** True when the cap lowered the amount. */
  limitedByPaid: boolean;
};

const big = (value: number) => BigInt(value);

/** Each line's share of the order discount, keyed by line id. The shares add up to the discount exactly. */
export function allocateDiscount(lines: readonly { id: string; lineTotalPaise: number }[], discountPaise: number): Map<string, number> {
  const shares = new Map(lines.map((line) => [line.id, 0]));
  const subtotal = lines.reduce((sum, line) => sum + line.lineTotalPaise, 0);
  const discount = Math.min(Math.max(discountPaise, 0), subtotal);
  if (discount === 0 || subtotal === 0) return shares;
  const parts = lines.map((line) => {
    const exact = big(discount) * big(line.lineTotalPaise);
    return { id: line.id, base: Number(exact / big(subtotal)), remainder: exact % big(subtotal) };
  });
  let left = discount - parts.reduce((sum, part) => sum + part.base, 0);
  // Largest remainder first; ties by line id, so the split is always the same.
  const order = [...parts].sort((a, b) => (a.remainder === b.remainder ? a.id.localeCompare(b.id) : a.remainder > b.remainder ? -1 : 1));
  for (const part of order) {
    if (left === 0) break;
    part.base += 1;
    left -= 1;
  }
  for (const part of parts) shares.set(part.id, part.base);
  return shares;
}

/** Value of the first `units` of a line worth `netPaise` for `quantity` units. */
function cumulative(netPaise: number, quantity: number, units: number): number {
  if (units <= 0) return 0;
  if (units >= quantity) return netPaise;
  return Number((big(netPaise) * big(units)) / big(quantity));
}

export function quoteRefund(input: {
  order: RefundOrder;
  lines: readonly RefundLine[];
  /** Refunds already paid, plus approved refunds still owed, on this order. */
  alreadyRefundedPaise: number;
  /** Whether an earlier case (not rejected or withdrawn) already refunded the delivery charge. */
  deliveryAlreadyRefunded: boolean;
}): RefundQuote {
  const shares = allocateDiscount(input.lines, input.order.discountPaise);
  let itemsPaise = 0;
  for (const line of input.lines) {
    if (line.returning <= 0) continue;
    const net = line.lineTotalPaise - (shares.get(line.id) ?? 0);
    const from = Math.min(line.alreadyReturned, line.quantity);
    itemsPaise += cumulative(net, line.quantity, from + line.returning) - cumulative(net, line.quantity, from);
  }
  const everythingBack = input.lines.length > 0 && input.lines.every((line) => line.alreadyReturned + line.returning >= line.quantity);
  const deliveryDue = everythingBack && !input.deliveryAlreadyRefunded ? Math.max(input.order.deliveryChargePaise, 0) : 0;
  const ceiling = Math.max(0, input.order.amountPaidPaise - input.alreadyRefundedPaise);
  const wanted = itemsPaise + deliveryDue;
  const refundPaise = Math.min(wanted, ceiling);
  // The delivery charge counts as refunded only for the part actually asked for.
  return { itemsPaise, deliveryPaise: Math.min(deliveryDue, refundPaise), refundPaise, limitedByPaid: refundPaise < wanted };
}
