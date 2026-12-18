import { type RequestHandler } from 'express';
import { rateLimit } from 'express-rate-limit';

import { AppError } from '../lib/errors.js';
import { PostgresRateLimitStore } from '../lib/rate-limit-store.js';

/**
 * Limits on the routes anyone may call without signing in.
 *
 * The catalogue limit is a flood guard, not a security boundary: it is counted in this process's memory
 * (no database write per page view), so each server instance counts on its own and a restart starts the
 * count again. Real protection against a large flood belongs in front of the API (a reverse proxy or CDN).
 *
 * The tracking-link limit protects order data, so it is counted in the shared database store like the
 * sign-in limits: it holds across restarts and instances. Only failed lookups count (unknown order number
 * or wrong token), so a customer opening their own order is never limited, while someone trying order
 * numbers or tokens is stopped after 30 misses in 15 minutes.
 */

export type WindowLimit = { limit: number; windowMs: number };

export const DEFAULT_TRACKING_RATE_LIMIT: WindowLimit = { limit: 30, windowMs: 15 * 60 * 1000 };

export function catalogRateLimiter({ limit, windowMs }: WindowLimit): RequestHandler {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (_req, _res, next) => {
      next(new AppError(429, 'TOO_MANY_REQUESTS', 'Too many requests. Please wait a minute and try again.'));
    },
  });
}

export function trackingRateLimiter({ limit, windowMs }: WindowLimit): RequestHandler {
  return rateLimit({
    windowMs,
    limit,
    store: new PostgresRateLimitStore('order-tracking:address'),
    skipSuccessfulRequests: true,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (_req, _res, next) => {
      next(new AppError(429, 'TOO_MANY_REQUESTS', 'Too many attempts to open an order. Please wait 15 minutes and try again.'));
    },
  });
}
