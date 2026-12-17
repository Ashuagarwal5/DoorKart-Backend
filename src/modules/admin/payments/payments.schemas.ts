import { z } from 'zod';

const requestId = z.uuid();
const money = z.number().int().min(1).max(2_147_483_647);
const method = z.enum(['CASH', 'UPI', 'BANK_TRANSFER', 'CARD', 'OTHER']);
const reference = z.string().trim().min(3).max(100).optional();
/** Required wherever money goes back or a record is corrected. */
const reason = z.string().trim().min(5, 'Give a reason of at least 5 characters.').max(300);

export const receivePaymentBody = z.strictObject({
  requestId,
  amountPaise: money,
  method,
  reference,
  note: z.string().trim().min(3).max(300).optional(),
  /** Cash taken by a rider at the door (cash only). */
  collectedByRiderId: z.string().trim().min(1).max(100).optional(),
});

export const refundAdvanceBody = z.strictObject({ requestId, amountPaise: money, method, reference, reason });

export const reversePaymentBody = z.strictObject({ requestId, reason });

export const paymentParams = z.strictObject({ id: z.string().trim().min(1).max(100), paymentId: z.string().trim().min(1).max(100) });
