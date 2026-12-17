import { z } from 'zod';

import { paginationQuery, shopDay } from '../../../lib/pagination.js';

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

// What a rider sends from My day or the rider app.
const riderReason = z.string().trim().min(5, 'Give a reason of at least 5 characters.').max(300);
export const riderDeliveredBody = z.strictObject({
  requestId: z.uuid(),
  /** Cash taken at the door, in paise; 0 when nothing was taken. Required, so it is never left out by accident. */
  cashCollectedPaise: z.number().int().min(0).max(2_147_483_647),
});
export const riderFailedBody = z.strictObject({ reason: riderReason });
export const riderPickedUpBody = z.strictObject({
  requestId: z.uuid(),
  /** The receipt number of the cash handed back, when the refund is paid at the door. */
  receiptNumber: z.string().trim().min(3).max(100).optional(),
  note: z.string().trim().min(3).max(300).optional(),
});
export const riderMissedBody = z.strictObject({ requestId: z.uuid(), reason: riderReason });

export const bulkAssignBody = z.strictObject({
  requestId: z.uuid(),
  orderIds: z.array(id).min(1).max(100),
  riderId: id.nullable(),
  reason,
});
