import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { PostgresRateLimitStore, rateLimitKey, sweepExpiredRateLimits } from '../src/lib/rate-limit-store.js';
import { encryptSecret } from '../src/lib/secrets.js';
import { shopDayKey } from '../src/lib/time.js';
import { DAILY_FAILED_CODE_LIMIT } from '../src/modules/accounts/otp.service.js';
import { type MailMessage, setMailTransport } from '../src/modules/settings/mailer.js';
import { sweepSecurityAudit } from '../src/modules/security/audit.service.js';
import { app, createTestAdmin, prisma, resetDatabase, signIn, TEST_PASSWORD, type AdminAgent } from './helpers.js';

const ADMIN = '/api/v1/admin';
const NEW_PASSWORD = 'a-brand-new-Passphrase-2026';
const limitedApp = (limit: number, perEmailLimit: number) => createApp({ loginRateLimit: { limit, windowMs: 60_000, perEmailLimit } });
const login = (target: typeof app, email: string, password: string) => request(target).post(`${ADMIN}/auth/login`).send({ email, password });

beforeEach(async () => {
  await resetDatabase();
});

describe('persistent, shared rate limits', () => {
  it('counts simultaneous hits exactly once each (atomic upsert)', async () => {
    const store = new PostgresRateLimitStore('test:concurrency');
    store.init({ windowMs: 60_000 } as never);
    const results = await Promise.all(Array.from({ length: 40 }, () => store.increment('203.0.113.7')));
    expect(results.map((r) => r.totalHits).sort((a, b) => a - b)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
    expect((await prisma.rateLimitBucket.findFirstOrThrow()).hits).toBe(40);
  });

  it('stores only keyed HMAC-SHA256 digests, never the address or email', async () => {
    const store = new PostgresRateLimitStore('test:keys');
    store.init({ windowMs: 60_000 } as never);
    await store.increment('owner@example.test');
    await store.increment('198.51.100.23');
    const keys = (await prisma.rateLimitBucket.findMany()).map((row) => row.key);
    for (const key of keys) {
      expect(key).toMatch(/^[0-9a-f]{64}$/);
      expect(key).not.toContain('owner');
    }
    expect(keys).toContain(rateLimitKey('test:keys', 'owner@example.test'));
    // A different limiter gives a different digest for the same identifier.
    expect(rateLimitKey('other', 'owner@example.test')).not.toBe(rateLimitKey('test:keys', 'owner@example.test'));
  });

  it('starts a new window once the old one ends, and the sweep removes ended windows', async () => {
    const store = new PostgresRateLimitStore('test:window');
    store.init({ windowMs: 60_000 } as never);
    await store.increment('a');
    await store.increment('a');
    await prisma.$executeRaw`UPDATE "RateLimitBucket" SET "resetAt" = (now() AT TIME ZONE 'UTC') - interval '1 second'`;
    expect((await store.increment('a')).totalHits).toBe(1);
    await store.increment('b');
    await prisma.$executeRaw`UPDATE "RateLimitBucket" SET "resetAt" = (now() AT TIME ZONE 'UTC') - interval '5 minutes' WHERE "key" = ${rateLimitKey('test:window', 'b')}`;
    expect(await sweepExpiredRateLimits()).toBe(1);
    expect(await prisma.rateLimitBucket.count()).toBe(1);
  });

  it('keeps counting across a restart (a fresh app instance shares the count)', async () => {
    await createTestAdmin({ email: 'owner@example.test', role: 'SUPER_ADMIN' });
    const before = limitedApp(3, 100);
    for (let i = 0; i < 3; i += 1) expect((await login(before, 'owner@example.test', 'wrong-password')).status).toBe(401);
    const afterRestart = limitedApp(3, 100);
    expect((await login(afterRestart, 'owner@example.test', TEST_PASSWORD)).status).toBe(429);
  });

  it('refuses sign-in (503) instead of letting it through when the counters cannot be reached', async () => {
    await createTestAdmin({ email: 'owner@example.test', role: 'SUPER_ADMIN' });
    await prisma.$executeRawUnsafe('ALTER TABLE "RateLimitBucket" RENAME TO "RateLimitBucket_offline"');
    try {
      const response = await login(app, 'owner@example.test', TEST_PASSWORD);
      expect(response.status).toBe(503);
      expect(response.body.error.code).toBe('SERVICE_UNAVAILABLE');
      expect(response.headers['set-cookie']).toBeUndefined();
    } finally {
      await prisma.$executeRawUnsafe('ALTER TABLE "RateLimitBucket_offline" RENAME TO "RateLimitBucket"');
    }
  });
});

describe('staff sign-in, limited per email from any address', () => {
  it('locks an email after the limit, answers unknown emails the same way, and audits the first lock once', async () => {
    await createTestAdmin({ email: 'owner@example.test', role: 'SUPER_ADMIN' });
    const limited = limitedApp(100, 3);
    for (let i = 0; i < 3; i += 1) expect((await login(limited, 'owner@example.test', 'wrong-password')).status).toBe(401);
    const locked = await login(limited, 'owner@example.test', TEST_PASSWORD);
    expect(locked.status).toBe(429);
    expect((await login(limited, 'owner@example.test', TEST_PASSWORD)).status).toBe(429);
    const events = await prisma.securityAuditEvent.findMany({ where: { action: 'STAFF_LOGIN_LOCKED' } });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ targetEmail: 'owner@example.test', actorId: null });

    for (let i = 0; i < 3; i += 1) expect((await login(limited, 'nobody@example.test', 'wrong-password')).status).toBe(401);
    const unknown = await login(limited, 'nobody@example.test', 'wrong-password');
    expect(unknown.status).toBe(429);
    expect(unknown.body).toEqual(locked.body);
    expect(await prisma.securityAuditEvent.count({ where: { action: 'STAFF_LOGIN_LOCKED' } })).toBe(1);
  });

  it('counts failures at the panel and the rider app together', async () => {
    await createTestAdmin({ email: 'ravi@example.test', role: 'RIDER' });
    const limited = limitedApp(100, 3);
    await login(limited, 'ravi@example.test', 'wrong-password');
    await login(limited, 'ravi@example.test', 'wrong-password');
    await request(limited).post('/api/v1/rider/auth/login').send({ email: 'ravi@example.test', password: 'wrong-password' });
    expect((await request(limited).post('/api/v1/rider/auth/login').send({ email: 'ravi@example.test', password: TEST_PASSWORD })).status).toBe(429);
  });
});

describe('customer sign-in codes, limited per email per day', () => {
  let sent: MailMessage[];
  const latestCode = () => /\b(\d{6})\b/.exec(sent.at(-1)?.text ?? '')?.[1] ?? '';
  const email = 'buyer@example.test';
  const ask = () => request(app).post('/api/v1/auth/email-otp/request').send({ email });
  const check = (code: string) => request(app).post('/api/v1/auth/email-otp/verify').send({ email, code });
  const ageCodes = (ms: number) =>
    prisma.$executeRaw`UPDATE "EmailOtp" SET "createdAt" = "createdAt" - ${ms}::int * interval '1 millisecond'`;

  beforeEach(async () => {
    sent = [];
    setMailTransport(async (_config, message) => { sent.push(message); });
    await prisma.setting.createMany({ data: [
      { key: 'smtp.host', value: 'smtp.example.test' },
      { key: 'smtp.user', value: 'shop@example.test' },
      { key: 'smtp.password', value: encryptSecret('test-only-smtp-password'), isSecret: true },
    ] });
  });
  afterEach(() => setMailTransport(null));

  it('allows 20 wrong codes in 24 hours across new codes, then blocks checking and asking, until they age out', async () => {
    expect(DAILY_FAILED_CODE_LIMIT).toBe(20);
    for (let round = 0; round < 4; round += 1) {
      if (round > 0) await ageCodes(65 * 60 * 1000); // past the resend wait and the hourly cap, still within the day
      expect((await ask()).status).toBe(200);
      for (let attempt = 0; attempt < 5; attempt += 1) expect((await check('000000')).body.error.code).toBe('INVALID_OTP');
    }
    // A new code does not reset the day's count: both asking and checking are now refused.
    await ageCodes(65 * 60 * 1000);
    const refusedAsk = await ask();
    expect(refusedAsk.status).toBe(429);
    expect(refusedAsk.body.error.details).toMatchObject({ reason: 'DAILY_CODE_LIMIT' });
    expect(refusedAsk.body.error.details.retryAfterSeconds).toBeGreaterThan(0);
    const refusedCheck = await check(latestCode());
    expect(refusedCheck.status).toBe(429);
    expect(sent).toHaveLength(4);
    // Once the failures are more than a day old, codes work again.
    await ageCodes(24 * 60 * 60 * 1000);
    expect((await ask()).status).toBe(200);
    expect((await check(latestCode())).status).toBe(200);
  });
});

describe('the last active super admin', () => {
  async function twoSuperAdmins() {
    const a = await createTestAdmin({ email: 'a@example.test', name: 'A', role: 'SUPER_ADMIN' });
    const b = await createTestAdmin({ email: 'b@example.test', name: 'B', role: 'SUPER_ADMIN' });
    return { a, b, agentA: await signIn('a@example.test'), agentB: await signIn('b@example.test') };
  }

  for (const [label, change] of [['demote', { role: 'ADMIN' }], ['switch off', { isActive: false }]] as const) {
    it(`survives two super admins trying to ${label} each other at the same instant`, async () => {
      for (let round = 0; round < 3; round += 1) {
        await prisma.adminUser.updateMany({ data: { role: 'SUPER_ADMIN', isActive: true } });
        const { a, b, agentA, agentB } = round === 0 ? await twoSuperAdmins() : await (async () => {
          const rows = await prisma.adminUser.findMany({ orderBy: { email: 'asc' } });
          return { a: rows[0]!, b: rows[1]!, agentA: await signIn('a@example.test'), agentB: await signIn('b@example.test') };
        })();
        const results = await Promise.all([
          agentA.patch(`${ADMIN}/staff/${b.id}`).send({ currentPassword: TEST_PASSWORD, ...change }),
          agentB.patch(`${ADMIN}/staff/${a.id}`).send({ currentPassword: TEST_PASSWORD, ...change }),
        ]);
        expect(results.filter((r) => r.status === 200)).toHaveLength(1);
        expect(results.every((r) => [200, 401, 409].includes(r.status))).toBe(true);
        expect(await prisma.adminUser.count({ where: { role: 'SUPER_ADMIN', isActive: true } })).toBe(1);
      }
    });
  }
});

describe('password re-entry for powerful staff actions', () => {
  let owner: AdminAgent;
  let helperId: string;
  beforeEach(async () => {
    await createTestAdmin({ email: 'owner@example.test', name: 'Owner', role: 'SUPER_ADMIN' });
    helperId = (await createTestAdmin({ email: 'helper@example.test', name: 'Helper', role: 'ADMIN' })).id;
    owner = await signIn('owner@example.test');
  });

  it('is required to create, change a role, switch off or on, and reset, but not to rename', async () => {
    const create = await owner.post(`${ADMIN}/staff`).send({ name: 'New', email: 'new@example.test', password: NEW_PASSWORD });
    expect(create.status).toBe(400);
    expect(create.body.error.code).toBe('REAUTH_REQUIRED');
    for (const body of [{ role: 'SUPER_ADMIN' }, { isActive: false }]) {
      expect((await owner.patch(`${ADMIN}/staff/${helperId}`).send(body)).body.error.code).toBe('REAUTH_REQUIRED');
    }
    expect((await owner.post(`${ADMIN}/staff/${helperId}/reset-password`).send({ newPassword: NEW_PASSWORD })).body.error.code).toBe('REAUTH_REQUIRED');
    expect((await owner.patch(`${ADMIN}/staff/${helperId}`).send({ name: 'Helper Two' })).status).toBe(200);
    expect((await prisma.adminUser.findUniqueOrThrow({ where: { id: helperId } })).role).toBe('ADMIN');
  });

  it('refuses a wrong password, audits it, and stops guessing after 10 wrong passwords (with change-password)', async () => {
    const wrong = await owner.patch(`${ADMIN}/staff/${helperId}`).send({ currentPassword: 'not-my-password', role: 'SUPER_ADMIN' });
    expect(wrong.status).toBe(422);
    expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');
    expect((await prisma.adminUser.findUniqueOrThrow({ where: { id: helperId } })).role).toBe('ADMIN');
    expect(await prisma.securityAuditEvent.count({ where: { action: 'REAUTH_FAILED' } })).toBe(1);
    for (let i = 0; i < 5; i += 1) {
      await owner.post(`${ADMIN}/staff/${helperId}/reset-password`).send({ currentPassword: 'not-my-password', newPassword: NEW_PASSWORD });
    }
    for (let i = 0; i < 4; i += 1) {
      await owner.post(`${ADMIN}/auth/change-password`).send({ currentPassword: 'not-my-password', newPassword: NEW_PASSWORD });
    }
    // Ten wrong passwords in all: even the right one is now refused for a while.
    const blocked = await owner.patch(`${ADMIN}/staff/${helperId}`).send({ currentPassword: TEST_PASSWORD, role: 'SUPER_ADMIN' });
    expect(blocked.status).toBe(429);
    expect((await prisma.adminUser.findUniqueOrThrow({ where: { id: helperId } })).role).toBe('ADMIN');
  });
});

describe('sessions end at once', () => {
  it('when a role changes: the panel session and the rider app token alike', async () => {
    await createTestAdmin({ email: 'owner@example.test', role: 'SUPER_ADMIN' });
    const ravi = await createTestAdmin({ email: 'ravi@example.test', name: 'Ravi', role: 'RIDER' });
    const owner = await signIn('owner@example.test');
    const raviPanel = await signIn('ravi@example.test');
    const token = (await request(app).post('/api/v1/rider/auth/login').send({ email: 'ravi@example.test', password: TEST_PASSWORD })).body.data.token as string;
    expect((await request(app).get('/api/v1/rider/today').set('Authorization', `Bearer ${token}`)).status).toBe(200);

    expect((await owner.patch(`${ADMIN}/staff/${ravi.id}`).send({ currentPassword: TEST_PASSWORD, role: 'ADMIN' })).status).toBe(200);
    expect((await raviPanel.get(`${ADMIN}/auth/me`)).status).toBe(401);
    expect((await request(app).get('/api/v1/rider/today').set('Authorization', `Bearer ${token}`)).status).toBe(401);
    expect(await prisma.adminSession.count({ where: { adminUserId: ravi.id } })).toBe(0);
  });

  it('when an account is switched off or its password is reset', async () => {
    await createTestAdmin({ email: 'owner@example.test', role: 'SUPER_ADMIN' });
    const helper = await createTestAdmin({ email: 'helper@example.test', name: 'Helper', role: 'ADMIN' });
    const owner = await signIn('owner@example.test');
    const first = await signIn('helper@example.test');
    expect((await owner.post(`${ADMIN}/staff/${helper.id}/reset-password`).send({ currentPassword: TEST_PASSWORD, newPassword: NEW_PASSWORD })).status).toBe(200);
    expect((await first.get(`${ADMIN}/auth/me`)).status).toBe(401);
    const second = request.agent(app);
    expect((await second.post(`${ADMIN}/auth/login`).send({ email: 'helper@example.test', password: NEW_PASSWORD })).status).toBe(200);
    expect((await owner.patch(`${ADMIN}/staff/${helper.id}`).send({ currentPassword: TEST_PASSWORD, isActive: false })).status).toBe(200);
    expect((await second.get(`${ADMIN}/auth/me`)).status).toBe(401);
  });
});

describe('the security audit log', () => {
  it('records each staff action with who, what and before/after, and never a credential', async () => {
    await createTestAdmin({ email: 'owner@example.test', name: 'Owner', role: 'SUPER_ADMIN' });
    const owner = await signIn('owner@example.test');
    const created = await owner.post(`${ADMIN}/staff`).send({ currentPassword: TEST_PASSWORD, name: 'Asha', email: 'asha@example.test', password: NEW_PASSWORD, role: 'ADMIN' });
    const id = created.body.data.id as string;
    await owner.patch(`${ADMIN}/staff/${id}`).send({ currentPassword: TEST_PASSWORD, role: 'SUPER_ADMIN' });
    await owner.patch(`${ADMIN}/staff/${id}`).send({ currentPassword: TEST_PASSWORD, isActive: false });
    await owner.patch(`${ADMIN}/staff/${id}`).send({ currentPassword: TEST_PASSWORD, isActive: true });
    await owner.post(`${ADMIN}/staff/${id}/reset-password`).send({ currentPassword: TEST_PASSWORD, newPassword: 'another-Long-Passphrase-77' });
    await owner.post(`${ADMIN}/auth/change-password`).send({ currentPassword: TEST_PASSWORD, newPassword: 'owners-New-Passphrase-2026' });

    const events = await prisma.securityAuditEvent.findMany({ orderBy: { createdAt: 'asc' } });
    expect(events.map((e) => e.action)).toEqual([
      'STAFF_CREATED', 'STAFF_ROLE_CHANGED', 'STAFF_DEACTIVATED', 'STAFF_REACTIVATED', 'STAFF_PASSWORD_RESET', 'OWN_PASSWORD_CHANGED',
    ]);
    expect(events[1]).toMatchObject({ actorName: 'Owner', actorRole: 'SUPER_ADMIN', targetEmail: 'asha@example.test', details: { from: 'ADMIN', to: 'SUPER_ADMIN', signedOut: true } });
    expect(events[0]!.ipAddress).toBeTruthy();
    const everything = JSON.stringify(events);
    for (const secret of [TEST_PASSWORD, NEW_PASSWORD, 'another-Long-Passphrase-77', 'owners-New-Passphrase-2026']) {
      expect(everything).not.toContain(secret);
    }
    const tokens = await prisma.adminSession.findMany({ select: { tokenHash: true } });
    for (const { tokenHash } of tokens) expect(everything).not.toContain(tokenHash);
  });

  it('cannot be changed or removed, except entries past retention by the sweep', async () => {
    const make = (daysAgo: number) =>
      prisma.securityAuditEvent.create({ data: { action: 'STAFF_CREATED', createdAt: new Date(Date.now() - daysAgo * 86_400_000) } });
    const recent = await make(0);
    await expect(prisma.securityAuditEvent.update({ where: { id: recent.id }, data: { actorName: 'Someone else' } })).rejects.toThrow(/permanent/);
    await expect(prisma.securityAuditEvent.delete({ where: { id: recent.id } })).rejects.toThrow(/retention sweep/);
    await expect(prisma.$executeRawUnsafe('TRUNCATE "SecurityAuditEvent"')).rejects.toThrow(/cannot be truncated/);
    // Even with the sweep switch on, nothing newer than 30 days can be removed.
    await expect(prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('doorkart.audit_retention_sweep', 'on', true)`;
      await tx.$executeRaw`DELETE FROM "SecurityAuditEvent" WHERE "id" = ${recent.id}`;
    })).rejects.toThrow(/after 30 days/);

    await make(400);
    await make(40);
    expect(await sweepSecurityAudit(365)).toBe(1);
    // A retention below 30 days is raised to 30.
    expect(await sweepSecurityAudit(5)).toBe(1);
    expect((await prisma.securityAuditEvent.findMany()).map((e) => e.id)).toEqual([recent.id]);
  });

  it('is readable by super admins only, a page at a time, with date, action and staff filters', async () => {
    await createTestAdmin({ email: 'owner@example.test', name: 'Owner', role: 'SUPER_ADMIN' });
    const helper = await createTestAdmin({ email: 'helper@example.test', name: 'Helper', role: 'ADMIN' });
    await createTestAdmin({ email: 'ravi@example.test', name: 'Ravi', role: 'RIDER' });
    const owner = await signIn('owner@example.test');
    await owner.post(`${ADMIN}/staff`).send({ currentPassword: TEST_PASSWORD, name: 'Asha', email: 'asha@example.test', password: NEW_PASSWORD });
    await owner.patch(`${ADMIN}/staff/${helper.id}`).send({ currentPassword: TEST_PASSWORD, role: 'SUPER_ADMIN' });
    await owner.patch(`${ADMIN}/staff/${helper.id}`).send({ currentPassword: 'wrong-password', isActive: false });

    expect((await (await signIn('ravi@example.test')).get(`${ADMIN}/security-events`)).status).toBe(403);
    const all = await owner.get(`${ADMIN}/security-events?limit=2`);
    expect(all.status).toBe(200);
    expect(all.headers['cache-control']).toBe('no-store');
    expect(all.body.data.pagination).toMatchObject({ page: 1, limit: 2, total: 3, totalPages: 2 });
    expect(all.body.data.items[0].action).toBe('REAUTH_FAILED');
    expect((await owner.get(`${ADMIN}/security-events?action=STAFF_CREATED`)).body.data.items).toHaveLength(1);
    expect((await owner.get(`${ADMIN}/security-events?staffId=${helper.id}`)).body.data.items.map((e: { action: string }) => e.action)).toEqual(['STAFF_ROLE_CHANGED']);
    const today = shopDayKey(new Date());
    expect((await owner.get(`${ADMIN}/security-events?from=${today}&to=${today}`)).body.data.pagination.total).toBe(3);
    expect((await owner.get(`${ADMIN}/security-events?from=2020-01-01&to=2020-01-02`)).body.data.pagination.total).toBe(0);
    expect((await owner.get(`${ADMIN}/security-events?action=DROP_TABLE`)).status).toBe(400);
    // The helper is a super admin now, but was signed out by the change; a new admin cannot read it.
    const plain = await createTestAdmin({ email: 'plain@example.test', name: 'Plain', role: 'ADMIN' });
    expect(plain.role).toBe('ADMIN');
    expect((await (await signIn('plain@example.test')).get(`${ADMIN}/security-events`)).status).toBe(403);
  });
});

describe('production settings refuse to start unsafely', () => {
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href;
  const envModule = pathToFileURL(path.resolve('src/config/env.ts')).href;
  function start(vars: Record<string, string>) {
    // A folder with no .env, so only these variables apply.
    const cwd = mkdtempSync(path.join(os.tmpdir(), 'doorkart-env-'));
    try {
      const result = spawnSync(process.execPath, ['--import', tsx, '--input-type=module', '-e', `await import(${JSON.stringify(envModule)}); console.log('STARTED');`], {
        cwd, encoding: 'utf8', timeout: 60_000,
        env: { PATH: process.env['PATH'] ?? '', SYSTEMROOT: process.env['SYSTEMROOT'] ?? '', DATABASE_URL: 'postgresql://user:real-password@localhost:5432/db', ...vars },
      });
      return { code: result.status, output: `${result.stdout}${result.stderr}` };
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
  const key = Buffer.alloc(32, 7).toString('base64');

  it('needs NODE_ENV stated, and production needs CORS_ORIGINS and SECRETS_KEY', () => {
    const noMode = start({});
    expect(noMode.code).toBe(1);
    expect(noMode.output).toMatch(/NODE_ENV/);
    const bare = start({ NODE_ENV: 'production' });
    expect(bare.code).toBe(1);
    expect(bare.output).toMatch(/CORS_ORIGINS/);
    expect(bare.output).toMatch(/SECRETS_KEY/);
    expect(bare.output).not.toContain('real-password');
    const ready = start({ NODE_ENV: 'production', CORS_ORIGINS: 'https://admin.example.test', SECRETS_KEY: key });
    expect(ready.output).toContain('STARTED');
    expect(start({ NODE_ENV: 'development' }).output).toContain('STARTED');
  }, 120_000);
});
