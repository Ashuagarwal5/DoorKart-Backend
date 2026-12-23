import { createHash } from 'node:crypto';

import type { OrderStatus } from '../../../generated/prisma/client.js';
import { conflict, notFound, unprocessable } from '../../../lib/errors.js';
import { prisma, type TransactionClient } from '../../../lib/prisma.js';
import { assertLocationChecked } from '../../delivery/location-check.js';
import type { AdminContext } from '../auth/session.js';
import { deliveryAttemptKeys, pickupAttemptKeys } from './rider-attempts.js';
import { cashInHand } from './rider-cash.service.js';
import { openReportCounts } from './rider-settlements.service.js';

/**
 * Riders are staff accounts with the RIDER role. Deliveries (orders) and pickups (return cases) are assigned to
 * them; every change writes a permanent RiderAssignment row. A rider never loses a task without a reason.
 *
 * Cash is not moved by reassignment: money a rider already took stays theirs until it is handed over (Step 3).
 */

/** Orders a rider can still be given: not yet delivered, failed or cancelled. */
export const ASSIGNABLE_ORDER_STATUSES: OrderStatus[] = ['PLACED', 'CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY'];
/** Pickup stages in which the goods are still with the customer. */
const OPEN_PICKUP_STAGES = ['WAITING', 'PICKUP_SCHEDULED'] as const;

const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** An active rider, or a clear refusal. */
export async function activeRider(client: TransactionClient | typeof prisma, riderId: string) {
  const rider = await client.adminUser.findUnique({ where: { id: riderId }, select: { id: true, name: true, role: true, isActive: true } });
  if (!rider || rider.role !== 'RIDER') throw unprocessable('RIDER_NOT_AVAILABLE', 'Choose a rider account.');
  if (!rider.isActive) throw unprocessable('RIDER_NOT_AVAILABLE', `${rider.name} is deactivated and cannot be given work.`);
  return rider;
}

/** Active riders with how much open work each has, for pickers and the riders list. */
export async function listRiders() {
  const riders = await prisma.adminUser.findMany({
    where: { role: 'RIDER' },
    select: { id: true, name: true, email: true, isActive: true },
    orderBy: [{ isActive: 'desc' }, { name: 'asc' }, { id: 'asc' }],
  });
  const [deliveries, pickups, cash, reports] = await Promise.all([
    prisma.order.groupBy({ by: ['riderId'], where: { riderId: { not: null }, orderStatus: { in: ASSIGNABLE_ORDER_STATUSES } }, _count: { _all: true } }),
    prisma.returnCase.groupBy({ by: ['pickupRiderId'], where: { pickupRiderId: { not: null }, status: 'APPROVED', goodsStage: { in: [...OPEN_PICKUP_STAGES] } }, _count: { _all: true } }),
    prisma.riderCashEntry.groupBy({ by: ['riderId'], _sum: { amountPaise: true } }),
    openReportCounts(),
  ]);
  return riders.map((rider) => ({
    ...rider,
    openDeliveries: deliveries.find((row) => row.riderId === rider.id)?._count._all ?? 0,
    openPickups: pickups.find((row) => row.pickupRiderId === rider.id)?._count._all ?? 0,
    cashInHandPaise: cash.find((row) => row.riderId === rider.id)?._sum.amountPaise ?? 0,
    // Money updates from their phone that wait for the shop.
    openReports: reports.get(rider.id) ?? 0,
  }));
}

/** Open deliveries and pickups held by a rider; deactivating or changing the role waits until they are moved. */
export async function openWorkOf(client: TransactionClient | typeof prisma, riderId: string) {
  const [deliveries, pickups] = await Promise.all([
    client.order.count({ where: { riderId, orderStatus: { in: ASSIGNABLE_ORDER_STATUSES } } }),
    client.returnCase.count({ where: { pickupRiderId: riderId, status: 'APPROVED', goodsStage: { in: [...OPEN_PICKUP_STAGES] } } }),
  ]);
  return { deliveries, pickups };
}

type AssignInput = { requestId: string; riderId: string | null; reason?: string | undefined };

/**
 * Gives orders to a rider, moves them to another, or takes them back (riderId null), all or nothing.
 * Orders already with that rider are left as they are. Retrying with the same requestId changes nothing.
 */
export async function assignOrders(orderIds: string[], input: AssignInput, admin: AdminContext) {
  const ids = [...new Set(orderIds)].sort();
  const hash = fingerprint({ ids, riderId: input.riderId, reason: input.reason ?? null });
  return prisma.$transaction(async (tx) => {
    const prior = await tx.riderAssignment.findFirst({ where: { requestId: { startsWith: `${input.requestId}:` } }, select: { requestFingerprint: true } });
    if (prior) {
      if (prior.requestFingerprint !== hash) throw conflict('IDEMPOTENCY_CONFLICT', 'This retry key was already used for a different assignment.');
      return { changed: 0 };
    }
    const rider = input.riderId ? await activeRider(tx, input.riderId) : null;
    // Lock in a fixed order so two bulk assignments cannot deadlock.
    for (const id of ids) await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${id} FOR UPDATE`;
    const orders = await tx.order.findMany({ where: { id: { in: ids } }, select: { id: true, orderNumber: true, orderStatus: true, riderId: true } });
    if (orders.length !== ids.length) throw notFound('ORDER_NOT_FOUND', 'One of these orders does not exist.');
    // An order waiting for its address check cannot be given to a rider (taking a rider off is always allowed).
    if (rider) await assertLocationChecked(tx, ids);
    let changed = 0;
    for (const order of orders.sort((a, b) => a.id.localeCompare(b.id))) {
      if (order.riderId === (rider?.id ?? null)) continue;
      if (!ASSIGNABLE_ORDER_STATUSES.includes(order.orderStatus)) {
        throw unprocessable('ASSIGNMENT_NOT_ALLOWED', `Order ${order.orderNumber} is ${order.orderStatus.toLowerCase().replace(/_/g, ' ')}, so its rider can no longer change.`);
      }
      if (order.riderId && (input.reason ?? '').trim().length < 5) {
        throw unprocessable('REASON_REQUIRED', `Order ${order.orderNumber} already has a rider. Give a reason for moving it.`);
      }
      await tx.riderAssignment.create({
        data: {
          orderId: order.id, fromRiderId: order.riderId, toRiderId: rider?.id ?? null,
          reason: input.reason?.trim() || null, assignedByAdminId: admin.id, assignedByName: admin.name,
          requestId: `${input.requestId}:${order.id}`, requestFingerprint: hash,
        },
      });
      await tx.order.update({ where: { id: order.id }, data: { riderId: rider?.id ?? null, riderAssignedAt: rider ? new Date() : null } });
      changed += 1;
    }
    return { changed };
  });
}

/**
 * Gives a pickup to a rider (or takes it back) while the goods are still with the customer. Used on its own and
 * by "plan the pickup", which passes its own transaction.
 */
export async function assignPickupInTx(tx: TransactionClient, caseId: string, input: AssignInput, admin: AdminContext) {
  const hash = fingerprint({ caseId, riderId: input.riderId, reason: input.reason ?? null });
  const requestId = `${input.requestId}:${caseId}`;
  const prior = await tx.riderAssignment.findUnique({ where: { requestId }, select: { requestFingerprint: true } });
  if (prior) {
    if (prior.requestFingerprint !== hash) throw conflict('IDEMPOTENCY_CONFLICT', 'This retry key was already used for a different assignment.');
    return { changed: 0 };
  }
  const row = await tx.returnCase.findUnique({ where: { id: caseId }, select: { id: true, status: true, kind: true, goodsStage: true, pickupRiderId: true } });
  if (!row) throw notFound('RETURN_NOT_FOUND', 'This return/refund case does not exist.');
  const rider = input.riderId ? await activeRider(tx, input.riderId) : null;
  if (row.pickupRiderId === (rider?.id ?? null)) return { changed: 0 };
  if (row.status !== 'APPROVED' || row.kind === 'REFUND_ONLY' || !(OPEN_PICKUP_STAGES as readonly string[]).includes(row.goodsStage)) {
    throw unprocessable('ASSIGNMENT_NOT_ALLOWED', 'Only an approved pickup whose goods are still with the customer can be given to a rider.');
  }
  if (row.pickupRiderId && (input.reason ?? '').trim().length < 5) {
    throw unprocessable('REASON_REQUIRED', 'This pickup already has a rider. Give a reason for moving it.');
  }
  await tx.riderAssignment.create({
    data: {
      returnCaseId: caseId, fromRiderId: row.pickupRiderId, toRiderId: rider?.id ?? null,
      reason: input.reason?.trim() || null, assignedByAdminId: admin.id, assignedByName: admin.name,
      requestId, requestFingerprint: hash,
    },
  });
  await tx.returnCase.update({ where: { id: caseId }, data: { pickupRiderId: rider?.id ?? null, ...(rider ? { pickupAssigneeName: rider.name } : {}) } });
  return { changed: 1 };
}

export async function assignPickup(caseId: string, input: AssignInput, admin: AdminContext) {
  return prisma.$transaction(async (tx) => {
    const ref = await tx.returnCase.findUnique({ where: { id: caseId }, select: { orderId: true } });
    if (!ref) throw notFound('RETURN_NOT_FOUND', 'This return/refund case does not exist.');
    // The same lock every return-case change takes.
    await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${ref.orderId} FOR UPDATE`;
    return assignPickupInTx(tx, caseId, input, admin);
  });
}

/** Who held a delivery or pickup, oldest first. */
export async function assignmentHistory(where: { orderId: string } | { returnCaseId: string }) {
  const rows = await prisma.riderAssignment.findMany({
    where,
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true, reason: true, assignedByName: true, createdAt: true,
      fromRider: { select: { id: true, name: true } }, toRider: { select: { id: true, name: true } },
    },
  });
  return rows;
}

/** Customers the shop flagged as a cash risk (RISKY_COD) or blocked: either way, the rider collects before handing over. */
const CASH_RISK_FLAGS = new Set(['RISKY_COD', 'BLOCKED']);

/**
 * A rider's open work: only their own deliveries and pickups, with only what is needed to do them (who, where,
 * what, how much to collect). Nothing about other customers, riders or the shop's figures.
 *
 * Each task carries its attempt key (rider-attempts.ts), which the rider app sends back with an action. A delivery
 * carries `cashRisk`: yes or no only, never which flag the shop set or its note; the app shows the warning only
 * when money is due.
 *
 * `pinPincodeMismatch` (on a delivery, and in a pickup's `order`) is also yes or no only: the pincode the customer's
 * phone read from the map pin differs from the typed one, so the rider calls before going. The pin's own pincode
 * is never sent.
 */
export async function riderToday(riderId: string) {
  const [orders, pickups] = await Promise.all([
    prisma.order.findMany({
      where: { riderId, orderStatus: { in: ASSIGNABLE_ORDER_STATUSES } },
      orderBy: [{ riderAssignedAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true, orderNumber: true, orderStatus: true, customerName: true, customerPhone: true,
        addressLine1: true, addressLine2: true, landmark: true, area: true, city: true, pincode: true,
        // The delivery note and the customer's map pin (customer-given), for the rider's Navigate button.
        deliveryInstructions: true, latitude: true, longitude: true, pinPincodeMismatch: true,
        grandTotalPaise: true, amountPaidPaise: true, paymentStatus: true, riderAssignedAt: true,
        customer: { select: { flag: true } },
        items: { select: { productName: true, packLabel: true, quantity: true }, orderBy: { productName: 'asc' } },
      },
    }),
    prisma.returnCase.findMany({
      where: { pickupRiderId: riderId, status: 'APPROVED', goodsStage: { in: [...OPEN_PICKUP_STAGES] } },
      orderBy: [{ pickupScheduledFor: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true, orderId: true, kind: true, goodsStage: true, pickupScheduledFor: true, pickupSlot: true, refundTiming: true,
        approvedAmountPaise: true, refundPaidAt: true,
        items: { select: { quantity: true, orderItem: { select: { productName: true, packLabel: true } } } },
        order: { select: { orderNumber: true, customerName: true, customerPhone: true, addressLine1: true, addressLine2: true, landmark: true, area: true, city: true, pincode: true, deliveryInstructions: true, latitude: true, longitude: true, pinPincodeMismatch: true } },
      },
    }),
  ]);
  const deliveryKeys = await deliveryAttemptKeys(prisma, orders.map((order) => ({ id: order.id, riderId })));
  const pickupKeys = await pickupAttemptKeys(prisma, pickups.map((row) => ({ id: row.id, orderId: row.orderId, pickupRiderId: riderId })));
  return {
    // The cash the rider holds right now, from every day so far.
    cashInHandPaise: await cashInHand(prisma, riderId),
    deliveries: orders.map(({ grandTotalPaise, amountPaidPaise, customer, latitude, longitude, ...order }) => ({
      ...order, totalPaise: grandTotalPaise, amountDuePaise: grandTotalPaise - amountPaidPaise,
      latitude: latitude === null ? null : Number(latitude), longitude: longitude === null ? null : Number(longitude),
      cashRisk: CASH_RISK_FLAGS.has(customer.flag),
      attemptKey: deliveryKeys.get(order.id)!,
    })),
    pickups: pickups.map(({ approvedAmountPaise, refundPaidAt, refundTiming, items, orderId: _orderId, order, ...row }) => ({
      ...row,
      order: { ...order, latitude: order.latitude === null ? null : Number(order.latitude), longitude: order.longitude === null ? null : Number(order.longitude) },
      reference: `RT-${row.id.slice(-6).toUpperCase()}`,
      items: items.map((item) => ({ productName: item.orderItem.productName, packLabel: item.orderItem.packLabel, quantity: item.quantity })),
      // Cash to hand back at the door, when the refund is paid there and is still owed.
      refundAtDoorPaise: refundTiming === 'AT_PICKUP' && !refundPaidAt ? (approvedAmountPaise ?? 0) : 0,
      attemptKey: pickupKeys.get(row.id)!,
    })),
  };
}
