import type { Coupon } from '../../generated/prisma/client.js';
import { AppError, conflict, notFound } from '../../lib/errors.js';
import { isUniqueViolation } from '../../lib/prisma-errors.js';
import { prisma } from '../../lib/prisma.js';
import { shopDateRange, shopDayKey } from '../../lib/time.js';
import type { AdminContext } from '../admin/auth/session.js';
import { createCouponBodySchema, type CouponInput, type UpdateCouponBody } from './coupons.schemas.js';

/** What may still change once an order has used the coupon; the rest is what those customers were promised. */
const OPEN_AFTER_USE = new Set<keyof CouponInput>(['endsOn', 'maxUses', 'isPublic', 'isActive']);

type Usage = { usedCount: number; orderCount: number; discountGivenPaise: number; salesPaise: number };
const NO_USE: Usage = { usedCount: 0, orderCount: 0, discountGivenPaise: 0, salesPaise: 0 };

const lastDay = (coupon: Coupon) => shopDayKey(new Date(coupon.endsAt.getTime() - 1));

function statusOf(coupon: Coupon, usedCount: number, now: Date) {
  if (now >= coupon.endsAt) return 'ENDED' as const;
  if (!coupon.isActive) return 'OFF' as const;
  if (usedCount >= coupon.maxUses) return 'USED_UP' as const;
  return now < coupon.startsAt ? ('SCHEDULED' as const) : ('ACTIVE' as const);
}

function toAdminCoupon(coupon: Coupon, usage: Usage, now: Date) {
  return {
    id: coupon.id,
    code: coupon.code,
    type: coupon.type,
    amountPaise: coupon.amountPaise,
    percent: coupon.percent,
    maxDiscountPaise: coupon.maxDiscountPaise,
    minimumOrderPaise: coupon.minimumOrderPaise,
    startsOn: shopDayKey(coupon.startsAt),
    endsOn: lastDay(coupon),
    maxUses: coupon.maxUses,
    usesPerCustomer: coupon.usesPerCustomer,
    firstOrderOnly: coupon.firstOrderOnly,
    isPublic: coupon.isPublic,
    isActive: coupon.isActive,
    status: statusOf(coupon, usage.usedCount, now),
    /** Orders that used it and were not cancelled, what it took off them, and what those orders came to. */
    usedCount: usage.usedCount,
    discountGivenPaise: usage.discountGivenPaise,
    salesPaise: usage.salesPaise,
    /** Some order carries it (cancelled ones too): its terms are fixed and it cannot be deleted. */
    termsLocked: usage.orderCount > 0,
    createdAt: coupon.createdAt,
    updatedAt: coupon.updatedAt,
  };
}

async function usageOf(couponIds: string[]): Promise<Map<string, Usage>> {
  const rows = await prisma.order.groupBy({
    by: ['couponId', 'orderStatus'],
    where: { couponId: { in: couponIds } },
    _count: true,
    _sum: { discountPaise: true, grandTotalPaise: true },
  });
  const usage = new Map<string, Usage>();
  for (const row of rows) {
    if (!row.couponId) continue;
    const total = usage.get(row.couponId) ?? { ...NO_USE };
    total.orderCount += row._count;
    if (row.orderStatus !== 'CANCELLED') {
      total.usedCount += row._count;
      total.discountGivenPaise += row._sum.discountPaise ?? 0;
      total.salesPaise += row._sum.grandTotalPaise ?? 0;
    }
    usage.set(row.couponId, total);
  }
  return usage;
}

async function readCoupon(id: string) {
  const coupon = await prisma.coupon.findUnique({ where: { id } });
  if (!coupon) throw notFound('COUPON_NOT_FOUND', 'This coupon does not exist.');
  return toAdminCoupon(coupon, (await usageOf([id])).get(id) ?? NO_USE, new Date());
}

/** Every coupon, newest first. A shop has a handful, so there are no pages. */
export async function listCoupons() {
  const coupons = await prisma.coupon.findMany({ orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
  const usage = await usageOf(coupons.map((coupon) => coupon.id));
  const now = new Date();
  return coupons.map((coupon) => toAdminCoupon(coupon, usage.get(coupon.id) ?? NO_USE, now));
}

const invalid = (field: string, message: string) => new AppError(400, 'VALIDATION_ERROR', message, [{ field, message }]);

function toRow({ startsOn, endsOn, ...coupon }: CouponInput) {
  const range = shopDateRange(startsOn, endsOn);
  return { ...coupon, startsAt: range.start as Date, endsAt: range.end as Date };
}

function translateDuplicate(error: unknown): never {
  if (isUniqueViolation(error, 'code')) throw conflict('DUPLICATE_CODE', 'There is already a coupon with this code.');
  throw error;
}

export async function createCoupon(input: CouponInput, admin: AdminContext) {
  if (input.endsOn < shopDayKey(new Date())) throw invalid('endsOn', 'The last day has already passed.');
  const { id } = await prisma.coupon
    .create({ data: { ...toRow(input), createdByAdminId: admin.id, updatedByAdminId: admin.id }, select: { id: true } })
    .catch(translateDuplicate);
  return readCoupon(id);
}

export async function updateCoupon(id: string, body: UpdateCouponBody, admin: AdminContext) {
  await prisma
    .$transaction(async (tx) => {
      // The same lock placing an order takes: nobody uses the coupon between these checks and the save.
      await tx.$queryRaw`SELECT "id" FROM "Coupon" WHERE "id" = ${id} FOR UPDATE`;
      const coupon = await tx.coupon.findUnique({ where: { id } });
      if (!coupon) throw notFound('COUPON_NOT_FOUND', 'This coupon does not exist.');
      const before: CouponInput = {
        code: coupon.code, type: coupon.type, amountPaise: coupon.amountPaise, percent: coupon.percent,
        maxDiscountPaise: coupon.maxDiscountPaise, minimumOrderPaise: coupon.minimumOrderPaise,
        startsOn: shopDayKey(coupon.startsAt), endsOn: lastDay(coupon), maxUses: coupon.maxUses,
        usesPerCustomer: coupon.usesPerCustomer, firstOrderOnly: coupon.firstOrderOnly, isPublic: coupon.isPublic, isActive: coupon.isActive,
      };
      const after = createCouponBodySchema.parse({ ...before, ...body });
      const changed = (Object.keys(before) as (keyof CouponInput)[]).filter((key) => before[key] !== after[key]);

      if (changed.some((key) => !OPEN_AFTER_USE.has(key)) && (await tx.order.count({ where: { couponId: id } })) > 0) {
        throw conflict('COUPON_IN_USE', 'Orders have used this coupon, so only its last day, total uses and visibility can change. Create a new coupon for other terms.');
      }
      if (changed.includes('endsOn') && after.endsOn < shopDayKey(new Date())) {
        throw invalid('endsOn', 'The last day has already passed. To stop the coupon now, switch it off.');
      }
      if (changed.includes('maxUses')) {
        const used = await tx.order.count({ where: { couponId: id, orderStatus: { not: 'CANCELLED' } } });
        if (after.maxUses < used) throw invalid('maxUses', `It has already been used ${used} times.`);
      }
      await tx.coupon.update({ where: { id }, data: { ...toRow(after), updatedByAdminId: admin.id } });
    })
    .catch(translateDuplicate);
  return readCoupon(id);
}

/** Only a coupon no order ever used; otherwise switch it off. */
export async function deleteCoupon(id: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Coupon" WHERE "id" = ${id} FOR UPDATE`;
    if (locked.length === 0) throw notFound('COUPON_NOT_FOUND', 'This coupon does not exist.');
    if ((await tx.order.count({ where: { couponId: id } })) > 0) {
      throw conflict('COUPON_IN_USE', 'Orders have used this coupon, so it cannot be deleted. Switch it off instead.');
    }
    await tx.coupon.delete({ where: { id } });
  });
}
