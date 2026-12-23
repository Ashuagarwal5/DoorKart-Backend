import { createHash } from 'node:crypto';

import type { Prisma, RiderCashEntryType } from '../../../generated/prisma/client.js';
import { conflict, notFound, unprocessable } from '../../../lib/errors.js';
import { pageArgs, pageResult } from '../../../lib/pagination.js';
import { prisma, type TransactionClient } from '../../../lib/prisma.js';
import type { AdminContext } from '../auth/session.js';

/**
 * What each rider owes the shop in cash, as permanent RiderCashEntry rows (a trigger refuses edits and deletes):
 * + cash collected at the door, − cash refunds handed out, − cash handed to the shop, ± Super Admin corrections.
 * Cash in hand is simply the sum. Every write locks the rider's row first, so two handovers cannot race past
 * the balance, and carries a retry key, so a retried request never counts twice.
 */

const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
type Client = TransactionClient | typeof prisma;

export async function cashInHand(client: Client, riderId: string) {
  const sum = await client.riderCashEntry.aggregate({ where: { riderId }, _sum: { amountPaise: true } });
  return sum._sum.amountPaise ?? 0;
}

/**
 * Locks the rider's row, then reads it. New cash (collected or handed out) needs an active rider, checked after
 * the lock: deactivation takes the same lock, so the two can never pass each other.
 */
export async function lockRider(tx: TransactionClient, riderId: string, options: { requireActive?: boolean } = {}) {
  await tx.$queryRaw`SELECT "id" FROM "AdminUser" WHERE "id" = ${riderId} FOR UPDATE`;
  const rider = await tx.adminUser.findUnique({ where: { id: riderId }, select: { id: true, name: true, role: true, isActive: true } });
  if (!rider || rider.role !== 'RIDER') throw notFound('RIDER_NOT_AVAILABLE', 'This rider does not exist.');
  if (options.requireActive && !rider.isActive) throw unprocessable('RIDER_NOT_AVAILABLE', `${rider.name} is deactivated and cannot carry cash.`);
  return rider;
}

type Entry = {
  riderId: string;
  type: RiderCashEntryType;
  amountPaise: number;
  requestId: string;
  hash: string;
  admin: AdminContext;
  orderId?: string | null;
  returnCaseId?: string | null;
  orderPaymentId?: string | null;
  note?: string | null;
  happenedAt?: Date;
};

/** Writes one entry unless this retry key already did (same details: nothing to do; other details: refused). */
async function writeEntry(tx: TransactionClient, entry: Entry) {
  const prior = await tx.riderCashEntry.findUnique({ where: { requestId: entry.requestId }, select: { requestFingerprint: true } });
  if (prior) {
    if (prior.requestFingerprint !== entry.hash) throw conflict('IDEMPOTENCY_CONFLICT', 'This retry key was already used for a different cash entry.');
    return false;
  }
  await tx.riderCashEntry.create({
    data: {
      riderId: entry.riderId, type: entry.type, amountPaise: entry.amountPaise,
      orderId: entry.orderId ?? null, returnCaseId: entry.returnCaseId ?? null, orderPaymentId: entry.orderPaymentId ?? null,
      note: entry.note ?? null, requestId: entry.requestId, requestFingerprint: entry.hash,
      recordedByAdminId: entry.admin.id, recordedByName: entry.admin.name, ...(entry.happenedAt ? { happenedAt: entry.happenedAt } : {}),
    },
  });
  return true;
}

/** Cash a rider took at the door for an order payment. Called inside the payment's own transaction. */
export async function recordCodCollectedInTx(
  tx: TransactionClient,
  input: { riderId: string; orderId: string; orderPaymentId: string; amountPaise: number; admin: AdminContext; happenedAt: Date }
) {
  await lockRider(tx, input.riderId, { requireActive: true });
  const hash = fingerprint({ type: 'COD_COLLECTED', paymentId: input.orderPaymentId, amount: input.amountPaise });
  await writeEntry(tx, { ...input, type: 'COD_COLLECTED', requestId: `cod-${input.orderPaymentId}`, hash });
}

/** A cash payment a rider collected was reversed by mistake-correction: it no longer counts as theirs. */
export async function recordReversalInTx(
  tx: TransactionClient,
  input: { riderId: string; orderId: string; reversalPaymentId: string; amountPaise: number; reason: string; admin: AdminContext }
) {
  await lockRider(tx, input.riderId);
  const hash = fingerprint({ type: 'CORRECTION', paymentId: input.reversalPaymentId, amount: input.amountPaise });
  await writeEntry(tx, {
    riderId: input.riderId, type: 'CORRECTION', amountPaise: -input.amountPaise, orderId: input.orderId,
    orderPaymentId: input.reversalPaymentId, note: `Payment reversed: ${input.reason}`.slice(0, 300),
    requestId: `reverse-${input.reversalPaymentId}`, hash, admin: input.admin,
  });
}

/** A cash refund a rider handed to a customer (at the door during pickup, or later). */
export async function recordRefundPaidInTx(
  tx: TransactionClient,
  input: { riderId: string; orderId: string; returnCaseId: string; amountPaise: number; admin: AdminContext; happenedAt: Date }
) {
  await lockRider(tx, input.riderId, { requireActive: true });
  const hash = fingerprint({ type: 'REFUND_PAID', caseId: input.returnCaseId, amount: input.amountPaise });
  await writeEntry(tx, {
    riderId: input.riderId, type: 'REFUND_PAID', amountPaise: -input.amountPaise, orderId: input.orderId,
    returnCaseId: input.returnCaseId, note: 'Cash refund handed to the customer', requestId: `refund-${input.returnCaseId}`, hash,
    admin: input.admin, happenedAt: input.happenedAt,
  });
}

/** The rider hands cash to the shop. Recorded by Admin or Super Admin, never more than they hold. */
export async function recordHandover(riderId: string, input: { requestId: string; amountPaise: number; note?: string | undefined }, admin: AdminContext) {
  const hash = fingerprint({ type: 'HANDOVER', riderId, amount: input.amountPaise, note: input.note ?? null });
  return prisma.$transaction(async (tx) => {
    const rider = await lockRider(tx, riderId);
    const prior = await tx.riderCashEntry.findUnique({ where: { requestId: input.requestId }, select: { requestFingerprint: true } });
    if (!prior) {
      const held = await cashInHand(tx, riderId);
      if (input.amountPaise > held) {
        throw unprocessable('CASH_LIMIT_EXCEEDED', `${rider.name} holds ${held} paise; a handover cannot be more than that.`, { cashInHandPaise: held });
      }
    }
    await writeEntry(tx, {
      riderId, type: 'HANDOVER', amountPaise: -input.amountPaise, note: input.note ?? null,
      requestId: input.requestId, hash, admin,
    });
    return { cashInHandPaise: await cashInHand(tx, riderId) };
  });
}

/** Super Admin only (see the route): fixes a rider's balance with a signed amount and a reason, never an edit. */
export async function recordCorrection(riderId: string, input: { requestId: string; amountPaise: number; reason: string }, admin: AdminContext) {
  const hash = fingerprint({ type: 'CORRECTION', riderId, amount: input.amountPaise, reason: input.reason });
  return prisma.$transaction(async (tx) => {
    await lockRider(tx, riderId);
    await writeEntry(tx, { riderId, type: 'CORRECTION', amountPaise: input.amountPaise, note: input.reason, requestId: input.requestId, hash, admin });
    return { cashInHandPaise: await cashInHand(tx, riderId) };
  });
}

/** A rider's entries, newest first, with the order or return they belong to. */
export async function riderLedger(riderId: string, query: { page: number; limit: number; start?: Date | undefined; end?: Date | undefined }) {
  const where: Prisma.RiderCashEntryWhereInput = {
    riderId,
    ...(query.start || query.end ? { happenedAt: { ...(query.start ? { gte: query.start } : {}), ...(query.end ? { lt: query.end } : {}) } } : {}),
  };
  const [total, rows] = await prisma.$transaction([
    prisma.riderCashEntry.count({ where }),
    prisma.riderCashEntry.findMany({
      where,
      orderBy: [{ happenedAt: 'desc' }, { id: 'desc' }],
      ...pageArgs(query),
      select: {
        id: true, type: true, amountPaise: true, note: true, recordedByName: true, happenedAt: true, createdAt: true,
        order: { select: { id: true, orderNumber: true } }, returnCase: { select: { id: true } },
      },
    }),
  ]);
  return pageResult(rows.map(({ returnCase, ...row }) => ({ ...row, returnReference: returnCase ? `RT-${returnCase.id.slice(-6).toUpperCase()}` : null })), total, query);
}

/** Total cash all riders hold right now (the dashboard figure). */
export async function cashWithRiders() {
  const sum = await prisma.riderCashEntry.aggregate({ _sum: { amountPaise: true } });
  return sum._sum.amountPaise ?? 0;
}
