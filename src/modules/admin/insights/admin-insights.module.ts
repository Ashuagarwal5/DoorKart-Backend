import { Router } from 'express';
import { z } from 'zod';

import { descendantIds, loadCategoryNodes } from '../../../lib/category-tree.js';
import { sendSuccess } from '../../../lib/http.js';
import { cancelledBy } from '../../../lib/order-cancel.js';
import { shopDay } from '../../../lib/pagination.js';
import { prisma } from '../../../lib/prisma.js';
import { shopDateRange, shopDayKey, shopDayRange } from '../../../lib/time.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DAYS = 30;
const MAX_DAYS = 366;
const UNSOLD_LIMIT = 100;
/** A customer is "reliable" after this many delivered orders with no return and no cancellation of their own. */
const RELIABLE_DELIVERIES = 2;

const filterText = z.string().trim().min(1).max(100).optional();
const querySchema = z.object({ from: shopDay.optional(), to: shopDay.optional(), area: filterText, pincode: filterText, categoryId: filterText });

/** Area names are typed by customers, so "Sodala" and "sodala " are the same place. */
const placeKey = (name: string) => name.trim().toLowerCase();

/** [start, end) of the chosen shop days, and how many there are. Defaults to the last 30. */
function periodFrom(query: z.infer<typeof querySchema>, now: Date) {
  const chosen = shopDateRange(query.from, query.to);
  const end = chosen.end ?? shopDayRange(now).end;
  let start = chosen.start ?? new Date(end.getTime() - DEFAULT_DAYS * DAY_MS);
  if (start >= end) start = new Date(end.getTime() - DAY_MS);
  if (end.getTime() - start.getTime() > MAX_DAYS * DAY_MS) start = new Date(end.getTime() - MAX_DAYS * DAY_MS);
  return { start, end, days: Math.round((end.getTime() - start.getTime()) / DAY_MS) };
}

/** Orders that count as a sale: placed, and neither cancelled nor failed. */
const isSale = (status: string) => status !== 'CANCELLED' && status !== 'DELIVERY_FAILED';

interface ProductRow {
  id: string;
  name: string;
  sku: string;
  quantity: number;
  previousQuantity: number;
  salesPaise: number;
  returnedQuantity: number;
}

interface PlaceRow {
  id: string;
  name: string;
  orders: number;
  delivered: number;
  salesPaise: number;
  cancelled: number;
  failed: number;
  returns: number;
  /** What sold most there, by quantity. More than one name when they are level. */
  topProducts: string[];
  topQuantity: number;
}

/**
 * Everything is counted by the day an order was PLACED, so the three views of one period agree
 * with each other. "Previous" is the same number of days immediately before.
 */
export async function getShopInsights(query: z.infer<typeof querySchema>, now: Date) {
  const { start, end, days } = periodFrom(query, now);
  const previousStart = new Date(start.getTime() - days * DAY_MS);

  // The places offered in the filters come from every order ever, so choosing one never empties the list.
  const placed = await prisma.order.findMany({ select: { area: true, pincode: true }, distinct: ['area', 'pincode'] });
  const areaNames = new Map<string, string>();
  for (const row of placed) if (!areaNames.has(placeKey(row.area))) areaNames.set(placeKey(row.area), row.area.trim());
  const options = {
    areas: [...areaNames.values()].sort((a, b) => a.localeCompare(b)),
    pincodes: [...new Set(placed.map((row) => row.pincode))].sort(),
  };

  const categoryIds = query.categoryId ? new Set(descendantIds(query.categoryId, await loadCategoryNodes())) : null;
  const matching = {
    ...(query.area ? { area: { in: placed.map((row) => row.area).filter((area) => placeKey(area) === placeKey(query.area!)) } } : {}),
    ...(query.pincode ? { pincode: query.pincode } : {}),
    ...(categoryIds ? { items: { some: { product: { categoryId: { in: [...categoryIds] } } } } } : {}),
  };

  const [orders, history] = await Promise.all([
    prisma.order.findMany({
      where: { ...matching, createdAt: { gte: previousStart, lt: end } },
      select: {
        createdAt: true, orderStatus: true, grandTotalPaise: true, area: true, city: true, pincode: true, customerId: true,
        items: {
          select: {
            productId: true, quantity: true, lineTotalPaise: true,
            product: { select: { name: true, sku: true, categoryId: true } },
            components: { select: { productId: true } },
          },
        },
        statusHistory: { select: { status: true, adminUserId: true, isAutomatic: true }, orderBy: { createdAt: 'asc' } },
        returnCases: { where: { status: { notIn: ['REJECTED', 'WITHDRAWN'] } }, select: { items: { select: { quantity: true, orderItem: { select: { productId: true } } } } } },
      },
    }),
    // A customer's record over all time: whether they are reliable must not depend on the dates chosen.
    prisma.customer.findMany({
      where: { orders: { some: matching } },
      select: {
        id: true, fullName: true, mobile: true, flag: true,
        orders: {
          select: {
            createdAt: true, orderStatus: true, grandTotalPaise: true,
            statusHistory: { select: { status: true, adminUserId: true, isAutomatic: true }, orderBy: { createdAt: 'asc' } },
            returnCases: { where: { status: { notIn: ['REJECTED', 'WITHDRAWN'] } }, select: { id: true } },
          },
        },
      },
    }),
  ]);

  const products = new Map<string, ProductRow>();
  const areas = new Map<string, PlaceRow>();
  const pincodes = new Map<string, PlaceRow>();
  const soldIds = new Set<string>();
  const placeProducts = new Map<PlaceRow, Map<string, number>>();
  const periodStats = new Map<string, { orders: number; delivered: number; spendPaise: number; returns: number; cancelled: number }>();

  const place = (map: Map<string, PlaceRow>, id: string, name: string) => {
    let row = map.get(id);
    if (!row) {
      row = { id, name, orders: 0, delivered: 0, salesPaise: 0, cancelled: 0, failed: 0, returns: 0, topProducts: [], topQuantity: 0 };
      map.set(id, row);
    }
    return row;
  };

  for (const order of orders) {
    const current = order.createdAt >= start;
    // With a category chosen, only its lines count, both for products and for money.
    const items = categoryIds ? order.items.filter((item) => categoryIds.has(item.product.categoryId)) : order.items;
    const itemIds = new Set(items.map((item) => item.productId));
    const value = categoryIds ? items.reduce((sum, item) => sum + item.lineTotalPaise, 0) : order.grandTotalPaise;

    for (const item of isSale(order.orderStatus) ? items : []) {
      const row = products.get(item.productId) ?? {
        id: item.productId, name: item.product.name, sku: item.product.sku,
        quantity: 0, previousQuantity: 0, salesPaise: 0, returnedQuantity: 0,
      };
      if (current) {
        row.quantity += item.quantity;
        row.salesPaise += item.lineTotalPaise;
        soldIds.add(item.productId);
        // What goes out inside a bundle has moved too, so it is not "unsold".
        for (const component of item.components) soldIds.add(component.productId);
      } else {
        row.previousQuantity += item.quantity;
      }
      products.set(item.productId, row);
    }

    if (!current) continue;

    const returns = order.returnCases.filter((returnCase) => !categoryIds || returnCase.items.some((returned) => itemIds.has(returned.orderItem.productId)));
    for (const returnCase of returns) {
      for (const returned of returnCase.items) {
        const row = products.get(returned.orderItem.productId);
        if (row && itemIds.has(row.id)) row.returnedQuantity += returned.quantity;
      }
    }

    const area = order.area.trim();
    for (const row of [place(areas, placeKey(area), area), place(pincodes, order.pincode, order.pincode)]) {
      row.orders += 1;
      row.returns += returns.length;
      if (order.orderStatus === 'CANCELLED') row.cancelled += 1;
      else if (order.orderStatus === 'DELIVERY_FAILED') row.failed += 1;
      else {
        row.salesPaise += value;
        const sold = placeProducts.get(row) ?? new Map<string, number>();
        for (const item of items) sold.set(item.product.name, (sold.get(item.product.name) ?? 0) + item.quantity);
        placeProducts.set(row, sold);
      }
      if (order.orderStatus === 'DELIVERED') row.delivered += 1;
    }

    const stats = periodStats.get(order.customerId) ?? { orders: 0, delivered: 0, spendPaise: 0, returns: 0, cancelled: 0 };
    stats.orders += 1;
    stats.returns += returns.length;
    if (order.orderStatus === 'DELIVERED') {
      stats.delivered += 1;
      stats.spendPaise += value;
    }
    if (cancelledBy(order.orderStatus, order.statusHistory) === 'CUSTOMER') stats.cancelled += 1;
    periodStats.set(order.customerId, stats);
  }

  for (const [row, sold] of placeProducts) {
    row.topQuantity = Math.max(0, ...sold.values());
    row.topProducts = [...sold].filter(([, quantity]) => quantity === row.topQuantity).map(([name]) => name).sort((a, b) => a.localeCompare(b));
  }

  const customers = history.map((customer) => {
    const byCustomer = (order: (typeof customer.orders)[number]) => cancelledBy(order.orderStatus, order.statusHistory) === 'CUSTOMER';
    const everDelivered = customer.orders.filter((order) => order.orderStatus === 'DELIVERED').length;
    const lastOrderAt = customer.orders.reduce((latest, order) => (order.createdAt > latest ? order.createdAt : latest), new Date(0));
    return {
      id: customer.id,
      name: customer.fullName,
      mobile: customer.mobile,
      flag: customer.flag,
      ...(periodStats.get(customer.id) ?? { orders: 0, delivered: 0, spendPaise: 0, returns: 0, cancelled: 0 }),
      reliable:
        customer.flag === 'NONE' &&
        everDelivered >= RELIABLE_DELIVERIES &&
        !customer.orders.some((order) => order.returnCases.length > 0 || byCustomer(order)),
      totalOrders: customer.orders.length,
      lastOrderAt,
    };
  });

  const sold = [...products.values()];
  const unsoldWhere = {
    isActive: true,
    kind: 'STANDARD' as const,
    stockQuantity: { gt: 0 },
    id: { notIn: [...soldIds] },
    ...(categoryIds ? { categoryId: { in: [...categoryIds] } } : {}),
  };
  const [unsold, unsoldCount] = await Promise.all([
    prisma.product.findMany({
      where: unsoldWhere,
      select: { id: true, name: true, sku: true, stockQuantity: true, createdAt: true },
      orderBy: [{ stockQuantity: 'desc' }, { name: 'asc' }],
      take: UNSOLD_LIMIT,
    }),
    prisma.product.count({ where: unsoldWhere }),
  ]);

  const bySales = <T extends { salesPaise: number; name: string }>(a: T, b: T) => b.salesPaise - a.salesPaise || a.name.localeCompare(b.name);

  return {
    range: { from: shopDayKey(start), to: shopDayKey(new Date(end.getTime() - 1)), days },
    options,
    products: sold.filter((row) => row.quantity > 0 || row.previousQuantity > 0).sort(bySales),
    unsold,
    unsoldCount,
    areas: [...areas.values()].sort(bySales),
    pincodes: [...pincodes.values()].sort(bySales),
    customers: customers.sort((a, b) => b.spendPaise - a.spendPaise || b.orders - a.orders || a.name.localeCompare(b.name)),
  };
}

export const adminInsightsRouter = Router();

adminInsightsRouter.get('/', async (req, res) => {
  sendSuccess(res, await getShopInsights(querySchema.parse(req.query), new Date()));
});
