import { createHash } from 'node:crypto';

import type { Prisma } from '../../../generated/prisma/client.js';
import { conflict, notFound } from '../../../lib/errors.js';
import { prisma, type TransactionClient } from '../../../lib/prisma.js';
import type { AdminContext } from '../auth/session.js';
import { statusRequestId } from './rider-request-keys.js';

/**
 * "Did my request go through?", asked by request key: the rider app's exact way to settle an action whose answer
 * was lost. It never guesses from history (the same task and amount can occur on another trip): it looks the key
 * up where each action keeps it, and only among the signed-in rider's own actions. Any other key, including another
 * rider's, answers as unknown. The lookup is read-only.
 *
 * It also holds "Send to the shop": a money update the server refused, reported with its full request key. From then
 * on the server never applies that key (rider-request-keys.ts), and the shop closes it (rider-settlements.service.ts).
 */

type Client = TransactionClient | typeof prisma;

export const caseRef = (id: string) => `RT-${id.slice(-6).toUpperCase()}`;
const ACTION_OF_STATUS = { OUT_FOR_DELIVERY: 'START', DELIVERED: 'DELIVERED', DELIVERY_FAILED: 'FAILED' } as const;
const ACTION_OF_STEP: Record<string, 'PICKED_UP' | 'MISSED'> = { PICK_UP: 'PICKED_UP', PICKUP_FAILED: 'MISSED' };

/** The short code the rider app shows for an operation: the key's first 8 hex characters, as "3F2A-91C0". */
export function operationRef(requestId: string) {
  const hex = requestId.replace(/-/g, '').slice(0, 8).toUpperCase();
  return `${hex.slice(0, 4)}-${hex.slice(4)}`;
}

type Applied = {
  action: 'START' | 'DELIVERED' | 'FAILED' | 'PICKED_UP' | 'MISSED';
  taskType: 'ORDER' | 'RETURN';
  taskId: string;
  reference: string;
  appliedAt: Date;
};

export async function findApplied(client: Client, riderId: string, requestId: string): Promise<Applied | null> {
  const history = await client.orderStatusHistory.findUnique({
    where: { requestId: statusRequestId(requestId) },
    select: { status: true, createdAt: true, adminUserId: true, order: { select: { id: true, orderNumber: true } } },
  });
  if (history) {
    const action = ACTION_OF_STATUS[history.status as keyof typeof ACTION_OF_STATUS];
    return history.adminUserId === riderId && action
      ? { action, taskType: 'ORDER', taskId: history.order.id, reference: history.order.orderNumber, appliedAt: history.createdAt }
      : null;
  }
  // A delivery with cash recorded before keys were kept on the history still has its payment key.
  const payment = await client.orderPayment.findUnique({
    where: { requestId: `rider-delivered:${requestId}` },
    select: { collectedByRiderId: true, createdAt: true, order: { select: { id: true, orderNumber: true } } },
  });
  if (payment) {
    return payment.collectedByRiderId === riderId
      ? { action: 'DELIVERED', taskType: 'ORDER', taskId: payment.order.id, reference: payment.order.orderNumber, appliedAt: payment.createdAt }
      : null;
  }
  const step = await client.returnCaseEvent.findFirst({
    where: { requestId, adminId: riderId, action: { in: Object.keys(ACTION_OF_STEP) } },
    select: { action: true, caseId: true, createdAt: true },
  });
  return step ? { action: ACTION_OF_STEP[step.action]!, taskType: 'RETURN', taskId: step.caseId, reference: caseRef(step.caseId), appliedAt: step.createdAt } : null;
}

export async function lookupOperation(riderId: string, requestId: string) {
  const applied = await findApplied(prisma, riderId, requestId);
  const rows = await prisma.riderOperationSettlement.findMany({
    where: { riderId, operationRequestId: requestId },
    select: {
      kind: true, action: true, returnCaseId: true, phoneAmountPaise: true, resolution: true, recordedAmountPaise: true,
      recordedByName: true, createdAt: true, order: { select: { id: true, orderNumber: true } },
    },
  });
  const report = rows.find((row) => row.kind === 'REPORT');
  const settled = rows.find((row) => row.kind === 'SETTLEMENT');
  return {
    requestId,
    operationRef: operationRef(requestId),
    applied,
    report: report ? { reportedAt: report.createdAt } : null,
    // What the phone needs to be sure this is its own update before it clears it. The shop's reason stays with the shop.
    settlement: settled
      ? {
          resolution: settled.resolution!,
          action: settled.action,
          taskType: settled.returnCaseId ? 'RETURN' as const : 'ORDER' as const,
          taskId: settled.returnCaseId ?? settled.order.id,
          reference: settled.returnCaseId ? caseRef(settled.returnCaseId) : settled.order.orderNumber,
          phoneAmountPaise: settled.phoneAmountPaise,
          recordedAmountPaise: settled.recordedAmountPaise,
          settledAt: settled.createdAt,
          settledByName: settled.recordedByName,
        }
      : null,
  };
}

export type ReportInput = {
  /** The refused update's own request key: the one its action was sent with. */
  requestId: string;
  amountPaise: number;
  receiptNumber?: string | undefined;
  /** The server's code for refusing it, and when the rider confirmed it by the phone's clock. */
  refusalCode?: string | undefined;
  phoneTime?: string | undefined;
} & ({ action: 'DELIVERED'; orderId: string } | { action: 'PICKED_UP'; returnCaseId: string });

const notYourTask = (action: ReportInput['action']) =>
  action === 'DELIVERED' ? notFound('ORDER_NOT_FOUND', 'This order was never on your list.') : notFound('RETURN_NOT_FOUND', 'This pickup was never on your list.');

/** The order behind the report, when the task is or once was this rider's; otherwise as if it did not exist. */
async function reportedTask(tx: TransactionClient, riderId: string, input: ReportInput) {
  if (input.action === 'DELIVERED') {
    const order = await tx.order.findUnique({ where: { id: input.orderId }, select: { id: true, riderId: true } });
    const wasTheirs = order && (order.riderId === riderId || (await tx.riderAssignment.count({ where: { orderId: order.id, toRiderId: riderId } })) > 0);
    if (!wasTheirs) throw notYourTask(input.action);
    return { orderId: order.id, returnCaseId: null };
  }
  const row = await tx.returnCase.findUnique({ where: { id: input.returnCaseId }, select: { id: true, orderId: true, pickupRiderId: true } });
  const wasTheirs = row && (row.pickupRiderId === riderId || (await tx.riderAssignment.count({ where: { returnCaseId: row.id, toRiderId: riderId } })) > 0);
  if (!wasTheirs) throw notYourTask(input.action);
  return { orderId: row.orderId, returnCaseId: row.id };
}

/**
 * "Send to the shop". Takes the order lock every rider action takes, so an update is never both applied and reported:
 * if it did go through after all, nothing is written and the answer says so. Sending it again answers the same.
 */
export async function reportOperation(input: ReportInput, rider: AdminContext) {
  const { requestId, refusalCode, phoneTime, ...content } = input;
  const hash = createHash('sha256').update(JSON.stringify({ riderId: rider.id, ...content })).digest('hex');
  const result = await prisma.$transaction(async (tx) => {
    const task = await reportedTask(tx, rider.id, input);
    await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${task.orderId} FOR UPDATE`;
    if (await findApplied(tx, rider.id, requestId)) return 'ALREADY_APPLIED' as const;
    const prior = await tx.riderOperationSettlement.findUnique({
      where: { riderId_operationRequestId_kind: { riderId: rider.id, operationRequestId: requestId, kind: 'REPORT' } },
      select: { requestFingerprint: true },
    });
    if (prior) {
      if (prior.requestFingerprint !== hash) throw conflict('IDEMPOTENCY_CONFLICT', 'This update was already sent to the shop with other details.');
      return 'ALREADY_REPORTED' as const;
    }
    const data: Prisma.RiderOperationSettlementUncheckedCreateInput = {
      kind: 'REPORT', riderId: rider.id, operationRequestId: requestId, action: input.action, ...task,
      phoneAmountPaise: input.amountPaise, receiptNumber: input.receiptNumber ?? null, refusalCode: refusalCode ?? null,
      phoneTime: phoneTime ? new Date(phoneTime) : null, requestFingerprint: hash, recordedById: rider.id, recordedByName: rider.name,
    };
    await tx.riderOperationSettlement.create({ data });
    return 'REPORTED' as const;
  });
  return { result, ...(await lookupOperation(rider.id, requestId)) };
}
