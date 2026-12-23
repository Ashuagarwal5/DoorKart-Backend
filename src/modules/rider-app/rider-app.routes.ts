import { type RequestHandler, Router } from 'express';

import { forbidden, unauthenticated } from '../../lib/errors.js';
import { sendSuccess } from '../../lib/http.js';
import { prisma } from '../../lib/prisma.js';
import { getAdmin } from '../../middleware/admin-auth.js';
import { type LoginLimiters, invalidCredentials, loginBodySchema, verifyStaffLogin } from '../admin/auth/admin-auth.routes.js';
import { createSession, findActiveSession, revokeSession } from '../admin/auth/session.js';
import { createRiderSelfRouter } from '../admin/riders/riders.routes.js';

/**
 * The rider app's API, at /api/v1/rider. Same accounts, sessions and handlers as the panel's My day, but signed in
 * with a bearer token instead of a cookie:
 *   POST /auth/login   { email, password } -> { token, expiresAt, rider, api }   (rider accounts only)
 *   POST /auth/logout  ends this token's session
 *   GET  /auth/me      -> { rider, api }
 *   everything in the rider router: /today, /cash, /ledger, /history, /operations/:requestId, /orders/:id/...,
 *   /pickups/:id/... Every action here must carry a request key and an attempt key (My day's may leave them out).
 *
 * The token is stored only as a hash (like the panel's cookie), checked on every request, and ends at once when the
 * rider is deactivated. Cookies are never read here, so a web page cannot act through a signed-in browser.
 *
 * `api.version` tells the app what this server supports. Version 2 means request and attempt keys, exact replays,
 * TASK_CHANGED, /history and /operations; version 3 adds /reports and the shop's settlements. The app sends no action to a server below the version it needs (an older
 * server refuses the new fields anyway, because its request schemas are strict), and shows My day instead.
 */
export const RIDER_API_VERSION = 3;
const api = { version: RIDER_API_VERSION };

const TOKEN = /^Bearer\s+([A-Za-z0-9_-]{20,200})$/;

function bearerToken(header: string | undefined) {
  return header ? TOKEN.exec(header.trim())?.[1] : undefined;
}

/** A valid rider session from the Authorization header: 401 without one, 403 for a shop account's token. */
const requireRiderToken: RequestHandler = async (req, res, next) => {
  const token = bearerToken(req.get('authorization'));
  const admin = token ? await findActiveSession(token, new Date()) : null;
  if (!admin) throw unauthenticated();
  if (admin.role !== 'RIDER') throw forbidden('This sign-in is for rider accounts.');
  res.locals['admin'] = admin;
  res.locals['riderToken'] = token;
  next();
};

export function createRiderAppRouter(limiters: LoginLimiters) {
  const router = Router();
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  router.post('/auth/login', limiters.address, limiters.account, limiters.email, async (req, res) => {
    const body = loginBodySchema.parse(req.body);
    const account = await verifyStaffLogin(body.email, body.password);
    // A shop account gets the same answer as a wrong password: this door only opens for riders.
    if (account.role !== 'RIDER') throw invalidCredentials();

    const now = new Date();
    await prisma.adminSession.deleteMany({ where: { expiresAt: { lte: now } } });
    await prisma.adminUser.update({ where: { id: account.id }, data: { lastLoginAt: now } });
    const { token, expiresAt } = await createSession(account.id, now);
    sendSuccess(res, { token, expiresAt, rider: { id: account.id, name: account.name, email: account.email }, api });
  });

  router.use(requireRiderToken);
  router.post('/auth/logout', async (_req, res) => {
    await revokeSession(res.locals['riderToken'] as string);
    sendSuccess(res, { loggedOut: true });
  });
  router.get('/auth/me', (_req, res) => {
    const { id, name, email } = getAdmin(res);
    sendSuccess(res, { rider: { id, name, email }, api });
  });
  router.use(createRiderSelfRouter({ requireKeys: true }));

  return router;
}
