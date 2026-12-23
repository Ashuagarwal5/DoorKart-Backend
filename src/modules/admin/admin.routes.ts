import { Router } from 'express';

import { requireAdmin, requireRole, requireTrustedOrigin } from '../../middleware/admin-auth.js';
import { adminCategoriesRouter } from './categories/admin-categories.routes.js';
import { adminCustomersRouter } from './customers/admin-customers.module.js';
import { adminDashboardRouter } from './dashboard/admin-dashboard.module.js';
import { adminDeliveryAreasRouter } from './delivery-areas/admin-delivery-areas.module.js';
import { createAdminAuthRouter, type LoginLimiters, type LoginRateLimit } from './auth/admin-auth.routes.js';
import { adminInsightsRouter } from './insights/admin-insights.module.js';
import { adminOrdersRouter } from './orders/admin-orders.routes.js';
import { adminProductsRouter } from './products/admin-products.routes.js';
import { adminSettingsRouter } from './settings/admin-settings.routes.js';
import { adminStaffRouter, createStaffAccessRouter } from './staff/admin-staff.routes.js';
import { adminSecurityEventsRouter } from '../security/security-events.routes.js';
import { adminUploadsRouter } from './uploads/admin-uploads.routes.js';
import { adminHomePageRouter } from '../home-page/home-page.routes.js';
import { adminCouponsRouter } from '../coupons/coupons.routes.js';
import { adminReviewsRouter } from '../reviews/reviews.routes.js';
import { adminReturnsRouter } from './returns/returns.routes.js';
import { adminNotificationsRouter } from './notifications/admin-notifications.routes.js';
import { adminCashRouter, adminRidersRouter, createRiderSelfRouter } from './riders/riders.routes.js';

/**
 * Everything under /api/v1/admin. The order of the lines is the security model:
 *   1. a browser request that changes something must come from an allowed origin;
 *   2. /auth is reachable without signing in (login has to be);
 *   3. every route after the `requireAdmin` line needs a valid staff session;
 *   4. /rider is for RIDER accounts only, and only about themselves;
 *   5. every route after the shop-staff line is for SUPER_ADMIN and ADMIN only (some narrow it further).
 * A new admin route added at the bottom is closed to riders without doing anything.
 */
export function createAdminRouter(loginRateLimit: LoginRateLimit, loginLimiters?: LoginLimiters) {
  const router = Router();

  router.use(requireTrustedOrigin);
  router.use('/auth', createAdminAuthRouter(loginRateLimit, loginLimiters));

  router.use(requireAdmin);
  // My day: request and attempt keys optional, so panel pages opened before they existed keep working.
  router.use('/rider', requireRole('RIDER'), createRiderSelfRouter({ requireKeys: false }));

  // Shop staff only. A rider who calls anything below gets 403.
  router.use(requireRole('SUPER_ADMIN', 'ADMIN'));
  router.use('/riders', adminRidersRouter);
  router.use('/cash', adminCashRouter);
  router.use('/dashboard', adminDashboardRouter);
  router.use('/insights', adminInsightsRouter);
  router.use('/orders', adminOrdersRouter);
  router.use('/products', adminProductsRouter);
  router.use('/categories', adminCategoriesRouter);
  router.use('/home-page', adminHomePageRouter);
  router.use('/coupons', adminCouponsRouter);
  router.use('/delivery-areas', adminDeliveryAreasRouter);
  router.use('/customers', adminCustomersRouter);
  router.use('/uploads', adminUploadsRouter);
  router.use('/settings', adminSettingsRouter);
  router.use('/staff', createStaffAccessRouter(loginRateLimit), adminStaffRouter);
  router.use('/security-events', adminSecurityEventsRouter);
  router.use('/reviews', adminReviewsRouter);
  router.use('/returns', adminReturnsRouter);
  router.use('/notifications', adminNotificationsRouter);

  return router;
}
