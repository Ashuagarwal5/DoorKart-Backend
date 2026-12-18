import { describe, expect, it } from 'vitest';

import { allocateDiscount, quoteRefund, type RefundLine } from '../src/modules/returns/refund-amounts.js';
import { returnWindow } from '../src/modules/returns/customer-returns.service.js';

const order = (extra: Partial<{ subtotalPaise: number; discountPaise: number; deliveryChargePaise: number; amountPaidPaise: number }> = {}) => ({
  subtotalPaise: 0, discountPaise: 0, deliveryChargePaise: 3000, amountPaidPaise: 1_000_000, ...extra,
});
const line = (id: string, quantity: number, lineTotalPaise: number, returning = 0, alreadyReturned = 0): RefundLine => ({ id, quantity, lineTotalPaise, returning, alreadyReturned });

describe('allocateDiscount (pure)', () => {
  it('splits the discount in proportion and the shares add up to it exactly', () => {
    const lines = [{ id: 'a', lineTotalPaise: 69800 }, { id: 'b', lineTotalPaise: 14950 }, { id: 'c', lineTotalPaise: 333 }];
    for (const discount of [0, 1, 2, 999, 1000, 12345, 85083]) {
      const shares = allocateDiscount(lines, discount);
      expect([...shares.values()].reduce((sum, value) => sum + value, 0)).toBe(discount);
      for (const value of shares.values()) expect(Number.isInteger(value) && value >= 0).toBe(true);
    }
    // 1000 over 69800 : 14950 : 333 -> 820.4 : 175.7 : 3.9 -> 820 + 175 + 3; the 2 paise left go to the largest remainders.
    expect(Object.fromEntries(allocateDiscount(lines, 1000))).toEqual({ a: 820, b: 176, c: 4 });
  });

  it('never allocates more than the subtotal, and nothing when there is no discount', () => {
    expect(Object.fromEntries(allocateDiscount([{ id: 'a', lineTotalPaise: 500 }], 900))).toEqual({ a: 500 });
    expect(Object.fromEntries(allocateDiscount([{ id: 'a', lineTotalPaise: 500 }], 0))).toEqual({ a: 0 });
  });

  it('stays exact for very large amounts (no floating point)', () => {
    const big = [{ id: 'a', lineTotalPaise: 2_000_000_000 }, { id: 'b', lineTotalPaise: 147_483_647 }];
    const shares = allocateDiscount(big, 1_234_567_891);
    expect((shares.get('a') ?? 0) + (shares.get('b') ?? 0)).toBe(1_234_567_891);
  });
});

describe('quoteRefund (pure)', () => {
  it('values returned units from the purchase price, without the delivery charge while units remain', () => {
    const quote = quoteRefund({ order: order(), lines: [line('a', 2, 69800, 1), line('b', 1, 14950)], alreadyRefundedPaise: 0, deliveryAlreadyRefunded: false });
    expect(quote).toEqual({ itemsPaise: 34900, deliveryPaise: 0, refundPaise: 34900, limitedByPaid: false });
  });

  it('adds the delivery charge only when everything comes back, and only once', () => {
    const everything = [line('a', 2, 69800, 2), line('b', 1, 14950, 1)];
    expect(quoteRefund({ order: order(), lines: everything, alreadyRefundedPaise: 0, deliveryAlreadyRefunded: false }))
      .toEqual({ itemsPaise: 84750, deliveryPaise: 3000, refundPaise: 87750, limitedByPaid: false });
    expect(quoteRefund({ order: order(), lines: everything, alreadyRefundedPaise: 0, deliveryAlreadyRefunded: true }).deliveryPaise).toBe(0);
    // The last remaining unit, after an earlier case took the rest, also brings everything back.
    const last = quoteRefund({ order: order(), lines: [line('a', 2, 69800, 0, 2), line('b', 1, 14950, 1)], alreadyRefundedPaise: 69800, deliveryAlreadyRefunded: false });
    expect(last).toMatchObject({ itemsPaise: 14950, deliveryPaise: 3000, refundPaise: 17950 });
  });

  it('takes the discount share off, and units split over cases add up to the line exactly', () => {
    // One line of 3 units worth 1000 with a 100 discount: net 900, so 300 a unit, however the units are split.
    const ord = order({ discountPaise: 100, deliveryChargePaise: 0 });
    const first = quoteRefund({ order: ord, lines: [line('a', 3, 1000, 1)], alreadyRefundedPaise: 0, deliveryAlreadyRefunded: false });
    const rest = quoteRefund({ order: ord, lines: [line('a', 3, 1000, 2, 1)], alreadyRefundedPaise: first.refundPaise, deliveryAlreadyRefunded: false });
    expect(first.itemsPaise + rest.itemsPaise).toBe(900);
    // An awkward split: 7 units worth 1000 with no discount. 142 + 143 + ... always totals 1000.
    let total = 0;
    for (let from = 0; from < 7; from += 1) {
      total += quoteRefund({ order: order({ deliveryChargePaise: 0 }), lines: [line('a', 7, 1000, 1, from)], alreadyRefundedPaise: 0, deliveryAlreadyRefunded: false }).itemsPaise;
    }
    expect(total).toBe(1000);
  });

  it('never asks for more than was paid minus earlier refunds', () => {
    const quote = quoteRefund({ order: order({ amountPaidPaise: 50000 }), lines: [line('a', 2, 69800, 2)], alreadyRefundedPaise: 20000, deliveryAlreadyRefunded: false });
    expect(quote).toEqual({ itemsPaise: 69800, deliveryPaise: 3000, refundPaise: 30000, limitedByPaid: true });
    expect(quoteRefund({ order: order({ amountPaidPaise: 1000 }), lines: [line('a', 1, 5000, 1)], alreadyRefundedPaise: 1000, deliveryAlreadyRefunded: false }).refundPaise).toBe(0);
  });
});

describe('returnWindow (pure)', () => {
  it('runs to the end of the shop day (IST) the given number of days after delivery', () => {
    // Delivered 10 Dec 2026, 23:00 IST (17:30 UTC): open until the end of 17 Dec IST.
    const window = returnWindow(new Date('2026-12-10T17:30:00.000Z'), 7);
    expect(window.lastDay).toBe('2026-12-17');
    expect(window.closesAt.toISOString()).toBe('2026-12-17T18:30:00.000Z');
    // Delivered 11 Dec 2026, 00:30 IST (10 Dec 19:00 UTC): that is the 11th in the shop's calendar.
    expect(returnWindow(new Date('2026-12-10T19:00:00.000Z'), 1).lastDay).toBe('2026-12-12');
  });
});
