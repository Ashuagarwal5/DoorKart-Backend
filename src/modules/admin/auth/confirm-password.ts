import type { Request } from 'express';

import { AppError } from '../../../lib/errors.js';
import { prisma } from '../../../lib/prisma.js';
import { recordSecurityEvent } from '../../security/audit.service.js';
import { verifyPassword } from './password.js';
import type { AdminContext } from './session.js';

/**
 * Confirms the actor's own password. Missing: 400 REAUTH_REQUIRED. Wrong: audited, then 422 (not 401,
 * which would sign the panel out). Put passwordCheckLimiter in front: it counts the failures.
 */
export async function confirmActorPassword(actor: AdminContext, password: string | undefined, req: Request): Promise<void> {
  if (!password) throw new AppError(400, 'REAUTH_REQUIRED', 'Enter your password to confirm this change.');
  const own = await prisma.adminUser.findUnique({ where: { id: actor.id }, select: { passwordHash: true } });
  if (own && (await verifyPassword(password, own.passwordHash))) return;
  await recordSecurityEvent(prisma, { action: 'REAUTH_FAILED', actor, details: { route: `${req.method} ${req.baseUrl}${req.route?.path ?? ''}` }, req });
  throw new AppError(422, 'INVALID_CREDENTIALS', 'Your password is not correct.');
}
