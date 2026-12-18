import { type Request, type RequestHandler, Router } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { z } from 'zod';

import { normalizeEmail } from '../../../lib/email.js';
import { AppError } from '../../../lib/errors.js';
import { sendSuccess } from '../../../lib/http.js';
import { prisma } from '../../../lib/prisma.js';
import { getAdmin, requireAdmin } from '../../../middleware/admin-auth.js';
import { PostgresRateLimitStore } from '../../../lib/rate-limit-store.js';
import { recordSecurityEvent } from '../../security/audit.service.js';
import { STAFF_LOGIN_EMAIL_LIMITER, staffLoginEmailIdentifier } from './login-lockout.js';
import { passwordCheckLimiter } from './password-limits.js';
import { hashPassword, validateNewPassword, verifyAgainstDummy, verifyPassword } from './password.js';
import {
  clearSessionCookie,
  createSession,
  readSessionToken,
  revokeOtherSessions,
  revokeSession,
  setSessionCookie,
} from './session.js';

export type LoginRateLimit = {
  limit: number;
  windowMs: number;
  /** Failed sign-ins per email from ANY address (default 30). */
  perEmailLimit?: number;
  /** Window for perEmailLimit (default one hour). */
  perEmailWindowMs?: number;
};

/**
 * 10 failed attempts per address and email per 15 minutes, ten times that per address over all emails,
 * and 30 per email per hour from any address. Successful logins are not counted. All three are kept in
 * the shared database store, so they hold across restarts and across API instances.
 */
export const DEFAULT_LOGIN_RATE_LIMIT: LoginRateLimit = { limit: 10, windowMs: 15 * 60 * 1000, perEmailLimit: 30, perEmailWindowMs: 60 * 60 * 1000 };

export const loginBodySchema = z.strictObject({
  email: z.string().trim().min(3).max(254),
  // No strength rules here: those apply when a password is chosen, not when it is used.
  password: z.string().min(1).max(200),
});

export const changePasswordBodySchema = z.strictObject({
  currentPassword: z.string().min(1).max(200),
  // Strength rules are applied in the handler so their message is shown as is.
  newPassword: z.string().min(1).max(200),
});

/** Sign-in failures all look the same, whatever the reason, so they reveal nothing. */
export const invalidCredentials = () =>
  new AppError(401, 'INVALID_CREDENTIALS', 'Incorrect email or password.');

export type LoginLimiters = { address: RequestHandler; account: RequestHandler; email: RequestHandler };

const loginEmail = (req: Request) => {
  const email: unknown = (req.body as { email?: unknown } | undefined)?.email;
  return typeof email === 'string' ? staffLoginEmailIdentifier(email) : '';
};

/** Audits the first refused sign-in of a window, only for an email that belongs to a staff account. */
async function auditLockout(req: Request) {
  const info = (req as Request & { rateLimit?: { current: number; limit: number } }).rateLimit;
  if (!info || info.current !== info.limit + 1) return;
  const account = await prisma.adminUser.findUnique({ where: { email: loginEmail(req) }, select: { id: true, name: true, email: true } });
  if (account) await recordSecurityEvent(prisma, { action: 'STAFF_LOGIN_LOCKED', target: account, details: { failedAttempts: info.limit }, req });
}

/**
 * The sign-in rate limits. Created once per app and shared by every door staff sign in through (the panel
 * and the rider app), so a second door does not give an account a second set of guesses.
 */
export function createLoginLimiters(loginRateLimit: LoginRateLimit): LoginLimiters {
  const loginLimiterOptions = {
    windowMs: loginRateLimit.windowMs,
    standardHeaders: 'draft-7' as const,
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    handler: ((_req, _res, next) =>
      next(new AppError(429, 'TOO_MANY_REQUESTS', 'Too many sign-in attempts. Try again later.'))) as RequestHandler,
  };
  // Behind the admin panel's proxy every admin can share one address, so the strict limit is
  // per email: guesses at one account do not lock out the others.
  const loginLimiter = rateLimit({
    ...loginLimiterOptions,
    limit: loginRateLimit.limit,
    store: new PostgresRateLimitStore('staff-login:address-email'),
    keyGenerator: (req) => `${ipKeyGenerator(req.ip ?? '')}|${loginEmail(req)}`,
  });
  // Bounds guessing spread across many emails from one address.
  const addressLimiter = rateLimit({
    ...loginLimiterOptions,
    limit: loginRateLimit.limit * 10,
    store: new PostgresRateLimitStore('staff-login:address'),
  });
  // Bounds guessing at one email spread across many addresses. The same answer whether or not the
  // email exists, so it reveals nothing; the first lockout of a window is audited for real accounts.
  const emailLimiter = rateLimit({
    ...loginLimiterOptions,
    windowMs: loginRateLimit.perEmailWindowMs ?? 60 * 60 * 1000,
    limit: loginRateLimit.perEmailLimit ?? 30,
    store: new PostgresRateLimitStore(STAFF_LOGIN_EMAIL_LIMITER),
    keyGenerator: (req) => loginEmail(req),
    handler: ((req, _res, next) => {
      auditLockout(req).then(
        () => next(new AppError(429, 'TOO_MANY_REQUESTS', 'Too many sign-in attempts. Try again later.')),
        (error: unknown) => next(error)
      );
    }) as RequestHandler,
  });
  return { address: addressLimiter, account: loginLimiter, email: emailLimiter };
}

/**
 * The staff account for this email and password, or the one "incorrect email or password" answer for a
 * wrong password, an unknown email or an inactive account alike.
 */
export async function verifyStaffLogin(rawEmail: string, password: string) {
  const email = normalizeEmail(rawEmail);
  const admin = await prisma.adminUser.findUnique({ where: { email } });

  if (!admin) {
    // Spend the same time as a real check, so "no such account" is not detectable by speed.
    await verifyAgainstDummy(password);
    throw invalidCredentials();
  }
  const isCorrect = await verifyPassword(password, admin.passwordHash);
  // Inactive accounts get exactly the same answer as a wrong password.
  if (!isCorrect || !admin.isActive) {
    throw invalidCredentials();
  }
  return admin;
}

export function createAdminAuthRouter(loginRateLimit: LoginRateLimit, limiters: LoginLimiters = createLoginLimiters(loginRateLimit)) {
  const router = Router();

  router.post('/login', limiters.address, limiters.account, limiters.email, async (req, res) => {
    const body = loginBodySchema.parse(req.body);
    const admin = await verifyStaffLogin(body.email, body.password);

    const now = new Date();
    // A browser that signs in again replaces its old session instead of piling them up.
    const previousToken = readSessionToken(req);
    if (previousToken) {
      await revokeSession(previousToken);
    }
    await prisma.adminSession.deleteMany({ where: { expiresAt: { lte: now } } });
    await prisma.adminUser.update({ where: { id: admin.id }, data: { lastLoginAt: now } });

    const { token, expiresAt } = await createSession(admin.id, now);
    setSessionCookie(res, token, expiresAt);

    sendSuccess(res, {
      admin: { id: admin.id, name: admin.name, email: admin.email, role: admin.role },
    });
  });

  router.post('/logout', requireAdmin, async (req, res) => {
    const token = readSessionToken(req);
    if (token) {
      await revokeSession(token);
    }
    clearSessionCookie(res);
    sendSuccess(res, { loggedOut: true });
  });

  /**
   * Changes the signed-in admin's own password. The current password must be right (a stolen
   * session alone cannot take over the account), and every OTHER session of this admin is
   * signed out; this browser stays signed in.
   */
  router.post('/change-password', requireAdmin, passwordCheckLimiter, async (req, res) => {
    const body = changePasswordBodySchema.parse(req.body);
    const { id, sessionId } = getAdmin(res);

    const admin = await prisma.adminUser.findUnique({ where: { id } });
    if (!admin || !(await verifyPassword(body.currentPassword, admin.passwordHash))) {
      throw new AppError(422, 'INVALID_CREDENTIALS', 'Your current password is not correct.');
    }
    const problem = validateNewPassword(body.newPassword);
    if (problem) {
      throw new AppError(400, 'VALIDATION_ERROR', problem);
    }
    if (body.newPassword === body.currentPassword) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Choose a password different from the current one.');
    }

    await prisma.$transaction(async (tx) => {
      await tx.adminUser.update({ where: { id }, data: { passwordHash: await hashPassword(body.newPassword) } });
      await recordSecurityEvent(tx, {
        action: 'OWN_PASSWORD_CHANGED', actor: getAdmin(res), target: { id, name: admin.name, email: admin.email },
        details: { othersSignedOut: true }, req,
      });
    });
    await revokeOtherSessions(id, sessionId);

    console.log(`[admin] ${id} changed their password`);
    sendSuccess(res, { changed: true });
  });

  router.get('/me', requireAdmin, (_req, res) => {
    const { id, name, email, role } = getAdmin(res);
    sendSuccess(res, { admin: { id, name, email, role } });
  });

  return router;
}
