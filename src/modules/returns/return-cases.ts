import { createHash } from 'node:crypto';
import type { Prisma, ReturnCaseKind, ReturnCustomerReason } from '../../generated/prisma/client.js';
import { conflict, notFound, unprocessable } from '../../lib/errors.js';
import type { TransactionClient } from '../../lib/prisma.js';
import { isUniqueViolation } from '../../lib/prisma-errors.js';
import { emitReturnEvents } from '../notifications/emitters.js';
import { EVENT_KEYS } from '../notifications/events.js';

/**
 * The parts of a return/refund case that staff-opened cases and customer requests share: the order lock, the
 * money and quantity checks, opening a case and writing its history. Both doors go through these, so the rules
 * (one open case per order, quantities left after earlier cases, refund limits) are enforced in one place.
 */

// The delivery address snapshot is included so a pickup can be planned from the case alone.
export const orderSelect = { id: true, orderNumber: true, customerId: true, accountId: true, customerName: true, customerPhone: true, grandTotalPaise: true, subtotalPaise: true, deliveryChargePaise: true, discountPaise: true, orderStatus: true, paymentStatus: true, paymentMethod: true, deliveredAt: true, returnWindowStartsAt: true, paymentCollectedAt: true, amountPaidPaise: true, addressLine1: true, addressLine2: true, area: true, landmark: true, city: true, pincode: true } satisfies Prisma.OrderSelect;
export const caseInclude = { order: { select: orderSelect }, pickupRider: { select: { id: true, name: true } }, items: { include: { components: true, orderItem: { select: { productId: true, productName: true, sku: true, packLabel: true, quantity: true, unitPricePaise: true, productImage: true, isReturnable: true } } }, orderBy: { id: 'asc' } }, events: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } } satisfies Prisma.ReturnCaseInclude;
export type CaseRow = Prisma.ReturnCaseGetPayload<{ include: typeof caseInclude }>;
export type OrderRow = Prisma.OrderGetPayload<{ select: typeof orderSelect }>;

export const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const fail = (message: string) => conflict('RETURN_CONFLICT', message);
/** Statuses that no longer hold any units or money: the case was turned down or taken back. */
export const CLOSED_WITHOUT_RETURN = ['REJECTED', 'WITHDRAWN'] as const;
/** Statuses that block another case on the same order (the partial unique index ReturnCase_one_open_per_order). */
export const OPEN_STATUSES = ['REQUESTED', 'APPROVED'] as const;
/** Goods stages in which the product is still with the customer. */
export const GOODS_WITH_CUSTOMER = ['WAITING', 'PICKUP_SCHEDULED'] as const;

/** Who did a step: a staff member, or the customer in the app. */
export type ReturnActor = { kind: 'STAFF'; id: string; name: string } | { kind: 'CUSTOMER'; name: string };
export const staffActor = (admin: { id: string; name: string }): ReturnActor => ({ kind: 'STAFF', id: admin.id, name: admin.name });

/** All case changes of one order serialize on its row, then touch case, items and products in that order. */
export async function lockOrderRow(tx: TransactionClient, id: string) {
  await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${id} FOR UPDATE`;
  const order = await tx.order.findUnique({ where: { id }, select: orderSelect });
  if (!order) throw notFound('ORDER_NOT_FOUND', 'This order does not exist.');
  return order;
}

/** The order lock, for steps that need a delivered COD order (every step except a customer's withdrawal). */
export async function lockOrder(tx: TransactionClient, id: string) {
  const order = await lockOrderRow(tx, id);
  if (order.orderStatus !== 'DELIVERED' || !order.deliveredAt || order.paymentMethod !== 'COD') throw unprocessable('RETURN_NOT_ALLOWED', 'Only delivered COD orders are eligible.');
  return order;
}

/**
 * Cash position of one order. A refund counts as paid from `refundPaidAt` (at the door or at the shop),
 * not from case completion, so a doorstep refund is never shown as still owed.
 */
export async function moneySummary(tx: TransactionClient, order: OrderRow) {
  const paid = await tx.returnCase.aggregate({ where: { orderId: order.id, refundPaidAt: { not: null } }, _sum: { approvedAmountPaise: true } });
  const owed = await tx.returnCase.aggregate({ where: { orderId: order.id, status: 'APPROVED', refundPaidAt: null }, _sum: { approvedAmountPaise: true } });
  const completedRefundPaise = paid._sum.approvedAmountPaise ?? 0;
  const approvedAwaitingPaise = owed._sum.approvedAmountPaise ?? 0;
  // What the customer actually paid, by any method (cash at the door, an advance by UPI, ...).
  const collectedPaise = order.amountPaidPaise;
  return { collectedPaise, completedRefundPaise, approvedAwaitingPaise, remainingRefundablePaise: Math.max(0, collectedPaise - completedRefundPaise - approvedAwaitingPaise), netCashRetainedPaise: collectedPaise - completedRefundPaise };
}

/** One history entry. Its (case, request id) pair is unique, which makes every step replay-safe. */
export async function recordReturnEvent(tx: TransactionClient, entry: {
  caseId: string; requestId: string; hash: string; action: string; note: string; actor: ReturnActor;
  details: Prisma.InputJsonObject; performedByName?: string | null; performedAt?: Date | null;
}) {
  const event = await tx.returnCaseEvent.create({ data: {
    caseId: entry.caseId, requestId: entry.requestId, requestFingerprint: entry.hash, action: entry.action, note: entry.note,
    actor: entry.actor.kind, adminId: entry.actor.kind === 'STAFF' ? entry.actor.id : null, adminName: entry.actor.name,
    performedByName: entry.performedByName ?? null, performedAt: entry.performedAt ?? null, details: entry.details,
  } });
  return event.id;
}

export function translateConflict(error: unknown): never {
  // Shown to riders at the customer's door as well as to staff, so it says exactly what is wrong.
  if (isUniqueViolation(error, 'payoutReference')) throw fail('This receipt number is already used for another refund.');
  if (error && typeof error === 'object' && 'code' in error && error.code === 'P2002') throw fail('This request or open case already exists. Refresh before retrying.');
  throw error;
}

/**
 * Units of each order line already in a return, keyed by order line. A case whose goods were inspected counts
 * what actually came back, so units the customer kept can still be returned in a later case. Rejected and
 * withdrawn cases hold nothing.
 */
export async function unitsAlreadyReturned(tx: TransactionClient, orderId: string) {
  const rows = await tx.returnCaseItem.findMany({
    where: { case: { orderId, status: { notIn: [...CLOSED_WITHOUT_RETURN] } } },
    select: { orderItemId: true, quantity: true, receivedQuantity: true, case: { select: { receivedAt: true } } },
  });
  const units = new Map<string, number>();
  for (const row of rows) units.set(row.orderItemId, (units.get(row.orderItemId) ?? 0) + (row.case.receivedAt ? row.receivedQuantity : row.quantity));
  return units;
}

export async function hasOpenCase(tx: TransactionClient, orderId: string) {
  return Boolean(await tx.returnCase.findFirst({ where: { orderId, status: { in: [...OPEN_STATUSES] } }, select: { id: true } }));
}

/** The order's lines with what is still returnable on each (after earlier cases). */
export async function purchasedLines(tx: TransactionClient, orderId: string) {
  const lines = await tx.orderItem.findMany({ where: { orderId }, include: { components: true }, orderBy: [{ productName: 'asc' }, { id: 'asc' }] });
  const returned = await unitsAlreadyReturned(tx, orderId);
  return lines.map((line) => ({ ...line, alreadyReturned: returned.get(line.id) ?? 0 }));
}
export type PurchasedLine = Awaited<ReturnType<typeof purchasedLines>>[number];

/** Every item must be a line of this order, once, within the units left after earlier cases. */
export function checkReturnItems(lines: readonly PurchasedLine[], items: readonly { orderItemId: string; quantity: number }[]) {
  for (const item of items) {
    const line = lines.find((p) => p.id === item.orderItemId);
    if (!line) throw unprocessable('RETURN_NOT_ALLOWED', 'Return items must belong to this order.');
    if (item.quantity + line.alreadyReturned > line.quantity) throw unprocessable('RETURN_NOT_ALLOWED', 'Return quantities exceed the purchased quantity remaining after previous returns.');
  }
}

/**
 * Opens a case (status REQUESTED) with its items, records the REQUEST step and queues the "return opened"
 * notification. Callers hold the order lock and have already checked the items and amount.
 */
export async function insertReturnCase(tx: TransactionClient, order: OrderRow, lines: readonly PurchasedLine[], input: {
  clientRequestId: string; hash: string; kind: ReturnCaseKind; reason: string; requestedAmountPaise: number;
  items: readonly { orderItemId: string; quantity: number }[]; actor: ReturnActor; deliveryRefundPaise?: number;
  customer?: { accountId: string; reason: ReturnCustomerReason; details: string | null };
}) {
  const row = await tx.returnCase.create({ data: {
    orderId: order.id, clientRequestId: input.clientRequestId, requestFingerprint: input.hash, kind: input.kind,
    goodsStage: input.kind === 'REFUND_ONLY' ? 'NOT_NEEDED' : 'WAITING', reason: input.reason, requestedAmountPaise: input.requestedAmountPaise,
    deliveryRefundPaise: input.deliveryRefundPaise ?? 0,
    ...(input.customer ? { requestedBy: 'CUSTOMER', requestedByAccountId: input.customer.accountId, customerReason: input.customer.reason, customerDetails: input.customer.details } : {}),
    items: { create: input.items.map((item) => {
      const line = lines.find((p) => p.id === item.orderItemId)!;
      const components = line.components.length ? line.components : [{ productId: line.productId, productName: line.productName, unitsPerPack: 1 }];
      return { orderItemId: item.orderItemId, quantity: item.quantity, components: { create: components.map((c) => ({ productId: c.productId, productName: c.productName, quantity: c.unitsPerPack * item.quantity })) } };
    }) },
  } });
  const details: Prisma.InputJsonObject = input.customer
    ? { requestedAmountPaise: input.requestedAmountPaise, kind: input.kind, customerReason: input.customer.reason, deliveryRefundPaise: input.deliveryRefundPaise ?? 0 }
    : { requestedAmountPaise: input.requestedAmountPaise, kind: input.kind };
  const auditId = await recordReturnEvent(tx, { caseId: row.id, requestId: input.clientRequestId, hash: input.hash, action: 'REQUEST', note: input.reason, actor: input.actor, details });
  await emitReturnEvents(tx, order.id, auditId, [EVENT_KEYS.RETURN_REQUESTED], {
    caseId: row.id, status: 'REQUESTED', amountPaise: input.requestedAmountPaise, reference: null, kind: input.kind,
  });
  return row.id;
}
