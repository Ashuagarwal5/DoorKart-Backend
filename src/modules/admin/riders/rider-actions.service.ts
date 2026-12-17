import { conflict, notFound, unprocessable } from '../../../lib/errors.js';
import { prisma, type TransactionClient } from '../../../lib/prisma.js';
import type { AdminContext } from '../auth/session.js';
import { changeOrderStatusInTx } from '../orders/admin-orders.service.js';
import { receivePaymentInTx } from '../payments/payments.service.js';
import { returnActionBody, type ReturnActionInput } from '../returns/returns.schemas.js';
import { actOnReturn } from '../returns/returns.service.js';
import { cashInHand } from './rider-cash.service.js';

/**
 * What a signed-in rider can do, only on their own work. An order or pickup that is not theirs answers
 * "not on your list", whether it exists or not. Each action locks the order first and re-checks ownership
 * under that lock, so a task moved to another rider meanwhile is refused.
 *
 * Retrying is safe. Cash is recorded under the request's key, so it can never count twice; a status
 * change that already happened by this rider answers with the current state instead of failing.
 */

const rupees = (paise: number) => `₹${(paise / 100).toFixed(2)}`;

async function lockMyOrder(tx: TransactionClient, orderId: string, rider: AdminContext) {
  await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${orderId} FOR UPDATE`;
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: { id: true, riderId: true, orderStatus: true, grandTotalPaise: true, amountPaidPaise: true },
  });
  if (!order || order.riderId !== rider.id) throw notFound('ORDER_NOT_FOUND', 'This order is not on your list.');
  return order;
}

/** Who made the latest change to `status` on this order, and with what note. */
async function lastChange(tx: TransactionClient, orderId: string, status: 'DELIVERED' | 'DELIVERY_FAILED' | 'OUT_FOR_DELIVERY') {
  return tx.orderStatusHistory.findFirst({
    where: { orderId, status },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { adminUserId: true, note: true },
  });
}

/** The order as the rider sees it after an action, with the cash they now hold. */
async function result(orderId: string, rider: AdminContext) {
  const order = await prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { id: true, orderNumber: true, orderStatus: true, paymentStatus: true, grandTotalPaise: true, amountPaidPaise: true },
  });
  return {
    order: { ...order, amountDuePaise: order.grandTotalPaise - order.amountPaidPaise },
    cashInHandPaise: await cashInHand(prisma, rider.id),
  };
}

/** "I'm leaving with it": a packed order goes out for delivery. */
export async function startDelivery(orderId: string, rider: AdminContext) {
  await prisma.$transaction(async (tx) => {
    const order = await lockMyOrder(tx, orderId, rider);
    if (order.orderStatus === 'OUT_FOR_DELIVERY') return; // already on its way
    if (order.orderStatus !== 'PACKED') {
      throw conflict('INVALID_ORDER_TRANSITION', 'Only a packed order can be taken out for delivery.', { from: order.orderStatus });
    }
    await changeOrderStatusInTx(tx, order.id, 'OUT_FOR_DELIVERY', null, rider);
  });
  return result(orderId, rider);
}

/**
 * Delivered, with the cash taken at the door (0 when nothing was taken, for example a prepaid order).
 * Delivery and cash are saved together or not at all. Less than the amount due is allowed; the rest stays due.
 */
export async function markDelivered(orderId: string, input: { requestId: string; cashCollectedPaise: number }, rider: AdminContext) {
  const paymentKey = `rider-delivered:${input.requestId}`;
  await prisma.$transaction(async (tx) => {
    const order = await lockMyOrder(tx, orderId, rider);
    if (order.orderStatus === 'DELIVERED') {
      // A retry of this rider's own delivery answers with the result; anything else was a different action.
      const delivered = await lastChange(tx, order.id, 'DELIVERED');
      const sameCash = input.cashCollectedPaise === 0
        || (await tx.orderPayment.findUnique({ where: { requestId: paymentKey }, select: { orderId: true, amountPaise: true } }))?.amountPaise === input.cashCollectedPaise;
      if (delivered?.adminUserId === rider.id && sameCash) return;
      throw conflict('INVALID_ORDER_TRANSITION', 'This order is already delivered. Ask the shop to record any further cash.');
    }
    if (order.orderStatus !== 'OUT_FOR_DELIVERY') {
      throw conflict('INVALID_ORDER_TRANSITION', 'Start the delivery first: this order is not out for delivery.', { from: order.orderStatus });
    }
    const due = order.grandTotalPaise - order.amountPaidPaise;
    if (input.cashCollectedPaise > due) {
      throw unprocessable('PAYMENT_NOT_ALLOWED', `Only ${rupees(due)} is due on this order.`, { duePaise: due });
    }
    await changeOrderStatusInTx(tx, order.id, 'DELIVERED', null, rider);
    if (input.cashCollectedPaise > 0) {
      await receivePaymentInTx(tx, order.id, {
        requestId: paymentKey, method: 'CASH', amountPaise: input.cashCollectedPaise, collectedByRiderId: rider.id, note: 'Collected at the door',
      }, rider);
    }
  });
  return result(orderId, rider);
}

/** The delivery did not happen, with the reason. The goods come back and the order can go out again. */
export async function markDeliveryFailed(orderId: string, input: { reason: string }, rider: AdminContext) {
  await prisma.$transaction(async (tx) => {
    const order = await lockMyOrder(tx, orderId, rider);
    if (order.orderStatus === 'DELIVERY_FAILED') {
      const failed = await lastChange(tx, order.id, 'DELIVERY_FAILED');
      if (failed?.adminUserId === rider.id && failed.note === input.reason) return; // a retry
      throw conflict('INVALID_ORDER_TRANSITION', 'This delivery is already marked as failed.');
    }
    if (order.orderStatus !== 'OUT_FOR_DELIVERY') {
      throw conflict('INVALID_ORDER_TRANSITION', 'Only a delivery that is on its way can be marked as failed.', { from: order.orderStatus });
    }
    await changeOrderStatusInTx(tx, order.id, 'DELIVERY_FAILED', input.reason, rider);
  });
  return result(orderId, rider);
}

/** A return step on the rider's own pickup, recorded as done by the rider, now. Validated like the shop's. */
async function pickupStep(caseId: string, step: Record<string, unknown>, rider: AdminContext) {
  // The rider's own account name is added after the check: it is not typed, and staff names have their own limits.
  const input = { ...returnActionBody.parse(step), performedByName: rider.name } as ReturnActionInput;
  const row = await actOnReturn(caseId, input, rider, { onlyForRiderId: rider.id });
  return {
    pickup: { id: row.id, reference: `RT-${row.id.slice(-6).toUpperCase()}`, goodsStage: row.goodsStage, refundPaid: Boolean(row.refundPaidAt) },
    cashInHandPaise: await cashInHand(prisma, rider.id),
  };
}

/** Goods collected. When the refund is paid at the door, the receipt number of the cash handed back is required. */
export function markPickedUp(caseId: string, input: { requestId: string; receiptNumber?: string | undefined; note?: string | undefined }, rider: AdminContext) {
  return pickupStep(caseId, {
    action: 'PICK_UP', requestId: input.requestId, note: input.note ?? `Picked up by ${rider.name}`,
    ...(input.receiptNumber ? { payoutReference: input.receiptNumber } : {}),
  }, rider);
}

/** The pickup did not happen, with the reason. The shop schedules it again. */
export function markPickupMissed(caseId: string, input: { requestId: string; reason: string }, rider: AdminContext) {
  return pickupStep(caseId, { action: 'PICKUP_FAILED', requestId: input.requestId, note: input.reason }, rider);
}
