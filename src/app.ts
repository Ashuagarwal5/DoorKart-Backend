import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';

import { env } from './config/env.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { requestLogger } from './middleware/request-logger.js';
import {
  catalogRateLimiter,
  DEFAULT_TRACKING_RATE_LIMIT,
  trackingRateLimiter,
  type WindowLimit,
} from './middleware/public-rate-limits.js';
import { createLoginLimiters, DEFAULT_LOGIN_RATE_LIMIT, type LoginRateLimit } from './modules/admin/auth/admin-auth.routes.js';
import { createRiderAppRouter } from './modules/rider-app/rider-app.routes.js';
import { createAdminRouter } from './modules/admin/admin.routes.js';
import { accountRouter, authRouter } from './modules/accounts/accounts.routes.js';
import { catalogRouter } from './modules/catalog/catalog.routes.js';
import { publicHomePageRouter } from './modules/home-page/home-page.routes.js';
import { docsRouter } from './docs/docs.routes.js';
import { healthRouter } from './modules/health/health.routes.js';
import { ordersRouter } from './modules/orders/orders.routes.js';
import { checkoutCouponsRouter, couponPriceCheck, DEFAULT_COUPON_GUESS_LIMIT } from './modules/coupons/coupons.routes.js';
import { deliveryRouter } from './modules/delivery/delivery.routes.js';
import { publicReviewsRouter } from './modules/reviews/reviews.routes.js';
import { TRACKING_TOKEN_HEADER } from './modules/orders/orders.schemas.js';
import { APP_VERSION_HEADER, requireSupportedAppVersion } from './modules/app-version/app-version.js';
import { createAccountReturnsRouter, DEFAULT_RETURN_REQUEST_RATE_LIMIT } from './modules/returns/customer-returns.routes.js';

const API_PREFIX = '/api/v1';

export type AppOptions = {
  /** Overridable so tests can exercise the limit without locking themselves out. */
  loginRateLimit?: LoginRateLimit;
  /** Public catalogue, per address, in memory. Null switches it off. Default: CATALOG_RATE_LIMIT_PER_MINUTE (off in tests). */
  catalogRateLimit?: WindowLimit | null;
  /** Failed tracking-link lookups, per address, in the database. Null switches it off. Default: 30 per 15 minutes (off in tests). */
  trackingRateLimit?: WindowLimit | null;
  /** New customer return requests, per account, in the database. Null switches it off. Default: 10 a day (off in tests). */
  returnRequestRateLimit?: WindowLimit | null;
  /** Wrong coupon codes, per account, in the database. Null switches it off. Default: 15 per 15 minutes (off in tests). */
  couponGuessLimit?: WindowLimit | null;
};

export function createApp(options: AppOptions = {}): Express {
  const app = express();

  // Behind a reverse proxy, this makes req.ip the visitor's address (the login rate limit
  // keys on it). Left at 0 when the API is reached directly, so the header cannot be forged.
  app.set('trust proxy', env.trustProxyHops);

  app.use(helmet());
  app.use(
    cors({
      // With no origins configured, development allows any browser origin and production
      // allows none. Native mobile apps send no Origin header and are unaffected by CORS.
      origin: env.corsOrigins.length > 0 ? env.corsOrigins : !env.isProduction,
      // The admin panel signs in with a cookie, which browsers only send cross-origin when
      // the server opts in. The origin above is a list or a reflected value, never "*".
      credentials: true,
      allowedHeaders: ['Content-Type', 'Authorization', TRACKING_TOKEN_HEADER, APP_VERSION_HEADER],
      exposedHeaders: ['Idempotent-Replayed'],
    })
  );
  // Uploaded product pictures and videos. They are public (customers see them), served read-only
  // by exact file name, with range support so videos can seek. Helmet's default would stop the
  // admin panel and app, which live on other origins, from displaying them.
  app.use(
    '/uploads',
    (_req, res, next) => {
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      next();
    },
    express.static(env.uploadDir, { index: false, dotfiles: 'ignore', maxAge: '7d', immutable: true })
  );
  app.use(express.json({ limit: '100kb' }));

  if (!env.isTest) {
    app.use(requestLogger);
  }

  if (env.apiDocsEnabled) {
    app.use(docsRouter);
  }
  app.use(healthRouter);

  // Limits on what anyone may call without signing in (see public-rate-limits). Mounted on exact path
  // prefixes, so they never count admin, account or sign-in traffic.
  const catalogLimit =
    options.catalogRateLimit !== undefined
      ? options.catalogRateLimit
      : env.isTest || env.catalogRateLimitPerMinute === 0
        ? null
        : { limit: env.catalogRateLimitPerMinute, windowMs: 60_000 };
  if (catalogLimit) {
    const paths = ['/categories', '/brands', '/products', '/most-bought', '/shop', '/home-page', '/delivery-areas'].map((path) => `${API_PREFIX}${path}`);
    app.use(paths, catalogRateLimiter(catalogLimit));
  }
  const trackingLimit = options.trackingRateLimit !== undefined ? options.trackingRateLimit : env.isTest ? null : DEFAULT_TRACKING_RATE_LIMIT;
  if (trackingLimit) {
    // Reading or cancelling an order with its tracking token: /orders/:orderNumber and /orders/:orderNumber/cancel.
    app.use(`${API_PREFIX}/orders/:orderNumber`, trackingRateLimiter(trackingLimit));
  }

  // Customer routes only (never admin or rider): an outdated customer app is asked to update (426).
  app.use(
    ['/categories', '/brands', '/products', '/most-bought', '/shop', '/home-page', '/delivery-areas', '/delivery', '/checkout', '/orders', '/auth', '/account'].map((path) => `${API_PREFIX}${path}`),
    requireSupportedAppVersion
  );
  app.use(API_PREFIX, catalogRouter);
  app.use(API_PREFIX, publicHomePageRouter);
  app.use(API_PREFIX, publicReviewsRouter);
  const couponGuessLimit = options.couponGuessLimit !== undefined ? options.couponGuessLimit : env.isTest ? null : DEFAULT_COUPON_GUESS_LIMIT;
  app.use(`${API_PREFIX}/checkout/quote`, ...couponPriceCheck(couponGuessLimit));
  app.use(API_PREFIX, checkoutCouponsRouter);
  app.use(API_PREFIX, ordersRouter);
  app.use(API_PREFIX, deliveryRouter);
  app.use(`${API_PREFIX}/auth`, authRouter);
  // Return requests first: only their own paths match, everything else under /account goes on to accountRouter.
  const returnRequestLimit =
    options.returnRequestRateLimit !== undefined ? options.returnRequestRateLimit : env.isTest ? null : DEFAULT_RETURN_REQUEST_RATE_LIMIT;
  app.use(`${API_PREFIX}/account`, createAccountReturnsRouter(returnRequestLimit));
  app.use(`${API_PREFIX}/account`, accountRouter);
  // One set of sign-in limits for every door staff sign in through.
  const loginRateLimit = options.loginRateLimit ?? DEFAULT_LOGIN_RATE_LIMIT;
  const loginLimiters = createLoginLimiters(loginRateLimit);
  app.use(`${API_PREFIX}/admin`, createAdminRouter(loginRateLimit, loginLimiters));
  app.use(`${API_PREFIX}/rider`, createRiderAppRouter(loginLimiters));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
