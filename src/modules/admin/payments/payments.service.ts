import { createHash } from 'node:crypto';

import type { PaymentEntryKind, PaymentEntryMethod } from '../../../generated/prisma/client.js';
import { conflict, notFound, unprocessable } from '../../../lib/errors.js';
import { prisma, type TransactionClient } from '../../../lib/prisma.js';
import { emitPaymentCollected, emitPaymentCollectionUndone } from '../../notifications/emitters.js';
import { assertLocationChecked } from '../../delivery/location-check.js';
import type { AdminContext } from '../auth/session.js';
import { recordCodCollectedInTx, recordReversalInTx } from '../riders/rider-cash.service.js';
import { activeRider } from '../riders/riders.service.js';

/**
 * Money received for an order, as permanent OrderPayment rows (a database trigger refuses edits and deletes).
 * The order keeps a running `amountPaidPaise`; paymentStatus becomes COLLECTED only when it reaches the total,
 * so every report that reads "collected" keeps meaning "fully paid". Partly paid = PENDING with money received.
 *
 * Every change locks the order row first (the same lock return cases take), runs in one transaction and carries
 * a retry key: the same key with the same details returns the first result, different details are refused.
 */

/** Order states in which no more money can be taken: the order will not be delivered. */
const CLOSED_STATUSES = ['CANCELLED', 'DELIVERY_FAILED'] as const;
/** Advance refunds happen before delivery; after delivery money goes back through a return case. */
// Not delivered: on the way, or back at the shop after a failed delivery (a prepaid order can fail, and its
// advance must be refundable before it is cancelled).
const BEFORE_DELIVERY = ['PLACED', 'CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERY_FAILED'] as const;

const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

type LockedOrder = {
  id: string;
  orderStatus: string;
  paymentStatus: string;
  grandTotalPaise: number;
  amountPaidPaise: number;
};

async function lockOrder(tx: TransactionClient, orderId: string): Promise<LockedOrder> {
  await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${orderId} FOR UPDATE`;
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: { id: true, orderStatus: true, paymentStatus: true, grandTotalPaise: true, amountPaidPaise: true },
  });
  if (!order) throw notFound('ORDER_NOT_FOUND', 'This order does not exist.');
  return order;
}

/**
 * A retried request: the first result stands when nothing changed, and a reused key with other details is refused.
 * Returns true when this request was already applied.
 */
async function alreadyApplied(tx: TransactionClient, requestId: string, hash: string, orderId: string) {
  const prior = await tx.orderPayment.findUnique({ where: { requestId }, select: { requestFingerprint: true, orderId: true } });
  if (!prior) return false;
  if (prior.requestFingerprint !== hash || prior.orderId !== orderId) {
    throw conflict('IDEMPOTENCY_CONFLICT', 'This retry key was already used for a different payment.');
  }
  return true;
}

/**
 * Applies a new paid amount and keeps paymentStatus in step: reaching the total makes it COLLECTED (with
 * history and the customer notification); dropping below it from COLLECTED makes it PENDING again.
 */
async function settle(tx: TransactionClient, order: LockedOrder, newPaid: number, admin: AdminContext, note: string | null) {
  const fullyPaid = order.grandTotalPaise > 0 && newPaid === order.grandTotalPaise;
  const wasCollected = order.paymentStatus === 'COLLECTED';
  await tx.order.update({
    where: { id: order.id },
    data: {
      amountPaidPaise: newPaid,
      ...(fullyPaid && !wasCollected ? { paymentStatus: 'COLLECTED', paymentCollectedAt: new Date() } : {}),
      ...(!fullyPaid && wasCollected ? { paymentStatus: 'PENDING', paymentCollectedAt: null } : {}),
    },
  });
  if (fullyPaid && !wasCollected) {
    const history = await tx.paymentStatusHistory.create({
      data: { orderId: order.id, fromStatus: 'PENDING', toStatus: 'COLLECTED', note, adminUserId: admin.id },
    });
    await emitPaymentCollected(tx, order.id, history.id);
    return 'collected' as const;
  }
  if (!fullyPaid && wasCollected) {
    const history = await tx.paymentStatusHistory.create({
      data: { orderId: order.id, fromStatus: 'COLLECTED', toStatus: 'PENDING', note, adminUserId: admin.id },
    });
    return { reopenedHistoryId: history.id };
  }
  return 'unchanged' as const;
}

export type ReceiveInput = {
  requestId: string;
  amountPaise: number;
  method: PaymentEntryMethod;
  reference?: string | undefined;
  note?: string | undefined;
  /** The rider who took this cash at the door; it then counts as cash that rider holds until handed over. */
  collectedByRiderId?: string | undefined;
};

/** Money received for an order: an advance before delivery, part of the total, or the rest at the door. */
export async function receivePaymentInTx(tx: TransactionClient, orderId: string, input: ReceiveInput, admin: AdminContext) {
  const hash = fingerprint({ orderId, kind: 'RECEIVED', ...input });
  const order = await lockOrder(tx, orderId);
  if (await alreadyApplied(tx, input.requestId, hash, orderId)) return;
  // No money is taken for an order whose address still waits for its phone check.
  await assertLocationChecked(tx, [orderId]);
  if ((CLOSED_STATUSES as readonly string[]).includes(order.orderStatus)) {
    throw unprocessable('PAYMENT_NOT_ALLOWED', 'This order was cancelled or failed, so no payment can be taken for it.');
  }
  const due = order.grandTotalPaise - order.amountPaidPaise;
  if (due <= 0) {
    throw conflict('INVALID_PAYMENT_TRANSITION', "This order's payment is already COLLECTED.", { from: order.paymentStatus });
  }
  if (input.amountPaise > due) {
    throw unprocessable('PAYMENT_NOT_ALLOWED', `Only ${due} paise is still due on this order.`, { duePaise: due });
  }
  if (input.collectedByRiderId) {
    if (input.method !== 'CASH') throw unprocessable('PAYMENT_NOT_ALLOWED', 'A rider can only collect cash. UPI, bank and card payments go to the shop.');
    await activeRider(tx, input.collectedByRiderId);
  }
  const payment = await tx.orderPayment.create({
    data: {
      orderId, kind: 'RECEIVED', method: input.method, amountPaise: input.amountPaise,
      reference: input.reference ?? null, note: input.note ?? null,
      requestId: input.requestId, requestFingerprint: hash,
      recordedByAdminId: admin.id, recordedByName: admin.name,
      collectedByRiderId: input.collectedByRiderId ?? null,
    },
  });
  if (input.collectedByRiderId) {
    await recordCodCollectedInTx(tx, {
      riderId: input.collectedByRiderId, orderId, orderPaymentId: payment.id, amountPaise: input.amountPaise, admin, happenedAt: payment.happenedAt,
    });
  }
  await settle(tx, order, order.amountPaidPaise + input.amountPaise, admin, input.note ?? null);
}

export async function receivePayment(orderId: string, input: ReceiveInput, admin: AdminContext) {
  await prisma.$transaction((tx) => receivePaymentInTx(tx, orderId, input, admin));
}

/**
 * Hands money back before delivery (an advance on an order that will be cancelled, or an overpayment).
 * The order cannot be cancelled or failed while it holds money, so this comes first.
 */
export async function refundAdvance(
  orderId: string,
  input: { requestId: string; amountPaise: number; method: PaymentEntryMethod; reference?: string | undefined; reason: string },
  admin: AdminContext
) {
  const hash = fingerprint({ orderId, kind: 'REFUNDED', ...input });
  await prisma.$transaction(async (tx) => {
    const order = await lockOrder(tx, orderId);
    if (await alreadyApplied(tx, input.requestId, hash, orderId)) return;
    if (!(BEFORE_DELIVERY as readonly string[]).includes(order.orderStatus)) {
      throw unprocessable('PAYMENT_NOT_ALLOWED', 'Advance refunds are for orders not yet delivered. A delivered order is refunded through a return case.');
    }
    if (input.amountPaise > order.amountPaidPaise) {
      throw unprocessable('PAYMENT_NOT_ALLOWED', 'You cannot refund more than was received for this order.', { paidPaise: order.amountPaidPaise });
    }
    await tx.orderPayment.create({
      data: {
        orderId, kind: 'REFUNDED', method: input.method, amountPaise: input.amountPaise,
        reference: input.reference ?? null, note: input.reason,
        requestId: input.requestId, requestFingerprint: hash,
        recordedByAdminId: admin.id, recordedByName: admin.name,
      },
    });
    await settle(tx, order, order.amountPaidPaise - input.amountPaise, admin, `Advance refunded: ${input.reason}`.slice(0, 500));
  });
}

/**
 * Cancels one received entry recorded by mistake (Super Admin only, see the route). Refused once the order
 * has a return case, whose amounts rest on that money, and when an advance refund already used it.
 */
async function reverseInTx(
  tx: TransactionClient,
  order: LockedOrder,
  payment: { id: string; amountPaise: number; method: PaymentEntryMethod; collectedByRiderId: string | null },
  requestId: string,
  hash: string,
  reason: string,
  admin: AdminContext,
  newPaid: number
) {
  if (newPaid < 0) {
    throw conflict('INVALID_PAYMENT_TRANSITION', 'Part of this money was already refunded, so the payment cannot be reversed.');
  }
  const reversal = await tx.orderPayment.create({
    data: {
      orderId: order.id, kind: 'REVERSED', method: payment.method, amountPaise: payment.amountPaise, note: reason,
      reversesId: payment.id, requestId, requestFingerprint: hash,
      recordedByAdminId: admin.id, recordedByName: admin.name,
      // The same rider as the entry it cancels, so the cash reports split counter and rider cash correctly.
      collectedByRiderId: payment.collectedByRiderId,
    },
  });
  // Cash that a rider collected and that is now reversed no longer counts as theirs.
  if (payment.collectedByRiderId) {
    await recordReversalInTx(tx, {
      riderId: payment.collectedByRiderId, orderId: order.id, reversalPaymentId: reversal.id, amountPaise: payment.amountPaise, reason, admin,
    });
  }
}

async function refuseIfReturns(tx: TransactionClient, orderId: string, what: string) {
  if ((await tx.returnCase.count({ where: { orderId } })) > 0) {
    throw unprocessable('ORDER_CORRECTION_NOT_ALLOWED', `This order has a return or refund case, so ${what} cannot be undone.`);
  }
}

export async function reversePayment(orderId: string, paymentId: string, input: { requestId: string; reason: string }, admin: AdminContext) {
  const hash = fingerprint({ orderId, paymentId, kind: 'REVERSED', ...input });
  await prisma.$transaction(async (tx) => {
    const order = await lockOrder(tx, orderId);
    if (await alreadyApplied(tx, input.requestId, hash, orderId)) return;
    const payment = await tx.orderPayment.findFirst({
      where: { id: paymentId, orderId, kind: 'RECEIVED' },
      select: { id: true, amountPaise: true, method: true, collectedByRiderId: true, reversedBy: { select: { id: true } } },
    });
    if (!payment) throw notFound('PAYMENT_NOT_FOUND', 'This payment does not exist on this order.');
    if (payment.reversedBy) throw conflict('INVALID_PAYMENT_TRANSITION', 'This payment was already reversed.');
    await refuseIfReturns(tx, orderId, 'its payment');
    const newPaid = order.amountPaidPaise - payment.amountPaise;
    await reverseInTx(tx, order, payment, input.requestId, hash, input.reason, admin, newPaid);
    const outcome = await settle(tx, order, newPaid, admin, `Correction: ${input.reason}`.slice(0, 500));
    if (typeof outcome === 'object') await emitPaymentCollectionUndone(tx, orderId, outcome.reopenedHistoryId);
  });
}

/**
 * The older "undo cash collection": every received entry still standing is reversed, so the order owes its
 * full total again. Same rules as before (Super Admin, a reason, no return case).
 */
export async function reverseAllPaymentsInTx(tx: TransactionClient, orderId: string, reason: string, admin: AdminContext) {
  const order = await lockOrder(tx, orderId);
  if (order.paymentStatus !== 'COLLECTED') {
    throw conflict('INVALID_PAYMENT_TRANSITION', 'No cash is recorded as collected for this order.');
  }
  await refuseIfReturns(tx, orderId, 'the collected cash');
  const standing = await tx.orderPayment.findMany({
    where: { orderId, kind: 'RECEIVED', reversedBy: null },
    select: { id: true, amountPaise: true, method: true, collectedByRiderId: true },
    orderBy: [{ happenedAt: 'asc' }, { id: 'asc' }],
  });
  let paid = order.amountPaidPaise;
  const batch = createHash('sha256').update(`${orderId}:${Date.now()}:${Math.random()}`).digest('hex').slice(0, 16);
  for (const payment of standing) {
    paid -= payment.amountPaise;
    await reverseInTx(tx, order, payment, `undo-${batch}-${payment.id}`, 'undo-collection', reason, admin, paid);
  }
  const outcome = await settle(tx, order, Math.max(0, paid), admin, `Correction: ${reason}`.slice(0, 500));
  if (typeof outcome === 'object') await emitPaymentCollectionUndone(tx, orderId, outcome.reopenedHistoryId);
}

/** The order's payment entries, oldest first, as the admin panel shows them. */
export async function paymentEntries(orderId: string) {
  const rows = await prisma.orderPayment.findMany({
    where: { orderId },
    orderBy: [{ happenedAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true, kind: true, method: true, amountPaise: true, reference: true, note: true, reversesId: true,
      recordedByName: true, happenedAt: true, createdAt: true, reversedBy: { select: { id: true } },
      collectedByRider: { select: { id: true, name: true } },
    },
  });
  return rows.map(({ reversedBy, ...row }) => ({ ...row, reversed: Boolean(reversedBy) }));
}

/** Net cash that moved through order payments in [start, end): received minus refunded and reversed. */
export async function netCashBetween(start?: Date, end?: Date, client: TransactionClient | typeof prisma = prisma) {
  const range = { ...(start ? { gte: start } : {}), ...(end ? { lt: end } : {}) };
  const rows = await client.orderPayment.groupBy({
    by: ['kind'],
    where: { method: 'CASH', happenedAt: range },
    _sum: { amountPaise: true },
  });
  const sum = (kind: PaymentEntryKind) => rows.find((row) => row.kind === kind)?._sum.amountPaise ?? 0;
  return sum('RECEIVED') - sum('REFUNDED') - sum('REVERSED');
}
