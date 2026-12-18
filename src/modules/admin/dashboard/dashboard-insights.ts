import { cancelledBy } from '../../../lib/order-cancel.js';
import { prisma } from '../../../lib/prisma.js';

const TOP = 5;

interface Ranked {
  id: string;
  name: string;
  orders: number;
  salesPaise: number;
}

const rank = (rows: Ranked[]) => rows.sort((a, b) => b.salesPaise - a.salesPaise || a.name.localeCompare(b.name)).slice(0, TOP);

/**
 * What the last 30 shop days looked like, for the lower half of the dashboard. Sales here are
 * orders PLACED in the period that were not cancelled and did not fail, the same rule the
 * top-selling list uses.
 */
export async function getInsights(from: Date) {
  const [orders, riskyOpenOrders, outOfStock] = await Promise.all([
    prisma.order.findMany({
      where: { createdAt: { gte: from } },
      select: {
        id: true, orderStatus: true, grandTotalPaise: true, area: true, customerId: true, customerName: true,
        statusHistory: { select: { status: true, adminUserId: true, isAutomatic: true }, orderBy: { createdAt: 'asc' } },
        items: { select: { lineTotalPaise: true, product: { select: { category: { select: { id: true, name: true } } } } } },
      },
    }),
    prisma.order.count({
      where: { orderStatus: { in: ['PLACED', 'CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERY_FAILED'] }, customer: { flag: { not: 'NONE' } } },
    }),
    prisma.$queryRaw<{ count: bigint }[]>`
      SELECT COUNT(*) AS count FROM "Product"
      WHERE "isActive" = true AND "kind" = 'STANDARD' AND ("stockQuantity" - "reservedQuantity") <= 0
    `,
  ]);

  const cancellations = { total: 0, byCustomer: 0, byShop: 0, rejected: 0, expired: 0, failed: 0 };
  const areas = new Map<string, Ranked>();
  const categories = new Map<string, Ranked>();
  const customers = new Map<string, Ranked>();
  const add = (map: Map<string, Ranked>, id: string, name: string, paise: number, orderCount: number) => {
    const row = map.get(id) ?? { id, name, orders: 0, salesPaise: 0 };
    row.orders += orderCount;
    row.salesPaise += paise;
    map.set(id, row);
  };

  for (const order of orders) {
    if (order.orderStatus === 'CANCELLED') {
      cancellations.total += 1;
      const who = cancelledBy(order.orderStatus, order.statusHistory);
      if (who === 'CUSTOMER') cancellations.byCustomer += 1;
      else if (who === 'REJECTED') cancellations.rejected += 1;
      else if (who === 'EXPIRED') cancellations.expired += 1;
      else cancellations.byShop += 1;
      continue;
    }
    if (order.orderStatus === 'DELIVERY_FAILED') {
      cancellations.failed += 1;
      continue;
    }
    // Areas are typed by customers, so "Sodala" and "sodala " are the same place.
    const area = order.area.trim();
    add(areas, area.toLowerCase(), area, order.grandTotalPaise, 1);
    add(customers, order.customerId, order.customerName, order.grandTotalPaise, 1);
    const counted = new Set<string>();
    for (const item of order.items) {
      const category = item.product.category;
      add(categories, category.id, category.name, item.lineTotalPaise, counted.has(category.id) ? 0 : 1);
      counted.add(category.id);
    }
  }

  return {
    days: 30,
    placed: orders.length,
    cancellations,
    areas: rank([...areas.values()]),
    categories: rank([...categories.values()]),
    customers: rank([...customers.values()]),
    riskyOpenOrders,
    outOfStockCount: Number(outOfStock[0]?.count ?? 0),
  };
}
