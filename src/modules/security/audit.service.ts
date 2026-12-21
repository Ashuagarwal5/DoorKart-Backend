import type { Request } from 'express';
import { z } from 'zod';

import { env } from '../../config/env.js';
import { Prisma, type SecurityAuditAction } from '../../generated/prisma/client.js';
import { pageArgs, pageResult, paginationQuery, shopDay } from '../../lib/pagination.js';
import { prisma, type TransactionClient } from '../../lib/prisma.js';
import { shopDateRange } from '../../lib/time.js';
import type { AdminContext } from '../admin/auth/session.js';

/**
 * The security audit log: an append-only record of sensitive staff actions. The database refuses
 * edits outright, and deletions except by the retention sweep below (see the migration's triggers).
 *
 * Nothing secret is ever written: an entry has fixed fields (who, what, to whom, when, from where)
 * and `details` only ever carries roles, on/off flags, counts, setting names and number or on/off
 * setting values (never text settings, never secrets). As a second guard, any detail key that looks
 * like a credential is refused outright, so a future caller cannot log one by mistake.
 */

export const SECURITY_AUDIT_ACTIONS = [
  'STAFF_CREATED',
  'STAFF_ROLE_CHANGED',
  'STAFF_DEACTIVATED',
  'STAFF_REACTIVATED',
  'STAFF_PASSWORD_RESET',
  'OWN_PASSWORD_CHANGED',
  'REAUTH_FAILED',
  'STAFF_LOGIN_LOCKED',
  'STAFF_LOGIN_UNLOCKED',
  'SETTINGS_CHANGED',
  'NOTIFICATION_PROVIDER_CHANGED',
  'STAFF_PERMISSION_CHANGED',
  'LOCATION_CHECKED',
] as const satisfies readonly SecurityAuditAction[];

const FORBIDDEN_DETAIL = /pass|otp|code|token|secret|hash|key|cookie|session/i;
type Detail = string | number | boolean | null;

type Target = { id: string; name?: string | null; email?: string | null };
type Client = TransactionClient | typeof prisma;

function requestOrigin(req: Request | undefined) {
  if (!req) return { ipAddress: null, userAgent: null };
  const agent = req.get('user-agent');
  return { ipAddress: req.ip ?? null, userAgent: agent ? agent.slice(0, 200) : null };
}

/** Writes one entry. Pass the transaction of the change itself, so the entry commits (or not) with it. */
export async function recordSecurityEvent(
  client: Client,
  input: { action: SecurityAuditAction; actor?: AdminContext | null; target?: Target | null; details?: Record<string, Detail>; req?: Request }
): Promise<void> {
  for (const key of Object.keys(input.details ?? {})) {
    if (FORBIDDEN_DETAIL.test(key)) throw new Error(`Refusing to write "${key}" to the security audit log`);
  }
  await client.securityAuditEvent.create({
    data: {
      action: input.action,
      actorId: input.actor?.id ?? null,
      actorName: input.actor?.name ?? null,
      actorRole: input.actor?.role ?? null,
      targetId: input.target?.id ?? null,
      targetName: input.target?.name ?? null,
      targetEmail: input.target?.email ?? null,
      details: input.details ? (input.details as Prisma.InputJsonObject) : Prisma.DbNull,
      ...requestOrigin(input.req),
      createdAt: new Date(),
    },
  });
}

export const securityEventsQuery = z
  .strictObject({
    ...paginationQuery,
    from: shopDay.optional(),
    to: shopDay.optional(),
    action: z.enum(SECURITY_AUDIT_ACTIONS).optional(),
    /** Entries where this staff member acted or was acted on. */
    staffId: z.string().trim().min(1).max(100).optional(),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, { message: '"from" must not be after "to"', path: ['from'] });

export async function listSecurityEvents(query: z.infer<typeof securityEventsQuery>) {
  const range = shopDateRange(query.from, query.to);
  const where: Prisma.SecurityAuditEventWhereInput = {
    ...(query.action ? { action: query.action } : {}),
    ...(query.staffId ? { OR: [{ actorId: query.staffId }, { targetId: query.staffId }] } : {}),
    ...(range.start || range.end ? { createdAt: { ...(range.start ? { gte: range.start } : {}), ...(range.end ? { lt: range.end } : {}) } } : {}),
  };
  const [total, items] = await prisma.$transaction([
    prisma.securityAuditEvent.count({ where }),
    prisma.securityAuditEvent.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], ...pageArgs(query) }),
  ]);
  return pageResult(items, total, query);
}

/**
 * Removes entries older than AUDIT_RETENTION_DAYS (at least 30; the database refuses anything newer).
 * The trigger only allows it with the sweep switch on, set for this transaction alone.
 */
export async function sweepSecurityAudit(retentionDays = env.auditRetentionDays): Promise<number> {
  const days = Math.max(30, Math.floor(retentionDays));
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('doorkart.audit_retention_sweep', 'on', true)`;
    return tx.$executeRaw`
      DELETE FROM "SecurityAuditEvent" WHERE "createdAt" < (now() AT TIME ZONE 'UTC') - ${days}::int * interval '1 day'`;
  });
}
