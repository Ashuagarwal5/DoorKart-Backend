import { z } from 'zod';

import { normalizeIndianMobile } from '../../lib/mobile.js';
import { typedCouponCodeSchema } from '../coupons/coupons.schemas.js';

const MAX_LINES_PER_ORDER = 50;
export const MAX_QUANTITY_PER_LINE = 100;

const mobileSchema = z.string().transform((value, context) => {
  const normalized = normalizeIndianMobile(value);
  if (normalized === null) {
    context.addIssue({ code: 'custom', message: 'Enter a valid 10-digit Indian mobile number' });
    return z.NEVER;
  }
  return normalized;
});

/** Optional free text: blank becomes null so the database never stores empty strings. */
const optionalText = (maxLength: number) =>
  z
    .string()
    .trim()
    .max(maxLength)
    .nullish()
    .transform((value) => (value ? value : null));

/**
 * Every object is strict: unknown keys are rejected. That is what stops a client from
 * sending its own prices, totals or delivery charge. Those are only ever computed here,
 * from database values.
 */
/** The cart lines of an order or a quote: one line per product pack, never a price. */
const orderItemsSchema = z
  .array(
    z.strictObject({
      productId: z.string().trim().min(1).max(100),
      variantId: z.string().trim().min(1).max(100).optional(),
      quantity: z.number().int().min(1).max(MAX_QUANTITY_PER_LINE),
    })
  )
  .min(1, 'The cart is empty')
  .max(MAX_LINES_PER_ORDER)
  .refine(
    (items) => new Set(items.map((item) => JSON.stringify([item.productId, item.variantId ?? null]))).size === items.length,
    'Each product pack may appear only once'
  );

const pincodeSchema = z
  .string()
  .trim()
  .regex(/^[1-9]\d{5}$/, 'Pincode must be 6 digits');

/** A map pin: both coordinates or neither. Customer-given information, never proof of the address. */
const pinFields = {
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
};
const bothOrNeither = (value: { latitude?: number; longitude?: number }) => (value.latitude === undefined) === (value.longitude === undefined);
const pinMessage = { message: 'Send both latitude and longitude, or neither', path: ['latitude'] };

export const createOrderBodySchema = z.strictObject({
  clientRequestId: z
    .string()
    .trim()
    .min(8)
    .max(100)
    .regex(/^[A-Za-z0-9._:-]+$/, 'Use only letters, digits, dot, underscore, colon and dash'),
  customer: z.strictObject({
    fullName: z.string().trim().min(2).max(100),
    mobile: mobileSchema,
  }),
  address: z.strictObject({
    addressLine1: z.string().trim().min(1).max(200),
    addressLine2: optionalText(200),
    landmark: optionalText(200),
    city: z.string().trim().min(1).max(100),
    pincode: pincodeSchema,
    state: optionalText(100),
    /** Shown to the rider and the shop, never printed on invoices. */
    deliveryInstructions: optionalText(200),
    ...pinFields,
    /** The pincode the customer's phone read from the map pin, when it could: only to warn staff of a mismatch. */
    pinPincode: pincodeSchema.optional(),
  }).refine(bothOrNeither, pinMessage).refine((address) => address.pinPincode === undefined || address.latitude !== undefined, { message: 'pinPincode comes with a map pin', path: ['pinPincode'] }),
  /**
   * Sent by app versions that still pick an area: it must then serve the pincode. Newer apps leave it out and the
   * server finds the area from the address.
   */
  deliveryAreaId: z.string().trim().min(1).max(100).optional(),
  items: orderItemsSchema,
  paymentMethod: z.enum(['COD']),
  /** Only the code: what it takes off is worked out here. An order whose coupon cannot be used is refused. */
  couponCode: typedCouponCodeSchema.optional(),
  /**
   * The total the customer was shown. It is never used as a price: the order is refused when
   * the server's own total differs, so nobody is charged an amount they did not see.
   * Optional only so that app versions released before it keep working.
   */
  expectedTotalPaise: z.number().int().min(0).optional(),
});

export type CreateOrderInput = z.infer<typeof createOrderBodySchema>;

/**
 * A price check before placing an order: the same items and delivery area, nothing written. The pincode is
 * optional so the checkout can price the cart before the address is complete; when sent, it is checked like an order.
 */
export const quoteBodySchema = z
  .strictObject({
    deliveryAreaId: z.string().trim().min(1).max(100).optional(),
    pincode: pincodeSchema.optional(),
    ...pinFields,
    items: orderItemsSchema,
    /** Needs a signed-in customer (see coupons.routes.ts). */
    couponCode: typedCouponCodeSchema.optional(),
  })
  .refine((body) => body.deliveryAreaId !== undefined || body.pincode !== undefined, { message: 'Send the pincode (or a delivery area)', path: ['pincode'] })
  .refine(bothOrNeither, pinMessage);

/** "Do you deliver here?": a pincode, and the map pin when there is one. */
export const deliveryCheckBodySchema = z
  .strictObject({ pincode: pincodeSchema, ...pinFields })
  .refine(bothOrNeither, pinMessage);

export type QuoteInput = z.infer<typeof quoteBodySchema>;

export const orderNumberParamsSchema = z.object({
  orderNumber: z
    .string()
    .trim()
    .regex(/^(DK|BN)-\d{8}-\d{4,}$/, 'Not a valid order number'),
});

/** The tracking token travels in a header so it never ends up in URLs or access logs. */
export const TRACKING_TOKEN_HEADER = 'x-tracking-token';

export const trackingTokenSchema = z.string().min(1).max(200);
