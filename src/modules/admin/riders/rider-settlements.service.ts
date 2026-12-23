import { createHash } from 'node:crypto';

import type { Prisma } from '../../../generated/prisma/client.js';
import { conflict, notFound, unprocessable } from '../../../lib/errors.js';
import { pageArgs, pageResult, type PageParams } from '../../../lib/pagination.js';
import { prisma, type TransactionClient } from '../../../lib/prisma.js';
import type { AdminContext } from '../auth/session.js';
import { lockRider } from './rider-cash.service.js';
import { caseRef, findApplied, operationRef } from './rider-operations.service.js';

/**
 * How the shop closes a money update a rider's phone could not record ("Send to the shop"). A settlement never creates
 * or changes money. When money moved, the shop first records it in the usual way (a payment naming the rider, the
 * return's refund step, or a super admin's correction) and the settlement points at that one record; otherwise it
 * says that no money moved (super admin with their password: see the route). Rows are permanent (a trigger refuses
 * edits and deletes), and each report, payment and cash entry can be used once.
 */

type Client = TransactionClient | typeof prisma;

const reportSelect = {
  id: true, operationRequestId: true, action: true, orderId: true, returnCaseId: true, phoneAmountPaise: true, receiptNumber: true,
  refusalCode: true, phoneTime: true, createdAt: true, order: { select: { id: true, orderNumber: true, customerName: true } },
} satisfies Prisma.RiderOperationSettlementSelect;
type Report = Prisma.RiderOperationSettlementGetPayload<{ select: typeof reportSelect }>;

const reportView = (row: Report) => ({
  id: row.id,
  operationRef: operationRef(row.operationRequestId),
  action: row.action,
  order: row.order,
  returnReference: row.returnCaseId ? caseRef(row.returnCaseId) : null,
  phoneAmountPaise: row.phoneAmountPaise,
  receiptNumber: row.receiptNumber,
  refusalCode: row.refusalCode,
  phoneTime: row.phoneTime,
  reportedAt: row.createdAt,
});

/** Cash of this rider for this order that is still counted and not yet used to close another update. */
const matchingPayments = (riderId: string, report: Pick<Report, 'orderId'>) =>
  ({ orderId: report.orderId, kind: 'RECEIVED', method: 'CASH', collectedByRiderId: riderId, reversedBy: null, operationSettlement: null }) satisfies Prisma.OrderPaymentWhereInput;
const matchingRefund = (riderId: string, report: Pick<Report, 'returnCaseId'>) =>
  ({ riderId, type: 'REFUND_PAID', returnCaseId: report.returnCaseId ?? '', operationSettlement: null }) satisfies Prisma.RiderCashEntryWhereInput;
/** A super admin's own correction (not the automatic one of a reversed payment), in the direction the money moved. */
const matchingCorrections = (riderId: string, report: Pick<Report, 'action'>) =>
  ({
    riderId, type: 'CORRECTION', orderPaymentId: null, operationSettlement: null,
    amountPaise: report.action === 'DELIVERED' ? { gt: 0 } : { lt: 0 },
  }) satisfies Prisma.RiderCashEntryWhereInput;

/** Updates waiting for the shop, by rider (riders with none are absent). Each settlement closes exactly one report. */
export async function openReportCounts(client: Client = prisma) {
  const rows = await client.riderOperationSettlement.groupBy({ by: ['riderId'], where: { kind: 'REPORT', settledBy: null }, _count: { _all: true } });
  return new Map(rows.map((row) => [row.riderId, row._count._all]));
}

async function assertRider(riderId: string) {
  const rider = await prisma.adminUser.findUnique({ where: { id: riderId }, select: { role: true } });
  if (rider?.role !== 'RIDER') throw notFound('RIDER_NOT_AVAILABLE', 'This rider does not exist.');
}

/** What is waiting for the shop (oldest first), and what was closed (newest first, a page at a time). */
export async function listSettlements(riderId: string, query: PageParams) {
  await assertRider(riderId);
  const where = { riderId, kind: 'SETTLEMENT' } satisfies Prisma.RiderOperationSettlementWhereInput;
  const [open, total, rows] = await prisma.$transaction([
    prisma.riderOperationSettlement.findMany({ where: { riderId, kind: 'REPORT', settledBy: null }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: reportSelect }),
    prisma.riderOperationSettlement.count({ where }),
    prisma.riderOperationSettlement.findMany({
      where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], ...pageArgs(query),
      select: {
        resolution: true, recordedAmountPaise: true, reason: true, recordedByName: true, createdAt: true,
        report: { select: reportSelect }, orderPayment: { select: { reversedBy: { select: { id: true } } } },
      },
    }),
  ]);
  return {
    open: open.map(reportView),
    settled: pageResult(rows.map((row) => ({
      ...reportView(row.report!),
      resolution: row.resolution!,
      recordedAmountPaise: row.recordedAmountPaise,
      reason: row.reason!,
      settledAt: row.createdAt,
      settledByName: row.recordedByName,
      // The linked payment was reversed after this was closed, so it no longer counts.
      paymentReversed: Boolean(row.orderPayment?.reversedBy),
    })), total, query),
  };
}

async function findReport(client: Client, riderId: string, reportId: string) {
  const report = await client.riderOperationSettlement.findFirst({ where: { id: reportId, riderId, kind: 'REPORT' }, select: reportSelect });
  if (!report) throw notFound('SETTLEMENT_NOT_FOUND', 'This update from the rider\'s phone does not exist.');
  return report;
}

/** The records that could close one report: only ones a settlement would accept. */
export async function settlementMatches(riderId: string, reportId: string) {
  const report = await findReport(prisma, riderId, reportId);
  const entrySelect = { id: true, amountPaise: true, note: true, recordedByName: true, happenedAt: true } as const;
  const [payments, refunds, corrections] = await prisma.$transaction([
    prisma.orderPayment.findMany({
      where: report.action === 'DELIVERED' ? matchingPayments(riderId, report) : { id: '' }, orderBy: [{ happenedAt: 'desc' }, { id: 'desc' }], select: entrySelect,
    }),
    prisma.riderCashEntry.findMany({ where: matchingRefund(riderId, report), select: { ...entrySelect, returnCase: { select: { payoutReference: true } } } }),
    prisma.riderCashEntry.findMany({ where: matchingCorrections(riderId, report), orderBy: [{ happenedAt: 'desc' }, { id: 'desc' }], take: 20, select: entrySelect }),
  ]);
  return {
    report: reportView(report),
    payments,
    refunds: refunds.map(({ returnCase, ...row }) => ({ ...row, amountPaise: Math.abs(row.amountPaise), receiptNumber: returnCase?.payoutReference ?? null })),
    corrections: corrections.map((row) => ({ ...row, amountPaise: Math.abs(row.amountPaise) })),
  };
}

export type SettleInput = { requestId: string; reportId: string; reason: string } & (
  | { resolution: 'PAYMENT_RECORDED'; orderPaymentId: string }
  | { resolution: 'REFUND_RECORDED' | 'CORRECTION_RECORDED'; cashEntryId: string }
  | { resolution: 'NO_MONEY_MOVED' }
);

const notAllowed = (message: string) => unprocessable('SETTLEMENT_NOT_ALLOWED', message);
const alreadyUsed = () => conflict('OPERATION_ALREADY_SETTLED', 'That record already closed another update. Each payment or cash entry can be used once.');

/** Finds the record a settlement names, and refuses one that is not this rider's money for this very update. */
async function linkedRecord(tx: TransactionClient, riderId: string, report: Report, input: SettleInput) {
  const none = { orderPaymentId: null, cashEntryId: null, recordedAmountPaise: null, receiptNumber: null };
  if (input.resolution === 'NO_MONEY_MOVED') return none;
  if (input.resolution === 'PAYMENT_RECORDED') {
    if (report.action !== 'DELIVERED') throw notAllowed('A pickup is closed with its refund, a correction, or no money moved.');
    const used = await tx.riderOperationSettlement.count({ where: { orderPaymentId: input.orderPaymentId } });
    if (used > 0) throw alreadyUsed();
    const payment = await tx.orderPayment.findFirst({ where: { ...matchingPayments(riderId, report), id: input.orderPaymentId }, select: { id: true, amountPaise: true } });
    if (!payment) throw notAllowed('Choose a cash payment on this order that names this rider and was not reversed.');
    return { ...none, orderPaymentId: payment.id, recordedAmountPaise: payment.amountPaise };
  }
  if (input.resolution === 'REFUND_RECORDED' && report.action !== 'PICKED_UP') throw notAllowed('A delivery is closed with its payment, a correction, or no money moved.');
  const used = await tx.riderOperationSettlement.count({ where: { cashEntryId: input.cashEntryId } });
  if (used > 0) throw alreadyUsed();
  const where = input.resolution === 'REFUND_RECORDED' ? matchingRefund(riderId, report) : matchingCorrections(riderId, report);
  const entry = await tx.riderCashEntry.findFirst({ where: { ...where, id: input.cashEntryId }, select: { id: true, amountPaise: true, returnCase: { select: { payoutReference: true } } } });
  if (!entry) {
    throw notAllowed(input.resolution === 'REFUND_RECORDED'
      ? 'Choose the refund this rider handed out for this return.'
      : `Choose a correction of this rider's cash that ${report.action === 'DELIVERED' ? 'adds to' : 'takes from'} what they hold.`);
  }
  return { ...none, cashEntryId: entry.id, recordedAmountPaise: Math.abs(entry.amountPaise), receiptNumber: entry.returnCase?.payoutReference ?? null };
}

/** Closes one report. Locks the order, then the rider, like every other change of a rider's money. */
export async function settleReport(riderId: string, input: SettleInput, admin: AdminContext) {
  const { requestId, ...content } = input;
  const hash = createHash('sha256').update(JSON.stringify({ riderId, ...content })).digest('hex');
  await prisma.$transaction(async (tx) => {
    const report = await findReport(tx, riderId, input.reportId);
    await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${report.orderId} FOR UPDATE`;
    await lockRider(tx, riderId);
    const prior = await tx.riderOperationSettlement.findUnique({ where: { requestId }, select: { requestFingerprint: true } });
    if (prior) {
      if (prior.requestFingerprint !== hash) throw conflict('IDEMPOTENCY_CONFLICT', 'This retry key was already used to close a different update.');
      return;
    }
    if (await tx.riderOperationSettlement.count({ where: { reportId: report.id } })) {
      throw conflict('OPERATION_ALREADY_SETTLED', 'This update is already closed. Reload the page to see how.');
    }
    // Cannot happen (a reported key is never applied); checked because a settled update must never also count itself.
    if (await findApplied(tx, riderId, report.operationRequestId)) throw notAllowed('This update did go through, so there is nothing to close.');
    const link = await linkedRecord(tx, riderId, report, input);
    await tx.riderOperationSettlement.create({
      data: {
        kind: 'SETTLEMENT', riderId, operationRequestId: report.operationRequestId, action: report.action, orderId: report.orderId, returnCaseId: report.returnCaseId,
        phoneAmountPaise: report.phoneAmountPaise, reportId: report.id, resolution: input.resolution, ...link, reason: input.reason,
        requestId, requestFingerprint: hash, recordedById: admin.id, recordedByName: admin.name,
      },
    });
  });
  return listSettlements(riderId, { page: 1, limit: 25 });
}
