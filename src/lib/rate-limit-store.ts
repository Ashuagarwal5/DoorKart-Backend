import { createHmac, randomBytes } from 'node:crypto';

import type { IncrementResponse, Options, Store } from 'express-rate-limit';

import { env } from '../config/env.js';
import { AppError } from './errors.js';
import { prisma } from './prisma.js';
import { derivedKey, isSecretsKeyConfigured } from './secrets.js';

/**
 * Rate limits stored in PostgreSQL, so every API instance shares one count and a restart does not
 * reset it. Each request is one atomic INSERT ... ON CONFLICT upsert: two requests at the same moment
 * can never both see a stale count. Times come from the database clock (UTC), not each server's.
 *
 * Identifiers (IP addresses, emails, staff ids) are stored only as HMAC-SHA256 digests under a key
 * derived from SECRETS_KEY, so the table holds no raw personal data and digests cannot be reversed or
 * guessed by someone who only has a copy of the database.
 *
 * If the database cannot be reached the request is refused (503), never let through: a limit that
 * disappears during an outage is no limit.
 */

let localKey: Buffer | null = null;

function hmacKey(): Buffer {
  if (isSecretsKeyConfigured()) return derivedKey('rate-limit');
  // Only possible outside production (production refuses to start without SECRETS_KEY). Counts then
  // survive while this process runs, not across restarts.
  if (!localKey) {
    localKey = randomBytes(32);
    if (!env.isTest) console.warn('[rate-limit] SECRETS_KEY is not set: rate-limit keys will change when the API restarts.');
  }
  return localKey;
}

/** The stored key for an identifier under a named limiter: hex HMAC-SHA256, 64 characters. */
export function rateLimitKey(limiter: string, identifier: string): string {
  return createHmac('sha256', hmacKey()).update(`${limiter}\u0000${identifier}`).digest('hex');
}

const unavailable = () =>
  new AppError(503, 'SERVICE_UNAVAILABLE', 'This is temporarily unavailable. Please try again in a few minutes.');

export class PostgresRateLimitStore implements Store {
  /** Shared across instances: express-rate-limit must not assume it can count locally. */
  localKeys = false;
  private windowMs = 60_000;

  constructor(private readonly limiter: string) {}

  init(options: Options): void {
    this.windowMs = options.windowMs;
  }

  async increment(key: string): Promise<IncrementResponse> {
    const id = rateLimitKey(this.limiter, key);
    try {
      const rows = await prisma.$queryRaw<{ hits: number; resetAt: Date }[]>`
        INSERT INTO "RateLimitBucket" ("key", "hits", "resetAt")
        VALUES (${id}, 1, (now() AT TIME ZONE 'UTC') + ${this.windowMs}::int * interval '1 millisecond')
        ON CONFLICT ("key") DO UPDATE SET
          "hits" = CASE WHEN "RateLimitBucket"."resetAt" <= (now() AT TIME ZONE 'UTC') THEN 1 ELSE "RateLimitBucket"."hits" + 1 END,
          "resetAt" = CASE WHEN "RateLimitBucket"."resetAt" <= (now() AT TIME ZONE 'UTC') THEN EXCLUDED."resetAt" ELSE "RateLimitBucket"."resetAt" END
        RETURNING "hits", "resetAt"`;
      const row = rows[0];
      if (!row) throw new Error('rate limit upsert returned no row');
      return { totalHits: Number(row.hits), resetTime: row.resetAt };
    } catch (error) {
      console.error('[rate-limit] store unavailable:', error instanceof Error ? error.message.split('\n')[0] : 'unknown');
      throw unavailable();
    }
  }

  /** Used by skipSuccessfulRequests: a request that succeeded no longer counts. */
  async decrement(key: string): Promise<void> {
    const id = rateLimitKey(this.limiter, key);
    try {
      await prisma.$executeRaw`
        UPDATE "RateLimitBucket" SET "hits" = GREATEST("hits" - 1, 0)
        WHERE "key" = ${id} AND "resetAt" > (now() AT TIME ZONE 'UTC')`;
    } catch (error) {
      // Failing to forget a success only makes the limit stricter, never looser; still reported.
      console.error('[rate-limit] could not record a success:', error instanceof Error ? error.message.split('\n')[0] : 'unknown');
    }
  }

  async resetKey(key: string): Promise<void> {
    const id = rateLimitKey(this.limiter, key);
    await prisma.$executeRaw`DELETE FROM "RateLimitBucket" WHERE "key" = ${id}`;
  }
}

/** Removes counters whose window ended more than a minute ago. Returns how many were removed. */
export async function sweepExpiredRateLimits(): Promise<number> {
  return prisma.$executeRaw`
    DELETE FROM "RateLimitBucket" WHERE "resetAt" < (now() AT TIME ZONE 'UTC') - interval '1 minute'`;
}
