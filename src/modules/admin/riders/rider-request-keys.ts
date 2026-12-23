import { conflict } from '../../../lib/errors.js';
import type { TransactionClient } from '../../../lib/prisma.js';

/** The key a rider order action keeps on the status-history row it writes. */
export const statusRequestId = (requestId: string) => `rider:${requestId}`;

/**
 * An update the rider sent to the shop (and so perhaps settled) is never applied, even if the phone's request arrives
 * later: the shop may already have counted that money. The task's attempt key does not cover this, because a report
 * and a "no money moved" settlement change nothing about the task. Call it under the order lock, right after looking
 * for a replay and before anything is applied. Every settlement has a report, so the report is all there is to check.
 */
export async function refuseReported(tx: TransactionClient, riderId: string, requestId: string) {
  const report = await tx.riderOperationSettlement.findUnique({
    where: { riderId_operationRequestId_kind: { riderId, operationRequestId: requestId, kind: 'REPORT' } },
    select: { id: true },
  });
  if (report) throw conflict('OPERATION_REPORTED', 'This update was sent to the shop, so it can no longer be recorded from the phone. The shop will sort it out.');
}
