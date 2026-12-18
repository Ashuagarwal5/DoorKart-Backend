import { type RequestHandler, Router } from 'express';
import { rateLimit } from 'express-rate-limit';

import { AppError } from '../../lib/errors.js';
import { sendSuccess } from '../../lib/http.js';
import { PostgresRateLimitStore } from '../../lib/rate-limit-store.js';
import type { WindowLimit } from '../../middleware/public-rate-limits.js';
import { getAccount, requireAccount } from '../../middleware/account-auth.js';
import { orderNumberParamsSchema } from '../orders/orders.schemas.js';
import {
  createCustomerReturnBody, customerReturnParams, quoteCustomerReturnBody, withdrawCustomerReturnBody,
} from './customer-returns.schemas.js';
import { createCustomerReturn, getCustomerReturns, quoteCustomerReturn, withdrawCustomerReturn } from './customer-returns.service.js';

/** New return requests per account: 10 a day. Only requests that open a case count (not retries or refusals). */
export const DEFAULT_RETURN_REQUEST_RATE_LIMIT: WindowLimit = { limit: 10, windowMs: 24 * 60 * 60 * 1000 };

function returnRequestLimiter({ limit, windowMs }: WindowLimit): RequestHandler {
  return rateLimit({
    windowMs,
    limit,
    store: new PostgresRateLimitStore('returns:account'),
    keyGenerator: (_req, res) => getAccount(res).id,
    // A request counts once it has opened a case (201). Replays (200) and refusals are taken off again.
    skipFailedRequests: true,
    requestWasSuccessful: (_req, res) => res.statusCode === 201,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (_req, _res, next) => {
      next(new AppError(429, 'TOO_MANY_REQUESTS', 'You have sent the most return requests allowed for today. Please try again tomorrow or call the shop.'));
    },
  });
}

const noStore: RequestHandler = (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
};

/**
 * Customer return requests, under /api/v1/account. Mounted before the main account router: every route here
 * needs a signed-in customer, and paths that do not match fall through to that router unchanged.
 */
export function createAccountReturnsRouter(limit: WindowLimit | null): Router {
  const router = Router();
  const base = '/orders/:orderNumber/returns';
  const limiter = limit ? [returnRequestLimiter(limit)] : [];

  router.get(base, requireAccount, noStore, async (req, res) => {
    const { orderNumber } = orderNumberParamsSchema.parse(req.params);
    sendSuccess(res, await getCustomerReturns(getAccount(res).id, orderNumber));
  });

  router.post(`${base}/quote`, requireAccount, noStore, async (req, res) => {
    const { orderNumber } = orderNumberParamsSchema.parse(req.params);
    const { items } = quoteCustomerReturnBody.parse(req.body);
    sendSuccess(res, await quoteCustomerReturn(getAccount(res).id, orderNumber, items));
  });

  router.post(base, requireAccount, noStore, ...limiter, async (req, res) => {
    const { orderNumber } = orderNumberParamsSchema.parse(req.params);
    const input = createCustomerReturnBody.parse(req.body);
    const { returnCase, created } = await createCustomerReturn(getAccount(res), orderNumber, input);
    if (!created) res.set('Idempotent-Replayed', 'true');
    sendSuccess(res, returnCase, created ? 201 : 200);
  });

  router.post(`${base}/:caseId/withdraw`, requireAccount, noStore, async (req, res) => {
    const { orderNumber, caseId } = customerReturnParams.parse(req.params);
    const { requestId } = withdrawCustomerReturnBody.parse(req.body);
    sendSuccess(res, await withdrawCustomerReturn(getAccount(res), orderNumber, caseId, requestId));
  });

  return router;
}
