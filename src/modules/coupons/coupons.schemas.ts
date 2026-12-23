import { z } from 'zod';

import { shopDay } from '../../lib/pagination.js';

/** ₹10,00,000 in paise: catches a stray extra zero, not a business limit. */
const MAX_PAISE = 100_000_000;
const paise = z.number().int().min(100, 'At least ₹1').max(MAX_PAISE);

/** A coupon code as typed: small letters and spaces around it are forgiven, so WELCOME50 and " welcome50" are one code. */
export const couponCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9-]{2,19}$/, 'Use 3 to 20 letters, digits or dashes');

/** A code typed at checkout. Any short text: one that could never be a code is simply not found. */
export const typedCouponCodeSchema = z.string().trim().toUpperCase().min(1).max(40);

const fields = {
  code: couponCodeSchema,
  type: z.enum(['AMOUNT', 'PERCENT']),
  /** AMOUNT only. */
  amountPaise: paise.nullable(),
  /** PERCENT only. 90 is a ceiling against typing mistakes. */
  percent: z.number().int().min(1).max(90, 'At most 90%').nullable(),
  /** PERCENT only, and then required: every coupon has a known largest cost. */
  maxDiscountPaise: paise.nullable(),
  minimumOrderPaise: z.number().int().min(0).max(MAX_PAISE),
  /** First and last shop day (India), both included. */
  startsOn: shopDay,
  endsOn: shopDay,
  maxUses: z.number().int().min(1).max(100_000),
  usesPerCustomer: z.number().int().min(1).max(100),
  firstOrderOnly: z.boolean(),
  isPublic: z.boolean(),
  isActive: z.boolean(),
};

export const createCouponBodySchema = z
  .strictObject({
    ...fields,
    amountPaise: fields.amountPaise.default(null),
    percent: fields.percent.default(null),
    maxDiscountPaise: fields.maxDiscountPaise.default(null),
    minimumOrderPaise: fields.minimumOrderPaise.default(0),
    usesPerCustomer: fields.usesPerCustomer.default(1),
    firstOrderOnly: fields.firstOrderOnly.default(false),
    isPublic: fields.isPublic.default(true),
    isActive: fields.isActive.default(true),
  })
  .superRefine((coupon, context) => {
    const problem = (path: string, message: string) => context.addIssue({ code: 'custom', path: [path], message });
    if (coupon.type === 'AMOUNT' && coupon.amountPaise === null) problem('amountPaise', 'Enter the discount');
    if (coupon.type === 'PERCENT' && coupon.percent === null) problem('percent', 'Enter the percentage');
    if (coupon.type === 'PERCENT' && coupon.maxDiscountPaise === null) problem('maxDiscountPaise', 'Enter the largest discount');
    if (coupon.endsOn < coupon.startsOn) problem('endsOn', 'The last day cannot be before the first day');
    if (coupon.usesPerCustomer > coupon.maxUses) problem('usesPerCustomer', 'Cannot be more than the total uses');
    if (coupon.firstOrderOnly && coupon.usesPerCustomer > 1) problem('usesPerCustomer', 'A first-order coupon can be used once per customer');
  })
  // Values of the other kind are dropped, so switching the kind in a form needs no clean-up.
  .transform((coupon) => ({
    ...coupon,
    amountPaise: coupon.type === 'AMOUNT' ? coupon.amountPaise : null,
    percent: coupon.type === 'PERCENT' ? coupon.percent : null,
    maxDiscountPaise: coupon.type === 'PERCENT' ? coupon.maxDiscountPaise : null,
  }));

export type CouponInput = z.infer<typeof createCouponBodySchema>;

/** Only what changes; the result is checked as a whole again (see updateCoupon). */
export const updateCouponBodySchema = z
  .strictObject(fields)
  .partial()
  .refine((body) => Object.keys(body).length > 0, { message: 'Send at least one field to change' });

export type UpdateCouponBody = z.infer<typeof updateCouponBodySchema>;
