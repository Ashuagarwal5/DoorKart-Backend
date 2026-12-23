import type { Coupon } from '../../generated/prisma/client.js';
import { conflict } from '../../lib/errors.js';
import { prisma, type TransactionClient } from '../../lib/prisma.js';
import { shopDayKey } from '../../lib/time.js';

/**
 * Coupons at checkout. One coupon per order; it comes off the items, never off the delivery charge.
 *
 * How often a coupon was used is never stored: it is the number of its orders that are not cancelled. So a cancelled
 * order gives its use back by itself, whoever cancelled it, and the count can never drift from the orders. A
 * returned order was delivered and paid, so it still counts.
 */

/** At least this much of the items stays payable: an order with a total of 0 could never be marked as paid. */
const MINIMUM_PAYABLE_PAISE = 100;

/** Offered at checkout at most. */
const MAX_OFFERED = 20;

const NOT_CANCELLED = { orderStatus: { not: 'CANCELLED' as const } };

export type CouponProblem = {
  reason: 'UNKNOWN' | 'ENDED' | 'USED_UP' | 'ALREADY_USED' | 'FIRST_ORDER_ONLY' | 'MINIMUM_ORDER';
  message: string;
  /** MINIMUM_ORDER only: how much more to add. */
  shortfallPaise?: number;
};

export type AppliedCoupon = { id: string; code: string; discountPaise: number };

type Terms = Pick<Coupon, 'type' | 'amountPaise' | 'percent' | 'maxDiscountPaise'>;

/** What the coupon takes off items worth `subtotalPaise`. A percentage is rounded down to a whole rupee. */
export function couponDiscount(coupon: Terms, subtotalPaise: number): number {
  const wanted =
    coupon.type === 'AMOUNT'
      ? (coupon.amountPaise ?? 0)
      : Math.min(Math.floor((subtotalPaise * (coupon.percent ?? 0)) / 10_000) * 100, coupon.maxDiscountPaise ?? 0);
  return Math.max(0, Math.min(wanted, subtotalPaise - MINIMUM_PAYABLE_PAISE));
}

/** The smallest cart this coupon takes anything off. */
function smallestCart(coupon: Terms): number {
  const useful = coupon.type === 'PERCENT' ? Math.ceil(10_000 / (coupon.percent ?? 1)) : 0;
  return Math.max(useful, 2 * MINIMUM_PAYABLE_PAISE);
}

const rupees = (paise: number) => `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: paise % 100 === 0 ? 0 : 2 })}`;

type CartCheck = {
  code: string;
  subtotalPaise: number;
  accountId: string;
  /** Known only when the order is placed: then the mobile number counts as the same customer too. */
  mobile?: string;
  now: Date;
  /** Placing an order holds the coupon's row, so two customers can never both take its last use. */
  lock: boolean;
};

/** Whether this customer may use the code on this cart now, and what it takes off. */
export async function checkCoupon(tx: TransactionClient, cart: CartCheck): Promise<AppliedCoupon | CouponProblem> {
  if (cart.lock) await tx.$queryRaw`SELECT "id" FROM "Coupon" WHERE "code" = ${cart.code} FOR UPDATE`;
  const coupon = await tx.coupon.findUnique({ where: { code: cart.code } });
  // Switched off and not started yet read the same as a code that does not exist.
  if (!coupon || !coupon.isActive || cart.now < coupon.startsAt) return { reason: 'UNKNOWN', message: 'This coupon code is not valid.' };
  if (cart.now >= coupon.endsAt) return { reason: 'ENDED', message: 'This coupon has ended.' };

  // After the lock, so the orders of whoever held it before are counted.
  const customer = cart.mobile ? await tx.customer.findUnique({ where: { mobile: cart.mobile }, select: { id: true } }) : null;
  const sameCustomer = { ...NOT_CANCELLED, OR: [{ accountId: cart.accountId }, ...(customer ? [{ customerId: customer.id }] : [])] };
  const usedBefore = await tx.order.count({ where: { ...sameCustomer, couponId: coupon.id } });
  if (usedBefore >= coupon.usesPerCustomer) {
    return { reason: 'ALREADY_USED', message: coupon.usesPerCustomer === 1 ? 'This coupon can be used once per customer.' : `This coupon can be used ${coupon.usesPerCustomer} times per customer.` };
  }
  if (coupon.firstOrderOnly && (await tx.order.count({ where: sameCustomer })) > 0) {
    return { reason: 'FIRST_ORDER_ONLY', message: 'This coupon is only for a first order.' };
  }
  if ((await tx.order.count({ where: { ...NOT_CANCELLED, couponId: coupon.id } })) >= coupon.maxUses) {
    return { reason: 'USED_UP', message: 'This coupon has been used up.' };
  }

  const minimumPaise = Math.max(coupon.minimumOrderPaise, smallestCart(coupon));
  if (cart.subtotalPaise < minimumPaise) {
    const shortfallPaise = minimumPaise - cart.subtotalPaise;
    return { reason: 'MINIMUM_ORDER', message: `Add ${rupees(shortfallPaise)} more to use this coupon.`, shortfallPaise };
  }
  return { id: coupon.id, code: coupon.code, discountPaise: couponDiscount(coupon, cart.subtotalPaise) };
}

/** As checkCoupon, for placing an order: a coupon that cannot be used refuses the order, never quietly drops off. */
export async function takeCoupon(tx: TransactionClient, cart: Omit<CartCheck, 'lock'>): Promise<AppliedCoupon> {
  const result = await checkCoupon(tx, { ...cart, lock: true });
  if ('reason' in result) {
    const { message, ...details } = result;
    throw conflict('COUPON_NOT_VALID', message, details);
  }
  return result;
}

/** The coupons to offer this customer at checkout: public, running, not used up, and still open to them. */
export async function listOfferedCoupons(accountId: string, now = new Date()) {
  const running = await prisma.coupon.findMany({
    where: { isPublic: true, isActive: true, startsAt: { lte: now }, endsAt: { gt: now } },
    orderBy: [{ minimumOrderPaise: 'asc' }, { endsAt: 'asc' }, { code: 'asc' }],
  });
  if (running.length === 0) return [];
  const couponId = { in: running.map((coupon) => coupon.id) };
  const [all, own, ownOrders] = await Promise.all([
    prisma.order.groupBy({ by: ['couponId'], where: { ...NOT_CANCELLED, couponId }, _count: true }),
    prisma.order.groupBy({ by: ['couponId'], where: { ...NOT_CANCELLED, couponId, accountId }, _count: true }),
    prisma.order.count({ where: { ...NOT_CANCELLED, accountId } }),
  ]);
  const usesOf = (rows: typeof all, id: string) => rows.find((row) => row.couponId === id)?._count ?? 0;
  return running
    .filter((coupon) => usesOf(all, coupon.id) < coupon.maxUses && usesOf(own, coupon.id) < coupon.usesPerCustomer && !(coupon.firstOrderOnly && ownOrders > 0))
    .slice(0, MAX_OFFERED)
    .map((coupon) => ({
      code: coupon.code,
      type: coupon.type,
      amountPaise: coupon.amountPaise,
      percent: coupon.percent,
      maxDiscountPaise: coupon.maxDiscountPaise,
      minimumOrderPaise: coupon.minimumOrderPaise,
      firstOrderOnly: coupon.firstOrderOnly,
      endsOn: shopDayKey(new Date(coupon.endsAt.getTime() - 1)),
    }));
}
