import { z } from 'zod';

import { paginationQuery, shopDay } from '../../../lib/pagination.js';
import { shopDayKey } from '../../../lib/time.js';

const period = { from: shopDay.optional(), to: shopDay.optional() };
const ordered = (query: { from?: string | undefined; to?: string | undefined }) => !query.from || !query.to || query.from <= query.to;
/** A history covers at most a year, so one request cannot pull the whole database. */
const MAX_PERIOD_DAYS = 366;
const withinAYear = (query: { from?: string | undefined; to?: string | undefined }) =>
  !query.from || !query.to || (Date.parse(query.to) - Date.parse(query.from)) / 86_400_000 < MAX_PERIOD_DAYS;
export const periodQuery = z
  .strictObject(period)
  .refine(ordered, { message: '"from" must not be after "to"', path: ['from'] })
  .refine(withinAYear, { message: 'Choose a period of at most one year', path: ['to'] });
export const ledgerQuery = z.strictObject({ ...paginationQuery, ...period }).refine(ordered, { message: '"from" must not be after "to"', path: ['from'] });
export const dayQuery = z.strictObject({ date: shopDay.optional() });

const id = z.string().trim().min(1).max(100);
/** Required by the service whenever a rider loses a task; optional for a first assignment. */
const reason = z.string().trim().min(5, 'Give a reason of at least 5 characters.').max(300).optional();

export const assignBody = z.strictObject({ requestId: z.uuid(), riderId: id.nullable(), reason });
export const handoverBody = z.strictObject({
  requestId: z.uuid(),
  amountPaise: z.number().int().min(1).max(2_147_483_647),
  note: z.string().trim().min(3).max(300).optional(),
});
/** Signed: positive when the rider holds more than recorded, negative when less. */
export const correctionBody = z.strictObject({
  requestId: z.uuid(),
  amountPaise: z.number().int().min(-2_147_483_647).max(2_147_483_647).refine((value) => value !== 0, 'A correction cannot be zero.'),
  reason: z.string().trim().min(5, 'Give a reason of at least 5 characters.').max(300),
});

// What a rider sends from My day or the rider app. Every action can carry a request key (`requestId`, a UUID: the
// same key again returns the first result) and an attempt key (`attemptKey`, as given with the task by /today or by
// the previous action: refused with TASK_CHANGED when the task has changed since). The rider app must send both
// (the `app*` schemas below); My day may leave them out, so pages opened before this change keep working.
const riderReason = z.string().trim().min(5, 'Give a reason of at least 5 characters.').max(300);
const requestId = z.uuid();
const attemptKey = z.string().trim().min(1).max(100);
/** Cash taken at the door, in paise; 0 when nothing was taken. Required, so it is never left out by accident. */
const cashCollectedPaise = z.number().int().min(0).max(2_147_483_647);
/** The receipt number of the cash handed back, when the refund is paid at the door. */
const receiptNumber = z.string().trim().min(3).max(100);
const pickupNote = z.string().trim().min(3).max(300);

export const riderStartBody = z.strictObject({ requestId: requestId.optional(), attemptKey: attemptKey.optional() });
export const riderDeliveredBody = z.strictObject({ requestId, cashCollectedPaise, attemptKey: attemptKey.optional() });
export const riderFailedBody = z.strictObject({ reason: riderReason, requestId: requestId.optional(), attemptKey: attemptKey.optional() });
export const riderPickedUpBody = z.strictObject({ requestId, receiptNumber: receiptNumber.optional(), note: pickupNote.optional(), attemptKey: attemptKey.optional() });
export const riderMissedBody = z.strictObject({ requestId, reason: riderReason, attemptKey: attemptKey.optional() });

export const appStartBody = z.strictObject({ requestId, attemptKey });
export const appDeliveredBody = z.strictObject({ requestId, attemptKey, cashCollectedPaise });
export const appFailedBody = z.strictObject({ requestId, attemptKey, reason: riderReason });
export const appPickedUpBody = z.strictObject({ requestId, attemptKey, receiptNumber: receiptNumber.optional(), note: pickupNote.optional() });
export const appMissedBody = z.strictObject({ requestId, attemptKey, reason: riderReason });

/** A rider's own history covers at most 31 shop days, and none in the future. */
const MAX_RIDER_HISTORY_DAYS = 31;
const daysApart = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86_400_000;
export const riderHistoryQuery = z
  .strictObject({ ...paginationQuery, ...period })
  .refine(ordered, { message: '"from" must not be after "to"', path: ['from'] })
  .refine((query) => [query.from, query.to].every((day) => !day || day <= shopDayKey(new Date())), { message: 'Choose days up to today', path: ['to'] })
  .refine((query) => !query.from || !query.to || daysApart(query.from, query.to) < MAX_RIDER_HISTORY_DAYS, {
    message: `Choose a period of at most ${MAX_RIDER_HISTORY_DAYS} days`, path: ['to'],
  });

export const operationParams = z.strictObject({ requestId });

/** "Send to the shop": a money update the server refused, with the request key and amount it was sent with. */
const reported = {
  requestId,
  amountPaise: z.number().int().min(1).max(2_147_483_647),
  refusalCode: z.string().regex(/^[A-Z][A-Z0-9_]{2,59}$/).optional(),
  phoneTime: z.iso.datetime().optional(),
};
export const reportBody = z.discriminatedUnion('action', [
  z.strictObject({ ...reported, action: z.literal('DELIVERED'), orderId: id }),
  z.strictObject({ ...reported, action: z.literal('PICKED_UP'), returnCaseId: id, receiptNumber: receiptNumber.optional() }),
]);

export const settlementsQuery = z.strictObject(paginationQuery);
export const reportParams = z.strictObject({ id, reportId: id });
/** How the shop closes a reported update: the money's own record, or none (super admin with their password). */
const settling = { requestId, reportId: id, reason: z.string().trim().min(5, 'Give a reason of at least 5 characters.').max(300) };
export const settleBody = z.discriminatedUnion('resolution', [
  z.strictObject({ ...settling, resolution: z.literal('PAYMENT_RECORDED'), orderPaymentId: id }),
  z.strictObject({ ...settling, resolution: z.literal('REFUND_RECORDED'), cashEntryId: id }),
  z.strictObject({ ...settling, resolution: z.literal('CORRECTION_RECORDED'), cashEntryId: id }),
  z.strictObject({ ...settling, resolution: z.literal('NO_MONEY_MOVED'), currentPassword: z.string().min(1).max(200).optional() }),
]);

export const bulkAssignBody = z.strictObject({
  requestId: z.uuid(),
  orderIds: z.array(id).min(1).max(100),
  riderId: id.nullable(),
  reason,
});
