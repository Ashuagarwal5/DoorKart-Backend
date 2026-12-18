import { type Request, Router } from 'express';
import { rateLimit } from 'express-rate-limit';

import { env } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';
import { sendSuccess } from '../../lib/http.js';
import { getAccount, requireAccount } from '../../middleware/account-auth.js';
import {
  createOrderBodySchema,
  orderNumberParamsSchema,
  TRACKING_TOKEN_HEADER,
  trackingTokenSchema,
} from './orders.schemas.js';
import { cancelOrder, createOrder, getOrder } from './orders.service.js';
import { PostgresRateLimitStore } from '../../lib/rate-limit-store.js';

export const ordersRouter = Router();

function readTrackingToken(req: Request): string {
  const token = trackingTokenSchema.safeParse(req.get(TRACKING_TOKEN_HEADER));
  if (!token.success) {
    throw new AppError(
      401,
      'INVALID_TRACKING_TOKEN',
      `Send the order's tracking token in the ${TRACKING_TOKEN_HEADER} header.`
    );
  }
  return token.data;
}

/** Per account, not per address: customers on one mobile network often share an address. */
const orderLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  store: new PostgresRateLimitStore('orders:account'),
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => env.isTest,
  keyGenerator: (_req, res) => getAccount(res).id,
  handler: (_req, _res, next) => {
    next(new AppError(429, 'TOO_MANY_REQUESTS', 'Too many orders in a short time. Please wait a few minutes.'));
  },
});

ordersRouter.post('/orders', requireAccount, orderLimiter, async (req, res) => {
  const input = createOrderBodySchema.parse(req.body);
  const accountId = getAccount(res).id;
  const { order, created } = await createOrder(input, accountId);

  // A replayed clientRequestId answers 200 with the original order instead of 201.
  if (!created) {
    res.set('Idempotent-Replayed', 'true');
  }
  sendSuccess(res, order, created ? 201 : 200);
});

ordersRouter.get('/orders/:orderNumber', async (req, res) => {
  const { orderNumber } = orderNumberParamsSchema.parse(req.params);
  sendSuccess(res, await getOrder(orderNumber, readTrackingToken(req)));
});

ordersRouter.post('/orders/:orderNumber/cancel', async (req, res) => {
  const { orderNumber } = orderNumberParamsSchema.parse(req.params);
  sendSuccess(res, await cancelOrder(orderNumber, readTrackingToken(req)));
});
