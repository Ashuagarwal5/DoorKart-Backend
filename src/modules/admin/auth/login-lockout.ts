import { normalizeEmail } from '../../../lib/email.js';
import { prisma, type TransactionClient } from '../../../lib/prisma.js';
import { rateLimitKey } from '../../../lib/rate-limit-store.js';

/**
 * Staff sign-in lockouts, as the panel sees them. Three limiters guard staff sign-in (see
 * createLoginLimiters): per address and email, per address, and per email from any address. Only the last
 * one locks a person out wherever they are, so it is the only one an unlock clears. The per-address
 * limits are never touched: they bound whoever is guessing, and clearing them would help that address.
 */

/** The limiter that counts failed sign-ins per email from any address. */
export const STAFF_LOGIN_EMAIL_LIMITER = 'staff-login:email';

/** What that limiter counts under for an email: the address as typed at sign-in, normalized. */
export function staffLoginEmailIdentifier(email: string): string {
  return normalizeEmail(email).slice(0, 254);
}

function emailKey(email: string): string {
  return rateLimitKey(STAFF_LOGIN_EMAIL_LIMITER, staffLoginEmailIdentifier(email));
}

/** For each given email that is locked out now (its failures reached `limit` in the current window), when the lock ends. */
export async function signInLocks(emails: string[], limit: number): Promise<Map<string, Date>> {
  if (emails.length === 0) return new Map();
  const byKey = new Map(emails.map((email) => [emailKey(email), email]));
  const rows = await prisma.$queryRaw<{ key: string; resetAt: Date }[]>`
    SELECT "key", "resetAt" FROM "RateLimitBucket"
    WHERE "key" = ANY(${[...byKey.keys()]}::text[]) AND "hits" >= ${limit}::int AND "resetAt" > (now() AT TIME ZONE 'UTC')`;
  const locks = new Map<string, Date>();
  for (const row of rows) {
    const email = byKey.get(row.key);
    if (email) locks.set(email, row.resetAt);
  }
  return locks;
}

/**
 * Forgets the per-email failure count for this email, in the caller's transaction. Returns whether it was
 * locked and how many failures the current window held.
 */
export async function clearSignInLock(tx: TransactionClient, email: string, limit: number) {
  const rows = await tx.$queryRaw<{ hits: number; active: boolean }[]>`
    DELETE FROM "RateLimitBucket" WHERE "key" = ${emailKey(email)}
    RETURNING "hits", "resetAt" > (now() AT TIME ZONE 'UTC') AS "active"`;
  const row = rows[0];
  const failedAttempts = row?.active ? Number(row.hits) : 0;
  return { wasLocked: failedAttempts >= limit, failedAttempts };
}
