import { Router } from 'express';
import { z } from 'zod';

import { normalizeEmail } from '../../../lib/email.js';
import { AppError, notFound } from '../../../lib/errors.js';
import { sendSuccess } from '../../../lib/http.js';
import { idParamsSchema } from '../../../lib/params.js';
import { prisma } from '../../../lib/prisma.js';
import { isUniqueViolation } from '../../../lib/prisma-errors.js';
import { getAdmin, requireRole } from '../../../middleware/admin-auth.js';
import type { Request } from 'express';

import type { LoginRateLimit } from '../auth/admin-auth.routes.js';
import { clearSignInLock, signInLocks } from '../auth/login-lockout.js';
import { hashPassword, validateNewPassword, verifyPassword } from '../auth/password.js';
import { passwordCheckLimiter } from '../auth/password-limits.js';
import type { AdminContext } from '../auth/session.js';
import { recordSecurityEvent } from '../../security/audit.service.js';
import { openWorkOf } from '../riders/riders.service.js';
import { cashInHand } from '../riders/rider-cash.service.js';

/**
 * Staff accounts. Super admins only: they create logins, switch them on and off, and set a
 * new password for someone who forgot theirs. Accounts are deactivated, never deleted, so the
 * names on order and stock history stay meaningful. The password hash is never returned.
 *
 * Creating an account, changing a role, switching an account off or on, and resetting a password
 * also need the super admin's own current password (`currentPassword`): a stolen session alone
 * cannot take over the shop. Wrong passwords are rate-limited per account, and every such action
 * (and every wrong password) is written to the security audit log. Sessions of an account end
 * immediately when its role changes, it is switched off, or its password is reset.
 */
export const adminStaffRouter = Router();
adminStaffRouter.use(requireRole('SUPER_ADMIN'));
adminStaffRouter.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

/** Per-email sign-in failures that lock an account (the same number createLoginLimiters uses). */
const perEmailLimitOf = (loginRateLimit: LoginRateLimit) => loginRateLimit.perEmailLimit ?? 30;

const staffSelect = {
  id: true,
  name: true,
  email: true,
  role: true,
  isActive: true,
  canCheckLocations: true,
  lastLoginAt: true,
  createdAt: true,
} as const;

const roleSchema = z.enum(['SUPER_ADMIN', 'ADMIN', 'RIDER']);
const nameSchema = z.string().trim().min(1).max(100);
const passwordSchema = z.string().min(1).max(200);
/** The signed-in super admin's own password, confirming a powerful action. */
const currentPasswordSchema = z.string().min(1).max(200);

const createBodySchema = z.strictObject({
  name: nameSchema,
  email: z.string().trim().min(3).max(254).pipe(z.email()),
  password: passwordSchema,
  role: roleSchema.default('ADMIN'),
  currentPassword: currentPasswordSchema.optional(),
});

const updateBodySchema = z
  .strictObject({
    name: nameSchema.optional(),
    role: roleSchema.optional(),
    isActive: z.boolean().optional(),
    /** May confirm order addresses by phone (super admins always may). */
    canCheckLocations: z.boolean().optional(),
    currentPassword: currentPasswordSchema.optional(),
  })
  .refine((value) => value.name !== undefined || value.role !== undefined || value.isActive !== undefined || value.canCheckLocations !== undefined, 'Nothing to change.');

const resetPasswordBodySchema = z.strictObject({ newPassword: passwordSchema, currentPassword: currentPasswordSchema.optional() });
const unlockBodySchema = z.strictObject({ currentPassword: currentPasswordSchema.optional() });

/**
 * Confirms the actor's own password. Missing: 400 REAUTH_REQUIRED. Wrong: audited, then 422 (not 401,
 * which would sign the panel out). The rate limiter in front counts the failures.
 */
async function confirmActorPassword(actor: AdminContext, password: string | undefined, req: Request): Promise<void> {
  if (!password) throw new AppError(400, 'REAUTH_REQUIRED', 'Enter your password to confirm this change.');
  const own = await prisma.adminUser.findUnique({ where: { id: actor.id }, select: { passwordHash: true } });
  if (own && (await verifyPassword(password, own.passwordHash))) return;
  await recordSecurityEvent(prisma, { action: 'REAUTH_FAILED', actor, details: { route: `${req.method} ${req.baseUrl}${req.route?.path ?? ''}` }, req });
  throw new AppError(422, 'INVALID_CREDENTIALS', 'Your password is not correct.');
}

function assertStrongPassword(password: string): void {
  const problem = validateNewPassword(password);
  if (problem) {
    throw new AppError(400, 'VALIDATION_ERROR', problem);
  }
}

/**
 * The staff list and sign-in unlocks. They need the configured sign-in limit, so they live in a router made
 * per app (mounted before adminStaffRouter, with the same super-admin rule and no-store header).
 */
export function createStaffAccessRouter(loginRateLimit: LoginRateLimit): Router {
  const router = Router();
  router.use(requireRole('SUPER_ADMIN'));
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  const limit = perEmailLimitOf(loginRateLimit);

  /** Each account also says until when its sign-in is locked after too many failures (null when it is not). */
  router.get('/', async (_req, res) => {
    const staff = await prisma.adminUser.findMany({
      select: staffSelect,
      orderBy: [{ isActive: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
    });
    const locks = await signInLocks(staff.map((member) => member.email), limit);
    sendSuccess(res, {
      items: staff.map((member) => ({ ...member, signInLockedUntil: locks.get(member.email)?.toISOString() ?? null })),
    });
  });

  /**
   * Ends a sign-in lockout early: forgets this account's failures counted per email (from any address).
   * Super admins only, with their own password, and audited. Limits counted per address are left alone,
   * so whoever was guessing is still held back from where they were guessing.
   */
  router.post('/:id/unlock-sign-in', passwordCheckLimiter, async (req, res) => {
    const { id } = idParamsSchema.parse(req.params);
    const { currentPassword } = unlockBodySchema.parse(req.body ?? {});
    const actor = getAdmin(res);
    await confirmActorPassword(actor, currentPassword, req);

    const result = await prisma.$transaction(async (tx) => {
      const target = await tx.adminUser.findUnique({ where: { id }, select: { id: true, name: true, email: true } });
      if (!target) throw notFound('ADMIN_NOT_FOUND', 'This staff account does not exist.');
      const cleared = await clearSignInLock(tx, target.email, limit);
      await recordSecurityEvent(tx, {
        action: 'STAFF_LOGIN_UNLOCKED', actor, target, details: { wasLocked: cleared.wasLocked, failedAttempts: cleared.failedAttempts }, req,
      });
      return cleared;
    });

    console.log(`[staff] ${actor.id} cleared sign-in failures for ${id}`);
    sendSuccess(res, { unlocked: result.wasLocked, failedAttemptsCleared: result.failedAttempts });
  });

  return router;
}

adminStaffRouter.post('/', passwordCheckLimiter, async (req, res) => {
  const body = createBodySchema.parse(req.body);
  assertStrongPassword(body.password);
  const email = normalizeEmail(body.email);
  const actor = getAdmin(res);
  await confirmActorPassword(actor, body.currentPassword, req);

  const duplicate = () => new AppError(409, 'ADMIN_EXISTS', 'A staff account with this email already exists.');
  if (await prisma.adminUser.findUnique({ where: { email }, select: { id: true } })) {
    throw duplicate();
  }

  let created;
  try {
    const passwordHash = await hashPassword(body.password);
    created = await prisma.$transaction(async (tx) => {
      const row = await tx.adminUser.create({ data: { name: body.name, email, role: body.role, passwordHash }, select: staffSelect });
      await recordSecurityEvent(tx, { action: 'STAFF_CREATED', actor, target: row, details: { role: row.role }, req });
      return row;
    });
  } catch (error) {
    throw isUniqueViolation(error, 'email') ? duplicate() : error;
  }

  console.log(`[staff] ${actor.id} created ${created.role} account ${created.id}`);
  sendSuccess(res, created, 201);
});

adminStaffRouter.patch('/:id', passwordCheckLimiter, async (req, res) => {
  const { id } = idParamsSchema.parse(req.params);
  const body = updateBodySchema.parse(req.body);
  const actor = getAdmin(res);
  const privileged = body.role !== undefined || body.isActive !== undefined || body.canCheckLocations !== undefined;

  // Changing your own role or active flag could lock the shop out of its own admin panel.
  if (id === actor.id && (body.role !== undefined || body.isActive !== undefined)) {
    throw new AppError(
      409,
      'ADMIN_SELF_CHANGE',
      'You cannot change your own role or deactivate your own account. Ask another super admin.'
    );
  }

  if (privileged) await confirmActorPassword(actor, body.currentPassword, req);

  const updated = await prisma.$transaction(async (tx) => {
    // Role and on/off changes lock every super-admin row first (in id order, so two changes never
    // deadlock), then the target. Two super admins demoting or switching off each other at the same
    // instant are therefore handled one after the other, and the last-super-admin check below sees
    // the first change before deciding the second.
    if (privileged) {
      await tx.$queryRaw`SELECT "id" FROM "AdminUser" WHERE "role" = 'SUPER_ADMIN' ORDER BY "id" FOR UPDATE`;
      await tx.$queryRaw`SELECT "id" FROM "AdminUser" WHERE "id" = ${id} FOR UPDATE`;
    }
    // A rider who still holds deliveries or pickups keeps them until they are moved to someone else,
    // so nothing is left with an account that can no longer sign in or see them.
    const current = await tx.adminUser.findUnique({ where: { id }, select: { role: true, isActive: true, name: true, email: true, canCheckLocations: true } });
    const leavesRiderWork = current?.role === 'RIDER' && (body.isActive === false || (body.role !== undefined && body.role !== 'RIDER'));
    if (leavesRiderWork) {
      await tx.$queryRaw`SELECT "id" FROM "AdminUser" WHERE "id" = ${id} FOR UPDATE`;
      const open = await openWorkOf(tx, id);
      if (open.deliveries + open.pickups > 0) {
        throw new AppError(409, 'RIDER_HAS_OPEN_WORK', `This rider still has ${open.deliveries} open deliveries and ${open.pickups} open pickups. Move them to another rider first.`, open);
      }
      // Cash the rider still holds must be handed over (or corrected) first, so no money is left with a closed account.
      const held = await cashInHand(tx, id);
      if (held !== 0) {
        throw new AppError(409, 'RIDER_HOLDS_CASH', `This rider still holds ${held} paise in cash. Record the handover first.`, { cashInHandPaise: held });
      }
    }
    const { count } = await tx.adminUser.updateMany({
      where: { id },
      data: {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.role !== undefined ? { role: body.role } : {}),
        ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
        ...(body.canCheckLocations !== undefined ? { canCheckLocations: body.canCheckLocations } : {}),
      },
    });
    if (count === 0) {
      throw notFound('ADMIN_NOT_FOUND', 'This staff account does not exist.');
    }
    // Never leave the shop without an active super admin (two admins changing each other at once).
    if (await tx.adminUser.count({ where: { role: 'SUPER_ADMIN', isActive: true } }) === 0) {
      throw new AppError(409, 'ADMIN_SELF_CHANGE', 'There must always be at least one active super admin.');
    }
    const after = await tx.adminUser.findUniqueOrThrow({ where: { id }, select: staffSelect });
    const target = { id, name: after.name, email: after.email };
    const roleChanged = current !== null && body.role !== undefined && body.role !== current.role;
    const switchedOff = current !== null && body.isActive === false && current.isActive;
    // Ends every session (panel cookie and rider app token alike) in the same transaction as the change.
    if (roleChanged || switchedOff) await tx.adminSession.deleteMany({ where: { adminUserId: id } });
    if (roleChanged) {
      await recordSecurityEvent(tx, { action: 'STAFF_ROLE_CHANGED', actor, target, details: { from: current.role, to: after.role, signedOut: true }, req });
    }
    if (switchedOff) {
      await recordSecurityEvent(tx, { action: 'STAFF_DEACTIVATED', actor, target, details: { role: after.role, signedOut: true }, req });
    }
    if (current !== null && body.canCheckLocations !== undefined && body.canCheckLocations !== current.canCheckLocations) {
      await recordSecurityEvent(tx, { action: 'STAFF_PERMISSION_CHANGED', actor, target, details: { permission: 'canCheckLocations', from: current.canCheckLocations, to: body.canCheckLocations }, req });
    }
    if (current !== null && body.isActive === true && !current.isActive) {
      await recordSecurityEvent(tx, { action: 'STAFF_REACTIVATED', actor, target, details: { role: after.role }, req });
    }
    return after;
  });

  console.log(`[staff] ${actor.id} updated ${updated.id}: ${Object.keys(body).filter((key) => key !== 'currentPassword').join(', ')}`);
  sendSuccess(res, updated);
});

adminStaffRouter.post('/:id/reset-password', passwordCheckLimiter, async (req, res) => {
  const { id } = idParamsSchema.parse(req.params);
  const { newPassword, currentPassword } = resetPasswordBodySchema.parse(req.body);
  const actor = getAdmin(res);

  if (id === actor.id) {
    throw new AppError(409, 'ADMIN_SELF_CHANGE', 'Use "Change password" on your profile for your own account.');
  }
  assertStrongPassword(newPassword);
  await confirmActorPassword(actor, currentPassword, req);

  const passwordHash = await hashPassword(newPassword);
  await prisma.$transaction(async (tx) => {
    const target = await tx.adminUser.findUnique({ where: { id }, select: { id: true, name: true, email: true } });
    if (!target) throw notFound('ADMIN_NOT_FOUND', 'This staff account does not exist.');
    await tx.adminUser.update({ where: { id }, data: { passwordHash } });
    // Whoever held the old password (or a session made with it) is signed out at once.
    await tx.adminSession.deleteMany({ where: { adminUserId: id } });
    await recordSecurityEvent(tx, { action: 'STAFF_PASSWORD_RESET', actor, target, details: { signedOut: true }, req });
  });

  console.log(`[staff] ${actor.id} reset a password (${id})`);
  sendSuccess(res, { reset: true });
});
