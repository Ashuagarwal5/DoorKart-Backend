import { type RequestHandler, Router } from 'express';
import { rateLimit } from 'express-rate-limit';

import { AppError } from '../../lib/errors.js';
import { sendSuccess } from '../../lib/http.js';
import { idParamsSchema } from '../../lib/params.js';
import { PostgresRateLimitStore } from '../../lib/rate-limit-store.js';
import { getAccount, requireAccount } from '../../middleware/account-auth.js';
import { getAdmin, requireRole } from '../../middleware/admin-auth.js';
import type { WindowLimit } from '../../middleware/public-rate-limits.js';
import { createCoupon, deleteCoupon, listCoupons, updateCoupon } from './admin-coupons.service.js';
import { createCouponBodySchema, updateCouponBodySchema } from './coupons.schemas.js';
import { listOfferedCoupons } from './coupons.service.js';

export const DEFAULT_COUPON_GUESS_LIMIT: WindowLimit = { limit: 15, windowMs: 15 * 60 * 1000 };

/** Set by the price check when the code does not exist, so that only wrong codes count towards the limit. */
export const WRONG_COUPON = 'wrongCoupon';

/**
 * In front of the price check. Without a coupon code the request passes untouched. With one, the customer must be
 * signed in, and after 15 wrong codes in 15 minutes has to wait, so private codes cannot be found by trying.
 */
export function couponPriceCheck(limit: WindowLimit | null): RequestHandler[] {
  const withCode = (handler: RequestHandler): RequestHandler => (req, res, next) =>
    (req.body as { couponCode?: unknown } | undefined)?.couponCode === undefined ? next() : handler(req, res, next);
  if (!limit) return [withCode(requireAccount)];
  const guesses = rateLimit({
    windowMs: limit.windowMs,
    limit: limit.limit,
    store: new PostgresRateLimitStore('coupon-guess:account'),
    skipSuccessfulRequests: true,
    requestWasSuccessful: (_req, res) => res.locals[WRONG_COUPON] !== true,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (_req, res) => getAccount(res).id,
    handler: (_req, _res, next) => {
      next(new AppError(429, 'TOO_MANY_REQUESTS', 'Too many wrong coupon codes. Please wait 15 minutes and try again.'));
    },
  });
  return [withCode(requireAccount), withCode(guesses)];
}

/** Under /api/v1. */
export const checkoutCouponsRouter = Router();

checkoutCouponsRouter.get('/checkout/coupons', requireAccount, async (_req, res) => {
  sendSuccess(res, await listOfferedCoupons(getAccount(res).id));
});

/** Under /api/v1/admin/coupons: shop staff see the coupons, only the super admin changes them. */
export const adminCouponsRouter = Router();

adminCouponsRouter.get('/', async (_req, res) => {
  sendSuccess(res, await listCoupons());
});

adminCouponsRouter.post('/', requireRole('SUPER_ADMIN'), async (req, res) => {
  sendSuccess(res, await createCoupon(createCouponBodySchema.parse(req.body), getAdmin(res)), 201);
});

adminCouponsRouter.patch('/:id', requireRole('SUPER_ADMIN'), async (req, res) => {
  const { id } = idParamsSchema.parse(req.params);
  sendSuccess(res, await updateCoupon(id, updateCouponBodySchema.parse(req.body), getAdmin(res)));
});

adminCouponsRouter.delete('/:id', requireRole('SUPER_ADMIN'), async (req, res) => {
  const { id } = idParamsSchema.parse(req.params);
  await deleteCoupon(id);
  sendSuccess(res, { deleted: true });
});
