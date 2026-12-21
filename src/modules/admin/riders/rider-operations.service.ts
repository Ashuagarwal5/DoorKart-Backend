import { prisma } from '../../../lib/prisma.js';
import { statusRequestId } from './rider-actions.service.js';

/**
 * "Did my request go through?", asked by request key: the rider app's exact way to settle an action whose answer
 * was lost. It never guesses from history (the same task and amount can occur on another trip): it looks the key
 * up where each action keeps it, and only among the signed-in rider's own actions. Any other key, including another
 * rider's, answers as unknown. Read-only.
 *
 * `settlement` is always null until shop settlements exist (rider app plan, Phase 3).
 */

const caseRef = (id: string) => `RT-${id.slice(-6).toUpperCase()}`;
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

async function findApplied(riderId: string, requestId: string): Promise<Applied | null> {
  const history = await prisma.orderStatusHistory.findUnique({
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
  const payment = await prisma.orderPayment.findUnique({
    where: { requestId: `rider-delivered:${requestId}` },
    select: { collectedByRiderId: true, createdAt: true, order: { select: { id: true, orderNumber: true } } },
  });
  if (payment) {
    return payment.collectedByRiderId === riderId
      ? { action: 'DELIVERED', taskType: 'ORDER', taskId: payment.order.id, reference: payment.order.orderNumber, appliedAt: payment.createdAt }
      : null;
  }
  const step = await prisma.returnCaseEvent.findFirst({
    where: { requestId, adminId: riderId, action: { in: Object.keys(ACTION_OF_STEP) } },
    select: { action: true, caseId: true, createdAt: true },
  });
  return step ? { action: ACTION_OF_STEP[step.action]!, taskType: 'RETURN', taskId: step.caseId, reference: caseRef(step.caseId), appliedAt: step.createdAt } : null;
}

export async function lookupOperation(riderId: string, requestId: string) {
  return {
    requestId,
    operationRef: operationRef(requestId),
    applied: await findApplied(riderId, requestId),
    settlement: null,
  };
}
