import 'dotenv/config';

import path from 'node:path';

import { z } from 'zod';

const envSchema = z.object({
  /**
   * Required, with no default: a server that silently fell back to development would accept requests
   * from any website and show internal errors. Set it to "production" on a real server.
   */
  NODE_ENV: z.enum(['development', 'test', 'production'], {
    error: 'set NODE_ENV to "development", "test" or "production" (it has no default)',
  }),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  CORS_ORIGINS: z.string().default(''),
  /** How long an admin stays signed in. There is no sliding extension: after this, sign in again. */
  ADMIN_SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(12),
  /**
   * How many reverse proxies sit in front of the API (0 when none). Needed so the login
   * rate limit sees each visitor's address rather than the proxy's.
   */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),
  /** Where uploaded product pictures and videos are stored. Relative paths start at the Backend folder. */
  UPLOAD_DIR: z.string().trim().min(1).default('uploads'),
  /**
   * The master key for secrets kept in the database (the email password) and for sign-in code
   * hashes: 32 random bytes, base64. Create one with `npm run secrets:key`. Losing or changing it
   * makes saved secrets unreadable, so the admin would have to enter them again.
   */
  SECRETS_KEY: z.string().trim().default(''),
  /** Serves Swagger UI at /docs. On by default except in production, where it must be switched on deliberately. */
  API_DOCS_ENABLED: z.enum(['true', 'false']).optional(),
  /** Days to keep security audit entries (at least 30; the database refuses to remove anything newer). */
  AUDIT_RETENTION_DAYS: z.coerce.number().int().min(30).max(3650).default(365),
  /**
   * Requests per minute one address may make to the public catalogue (products, categories, brands, shop
   * details, delivery areas, public reviews). Counted in each server's memory; 0 switches it off.
   */
  CATALOG_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(0).max(100_000).default(300),
});

function parseSecretsKey(value: string): Buffer | null {
  if (value === '') {
    return null;
  }
  const key = Buffer.from(value, 'base64');
  if (key.length !== 32) {
    console.error(
      'Invalid environment configuration:\n  SECRETS_KEY: must be 32 random bytes, base64 (run `npm run secrets:key`)'
    );
    process.exit(1);
  }
  return key;
}

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  // Only variable names and reasons are printed, never the values themselves.
  const problems = parsed.error.issues.map((issue) => `  ${issue.path.join('.')}: ${issue.message}`);
  console.error(`Invalid environment configuration:\n${problems.join('\n')}`);
  process.exit(1);
}

// The password in the local Docker files is public, so it must never guard a real shop.
if (parsed.data.NODE_ENV === 'production' && parsed.data.DATABASE_URL.includes(':buynest-local@')) {
  console.error('Invalid environment configuration:\n  DATABASE_URL: set a real database password for production');
  process.exit(1);
}

// Production must never run with the permissive development fallbacks.
if (parsed.data.NODE_ENV === 'production') {
  const missing: string[] = [];
  if (parsed.data.CORS_ORIGINS.trim() === '') missing.push('CORS_ORIGINS: list the admin panel\'s address(es), e.g. https://admin.example.com');
  if (parsed.data.SECRETS_KEY === '') missing.push('SECRETS_KEY: create one with `npm run secrets:key`');
  if (missing.length) {
    console.error(`Invalid environment configuration for production:\n  ${missing.join('\n  ')}`);
    process.exit(1);
  }
}

const secretsKey = parseSecretsKey(parsed.data.SECRETS_KEY);

export const env = {
  nodeEnv: parsed.data.NODE_ENV,
  isProduction: parsed.data.NODE_ENV === 'production',
  isTest: parsed.data.NODE_ENV === 'test',
  port: parsed.data.PORT,
  databaseUrl: parsed.data.DATABASE_URL,
  corsOrigins: parsed.data.CORS_ORIGINS.split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
  adminSessionTtlMs: parsed.data.ADMIN_SESSION_TTL_HOURS * 60 * 60 * 1000,
  trustProxyHops: parsed.data.TRUST_PROXY_HOPS,
  uploadDir: path.resolve(parsed.data.UPLOAD_DIR),
  secretsKey: secretsKey,
  apiDocsEnabled: (parsed.data.API_DOCS_ENABLED ?? (parsed.data.NODE_ENV === 'production' ? 'false' : 'true')) === 'true',
  auditRetentionDays: parsed.data.AUDIT_RETENTION_DAYS,
  catalogRateLimitPerMinute: parsed.data.CATALOG_RATE_LIMIT_PER_MINUTE,
};

/** One line describing the running configuration, with no secret values, printed at start. */
export function describeEnvironment(): string {
  return [
    `mode=${env.nodeEnv}`,
    `trustedProxies=${env.trustProxyHops}`,
    `allowedOrigins=${env.corsOrigins.length}`,
    `secretsKey=${env.secretsKey ? 'set' : 'missing'}`,
    `apiDocs=${env.apiDocsEnabled ? 'on' : 'off'}`,
    `auditRetentionDays=${env.auditRetentionDays}`,
    `catalogLimit=${env.catalogRateLimitPerMinute ? `${env.catalogRateLimitPerMinute}/min` : 'off'}`,
  ].join(' ');
}
