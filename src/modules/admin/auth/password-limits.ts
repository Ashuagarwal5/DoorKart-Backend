import type { RequestHandler } from 'express';
import { rateLimit } from 'express-rate-limit';

import { AppError } from '../../../lib/errors.js';
import { PostgresRateLimitStore } from '../../../lib/rate-limit-store.js';

/**
 * Wrong passwords typed by someone already signed in: changing their own password, or confirming a
 * powerful staff action. Counted per staff account (not per address), across all those places
 * together, in the shared store: 10 failures per 15 minutes, then refused until the window ends.
 * A stolen session therefore cannot be used to guess the account's password.
 *
 * Must run after requireAdmin (it keys on the signed-in account).
 */
export const PASSWORD_CHECK_LIMIT = { limit: 10, windowMs: 15 * 60 * 1000 };

export const passwordCheckLimiter: RequestHandler = rateLimit({
  ...PASSWORD_CHECK_LIMIT,
  store: new PostgresRateLimitStore('staff-password-check'),
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  keyGenerator: (_req, res) => String((res.locals['admin'] as { id?: string } | undefined)?.id ?? 'anonymous'),
  handler: (_req, _res, next) =>
    next(new AppError(429, 'TOO_MANY_REQUESTS', 'Too many wrong passwords. Wait 15 minutes and try again.')),
});
