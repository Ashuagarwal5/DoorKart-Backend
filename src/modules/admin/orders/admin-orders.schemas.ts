import { z } from 'zod';

import { OrderStatus, PaymentStatus } from '../../../generated/prisma/client.js';
import { paginationQuery, searchText, shopDay } from '../../../lib/pagination.js';

/** Optional free text: blank becomes null so the database never stores empty strings. */
export const optionalNote = z
  .string()
  .trim()
  .max(500)
  .nullish()
  .transform((value) => (value ? value : null));

export const listOrdersQuerySchema = z
  .object({
    ...paginationQuery,
    status: z.enum(OrderStatus).optional(),
    paymentStatus: z.enum(PaymentStatus).optional(),
    /** Order number, customer name or phone. */
    search: searchText,
    /** Who closed a cancelled order, and when. */
    closedBy: z.enum(['rejected', 'customer', 'shop', 'expired']).optional(),
    /** Orders with a return or refund case: any, or one in this state. */
    returnStatus: z.enum(['any', 'REQUESTED', 'APPROVED', 'REJECTED', 'COMPLETED', 'WITHDRAWN']).optional(),
    /** Parts of the delivery address, matched whole. Area and city ignore case. */
    area: searchText,
    city: searchText,
    pincode: searchText,
    /** A rider's deliveries, or "none" for orders no rider has yet. */
    riderId: z.string().trim().min(1).max(100).optional(),
    /** First and last shop day (IST), YYYY-MM-DD, both inclusive. */
    from: shopDay.optional(),
    to: shopDay.optional(),
  })
  .refine((query) => !query.from || !query.to || query.from <= query.to, {
    message: '"from" must not be after "to"',
    path: ['from'],
  });

export type ListOrdersQuery = z.infer<typeof listOrdersQuerySchema>;

export const changeOrderStatusBodySchema = z
  .strictObject({
    status: z.enum(OrderStatus),
    note: optionalNote,
  })
  // A failed delivery always says why: it decides whether to send the order again or cancel it.
  .refine((body) => body.status !== 'DELIVERY_FAILED' || (body.note ?? '').trim().length >= 5, {
    message: 'Say what happened (at least 5 characters).',
    path: ['note'],
  });

/** How the address was confirmed ("Called the customer; pin is at the blue gate"). */
export const locationCheckBodySchema = z.strictObject({
  note: z.string().trim().min(5, 'Say how the address was confirmed (at least 5 characters).').max(300),
});

/** A correction with its required reason (undoing a cash collection). */
export const correctionReasonBodySchema = z.strictObject({
  /** Required: the reason is the only record of why the order was changed. */
  reason: z.string().trim().min(5, 'Give a reason of at least 5 characters.').max(300),
});

export const reopenDeliveryBodySchema = z.strictObject({
  /** Required: the reason is the only record of why a delivered order was changed. */
  reason: z.string().trim().min(5, 'Give a reason of at least 5 characters.').max(300),
  /**
   * Did the goods come back to the shop? true: a genuine redelivery follows and the return windows start again at
   * the next delivery. false: only the status is corrected and the windows keep their start. Left out by older
   * panels, which means true (the earlier behaviour).
   */
  goodsReturned: z.boolean().optional(),
});

export const recordPaymentBodySchema = z.strictObject({
  paymentStatus: z.enum(PaymentStatus),
  note: optionalNote,
  /** The rider who took the cash at the door; left out when it was taken at the counter or by shop staff. */
  collectedByRiderId: z.string().trim().min(1).max(100).optional(),
});
