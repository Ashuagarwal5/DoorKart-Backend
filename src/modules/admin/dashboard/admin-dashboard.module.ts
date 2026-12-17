import { Router } from 'express';
import { getInsights } from './dashboard-insights.js';

import { OrderStatus } from '../../../generated/prisma/client.js';
import { sendSuccess } from '../../../lib/http.js';
import { prisma } from '../../../lib/prisma.js';
import { shopDayKey, shopDayRange } from '../../../lib/time.js';
import { listRecentOrders } from '../orders/admin-orders.service.js';

const RECENT_ORDER_COUNT = 10;
const LOW_STOCK_LIST_SIZE = 10;
const TREND_DAYS = 30;
const TOP_PRODUCT_COUNT = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

type LowStockRow = {
  id: string;
  name: string;
  sku: string;
  stockQuantity: number;
  reservedQuantity: number;
  lowStockThreshold: number;
};

/**
 * Dashboard figures. "Today" is the shop's calendar day in IST (see lib/time.ts); all
 * amounts are integer paise. What each figure means:
 *
 *  todayOrders            orders placed today, whatever became of them
 *  pendingOrders          orders the shop still has to act on: PLACED, CONFIRMED or PACKED
 *  outForDeliveryOrders   orders currently OUT_FOR_DELIVERY
 *  deliveredToday         orders marked DELIVERED today
 *  todayRevenuePaise      the grand total of orders DELIVERED today. Revenue is recognised
 *                         on delivery, and it says nothing about whether the cash was taken
 *  cashCollectedTodayPaise  the grand total of orders whose payment was marked COLLECTED
 *                         today. It can include orders delivered on an earlier day, and
 *                         it is never inferred from delivery
 *  cashPendingPaise       cash still owed on DELIVERED orders whose payment is PENDING
 *  deliveredUnpaidOrders  how many orders that is
 *  openReturns            return/refund cases still REQUESTED or APPROVED (needing the shop)
 *  refundsAwaitingPayoutPaise  approved refunds not yet paid out
 *  returnPickupsDue       return pickups planned for today or earlier and not yet done or missed
 *  lowStockCount          active products whose AVAILABLE stock (stock - reserved) is at or
 *                         below their low-stock threshold
 */
/**
 * One entry per shop day for the last 30, oldest first, today last. Each figure is counted on the
 * day it happened: orders when placed, revenue when delivered, cash when collected.
 */
async function getDailySales(todayStart: Date) {
  const from = new Date(todayStart.getTime() - (TREND_DAYS - 1) * DAY_MS);
  const [placed, delivered, collected] = await Promise.all([
    prisma.order.findMany({ where: { createdAt: { gte: from } }, select: { createdAt: true } }),
    prisma.order.findMany({ where: { deliveredAt: { gte: from } }, select: { deliveredAt: true, grandTotalPaise: true } }),
    prisma.order.findMany({ where: { paymentCollectedAt: { gte: from } }, select: { paymentCollectedAt: true, grandTotalPaise: true } }),
  ]);

  const days = new Map<string, { day: string; orders: number; delivered: number; revenuePaise: number; collectedPaise: number }>(
    Array.from({ length: TREND_DAYS }, (_, index) => {
      const day = shopDayKey(new Date(from.getTime() + index * DAY_MS));
      return [day, { day, orders: 0, delivered: 0, revenuePaise: 0, collectedPaise: 0 }];
    })
  );
  const on = (instant: Date | null) => (instant ? days.get(shopDayKey(instant)) : undefined);

  for (const order of placed) {
    const day = on(order.createdAt);
    if (day) day.orders += 1;
  }
  for (const order of delivered) {
    const day = on(order.deliveredAt);
    if (day) {
      day.delivered += 1;
      day.revenuePaise += order.grandTotalPaise;
    }
  }
  for (const order of collected) {
    const day = on(order.paymentCollectedAt);
    if (day) day.collectedPaise += order.grandTotalPaise;
  }
  return [...days.values()];
}

/** What customers ordered most in the last 30 shop days, leaving out cancelled and failed orders. */
async function getTopProducts(todayStart: Date) {
  const from = new Date(todayStart.getTime() - (TREND_DAYS - 1) * DAY_MS);
  const rows = await prisma.orderItem.groupBy({
    by: ['productId'],
    where: { order: { createdAt: { gte: from }, orderStatus: { notIn: ['CANCELLED', 'DELIVERY_FAILED'] } } },
    _sum: { quantity: true, lineTotalPaise: true },
    orderBy: [{ _sum: { quantity: 'desc' } }, { productId: 'asc' }],
    take: TOP_PRODUCT_COUNT,
  });
  const products = await prisma.product.findMany({
    where: { id: { in: rows.map((row) => row.productId) } },
    select: { id: true, name: true, sku: true },
  });
  const byId = new Map(products.map((product) => [product.id, product]));
  return rows.map((row) => ({
    productId: row.productId,
    name: byId.get(row.productId)?.name ?? '',
    sku: byId.get(row.productId)?.sku ?? '',
    quantity: row._sum.quantity ?? 0,
    salesPaise: row._sum.lineTotalPaise ?? 0,
  }));
}

export async function getDashboard(now: Date) {
  const { start, end } = shopDayRange(now);
  const today = { gte: start, lt: end };

  const [
    todayOrders,
    statusCounts,
    deliveredToday,
    revenue,
    cashCollected,
    cashPending,
    lowStockProducts,
    recentOrders,
    dailySales,
    topProducts,
    openReturns,
    refundsAwaitingPayout,
    insights,
    returnPickupsDue,
  ] = await Promise.all([
    prisma.order.count({ where: { createdAt: today } }),
    prisma.order.groupBy({ by: ['orderStatus'], _count: { _all: true } }),
    prisma.order.count({ where: { deliveredAt: today } }),
    prisma.order.aggregate({ where: { deliveredAt: today }, _sum: { grandTotalPaise: true } }),
    prisma.order.aggregate({
      where: { paymentCollectedAt: today },
      _sum: { grandTotalPaise: true },
    }),
    prisma.order.aggregate({
      where: { orderStatus: 'DELIVERED', paymentStatus: 'PENDING' },
      _sum: { grandTotalPaise: true },
      _count: { _all: true },
    }),
    // Compares two columns, which the query builder cannot express, hence raw SQL.
    prisma.$queryRaw<LowStockRow[]>`
      SELECT "id", "name", "sku", "stockQuantity", "reservedQuantity", "lowStockThreshold"
      FROM "Product"
      WHERE "isActive" = true AND "kind" = 'STANDARD' AND ("stockQuantity" - "reservedQuantity") <= "lowStockThreshold"
      ORDER BY ("stockQuantity" - "reservedQuantity") ASC, "name" ASC
    `,
    listRecentOrders(RECENT_ORDER_COUNT),
    getDailySales(start),
    getTopProducts(start),
    // Return and refund cases that still need the shop: to review, or approved but not yet paid out.
    prisma.returnCase.count({ where: { status: { in: ['REQUESTED', 'APPROVED'] } } }),
    prisma.returnCase.aggregate({ where: { status: 'APPROVED', refundPaidAt: null }, _sum: { approvedAmountPaise: true } }),
    getInsights(new Date(start.getTime() - (TREND_DAYS - 1) * DAY_MS)),
    prisma.returnCase.count({ where: { status: 'APPROVED', goodsStage: 'PICKUP_SCHEDULED', pickupScheduledFor: { lt: today.lt } } }),
  ]);

  const ordersByStatus = Object.fromEntries(
    Object.values(OrderStatus).map((status) => [status, 0])
  ) as Record<OrderStatus, number>;
  for (const row of statusCounts) {
    ordersByStatus[row.orderStatus] = row._count._all;
  }

  return {
    generatedAt: now,
    today: { start, end },
    todayOrders,
    pendingOrders: ordersByStatus.PLACED + ordersByStatus.CONFIRMED + ordersByStatus.PACKED,
    outForDeliveryOrders: ordersByStatus.OUT_FOR_DELIVERY,
    deliveredToday,
    todayRevenuePaise: revenue._sum.grandTotalPaise ?? 0,
    cashCollectedTodayPaise: cashCollected._sum.grandTotalPaise ?? 0,
    cashPendingPaise: cashPending._sum.grandTotalPaise ?? 0,
    deliveredUnpaidOrders: cashPending._count._all,
    lowStockCount: lowStockProducts.length,
    openReturns,
    refundsAwaitingPayoutPaise: refundsAwaitingPayout._sum.approvedAmountPaise ?? 0,
    returnPickupsDue,
    ordersByStatus,
    insights,
    recentOrders,
    dailySales,
    topProducts,
    lowStockProducts: lowStockProducts.slice(0, LOW_STOCK_LIST_SIZE).map((product) => ({
      ...product,
      availableQuantity: product.stockQuantity - product.reservedQuantity,
    })),
  };
}

export const adminDashboardRouter = Router();

adminDashboardRouter.get('/', async (_req, res) => {
  sendSuccess(res, await getDashboard(new Date()));
});
