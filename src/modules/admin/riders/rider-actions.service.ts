import { createHash } from 'node:crypto';

import { conflict, notFound, unprocessable } from '../../../lib/errors.js';
import { prisma, type TransactionClient } from '../../../lib/prisma.js';
import type { StatusRequestKey } from '../../orders/order-lifecycle.js';
import type { AdminContext } from '../auth/session.js';
import { changeOrderStatusInTx } from '../orders/admin-orders.service.js';
import { receivePaymentInTx } from '../payments/payments.service.js';
import { returnActionBody, type ReturnActionInput } from '../returns/returns.schemas.js';
import { actOnReturn } from '../returns/returns.service.js';
import { deliveryAttemptKey, pickupAttemptKey } from './rider-attempts.js';
import { cashInHand } from './rider-cash.service.js';
import { refuseReported, statusRequestId } from './rider-request-keys.js';

/**
 * What a signed-in rider can do, only on their own work. An order or pickup that is not theirs answers
 * "not on your list", whether it exists or not. Each action locks the order first and re-checks ownership
 * under that lock, so a task moved to another rider meanwhile is refused.
 *
 * Every action is checked in this order, under the order lock:
 *   1. its request key: a repeat of a request that was already done answers REPLAYED with when it was done (and
 *      the task's current state), even if the task has moved on since; the same key with other content is
 *      refused (IDEMPOTENCY_CONFLICT). Order actions keep the key on the status-history row they write;
 *      pickups on their return-case event.
 *   2. a key the rider sent to the shop is never applied (OPERATION_REPORTED, rider-request-keys.ts);
 *   3. its attempt key (rider-attempts.ts): when the task changed since the rider saw it, the action is refused
 *      with TASK_CHANGED and nothing happens, so a late request never lands on a newer attempt;
 *   4. the business rules, unchanged.
 * The rider app must send both keys; My day may leave them out (older pages), and then gets today's behaviour.
 */

export type ActionOutcome = { result: 'APPLIED' | 'REPLAYED'; appliedAt: Date };
type RiderOrderAction = 'START' | 'DELIVERED' | 'FAILED';
type Keys = { requestId?: string | undefined; attemptKey?: string | undefined };

const rupees = (paise: number) => `₹${(paise / 100).toFixed(2)}`;
const notOnYourList = () => notFound('ORDER_NOT_FOUND', 'This order is not on your list.');

/** What a rider order action asked for. The attempt key is a precondition, not content, so it is left out. */
function fingerprint(action: RiderOrderAction, orderId: string, riderId: string, body: Record<string, string | number>) {
  return createHash('sha256').update(JSON.stringify({ action, orderId, riderId, body })).digest('hex');
}

function requestKey(requestId: string | undefined, action: RiderOrderAction, orderId: string, riderId: string, body: Record<string, string | number>) {
  return requestId ? { requestId, fingerprint: fingerprint(action, orderId, riderId, body) } : undefined;
}

const storedKey = (request: { requestId: string; fingerprint: string } | undefined): StatusRequestKey | undefined =>
  request ? { requestId: statusRequestId(request.requestId), requestFingerprint: request.fingerprint } : undefined;

/**
 * Locks the order, then answers a repeat of an earlier request from that request's own history row. The fingerprint
 * names the rider and the order, so a matching row was this rider's own action on this order: it is a replay even
 * if the order has since moved to someone else. Anything else must still be the rider's order.
 */
async function openOrderAction(tx: TransactionClient, orderId: string, rider: AdminContext, request?: { requestId: string; fingerprint: string }) {
  await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${orderId} FOR UPDATE`;
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: { id: true, riderId: true, orderStatus: true, grandTotalPaise: true, amountPaidPaise: true },
  });
  if (!order) throw notOnYourList();
  if (request) {
    const prior = await tx.orderStatusHistory.findUnique({
      where: { requestId: statusRequestId(request.requestId) },
      select: { requestFingerprint: true, createdAt: true },
    });
    if (prior) {
      if (prior.requestFingerprint === request.fingerprint) return { order, replayedAt: prior.createdAt };
      if (order.riderId !== rider.id) throw notOnYourList();
      throw conflict('IDEMPOTENCY_CONFLICT', 'This retry key was already used for a different action.');
    }
    await refuseReported(tx, rider.id, request.requestId);
  }
  if (order.riderId !== rider.id) throw notOnYourList();
  return { order, replayedAt: null };
}

/** Refuses an action made against an earlier state of the delivery. Nothing to check when no key was sent. */
async function checkDeliveryAttempt(tx: TransactionClient, order: { id: string; riderId: string | null; orderStatus: string }, attemptKey: string | undefined) {
  if (attemptKey === undefined) return;
  const current = await deliveryAttemptKey(tx, order);
  if (current !== attemptKey) {
    throw conflict('TASK_CHANGED', 'This delivery has changed since you last loaded it. Refresh to see where it stands.', {
      attemptKey: current, orderStatus: order.orderStatus,
    });
  }
}

/** When a keyed action was applied: the time on its own history row, so a later replay reports exactly the same. */
async function appliedAtOf(tx: TransactionClient, request: { requestId: string } | undefined) {
  if (!request) return new Date();
  const row = await tx.orderStatusHistory.findUnique({ where: { requestId: statusRequestId(request.requestId) }, select: { createdAt: true } });
  return row?.createdAt ?? new Date();
}

/** Who made the latest change to `status` on this order, with what note and when. */
async function lastChange(tx: TransactionClient, orderId: string, status: 'DELIVERED' | 'DELIVERY_FAILED') {
  return tx.orderStatusHistory.findFirst({
    where: { orderId, status },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { adminUserId: true, note: true, createdAt: true },
  });
}

/**
 * The answer to an order action: whether it was done now or earlier, the order as the rider sees it now with its new
 * attempt key, and the cash the rider holds. If the order is no longer this rider's (possible only for a replay),
 * the answer confirms the action and says nothing about the order's current state.
 */
async function orderAnswer(orderId: string, rider: AdminContext, outcome: ActionOutcome) {
  const row = await prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { id: true, orderNumber: true, orderStatus: true, paymentStatus: true, grandTotalPaise: true, amountPaidPaise: true, riderId: true },
  });
  const { riderId, ...order } = row;
  const stillMine = riderId === rider.id;
  return {
    result: outcome.result,
    appliedAt: outcome.appliedAt.toISOString(),
    order: stillMine ? { ...order, amountDuePaise: order.grandTotalPaise - order.amountPaidPaise } : null,
    attemptKey: stillMine ? await deliveryAttemptKey(prisma, { id: row.id, riderId }) : null,
    cashInHandPaise: await cashInHand(prisma, rider.id),
  };
}

/** "I'm leaving with it": a packed order goes out for delivery. */
export async function startDelivery(orderId: string, input: Keys, rider: AdminContext) {
  const request = requestKey(input.requestId, 'START', orderId, rider.id, {});
  const outcome: ActionOutcome = { result: 'APPLIED', appliedAt: new Date() };
  await prisma.$transaction(async (tx) => {
    const { order, replayedAt } = await openOrderAction(tx, orderId, rider, request);
    if (replayedAt) return Object.assign(outcome, { result: 'REPLAYED', appliedAt: replayedAt });
    await checkDeliveryAttempt(tx, order, input.attemptKey);
    // Already on its way. Only reachable without an attempt key: with one, any change since the rider looked
    // (including someone else sending it out) is refused above.
    if (order.orderStatus === 'OUT_FOR_DELIVERY') return outcome;
    if (order.orderStatus !== 'PACKED') {
      throw conflict('INVALID_ORDER_TRANSITION', 'Only a packed order can be taken out for delivery.', { from: order.orderStatus });
    }
    await changeOrderStatusInTx(tx, order.id, 'OUT_FOR_DELIVERY', null, rider, storedKey(request));
    outcome.appliedAt = await appliedAtOf(tx, request);
    return outcome;
  });
  return orderAnswer(orderId, rider, outcome);
}

/**
 * Delivered, with the cash taken at the door (0 when nothing was taken, for example a prepaid order).
 * Delivery and cash are saved together or not at all. Less than the amount due is allowed; the rest stays due.
 */
export async function markDelivered(orderId: string, input: { requestId: string; cashCollectedPaise: number; attemptKey?: string | undefined }, rider: AdminContext) {
  const paymentKey = `rider-delivered:${input.requestId}`;
  const request = requestKey(input.requestId, 'DELIVERED', orderId, rider.id, { cashCollectedPaise: input.cashCollectedPaise })!;
  const outcome: ActionOutcome = { result: 'APPLIED', appliedAt: new Date() };
  await prisma.$transaction(async (tx) => {
    const { order, replayedAt } = await openOrderAction(tx, orderId, rider, request);
    if (replayedAt) return Object.assign(outcome, { result: 'REPLAYED', appliedAt: replayedAt });
    await checkDeliveryAttempt(tx, order, input.attemptKey);
    if (order.orderStatus === 'DELIVERED') {
      // A repeat of a delivery recorded before request keys were kept on the history (or by a caller that sends no
      // attempt key) is recognised as before: this rider delivered it, with the same cash under this key.
      const delivered = await lastChange(tx, order.id, 'DELIVERED');
      const sameCash = input.cashCollectedPaise === 0
        || (await tx.orderPayment.findUnique({ where: { requestId: paymentKey }, select: { orderId: true, amountPaise: true } }))?.amountPaise === input.cashCollectedPaise;
      if (delivered?.adminUserId === rider.id && sameCash) return Object.assign(outcome, { result: 'REPLAYED', appliedAt: delivered.createdAt });
      throw conflict('INVALID_ORDER_TRANSITION', 'This order is already delivered. Ask the shop to record any further cash.');
    }
    if (order.orderStatus !== 'OUT_FOR_DELIVERY') {
      throw conflict('INVALID_ORDER_TRANSITION', 'Start the delivery first: this order is not out for delivery.', { from: order.orderStatus });
    }
    const due = order.grandTotalPaise - order.amountPaidPaise;
    if (input.cashCollectedPaise > due) {
      throw unprocessable('PAYMENT_NOT_ALLOWED', `Only ${rupees(due)} is due on this order.`, { duePaise: due });
    }
    await changeOrderStatusInTx(tx, order.id, 'DELIVERED', null, rider, storedKey(request));
    if (input.cashCollectedPaise > 0) {
      await receivePaymentInTx(tx, order.id, {
        requestId: paymentKey, method: 'CASH', amountPaise: input.cashCollectedPaise, collectedByRiderId: rider.id, note: 'Collected at the door',
      }, rider);
    }
    outcome.appliedAt = await appliedAtOf(tx, request);
    return outcome;
  });
  return orderAnswer(orderId, rider, outcome);
}

/** The delivery did not happen, with the reason. The goods come back and the order can go out again. */
export async function markDeliveryFailed(orderId: string, input: { reason: string } & Keys, rider: AdminContext) {
  const request = requestKey(input.requestId, 'FAILED', orderId, rider.id, { reason: input.reason });
  const outcome: ActionOutcome = { result: 'APPLIED', appliedAt: new Date() };
  await prisma.$transaction(async (tx) => {
    const { order, replayedAt } = await openOrderAction(tx, orderId, rider, request);
    if (replayedAt) return Object.assign(outcome, { result: 'REPLAYED', appliedAt: replayedAt });
    await checkDeliveryAttempt(tx, order, input.attemptKey);
    if (order.orderStatus === 'DELIVERY_FAILED') {
      // Without keys (older My day pages), a retry is recognised as before: same rider, same reason.
      const failed = await lastChange(tx, order.id, 'DELIVERY_FAILED');
      if (failed?.adminUserId === rider.id && failed.note === input.reason) return Object.assign(outcome, { result: 'REPLAYED', appliedAt: failed.createdAt });
      throw conflict('INVALID_ORDER_TRANSITION', 'This delivery is already marked as failed.');
    }
    if (order.orderStatus !== 'OUT_FOR_DELIVERY') {
      throw conflict('INVALID_ORDER_TRANSITION', 'Only a delivery that is on its way can be marked as failed.', { from: order.orderStatus });
    }
    await changeOrderStatusInTx(tx, order.id, 'DELIVERY_FAILED', input.reason, rider, storedKey(request));
    outcome.appliedAt = await appliedAtOf(tx, request);
    return outcome;
  });
  return orderAnswer(orderId, rider, outcome);
}

/**
 * A return step on the rider's own pickup, recorded as done by the rider, now. Validated like the shop's. The answer
 * mirrors an order action's: done now or earlier, the pickup as the rider sees it with its new attempt key, and cash.
 */
async function pickupStep(caseId: string, step: Record<string, unknown>, attemptKey: string | undefined, rider: AdminContext) {
  // The rider's own account name is added after the check: it is not typed, and staff names have their own limits.
  const input = { ...returnActionBody.parse(step), performedByName: rider.name } as ReturnActionInput;
  const replay: { at: Date | null } = { at: null };
  const row = await actOnReturn(caseId, input, rider, { onlyForRiderId: rider.id, expectAttemptKey: attemptKey, replay });
  const stillMine = row.pickupRider?.id === rider.id;
  // When it was done: the time on the step's own event, so a later replay reports exactly the same.
  const doneEvent = await prisma.returnCaseEvent.findUnique({ where: { caseId_requestId: { caseId, requestId: input.requestId } }, select: { createdAt: true } });
  return {
    result: replay.at ? 'REPLAYED' as const : 'APPLIED' as const,
    appliedAt: (replay.at ?? doneEvent?.createdAt ?? new Date()).toISOString(),
    pickup: stillMine
      ? { id: row.id, reference: `RT-${row.id.slice(-6).toUpperCase()}`, goodsStage: row.goodsStage, refundPaid: Boolean(row.refundPaidAt) }
      : null,
    attemptKey: stillMine ? await pickupAttemptKey(prisma, { id: row.id, orderId: row.orderId, pickupRiderId: row.pickupRider?.id ?? null }) : null,
    cashInHandPaise: await cashInHand(prisma, rider.id),
  };
}

/** Goods collected. When the refund is paid at the door, the receipt number of the cash handed back is required. */
export function markPickedUp(
  caseId: string,
  input: { requestId: string; receiptNumber?: string | undefined; note?: string | undefined; attemptKey?: string | undefined },
  rider: AdminContext,
) {
  return pickupStep(caseId, {
    action: 'PICK_UP', requestId: input.requestId, note: input.note ?? `Picked up by ${rider.name}`,
    ...(input.receiptNumber ? { payoutReference: input.receiptNumber } : {}),
  }, input.attemptKey, rider);
}

/** The pickup did not happen, with the reason. The shop schedules it again. */
export function markPickupMissed(caseId: string, input: { requestId: string; reason: string; attemptKey?: string | undefined }, rider: AdminContext) {
  return pickupStep(caseId, { action: 'PICKUP_FAILED', requestId: input.requestId, note: input.reason }, input.attemptKey, rider);
}
