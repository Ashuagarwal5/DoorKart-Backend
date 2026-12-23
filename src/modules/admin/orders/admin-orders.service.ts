import { randomUUID } from 'node:crypto';

import { assertLocationChecked } from '../../delivery/location-check.js';

import type { OrderStatus, Prisma } from '../../../generated/prisma/client.js';
import { conflict, notFound, unprocessable } from '../../../lib/errors.js';
import { phoneSearchDigits } from '../../../lib/mobile.js';
import { pageArgs, pageResult } from '../../../lib/pagination.js';
import { prisma, type TransactionClient } from '../../../lib/prisma.js';
import { readSettings } from '../../settings/settings.service.js';
import { shopDateRange } from '../../../lib/time.js';
import { emitDeliveryReopened, emitOrderStatusEvent } from '../../notifications/emitters.js';
import { paymentEntries, receivePaymentInTx, reverseAllPaymentsInTx } from '../payments/payments.service.js';
import { ASSIGNABLE_ORDER_STATUSES, assignmentHistory } from '../riders/riders.service.js';
import type { AdminContext } from '../auth/session.js';
import {
  addStatusHistory,
  CASH_COLLECTION_STATUSES,
  claimStatusChange,
  ORDER_TRANSITIONS,
  recordSale,
  releaseReservations,
  reverseSale,
  statusesThatCanMoveTo,
  type StatusRequestKey,
} from '../../orders/order-lifecycle.js';
import { cancelledBy, returnSummary } from '../../../lib/order-cancel.js';
import type { ListOrdersQuery } from './admin-orders.schemas.js';

/**
 * Note what is NOT selected anywhere in this file: trackingTokenHash (from the customer's access
 * credential), requestFingerprint and clientRequestId. Admin responses never carry them.
 */

const listSelect = {
  id: true,
  orderNumber: true,
  customerName: true,
  customerPhone: true,
  addressLine1: true,
  area: true,
  city: true,
  pincode: true,
  subtotalPaise: true,
  deliveryChargePaise: true,
  discountPaise: true,
  grandTotalPaise: true,
  paymentMethod: true,
  paymentStatus: true,
  amountPaidPaise: true,
  orderStatus: true,
  createdAt: true,
  deliveredAt: true,
  // PENDING: waiting for its address to be confirmed by phone.
  locationCheck: true,
  rider: { select: { id: true, name: true, isActive: true } },
  items: { select: { quantity: true } },
  statusHistory: { select: { status: true, createdAt: true, adminUserId: true, isAutomatic: true }, orderBy: { createdAt: 'asc' } },
  returnCases: { select: { status: true, kind: true, approvedAmountPaise: true, refundPaidAt: true } },
} satisfies Prisma.OrderSelect;

type ListedOrder = Prisma.OrderGetPayload<{ select: typeof listSelect }>;

function toListItem(order: ListedOrder) {
  const { items, statusHistory, returnCases, ...rest } = order;
  return {
    ...rest,
    cancelledBy: cancelledBy(order.orderStatus, statusHistory),
    returns: returnSummary(returnCases),
    amountDuePaise: order.grandTotalPaise - order.amountPaidPaise,
    itemCount: items.reduce((count, item) => count + item.quantity, 0),
    // When each stage happened. Who did it is left to the order's own page.
    statusHistory: statusHistory.map((entry) => ({
      status: entry.status,
      createdAt: entry.createdAt,
      byCustomer: entry.adminUserId === null && !entry.isAutomatic,
      automatic: entry.isAutomatic,
    })),
    // The same rules as the order's own page, so the list can offer the next step.
    allowedNextStatuses: ORDER_TRANSITIONS[order.orderStatus],
    canCollectPayment:
      order.paymentStatus === 'PENDING' && CASH_COLLECTION_STATUSES.includes(order.orderStatus),
  };
}

const detailInclude = {
  items: { include: { components: true }, orderBy: { productName: 'asc' } },
  statusHistory: {
    orderBy: { createdAt: 'asc' },
    include: { adminUser: { select: { id: true, name: true } } },
  },
  paymentHistory: {
    orderBy: { createdAt: 'asc' },
    include: { adminUser: { select: { id: true, name: true } } },
  },
  returnCases: { select: { status: true, kind: true, approvedAmountPaise: true, refundPaidAt: true } },
  rider: { select: { id: true, name: true, isActive: true } },
} satisfies Prisma.OrderInclude;

type DetailedOrder = Prisma.OrderGetPayload<{ include: typeof detailInclude }>;

function toDetail(order: DetailedOrder) {
  return {
    id: order.id,
    orderNumber: order.orderNumber,
    customerId: order.customerId,
    customerName: order.customerName,
    customerPhone: order.customerPhone,
    deliveryAddress: {
      addressLine1: order.addressLine1,
      addressLine2: order.addressLine2,
      landmark: order.landmark,
      area: order.area,
      city: order.city,
      pincode: order.pincode,
      state: order.state,
      deliveryInstructions: order.deliveryInstructions,
      // The customer's map pin, when given: customer-given, not proof of the address.
      latitude: order.latitude === null ? null : Number(order.latitude),
      longitude: order.longitude === null ? null : Number(order.longitude),
    },
    deliveryAreaId: order.deliveryAreaId,
    items: order.items.map((item) => ({
      id: item.id, variantId: item.variantId, packLabel: item.packLabel, components: item.components,
      productId: item.productId,
      productName: item.productName,
      sku: item.sku,
      productImage: item.productImage,
      unitPricePaise: item.unitPricePaise,
      quantity: item.quantity,
      lineTotalPaise: item.lineTotalPaise,
      // The terms the line was bought with (null on lines from before they were kept: the old rules apply).
      isReturnable: item.isReturnable,
      returnWindowDays: item.returnWindowDays,
      deliveryChargeMode: item.deliveryChargeMode,
      deliveryChargePaise: item.deliveryChargePaise,
      openBoxPromised: item.openBoxPromised,
    })),
    subtotalPaise: order.subtotalPaise,
    deliveryChargePaise: order.deliveryChargePaise,
    discountPaise: order.discountPaise,
    couponCode: order.couponCode,
    grandTotalPaise: order.grandTotalPaise,
    paymentMethod: order.paymentMethod,
    paymentStatus: order.paymentStatus,
    // Money received so far (advance, part payments) and what is still due at the door.
    amountPaidPaise: order.amountPaidPaise,
    amountDuePaise: order.grandTotalPaise - order.amountPaidPaise,
    orderStatus: order.orderStatus,
    rider: order.rider,
    riderAssignedAt: order.riderAssignedAt,
    // Whether a rider can still be given, moved or taken off.
    canChangeRider: ASSIGNABLE_ORDER_STATUSES.includes(order.orderStatus),
    // What the admin panel may offer next, straight from the server's rules.
    allowedNextStatuses: ORDER_TRANSITIONS[order.orderStatus],
    canCollectPayment:
      order.paymentStatus === 'PENDING' && CASH_COLLECTION_STATUSES.includes(order.orderStatus),
    cancelledBy: cancelledBy(order.orderStatus, order.statusHistory.map((entry) => ({ status: entry.status, adminUserId: entry.adminUser?.id ?? null, isAutomatic: entry.isAutomatic }))),
    returns: returnSummary(order.returnCases),
    statusHistory: order.statusHistory.map((entry) => ({
      status: entry.status,
      note: entry.note,
      createdAt: entry.createdAt,
      changedBy: entry.adminUser,
      // Made by the server itself (an unconfirmed order cancelled after the time set in Settings).
      automatic: entry.isAutomatic,
    })),
    paymentHistory: order.paymentHistory.map((entry) => ({
      fromStatus: entry.fromStatus,
      toStatus: entry.toStatus,
      note: entry.note,
      createdAt: entry.createdAt,
      changedBy: entry.adminUser,
    })),
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    cancelledAt: order.cancelledAt,
    deliveredAt: order.deliveredAt,
    // Where return windows count from: the first delivery, kept through a status-only correction.
    returnWindowStartsAt: order.returnWindowStartsAt,
    // PENDING: the address must be confirmed by phone before the order can go ahead.
    // The pincode the phone read from the customer's pin differs from the typed one: double-check the address.
    pinPincodeMismatch: order.pinPincodeMismatch,
    locationCheck: {
      status: order.locationCheck,
      checkedAt: order.locationCheckedAt,
      checkedByName: order.locationCheckedByName,
    },
    paymentCollectedAt: order.paymentCollectedAt,
  };
}

export type AdminOrderDetail = ReturnType<typeof toDetail>;

/**
 * A cancelled order was closed by the customer, rejected by the shop before it accepted it, cancelled by
 * the shop afterwards, or cancelled automatically because nobody confirmed it in time. The history tells
 * them apart.
 */
export function closedByWhere(closedBy: NonNullable<ListOrdersQuery['closedBy']>): Prisma.OrderWhereInput {
  const byShop = { some: { status: 'CANCELLED' as const, adminUserId: { not: null } } };
  const accepted = { status: 'CONFIRMED' as const };
  const cancelled = { orderStatus: 'CANCELLED' as const };
  if (closedBy === 'customer') {
    return { ...cancelled, statusHistory: { some: { status: 'CANCELLED', adminUserId: null, isAutomatic: false } } };
  }
  if (closedBy === 'expired') {
    return { ...cancelled, statusHistory: { some: { status: 'CANCELLED', isAutomatic: true } } };
  }
  return {
    ...cancelled,
    AND: [{ statusHistory: byShop }, { statusHistory: closedBy === 'rejected' ? { none: accepted } : { some: accepted } }],
  };
}

function buildListWhere(query: ListOrdersQuery): Prisma.OrderWhereInput {
  const { start, end } = shopDateRange(query.from, query.to);
  const phoneDigits = query.search ? phoneSearchDigits(query.search) : null;

  return {
    ...(query.status ? { orderStatus: query.status } : {}),
    ...(query.closedBy ? { AND: [closedByWhere(query.closedBy)] } : {}),
    ...(query.returnStatus
      ? { returnCases: query.returnStatus === 'any' ? { some: {} } : { some: { status: query.returnStatus } } }
      : {}),
    ...(query.area ? { area: { equals: query.area, mode: 'insensitive' } } : {}),
    ...(query.city ? { city: { equals: query.city, mode: 'insensitive' } } : {}),
    ...(query.pincode ? { pincode: query.pincode } : {}),
    ...(query.riderId ? { riderId: query.riderId === 'none' ? null : query.riderId } : {}),
    ...(query.paymentStatus ? { paymentStatus: query.paymentStatus } : {}),
    ...(start || end ? { createdAt: { ...(start ? { gte: start } : {}), ...(end ? { lt: end } : {}) } } : {}),
    ...(query.search
      ? {
          OR: [
            { orderNumber: { contains: query.search, mode: 'insensitive' } },
            { customerName: { contains: query.search, mode: 'insensitive' } },
            ...(phoneDigits ? [{ customerPhone: { contains: phoneDigits } }] : []),
          ],
        }
      : {}),
  };
}

/** The areas, cities and pincodes that appear on orders, for the list's filters. */
export async function listOrderLocations() {
  const [areas, cities, pincodes] = await Promise.all([
    prisma.order.findMany({ distinct: ['area'], select: { area: true }, orderBy: { area: 'asc' } }),
    prisma.order.findMany({ distinct: ['city'], select: { city: true }, orderBy: { city: 'asc' } }),
    prisma.order.findMany({ distinct: ['pincode'], select: { pincode: true }, orderBy: { pincode: 'asc' } }),
  ]);
  // "Sodala" and "sodala" are one place, and the filter ignores case too.
  const unique = (values: string[]) => [...new Map(values.filter(Boolean).map((value) => [value.toLowerCase(), value])).values()];
  return {
    areas: unique(areas.map((row) => row.area)),
    cities: unique(cities.map((row) => row.city)),
    pincodes: unique(pincodes.map((row) => row.pincode)),
  };
}

export async function listOrders(query: ListOrdersQuery) {
  const where = buildListWhere(query);
  const [total, orders] = await Promise.all([
    prisma.order.count({ where }),
    prisma.order.findMany({
      where,
      select: listSelect,
      // `id` breaks ties so pages never overlap or skip rows.
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      ...pageArgs(query),
    }),
  ]);
  return pageResult(orders.map(toListItem), total, query);
}

/** The newest orders, in the list shape; used by the dashboard. */
export async function listRecentOrders(limit: number) {
  const orders = await prisma.order.findMany({
    select: listSelect,
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    take: limit,
  });
  return orders.map(toListItem);
}

/**
 * Who the customer is to the shop, shown beside an order so the shop can decide with context:
 * how often they buy, whether they owe cash, any flag, and their other recent orders.
 */
async function customerInsight(customerId: string, thisOrderId: string) {
  const [customer, groups, others] = await Promise.all([
    prisma.customer.findUnique({ where: { id: customerId }, select: { createdAt: true, flag: true, flagNote: true, flaggedAt: true } }),
    prisma.order.groupBy({ by: ['orderStatus', 'paymentStatus'], where: { customerId }, _count: { _all: true }, _sum: { grandTotalPaise: true, amountPaidPaise: true } }),
    prisma.order.findMany({
      where: { customerId, id: { not: thisOrderId } },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      take: 5,
      select: {
        id: true, orderNumber: true, orderStatus: true, paymentStatus: true, grandTotalPaise: true, createdAt: true,
        statusHistory: { select: { status: true, adminUserId: true, isAutomatic: true }, orderBy: { createdAt: 'asc' } },
      },
    }),
  ]);
  let orderCount = 0;
  let cancelledCount = 0;
  let totalSpendPaise = 0;
  let cashPendingPaise = 0;
  for (const row of groups) {
    orderCount += row._count._all;
    if (row.orderStatus === 'CANCELLED') {
      cancelledCount += row._count._all;
      continue;
    }
    // A delivery that failed was not bought, so it is not money the customer spent.
    if (row.orderStatus === 'DELIVERY_FAILED') continue;
    totalSpendPaise += row._sum.grandTotalPaise ?? 0;
    if (row.orderStatus === 'DELIVERED' && row.paymentStatus === 'PENDING') cashPendingPaise += (row._sum.grandTotalPaise ?? 0) - (row._sum.amountPaidPaise ?? 0);
  }
  return {
    since: customer?.createdAt ?? null,
    flag: customer?.flag ?? 'NONE',
    flagNote: customer?.flagNote ?? null,
    flaggedAt: customer?.flaggedAt ?? null,
    orderCount,
    cancelledCount,
    totalSpendPaise,
    cashPendingPaise,
    otherOrders: others.map(({ statusHistory, ...order }) => ({ ...order, cancelledBy: cancelledBy(order.orderStatus, statusHistory) })),
  };
}

export async function getOrderDetail(
  id: string
): Promise<AdminOrderDetail & {
  shop: Record<'address' | 'phone' | 'email', string | null>;
  customer: Awaited<ReturnType<typeof customerInsight>>;
  payments: Awaited<ReturnType<typeof paymentEntries>>;
  riderHistory: Awaited<ReturnType<typeof assignmentHistory>>;
}> {
  const order = await prisma.order.findUnique({ where: { id }, include: detailInclude });
  if (!order) {
    throw notFound('ORDER_NOT_FOUND', 'This order does not exist.');
  }
  // The printed bill carries the shop's contact details. They are public (customers see them in
  // the app), and are sent here because the settings page itself is for super admins only.
  const settings = await readSettings();
  const shop = {
    address: settings.text('shop.address') || null,
    phone: settings.text('shop.phone') || null,
    email: settings.text('shop.email') || null,
  };
  return { ...toDetail(order), shop, customer: await customerInsight(order.customerId, order.id), payments: await paymentEntries(order.id), riderHistory: await assignmentHistory({ orderId: order.id }) };
}

type Rejection = { orderStatus: OrderStatus; paymentStatus: string; amountPaidPaise: number } | null;

function rejectStatusChange(to: OrderStatus, current: Rejection) {
  if (!current) {
    return notFound('ORDER_NOT_FOUND', 'This order does not exist.');
  }
  const canNormallyMove = ORDER_TRANSITIONS[current.orderStatus].includes(to);
  if (canNormallyMove && current.paymentStatus !== 'PENDING') {
    // Reaching here means the move was only blocked by cash already taken.
    return conflict(
      'INVALID_ORDER_TRANSITION',
      'Cash has already been collected. Refund cases are available only after delivery; this order cannot be cancelled.',
      { from: current.orderStatus, to }
    );
  }
  if (canNormallyMove && current.amountPaidPaise > 0) {
    return conflict(
      'INVALID_ORDER_TRANSITION',
      'Money was already received for this order. Refund the advance first, then cancel it.',
      { from: current.orderStatus, to, paidPaise: current.amountPaidPaise }
    );
  }
  return conflict(
    'INVALID_ORDER_TRANSITION',
    `An order that is ${current.orderStatus} cannot be changed to ${to}.`,
    { from: current.orderStatus, to, allowed: ORDER_TRANSITIONS[current.orderStatus] }
  );
}

/**
 * Moves an order to `to`. The server decides whether that is allowed: the guard is part of
 * the UPDATE, so simultaneous or repeated requests cannot run a stock movement twice. Every
 * change, with its stock movement, history entry and (for delivery and cancellation) its
 * timestamp, happens in one transaction: all of it or none of it.
 */
export async function changeOrderStatus(
  id: string,
  to: OrderStatus,
  note: string | null,
  admin: AdminContext
): Promise<AdminOrderDetail> {
  await prisma.$transaction((tx) => changeOrderStatusInTx(tx, id, to, note, admin));
  return getOrderDetail(id);
}

/**
 * A delivery cannot fail after money was taken on it: cash at the door means the customer had the goods. That
 * money must be refunded or, if recorded by mistake, undone first. Money paid before the order last went out
 * (an advance or a prepaid order) does not count, so a prepaid order can still fail and go out again. Locks
 * the order first, which is also the lock every payment takes, so the two cannot interleave.
 */
async function refuseFailureAfterDoorPayment(tx: TransactionClient, orderId: string) {
  await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${orderId} FOR UPDATE`;
  const wentOut = await tx.orderStatusHistory.findFirst({
    where: { orderId, status: 'OUT_FOR_DELIVERY' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { createdAt: true },
  });
  if (!wentOut) return;
  // Net of what was given back on this trip: once it is refunded, the delivery may fail.
  const sinceOut = { orderId, happenedAt: { gte: wentOut.createdAt } };
  const [received, refunded] = await Promise.all([
    tx.orderPayment.aggregate({ where: { ...sinceOut, kind: 'RECEIVED', reversedBy: null }, _sum: { amountPaise: true } }),
    tx.orderPayment.aggregate({ where: { ...sinceOut, kind: 'REFUNDED' }, _sum: { amountPaise: true } }),
  ]);
  const heldFromThisTrip = (received._sum.amountPaise ?? 0) - (refunded._sum.amountPaise ?? 0);
  if (heldFromThisTrip > 0) {
    throw conflict(
      'INVALID_ORDER_TRANSITION',
      'Money was taken on this delivery, so it cannot be marked failed. Refund it to the customer first or, if it was recorded by mistake, reverse it.',
      { to: 'DELIVERY_FAILED', heldPaise: heldFromThisTrip }
    );
  }
}

/**
 * The status change itself, inside a caller's transaction (a rider's "delivered and paid" is one unit).
 * `request` is the retry key and fingerprint of a rider action, kept on the history row it writes.
 */
export async function changeOrderStatusInTx(
  tx: TransactionClient,
  id: string,
  to: OrderStatus,
  note: string | null,
  admin: AdminContext,
  request?: StatusRequestKey
): Promise<void> {
  const now = new Date();
  // An address waiting for its phone check can only be cancelled until the check is recorded.
  if (to !== 'CANCELLED') await assertLocationChecked(tx, [id]);
  if (to === 'DELIVERY_FAILED') {
    await refuseFailureAfterDoorPayment(tx, id);
  }

  await claimStatusChange(tx, {
    orderId: id,
    allowedFrom: statusesThatCanMoveTo(to),
    to,
    extras:
      to === 'CANCELLED' ? { cancelledAt: now } : to === 'DELIVERED' ? { deliveredAt: now } : {},
    // Cancelling closes the order, so any money taken must be refunded first. A failed delivery is
    // checked above instead: money paid before the order went out (prepaid) does not stop it.
    requirePaymentPending: to === 'CANCELLED',
    reject: (current) => rejectStatusChange(to, current),
  });

  if (to === 'CANCELLED' || to === 'DELIVERED') {
    // Read after the claim: from here this transaction owns the order's status.
    const items = await tx.orderItem.findMany({
      where: { orderId: id },
      select: { productId: true, quantity: true, components: { select: { productId: true, unitsPerPack: true } } },
    });
    if (to === 'CANCELLED') {
      await releaseReservations(tx, id, items, admin.id);
    } else {
      await recordSale(tx, id, items, admin.id);
      // Return windows start at the first delivery. A reopened order whose goods stayed with the customer keeps
      // that start; one whose goods came back had it cleared, so this genuine redelivery starts it again.
      await tx.order.updateMany({ where: { id, returnWindowStartsAt: null }, data: { returnWindowStartsAt: now } });
    }
  }

  const history = await addStatusHistory(tx, id, to, note, admin.id, request);
  await emitOrderStatusEvent(tx, id, to, history.id);
}

/**
 * Correction for an order marked DELIVERED by mistake: it goes back to OUT_FOR_DELIVERY, so it
 * can be delivered properly or marked failed. Super admins only (see the route), with a reason
 * that is written to the order's history.
 *
 * Refused once cash is recorded as collected, or once any return/refund case exists: after
 * that the order has financial consequences that a status flip would not undo. The claim
 * locks the order first, which is also the lock return-case changes take, so the two cannot
 * interleave. The sale is reversed in the same transaction. The customer is not notified.
 */
export async function reopenDeliveredOrder(
  id: string,
  reason: string,
  admin: AdminContext,
  /**
   * Did the goods come back to the shop? Yes: the next delivery is a genuine redelivery and starts the return
   * windows again. No: only the status is corrected, and the windows keep counting from the first delivery.
   */
  goodsReturned = true
): Promise<AdminOrderDetail> {
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.order.updateMany({
      where: { id, orderStatus: 'DELIVERED', paymentStatus: 'PENDING' },
      data: { orderStatus: 'OUT_FOR_DELIVERY', deliveredAt: null, ...(goodsReturned ? { returnWindowStartsAt: null } : {}) },
    });

    if (count === 0) {
      const current = await tx.order.findUnique({
        where: { id },
        select: { orderStatus: true, paymentStatus: true },
      });
      if (!current) {
        throw notFound('ORDER_NOT_FOUND', 'This order does not exist.');
      }
      if (current.orderStatus !== 'DELIVERED') {
        throw conflict('INVALID_ORDER_TRANSITION', 'Only a delivered order can be corrected.', {
          from: current.orderStatus,
        });
      }
      throw unprocessable(
        'ORDER_CORRECTION_NOT_ALLOWED',
        'Cash has already been recorded as collected for this order, so the delivery cannot be reopened.'
      );
    }

    if ((await tx.returnCase.count({ where: { orderId: id } })) > 0) {
      throw unprocessable(
        'ORDER_CORRECTION_NOT_ALLOWED',
        'This order has a return or refund case, so the delivery cannot be reopened.'
      );
    }

    const items = await tx.orderItem.findMany({
      where: { orderId: id },
      select: { productId: true, quantity: true, components: { select: { productId: true, unitsPerPack: true } } },
    });
    const note = `Delivery correction by ${admin.name}${goodsReturned ? '' : ' (goods stayed with the customer)'}: ${reason}`.slice(0, 500);
    await reverseSale(tx, id, items, note, admin.id);
    const history = await addStatusHistory(tx, id, 'OUT_FOR_DELIVERY', `Correction: ${reason}`.slice(0, 500), admin.id);
    await emitDeliveryReopened(tx, id, history.id);
  });

  console.log(`[orders] ${admin.id} reopened a delivered order (${id})`);
  return getOrderDetail(id);
}

/**
 * Correction for cash marked as collected by mistake: the payment goes back to PENDING, so the
 * order can again be delivered, failed or cancelled. Super admins only (see the route), with a
 * reason kept in the payment history. Refused once any return/refund case exists, because its
 * amounts rest on that cash.
 */
export async function undoCashCollection(
  id: string,
  reason: string,
  admin: AdminContext
): Promise<AdminOrderDetail> {
  // Every payment still standing gets a reversing entry; payments themselves are never edited.
  await prisma.$transaction((tx) => reverseAllPaymentsInTx(tx, id, reason, admin));
  console.log(`[orders] ${admin.id} undid a cash collection (${id})`);
  return getOrderDetail(id);
}

/**
 * "Mark cash collected": records whatever is still due as one cash payment, once the goods are on the road or
 * delivered. It is separate from delivery on purpose: an order can be DELIVERED with payment still PENDING.
 * Advance and part payments by any method go through the payments routes instead.
 */
export async function recordPayment(
  id: string,
  paymentStatus: 'PENDING' | 'COLLECTED' | 'REFUNDED',
  note: string | null,
  admin: AdminContext,
  collectedByRiderId?: string
): Promise<AdminOrderDetail> {
  if (paymentStatus !== 'COLLECTED') {
    throw conflict(
      'INVALID_PAYMENT_TRANSITION',
      'Only marking a pending payment as COLLECTED is supported.',
      { to: paymentStatus }
    );
  }

  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${id} FOR UPDATE`;
    const current = await tx.order.findUnique({
      where: { id },
      select: { orderStatus: true, paymentStatus: true, grandTotalPaise: true, amountPaidPaise: true },
    });
    if (!current) {
      throw notFound('ORDER_NOT_FOUND', 'This order does not exist.');
    }
    if (current.paymentStatus !== 'PENDING') {
      throw conflict(
        'INVALID_PAYMENT_TRANSITION',
        `This order's payment is already ${current.paymentStatus}.`,
        { from: current.paymentStatus, to: paymentStatus }
      );
    }
    if (!CASH_COLLECTION_STATUSES.includes(current.orderStatus)) {
      throw unprocessable(
        'PAYMENT_NOT_ALLOWED',
        'Cash can only be collected once the order is out for delivery or delivered.',
        { orderStatus: current.orderStatus }
      );
    }
    await receivePaymentInTx(
      tx,
      id,
      {
        requestId: randomUUID(),
        amountPaise: current.grandTotalPaise - current.amountPaidPaise,
        method: 'CASH',
        ...(note ? { note } : {}),
        ...(collectedByRiderId ? { collectedByRiderId } : {}),
      },
      admin
    );
  });

  return getOrderDetail(id);
}
