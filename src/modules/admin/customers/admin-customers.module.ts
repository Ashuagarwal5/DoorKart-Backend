import { Router } from 'express';
import { z } from 'zod';

import type { OrderStatus, PaymentStatus } from '../../../generated/prisma/client.js';
import { AppError, notFound } from '../../../lib/errors.js';
import { closedByWhere } from '../orders/admin-orders.service.js';
import { cancelledBy, returnSummary } from '../../../lib/order-cancel.js';
import { shopDateRange } from '../../../lib/time.js';
import { phoneSearchDigits } from '../../../lib/mobile.js';
import { sendSuccess } from '../../../lib/http.js';
import { paginationQuery, pageArgs, pageResult, searchText, shopDay } from '../../../lib/pagination.js';
import { idParamsSchema } from '../../../lib/params.js';
import { prisma } from '../../../lib/prisma.js';

// Segments match the tags shown on a customer: first (1 order), repeat (2 to 4), regular (5+).
// "returning" is everyone with 2 or more orders, for the Repeat buyers count.
const SEGMENTS = ['new', 'first', 'repeat', 'regular', 'returning', 'lapsed', 'cash', 'open', 'returns', 'refund_due'] as const;
const FLAGS = ['flagged', 'RISKY_COD', 'BLOCKED'] as const;
const SORTS = ['newest', 'oldest', 'name_asc', 'orders_desc', 'spend_desc', 'last_order'] as const;

/** A customer who has not ordered for this long counts as lapsed. */
const LAPSED_DAYS = 60;
const OPEN_STATUSES: OrderStatus[] = ['PLACED', 'CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY'];

const listQuerySchema = z.object({
  ...paginationQuery,
  /** Name or mobile number. */
  search: searchText,
  /** new: never ordered. first: exactly one order. repeat: two or more. lapsed: quiet for 60+ days.
   * cash: owes cash on a delivered order. open: has an order still in progress. */
  segment: z.enum(SEGMENTS).optional(),
  sort: z.enum(SORTS).default('newest'),
  /** flagged: any flag at all. Otherwise one specific flag. */
  flag: z.enum(FLAGS).optional(),
  /** Customer joined on or between these shop days (YYYY-MM-DD). */
  joinedFrom: shopDay.optional(),
  joinedTo: shopDay.optional(),
  /** Last order placed on or between these shop days. Customers who never ordered are left out. */
  orderedFrom: shopDay.optional(),
  orderedTo: shopDay.optional(),
});

const orderListQuerySchema = z.object({
  ...paginationQuery,
  status: z.enum(['PLACED', 'CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED', 'DELIVERY_FAILED']).optional(),
  paymentStatus: z.enum(['PENDING', 'COLLECTED', 'REFUNDED']).optional(),
  /** Cancelled orders by who closed them. */
  closedBy: z.enum(['rejected', 'customer', 'shop']).optional(),
  search: searchText,
});

const flagBodySchema = z.strictObject({
  flag: z.enum(['NONE', 'RISKY_COD', 'BLOCKED']),
  /** Why. Required when setting a flag, so the next person knows. */
  note: z.string().trim().max(500).nullish(),
});

interface Stats {
  orderCount: number;
  cancelledCount: number;
  /** Cancelled by the customer, as opposed to by the shop. */
  cancelledByCustomerCount: number;
  /** Return and refund cases: all, still needing the shop, and the cash actually refunded. */
  returnCount: number;
  openReturnCount: number;
  refundedPaise: number;
  openOrderCount: number;
  totalOrderValuePaise: number;
  cashPendingPaise: number;
  averageOrderPaise: number;
  lastOrderAt: Date | null;
  firstOrderAt: Date | null;
}

const NO_ORDERS: Stats = {
  orderCount: 0,
  cancelledCount: 0,
  cancelledByCustomerCount: 0,
  returnCount: 0,
  openReturnCount: 0,
  refundedPaise: 0,
  openOrderCount: 0,
  totalOrderValuePaise: 0,
  cashPendingPaise: 0,
  averageOrderPaise: 0,
  lastOrderAt: null,
  firstOrderAt: null,
};

/**
 * Order figures for customers in one grouped query (not one per customer).
 *  - orderCount, lastOrderAt and firstOrderAt count every order, cancelled ones included.
 *  - totalOrderValuePaise is what the customer has actually bought: cancelled orders and failed
 *    deliveries are left out.
 *  - cashPendingPaise is delivered cash-on-delivery money not yet recorded as collected.
 */
async function loadStats(customerIds?: string[]): Promise<Map<string, Stats>> {
  const rows = await prisma.order.groupBy({
    by: ['customerId', 'orderStatus', 'paymentStatus'],
    where: customerIds ? { customerId: { in: customerIds } } : {},
    _count: { _all: true },
    _sum: { grandTotalPaise: true, amountPaidPaise: true },
    _max: { createdAt: true },
    _min: { createdAt: true },
  });

  const stats = new Map<string, Stats>();
  const bought = new Map<string, number>();
  for (const row of rows) {
    const entry = stats.get(row.customerId) ?? { ...NO_ORDERS };
    const count = row._count._all;
    const sum = row._sum.grandTotalPaise ?? 0;
    entry.orderCount += count;
    if (row.orderStatus === 'CANCELLED') {
      entry.cancelledCount += count;
    } else if (row.orderStatus !== 'DELIVERY_FAILED') {
      entry.totalOrderValuePaise += sum;
      bought.set(row.customerId, (bought.get(row.customerId) ?? 0) + count);
    }
    if (OPEN_STATUSES.includes(row.orderStatus)) entry.openOrderCount += count;
    if (row.orderStatus === 'DELIVERED' && (row.paymentStatus as PaymentStatus) === 'PENDING') entry.cashPendingPaise += sum - (row._sum.amountPaidPaise ?? 0);
    if (row._max.createdAt && (!entry.lastOrderAt || row._max.createdAt > entry.lastOrderAt)) entry.lastOrderAt = row._max.createdAt;
    if (row._min.createdAt && (!entry.firstOrderAt || row._min.createdAt < entry.firstOrderAt)) entry.firstOrderAt = row._min.createdAt;
    stats.set(row.customerId, entry);
  }
  for (const [customerId, entry] of stats) {
    const count = bought.get(customerId) ?? 0;
    entry.averageOrderPaise = count > 0 ? Math.round(entry.totalOrderValuePaise / count) : 0;
  }

  const [cases, cancelled] = await Promise.all([
    prisma.returnCase.findMany({
      where: customerIds ? { order: { customerId: { in: customerIds } } } : {},
      select: { status: true, approvedAmountPaise: true, refundPaidAt: true, order: { select: { customerId: true } } },
    }),
    prisma.order.findMany({
      where: { orderStatus: 'CANCELLED', ...(customerIds ? { customerId: { in: customerIds } } : {}) },
      select: { customerId: true, orderStatus: true, statusHistory: { select: { status: true, adminUserId: true, isAutomatic: true }, orderBy: { createdAt: 'asc' } } },
    }),
  ]);
  for (const row of cases) {
    const entry = stats.get(row.order.customerId) ?? { ...NO_ORDERS };
    entry.returnCount += 1;
    if (row.status === 'REQUESTED' || row.status === 'APPROVED') entry.openReturnCount += 1;
    if (row.refundPaidAt) entry.refundedPaise += row.approvedAmountPaise ?? 0;
    stats.set(row.order.customerId, entry);
  }
  for (const order of cancelled) {
    if (cancelledBy(order.orderStatus, order.statusHistory) === 'CUSTOMER') {
      const entry = stats.get(order.customerId);
      if (entry) entry.cancelledByCustomerCount += 1;
    }
  }
  return stats;
}

interface CustomerRow {
  id: string;
  fullName: string;
  mobile: string;
  createdAt: Date;
  flag: 'NONE' | 'RISKY_COD' | 'BLOCKED';
  flagNote: string | null;
  flaggedAt: Date | null;
}

function toAdminCustomer(customer: CustomerRow, stats: Stats) {
  return {
    id: customer.id,
    name: customer.fullName,
    mobile: customer.mobile,
    createdAt: customer.createdAt,
    flag: customer.flag,
    flagNote: customer.flagNote,
    flaggedAt: customer.flaggedAt,
    ...stats,
  };
}

function inSegment(segment: (typeof SEGMENTS)[number], stats: Stats, now: number) {
  switch (segment) {
    case 'new': return stats.orderCount === 0;
    case 'first': return stats.orderCount === 1;
    case 'repeat': return stats.orderCount >= 2 && stats.orderCount < 5;
    case 'regular': return stats.orderCount >= 5;
    case 'returning': return stats.orderCount >= 2;
    case 'lapsed': return stats.lastOrderAt !== null && now - stats.lastOrderAt.getTime() > LAPSED_DAYS * 86_400_000;
    case 'cash': return stats.cashPendingPaise > 0;
    case 'open': return stats.openOrderCount > 0;
    case 'returns': return stats.returnCount > 0;
    case 'refund_due': return stats.openReturnCount > 0;
  }
}

export const adminCustomersRouter = Router();

/** Headline numbers for the customers page tiles. */
adminCustomersRouter.get('/summary', async (_req, res) => {
  const [customers, stats] = await Promise.all([
    prisma.customer.findMany({ select: { id: true, createdAt: true, flag: true } }),
    loadStats(),
  ]);
  const now = Date.now();
  const monthStart = new Date();
  monthStart.setDate(1);
  monthStart.setHours(0, 0, 0, 0);

  const summary = { withReturns: 0, openReturns: 0, refundedPaise: 0, flagged: 0, totalCustomers: customers.length, newThisMonth: 0, repeatCustomers: 0, neverOrdered: 0, lapsed: 0, owingCash: 0, cashPendingPaise: 0, totalSpendPaise: 0 };
  for (const customer of customers) {
    const entry = stats.get(customer.id) ?? NO_ORDERS;
    if (customer.createdAt >= monthStart) summary.newThisMonth += 1;
    if (customer.flag !== 'NONE') summary.flagged += 1;
    if (entry.returnCount > 0) summary.withReturns += 1;
    summary.openReturns += entry.openReturnCount;
    summary.refundedPaise += entry.refundedPaise;
    if (entry.orderCount === 0) summary.neverOrdered += 1;
    if (inSegment('returning', entry, now)) summary.repeatCustomers += 1;
    if (inSegment('lapsed', entry, now)) summary.lapsed += 1;
    if (entry.cashPendingPaise > 0) summary.owingCash += 1;
    summary.cashPendingPaise += entry.cashPendingPaise;
    summary.totalSpendPaise += entry.totalOrderValuePaise;
  }
  sendSuccess(res, summary);
});

adminCustomersRouter.get('/', async (req, res) => {
  const query = listQuerySchema.parse(req.query);
  const mobileDigits = query.search ? phoneSearchDigits(query.search) : null;

  // A shop has hundreds or a few thousand customers, so filtering and sorting on the
  // order figures is done here, where it can use them all, and only the page is returned.
  const [customers, stats] = await Promise.all([
    prisma.customer.findMany({
      where: query.search
        ? { OR: [{ fullName: { contains: query.search, mode: 'insensitive' } }, ...(mobileDigits ? [{ mobile: { contains: mobileDigits } }] : [])] }
        : {},
    }),
    loadStats(),
  ]);

  const now = Date.now();
  let rows = customers.map((customer) => toAdminCustomer(customer, stats.get(customer.id) ?? NO_ORDERS));
  const { segment, flag } = query;
  if (segment) rows = rows.filter((row) => inSegment(segment, row, now));
  if (flag) rows = rows.filter((row) => (flag === 'flagged' ? row.flag !== 'NONE' : row.flag === flag));
  const joined = shopDateRange(query.joinedFrom, query.joinedTo);
  if (joined.start) rows = rows.filter((row) => row.createdAt >= (joined.start as Date));
  if (joined.end) rows = rows.filter((row) => row.createdAt < (joined.end as Date));
  const ordered = shopDateRange(query.orderedFrom, query.orderedTo);
  if (ordered.start || ordered.end) {
    rows = rows.filter((row) => row.lastOrderAt !== null && (!ordered.start || row.lastOrderAt >= ordered.start) && (!ordered.end || row.lastOrderAt < ordered.end));
  }

  const byName = (a: (typeof rows)[number], b: (typeof rows)[number]) => a.name.localeCompare(b.name);
  const time = (date: Date | null) => date?.getTime() ?? 0;
  rows.sort((a, b) => {
    switch (query.sort) {
      case 'oldest': return time(a.createdAt) - time(b.createdAt) || byName(a, b);
      case 'name_asc': return byName(a, b);
      case 'orders_desc': return b.orderCount - a.orderCount || byName(a, b);
      case 'spend_desc': return b.totalOrderValuePaise - a.totalOrderValuePaise || byName(a, b);
      case 'last_order': return time(b.lastOrderAt) - time(a.lastOrderAt) || byName(a, b);
      default: return time(b.createdAt) - time(a.createdAt) || a.id.localeCompare(b.id);
    }
  });

  const skip = (query.page - 1) * query.limit;
  sendSuccess(res, pageResult(rows.slice(skip, skip + query.limit), rows.length, query));
});

adminCustomersRouter.get('/:id', async (req, res) => {
  const { id } = idParamsSchema.parse(req.params);

  const customer = await prisma.customer.findUnique({ where: { id } });
  if (!customer) {
    throw notFound('CUSTOMER_NOT_FOUND', 'This customer does not exist.');
  }

  const [stats, recentOrders, addressRows, itemRows, returnRows] = await Promise.all([
    loadStats([id]),
    prisma.order.findMany({
      where: { customerId: id },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      take: 5,
      select: {
        id: true,
        orderNumber: true,
        orderStatus: true,
        paymentStatus: true,
        grandTotalPaise: true,
        createdAt: true,
        _count: { select: { items: true } },
      },
    }),
    prisma.order.findMany({
      where: { customerId: id },
      orderBy: { createdAt: 'desc' },
      select: { addressLine1: true, addressLine2: true, area: true, landmark: true, city: true, pincode: true, createdAt: true },
    }),
    prisma.orderItem.groupBy({
      by: ['productId', 'productName'],
      where: { order: { customerId: id, orderStatus: { notIn: ['CANCELLED', 'DELIVERY_FAILED'] } } },
      _sum: { quantity: true, lineTotalPaise: true },
    }),
    prisma.returnCase.findMany({
      where: { order: { customerId: id } },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      select: {
        id: true, kind: true, status: true, reason: true, requestedAmountPaise: true, approvedAmountPaise: true,
        payoutReference: true, createdAt: true, completedAt: true, refundPaidAt: true, goodsStage: true, orderId: true, order: { select: { orderNumber: true } },
      },
    }),
  ]);

  // Every distinct place the customer has ordered to, newest first, with how often.
  const addresses = new Map<string, { addressLine1: string; addressLine2: string | null; area: string; landmark: string | null; city: string; pincode: string; orderCount: number; lastUsedAt: Date }>();
  for (const row of addressRows) {
    const key = `${row.addressLine1}|${row.addressLine2 ?? ''}|${row.area}|${row.pincode}`.toLowerCase();
    const existing = addresses.get(key);
    if (existing) existing.orderCount += 1;
    else addresses.set(key, { ...row, orderCount: 1, lastUsedAt: row.createdAt });
  }

  const topProducts = itemRows
    .map((row) => ({ productId: row.productId, name: row.productName, quantity: row._sum.quantity ?? 0, spentPaise: row._sum.lineTotalPaise ?? 0 }))
    .sort((a, b) => b.quantity - a.quantity || b.spentPaise - a.spentPaise)
    .slice(0, 5);

  sendSuccess(res, {
    ...toAdminCustomer(customer, stats.get(id) ?? NO_ORDERS),
    recentOrders: recentOrders.map(({ _count, ...order }) => ({ ...order, itemCount: _count.items })),
    addresses: [...addresses.values()].slice(0, 6),
    topProducts,
    returns: returnRows.map(({ order, ...row }) => ({ ...row, orderNumber: order.orderNumber })),
  });
});

/** The customer's whole order history, newest first, a page at a time. */
adminCustomersRouter.get('/:id/orders', async (req, res) => {
  const { id } = idParamsSchema.parse(req.params);
  const query = orderListQuerySchema.parse(req.query);
  if (!(await prisma.customer.findUnique({ where: { id }, select: { id: true } }))) {
    throw notFound('CUSTOMER_NOT_FOUND', 'This customer does not exist.');
  }
  const where = {
    customerId: id,
    ...(query.closedBy ? { AND: [closedByWhere(query.closedBy)] } : {}),
    ...(query.status ? { orderStatus: query.status } : {}),
    ...(query.paymentStatus ? { paymentStatus: query.paymentStatus } : {}),
    ...(query.search ? { orderNumber: { contains: query.search, mode: 'insensitive' as const } } : {}),
  };
  const [total, orders] = await Promise.all([
    prisma.order.count({ where }),
    prisma.order.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      ...pageArgs(query),
      select: {
        id: true, orderNumber: true, orderStatus: true, paymentStatus: true, grandTotalPaise: true, createdAt: true,
        _count: { select: { items: true } },
        statusHistory: { select: { status: true, adminUserId: true, isAutomatic: true }, orderBy: { createdAt: 'asc' } },
        returnCases: { select: { status: true, kind: true, approvedAmountPaise: true, refundPaidAt: true } },
      },
    }),
  ]);
  sendSuccess(
    res,
    pageResult(
      orders.map(({ _count, statusHistory, returnCases, ...order }) => ({
        ...order,
        itemCount: _count.items,
        cancelledBy: cancelledBy(order.orderStatus, statusHistory),
        returns: returnSummary(returnCases),
      })),
      total,
      query
    )
  );
});

/** Mark a customer as risky for cash on delivery, block them from ordering, or clear the flag. */
adminCustomersRouter.patch('/:id/flag', async (req, res) => {
  const { id } = idParamsSchema.parse(req.params);
  const body = flagBodySchema.parse(req.body);
  if (!(await prisma.customer.findUnique({ where: { id }, select: { id: true } }))) {
    throw notFound('CUSTOMER_NOT_FOUND', 'This customer does not exist.');
  }
  if (body.flag !== 'NONE' && !body.note) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Say why, so the next person knows.');
  }
  const updated = await prisma.customer.update({
    where: { id },
    data: body.flag === 'NONE' ? { flag: 'NONE', flagNote: null, flaggedAt: null } : { flag: body.flag, flagNote: body.note ?? null, flaggedAt: new Date() },
  });
  const stats = await loadStats([id]);
  sendSuccess(res, toAdminCustomer(updated, stats.get(id) ?? NO_ORDERS));
});
