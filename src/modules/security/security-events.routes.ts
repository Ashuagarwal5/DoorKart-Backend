import { Router } from 'express';

import { sendSuccess } from '../../lib/http.js';
import { requireRole } from '../../middleware/admin-auth.js';
import { listSecurityEvents, securityEventsQuery } from './audit.service.js';

/**
 * The security audit log, read-only, for super admins only (admins and riders get 403). Newest first,
 * a page at a time, filtered by shop day (IST), action, and staff member (acting or acted on).
 */
export const adminSecurityEventsRouter = Router();
adminSecurityEventsRouter.use(requireRole('SUPER_ADMIN'));
adminSecurityEventsRouter.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
adminSecurityEventsRouter.get('/', async (req, res) => {
  sendSuccess(res, await listSecurityEvents(securityEventsQuery.parse(req.query)));
});
