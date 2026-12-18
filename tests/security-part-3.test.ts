import { createHash, randomUUID } from 'node:crypto';

import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';
import { rateLimitKey } from '../src/lib/rate-limit-store.js';
import { describeError, redact } from '../src/lib/safe-log.js';
import { encryptSecret } from '../src/lib/secrets.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import { autoCancelNote, cancelStaleOrders } from '../src/modules/orders/auto-cancel.js';
import { AUTO_CANCEL_SINCE_KEY } from '../src/modules/settings/settings.service.js';
import {
  app,
  createTestAdmin,
  createTestBuyer,
  type Fixtures,
  getStock,
  orderPayload,
  prisma,
  resetDatabase,
  seedFixtures,
  signIn,
  TEST_PASSWORD,
} from './helpers.js';

const ADMIN = '/api/v1/admin';
const TOKEN_HEADER = 'x-tracking-token';
const HOUR = 60 * 60 * 1000;

let fixtures: Fixtures;

beforeEach(async () => {
  await resetDatabase();
  fixtures = await seedFixtures();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Places an order as a signed-in customer; returns what a test needs to act on it. */
async function placeOrder(quantity = 1) {
  const buyer = await createTestBuyer();
  const response = await request(app)
    .post('/api/v1/orders')
    .auth(buyer.token, { type: 'bearer' })
    .send(orderPayload({ deliveryAreaId: fixtures.areas.standard.id, items: [{ productId: fixtures.products.notebook.id, quantity }] }));
  expect(response.status).toBe(201);
  const order = await prisma.order.findUniqueOrThrow({ where: { orderNumber: response.body.data.orderNumber } });
  return { id: order.id, orderNumber: order.orderNumber, trackingToken: response.body.data.trackingToken as string, buyerToken: buyer.token };
}

const ageOrder = (id: string, hours: number) => prisma.order.update({ where: { id }, data: { createdAt: new Date(Date.now() - hours * HOUR) } });

// ------------------------------------------------------------------------------------------------
describe('error logs and error references', () => {
  it('masks personal data and credentials, keeping class, code, table/field names and stack frames', () => {
    const error = Object.assign(
      new Error(
        'insert failed for "Asha Verma" asha@example.test 9876543210 Key (email)=(asha@example.test) token k3Jx9vQ2mW7nB5tR8yD1fH4pL6sZ0aCe ' +
          'postgres://app:hunter2@db:5432/shop Bearer abc.def.ghi password=Sup3r-secret\nsecond line with more data'
      ),
      { code: 'P2002', meta: { modelName: 'Account', target: ['email'] } }
    );
    const text = describeError(error);
    for (const secret of ['Asha Verma', 'asha@example.test', '9876543210', 'k3Jx9vQ2mW7nB5tR8yD1fH4pL6sZ0aCe', 'hunter2', 'abc.def.ghi', 'Sup3r-secret', 'second line']) {
      expect(text).not.toContain(secret);
    }
    expect(text).toMatch(/^Error \[P2002\] model=Account fields=email: insert failed for/);
    expect(text).toContain('postgres://<credentials>@db');
    expect(text.split('\n').slice(1).every((line) => line.trim().startsWith('at '))).toBe(true);
    expect(describeError('just a string')).toBe('non-error value (string)');
    expect(redact('x'.repeat(500)).length).toBeLessThanOrEqual(200);
  });

  it('masks what a real database error repeats (a duplicate email)', async () => {
    await prisma.account.create({ data: { email: 'private.person@example.test' } });
    const failure = await prisma.account.create({ data: { email: 'private.person@example.test' } }).catch((error: unknown) => error);
    const text = describeError(failure);
    expect(text).not.toContain('private.person');
    expect(text).toContain('P2002');
  });

  it('answers 500 with a reference that is also on the log line, and logs no customer data', async () => {
    const logged: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' ')));
    const boom = express();
    boom.get('/api/v1/orders/:orderNumber', () => {
      throw new Error('could not load order for ravi.kumar@example.test, phone 9876543210, token k3Jx9vQ2mW7nB5tR8yD1fH4pL6sZ0aCe');
    });
    boom.use(errorHandler);

    const response = await request(boom).get('/api/v1/orders/DK-20261218-1001?token=k3Jx9vQ2mW7nB5tR8yD1fH4pL6sZ0aCe').set(TOKEN_HEADER, 'k3Jx9vQ2mW7nB5tR8yD1fH4pL6sZ0aCe');
    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('INTERNAL_ERROR');
    const reference: string = response.body.error.details.reference;
    expect(reference).toMatch(/^[0-9A-F]{8}$/);
    expect(response.body.error.message).toContain(reference);
    const body = JSON.stringify(response.body);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain(`ref=${reference}`);
    for (const text of [body, logged[0] ?? '']) {
      expect(text).not.toContain('ravi.kumar');
      expect(text).not.toContain('9876543210');
      expect(text).not.toContain('k3Jx9vQ2mW7nB5tR8yD1fH4pL6sZ0aCe');
    }
  });
});

// ------------------------------------------------------------------------------------------------
describe('page caps and public request limits', () => {
  it('refuses page numbers beyond 10,000 with a 400, on public and admin lists', async () => {
    expect((await request(app).get('/api/v1/products?page=10000')).status).toBe(200);
    const tooFar = await request(app).get('/api/v1/products?page=10001');
    expect(tooFar.status).toBe(400);
    expect(tooFar.body.error.code).toBe('VALIDATION_ERROR');
    await createTestAdmin({ role: 'SUPER_ADMIN' });
    const agent = await signIn();
    expect((await agent.get(`${ADMIN}/orders?page=99999999999`)).status).toBe(400);
  });

  it('limits the public catalogue per address, in memory only, without counting other routes', async () => {
    const limited = createApp({ catalogRateLimit: { limit: 3, windowMs: 60_000 }, trackingRateLimit: null });
    for (const path of ['/api/v1/categories', '/api/v1/products', '/api/v1/shop']) {
      expect((await request(limited).get(path)).status).toBe(200);
    }
    const refused = await request(limited).get('/api/v1/delivery-areas');
    expect(refused.status).toBe(429);
    expect(refused.body.error.code).toBe('TOO_MANY_REQUESTS');
    expect((await request(limited).get(`/api/v1/products/${fixtures.products.notebook.id}/reviews`)).status).toBe(429);
    // Not counted: sign-in configuration, health. And nothing is written to the database.
    expect((await request(limited).get('/api/v1/auth/config')).status).toBe(200);
    expect((await request(limited).get('/health')).status).toBe(200);
    expect(await prisma.rateLimitBucket.count()).toBe(0);
    // A new process starts counting again: this limit is per instance by design.
    expect((await request(createApp({ catalogRateLimit: { limit: 3, windowMs: 60_000 } })).get('/api/v1/categories')).status).toBe(200);
  });

  it('limits failed tracking-link lookups per address in the database; correct lookups do not count', async () => {
    const placed = await placeOrder();
    const limited = createApp({ trackingRateLimit: { limit: 3, windowMs: 60_000 }, catalogRateLimit: null });
    const track = (target: typeof limited, token: string, orderNumber = placed.orderNumber) =>
      request(target).get(`/api/v1/orders/${orderNumber}`).set(TOKEN_HEADER, token);

    for (let i = 0; i < 5; i += 1) expect((await track(limited, placed.trackingToken)).status).toBe(200);
    expect((await track(limited, 'wrong-token')).status).toBe(403);
    expect((await track(limited, placed.trackingToken, 'DK-20200101-1001')).status).toBe(404);
    expect((await request(limited).post(`/api/v1/orders/${placed.orderNumber}/cancel`).set(TOKEN_HEADER, 'wrong-token')).status).toBe(403);
    // Three misses: the next request from this address is refused, by this instance and by a fresh one.
    expect((await track(limited, 'wrong-again')).status).toBe(429);
    expect((await track(createApp({ trackingRateLimit: { limit: 3, windowMs: 60_000 } }), placed.trackingToken)).status).toBe(429);
    const keys = (await prisma.rateLimitBucket.findMany()).map((row) => row.key);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^[0-9a-f]{64}$/);
    // Placing orders is not behind this limit.
    const buyer = await createTestBuyer();
    const another = await request(limited).post('/api/v1/orders').auth(buyer.token, { type: 'bearer' })
      .send(orderPayload({ deliveryAreaId: fixtures.areas.standard.id, items: [{ productId: fixtures.products.pencil.id, quantity: 1 }] }));
    expect(another.status).toBe(201);
  });
});

// ------------------------------------------------------------------------------------------------
describe('hashed tracking tokens', () => {
  it('stores only the SHA-256 of the token, and the token still opens and cancels the order', async () => {
    const placed = await placeOrder();
    const row = await prisma.order.findUniqueOrThrow({ where: { id: placed.id } });
    expect(row.trackingTokenHash).toBe(createHash('sha256').update(placed.trackingToken, 'utf8').digest('hex'));
    expect(JSON.stringify(row)).not.toContain(placed.trackingToken);

    const read = await request(app).get(`/api/v1/orders/${placed.orderNumber}`).set(TOKEN_HEADER, placed.trackingToken);
    expect(read.status).toBe(200);
    expect(JSON.stringify(read.body)).not.toContain(placed.trackingToken);
    expect(JSON.stringify(read.body)).not.toContain(row.trackingTokenHash);
    expect((await request(app).get(`/api/v1/orders/${placed.orderNumber}`).set(TOKEN_HEADER, row.trackingTokenHash)).status).toBe(403);
    const cancel = await request(app).post(`/api/v1/orders/${placed.orderNumber}/cancel`).set(TOKEN_HEADER, placed.trackingToken);
    expect(cancel.status).toBe(200);
    expect(cancel.body.data.orderStatus).toBe('CANCELLED');
  });

  it('keeps links issued before the migration working (the migration hashes them the same way)', async () => {
    const placed = await placeOrder();
    const legacyToken = 'Legacy_Token-issued-before-hashing_01';
    // Exactly the expression the migration ran over the old plain-text column.
    await prisma.$executeRaw`UPDATE "Order" SET "trackingTokenHash" = encode(sha256(convert_to(${legacyToken}::text, 'UTF8')), 'hex') WHERE "id" = ${placed.id}`;
    expect((await request(app).get(`/api/v1/orders/${placed.orderNumber}`).set(TOKEN_HEADER, legacyToken)).status).toBe(200);
    expect((await request(app).get(`/api/v1/orders/${placed.orderNumber}`).set(TOKEN_HEADER, placed.trackingToken)).status).toBe(403);
  });

  it('never shows the hash in admin responses', async () => {
    const placed = await placeOrder();
    const { trackingTokenHash } = await prisma.order.findUniqueOrThrow({ where: { id: placed.id } });
    await createTestAdmin({ role: 'SUPER_ADMIN' });
    const agent = await signIn();
    const detail = await agent.get(`${ADMIN}/orders/${placed.id}`);
    const list = await agent.get(`${ADMIN}/orders`);
    for (const response of [detail, list]) {
      expect(response.status).toBe(200);
      expect(JSON.stringify(response.body)).not.toContain(trackingTokenHash);
      expect(JSON.stringify(response.body)).not.toContain(placed.trackingToken);
    }
  });
});

// ------------------------------------------------------------------------------------------------
describe('automatic cancellation of unconfirmed orders', () => {
  const cancelledEvents = (orderId: string) => prisma.notificationEvent.count({ where: { entityId: orderId, eventKey: 'ORDER_CANCELLED' } });

  it('cancels an unpaid order waiting past 48 hours, exactly as the shop would, and labels it', async () => {
    const placed = await placeOrder(2);
    const fresh = await placeOrder(1);
    await ageOrder(placed.id, 49);
    await ageOrder(fresh.id, 47);
    expect((await getStock(fixtures.products.notebook.id)).reservedQuantity).toBe(3);

    expect(await cancelStaleOrders()).toBe(1);

    const order = await prisma.order.findUniqueOrThrow({ where: { id: placed.id }, include: { statusHistory: true } });
    expect(order.orderStatus).toBe('CANCELLED');
    expect(order.cancelledAt).not.toBeNull();
    const last = order.statusHistory.at(-1);
    expect(last).toMatchObject({ status: 'CANCELLED', isAutomatic: true, adminUserId: null, note: autoCancelNote(48) });
    expect((await getStock(fixtures.products.notebook.id)).reservedQuantity).toBe(1);
    const releases = await prisma.inventoryTransaction.findMany({ where: { orderId: placed.id, type: 'RELEASE' } });
    expect(releases).toHaveLength(1);
    expect(releases[0]).toMatchObject({ quantity: 2, note: autoCancelNote(48), adminUserId: null });
    expect(await cancelledEvents(placed.id)).toBe(1);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: fresh.id } })).orderStatus).toBe('PLACED');

    // The customer sees a shop cancellation with the reason; the panel sees "expired".
    const mine = await request(app).get(`/api/v1/account/orders/${placed.orderNumber}`).auth(placed.buyerToken, { type: 'bearer' });
    expect(mine.body.data.cancelledBy).toBe('SHOP');
    expect(mine.body.data.statusHistory.at(-1).note).toBe(autoCancelNote(48));
    await createTestAdmin({ role: 'SUPER_ADMIN' });
    const agent = await signIn();
    const detail = await agent.get(`${ADMIN}/orders/${placed.id}`);
    expect(detail.body.data.cancelledBy).toBe('EXPIRED');
    expect(detail.body.data.statusHistory.at(-1)).toMatchObject({ automatic: true, changedBy: null });
    const expired = await agent.get(`${ADMIN}/orders?closedBy=expired`);
    expect(expired.body.data.items.map((item: { id: string }) => item.id)).toEqual([placed.id]);
    expect(expired.body.data.items[0].statusHistory.at(-1)).toMatchObject({ byCustomer: false, automatic: true });
    expect((await agent.get(`${ADMIN}/orders?closedBy=customer`)).body.data.items).toHaveLength(0);

    // Running again changes nothing.
    expect(await cancelStaleOrders()).toBe(0);
    expect(await cancelledEvents(placed.id)).toBe(1);
  });

  it('never cancels an order with any payment recorded, even one later reversed', async () => {
    const partlyPaid = await placeOrder();
    const reversed = await placeOrder();
    await createTestAdmin({ role: 'SUPER_ADMIN' });
    const agent = await signIn();
    expect((await agent.post(`${ADMIN}/orders/${partlyPaid.id}/payments`).send({ requestId: randomUUID(), amountPaise: 5000, method: 'UPI' })).status).toBe(200);
    const paid = await agent.post(`${ADMIN}/orders/${reversed.id}/payments`).send({ requestId: randomUUID(), amountPaise: 5000, method: 'UPI' });
    const paymentId: string = (await prisma.orderPayment.findFirstOrThrow({ where: { orderId: reversed.id } })).id;
    expect(paid.status).toBe(200);
    expect((await agent.post(`${ADMIN}/orders/${reversed.id}/payments/${paymentId}/reverse`).send({ requestId: randomUUID(), reason: 'Recorded on the wrong order' })).status).toBe(200);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: reversed.id } })).amountPaidPaise).toBe(0);
    await ageOrder(partlyPaid.id, 100);
    await ageOrder(reversed.id, 100);

    expect(await cancelStaleOrders()).toBe(0);
    for (const id of [partlyPaid.id, reversed.id]) {
      expect((await prisma.order.findUniqueOrThrow({ where: { id } })).orderStatus).toBe('PLACED');
    }
  });

  it('follows Settings: off cancels nothing, the hours are honoured, and any change restarts the clock', async () => {
    const placed = await placeOrder();
    await ageOrder(placed.id, 30);
    await createTestAdmin({ role: 'SUPER_ADMIN' });
    const agent = await signIn();

    expect(await cancelStaleOrders()).toBe(0); // 30 h < 48 h
    const change = await agent.patch(`${ADMIN}/settings`).send({ changes: { 'orders.autoCancelHours': '24' } });
    expect(change.status).toBe(200);
    // Changing the time never cancels at once: the order now gets a full 24 hours from the change.
    expect(await cancelStaleOrders()).toBe(0);
    expect(await cancelStaleOrders(new Date(Date.now() + 25 * HOUR))).toBe(1);

    const second = await placeOrder();
    await ageOrder(second.id, 100);
    await agent.patch(`${ADMIN}/settings`).send({ changes: { 'orders.autoCancelEnabled': 'false' } });
    expect(await cancelStaleOrders(new Date(Date.now() + 1000 * HOUR))).toBe(0);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: second.id } })).orderStatus).toBe('PLACED');

    // Out-of-range hours are refused.
    expect((await agent.patch(`${ADMIN}/settings`).send({ changes: { 'orders.autoCancelHours': '2' } })).status).toBe(400);
    expect((await agent.patch(`${ADMIN}/settings`).send({ changes: { 'orders.autoCancelHours': '721' } })).status).toBe(400);
  });

  it('does not cancel orders already waiting when it is first deployed (the migration starts the clock)', async () => {
    const placed = await placeOrder();
    await ageOrder(placed.id, 500);
    await prisma.setting.create({ data: { key: AUTO_CANCEL_SINCE_KEY, value: new Date().toISOString() } });
    expect(await cancelStaleOrders()).toBe(0);
    expect(await cancelStaleOrders(new Date(Date.now() + 49 * HOUR))).toBe(1);
  });

  it('cancels exactly once when several servers run at the same moment', async () => {
    const placed = await placeOrder(3);
    await ageOrder(placed.id, 49);
    const results = await Promise.all(Array.from({ length: 6 }, () => cancelStaleOrders()));
    expect(results.reduce((sum, n) => sum + n, 0)).toBe(1);
    expect((await getStock(fixtures.products.notebook.id)).reservedQuantity).toBe(0);
    expect(await prisma.inventoryTransaction.count({ where: { orderId: placed.id, type: 'RELEASE' } })).toBe(1);
    expect(await prisma.orderStatusHistory.count({ where: { orderId: placed.id, status: 'CANCELLED' } })).toBe(1);
    expect(await cancelledEvents(placed.id)).toBe(1);
  });

  it('racing the shop confirming, a payment being recorded, or the customer cancelling: one outcome only', async () => {
    await createTestAdmin({ role: 'SUPER_ADMIN' });
    const agent = await signIn();
    for (let round = 0; round < 3; round += 1) {
      const toConfirm = await placeOrder();
      const toPay = await placeOrder();
      const toCancel = await placeOrder();
      for (const order of [toConfirm, toPay, toCancel]) await ageOrder(order.id, 49);

      const [confirm, pay, customerCancel] = await Promise.all([
        agent.patch(`${ADMIN}/orders/${toConfirm.id}/status`).send({ status: 'CONFIRMED' }),
        agent.post(`${ADMIN}/orders/${toPay.id}/payments`).send({ requestId: randomUUID(), amountPaise: 1000, method: 'CASH' }),
        request(app).post(`/api/v1/account/orders/${toCancel.orderNumber}/cancel`).auth(toCancel.buyerToken, { type: 'bearer' }),
        cancelStaleOrders(),
      ]);

      const confirmed = await prisma.order.findUniqueOrThrow({ where: { id: toConfirm.id } });
      expect(confirm.status === 200).toBe(confirmed.orderStatus === 'CONFIRMED');
      const paidOrder = await prisma.order.findUniqueOrThrow({ where: { id: toPay.id } });
      // Never a cancelled order holding money: either paid and still waiting, or cancelled and the payment refused.
      if (paidOrder.orderStatus === 'CANCELLED') {
        expect(pay.status).toBe(422);
        expect(paidOrder.amountPaidPaise).toBe(0);
        expect(await prisma.orderPayment.count({ where: { orderId: toPay.id } })).toBe(0);
      } else {
        expect(paidOrder.orderStatus).toBe('PLACED');
        expect(pay.status).toBe(200);
        expect(paidOrder.amountPaidPaise).toBe(1000);
      }
      const byCustomer = await prisma.order.findUniqueOrThrow({ where: { id: toCancel.id }, include: { statusHistory: true } });
      expect(byCustomer.orderStatus).toBe('CANCELLED');
      expect(byCustomer.statusHistory.filter((entry) => entry.status === 'CANCELLED')).toHaveLength(1);
      expect([200, 409]).toContain(customerCancel.status);

      for (const order of [toConfirm, toPay, toCancel]) {
        expect(await prisma.inventoryTransaction.count({ where: { orderId: order.id, type: 'RELEASE' } })).toBeLessThanOrEqual(1);
        expect(await cancelledEvents(order.id)).toBeLessThanOrEqual(1);
      }
    }
    // Every unit reserved by an order still open, released by every order cancelled: the books add up.
    const open = await prisma.orderItem.aggregate({ where: { order: { orderStatus: { in: ['PLACED', 'CONFIRMED'] } } }, _sum: { quantity: true } });
    expect((await getStock(fixtures.products.notebook.id)).reservedQuantity).toBe(open._sum.quantity ?? 0);
  });
});

// ------------------------------------------------------------------------------------------------
describe('audit of settings and credential changes', () => {
  it('records which settings changed, number and on/off values only, never secrets or text values', async () => {
    await createTestAdmin({ role: 'SUPER_ADMIN' });
    const agent = await signIn();
    const response = await agent.patch(`${ADMIN}/settings`).send({
      changes: { 'orders.autoCancelHours': '36', 'reviews.enabled': 'false', 'smtp.password': 'App-Pass-Do-Not-Log-1', 'shop.email': 'owner.private@example.test' },
    });
    expect(response.status).toBe(200);
    const [entry, ...others] = await prisma.securityAuditEvent.findMany({ where: { action: 'SETTINGS_CHANGED' } });
    expect(others).toHaveLength(0);
    expect(entry?.actorName).toBe('Test Admin');
    expect(entry?.details).toMatchObject({
      settings: expect.stringContaining('smtp.password (secret)'),
      values: 'orders.autoCancelHours: 48 → 36; reviews.enabled: true → false',
    });
    const text = JSON.stringify(entry);
    expect(text).not.toContain('App-Pass-Do-Not-Log-1');
    expect(text).not.toContain('owner.private');
    expect(text).toContain('shop.email');

    // Saving the same values again changes nothing and records nothing.
    await agent.patch(`${ADMIN}/settings`).send({ changes: { 'orders.autoCancelHours': '36', 'reviews.enabled': 'false' } });
    expect(await prisma.securityAuditEvent.count({ where: { action: 'SETTINGS_CHANGED' } })).toBe(1);
  });

  it('records push notifications being switched on or off, with nothing from the credential', async () => {
    await prisma.notificationProviderConfig.create({
      data: { id: 'fcm', projectId: 'doorkart-test', clientEmail: 'push@doorkart-test.iam.example', privateKeyId: 'key-id-123456', credentialEncrypted: encryptSecret('-----BEGIN PRIVATE KEY-----x') },
    });
    await createTestAdmin({ role: 'SUPER_ADMIN' });
    const agent = await signIn();
    expect((await agent.patch(`${ADMIN}/notifications/provider`).send({ isEnabled: true })).status).toBe(200);
    expect((await agent.patch(`${ADMIN}/notifications/provider`).send({ isEnabled: true })).status).toBe(200);
    const entries = await prisma.securityAuditEvent.findMany({ where: { action: 'NOTIFICATION_PROVIDER_CHANGED' } });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.details).toEqual({ change: 'push notifications switched on' });
    const text = JSON.stringify(entries);
    for (const secret of ['key-id-123456', 'push@doorkart-test', 'PRIVATE KEY']) expect(text).not.toContain(secret);
  });
});

// ------------------------------------------------------------------------------------------------
describe('unlocking a staff sign-in', () => {
  const limitedApp = () => createApp({ loginRateLimit: { limit: 100, windowMs: 60_000, perEmailLimit: 3 } });

  async function lockedOut() {
    const target = createApp({ loginRateLimit: { limit: 100, windowMs: 60_000, perEmailLimit: 3 } });
    await createTestAdmin({ email: 'owner@example.test', role: 'SUPER_ADMIN', name: 'Owner' });
    await createTestAdmin({ email: 'plain@example.test', role: 'ADMIN', name: 'Plain Admin' });
    const rider = await createTestAdmin({ email: 'rider@example.test', role: 'RIDER', name: 'Rita' });
    for (let i = 0; i < 3; i += 1) {
      expect((await request(target).post(`${ADMIN}/auth/login`).send({ email: 'rider@example.test', password: 'wrong-password' })).status).toBe(401);
    }
    expect((await request(target).post(`${ADMIN}/auth/login`).send({ email: 'rider@example.test', password: TEST_PASSWORD })).status).toBe(429);
    const owner = request.agent(target);
    expect((await owner.post(`${ADMIN}/auth/login`).send({ email: 'owner@example.test', password: TEST_PASSWORD })).status).toBe(200);
    const ownerId = (await prisma.adminUser.findUniqueOrThrow({ where: { email: 'owner@example.test' } })).id;
    return { target, owner, ownerId, rider };
  }

  it('shows the lock in the staff list and lets a super admin end it with their password, audited', async () => {
    const { target, owner, rider } = await lockedOut();
    const list = await owner.get(`${ADMIN}/staff`);
    const listed = list.body.data.items.find((item: { id: string }) => item.id === rider.id);
    expect(Date.parse(listed.signInLockedUntil)).toBeGreaterThan(Date.now());
    expect(list.body.data.items.find((item: { email: string }) => item.email === 'owner@example.test').signInLockedUntil).toBeNull();

    const missing = await owner.post(`${ADMIN}/staff/${rider.id}/unlock-sign-in`).send({});
    expect(missing.status).toBe(400);
    expect(missing.body.error.code).toBe('REAUTH_REQUIRED');
    expect((await owner.post(`${ADMIN}/staff/${rider.id}/unlock-sign-in`).send({ currentPassword: 'not-mine' })).status).toBe(422);
    expect(await prisma.securityAuditEvent.count({ where: { action: 'REAUTH_FAILED' } })).toBe(1);

    const unlocked = await owner.post(`${ADMIN}/staff/${rider.id}/unlock-sign-in`).send({ currentPassword: TEST_PASSWORD });
    expect(unlocked.status).toBe(200);
    // Three wrong passwords and the refused fourth attempt: every attempt in the window counts.
    expect(unlocked.body.data).toEqual({ unlocked: true, failedAttemptsCleared: 4 });
    const entry = await prisma.securityAuditEvent.findFirstOrThrow({ where: { action: 'STAFF_LOGIN_UNLOCKED' } });
    expect(entry).toMatchObject({ actorName: 'Owner', targetId: rider.id, targetEmail: 'rider@example.test' });
    expect(entry.details).toEqual({ wasLocked: true, failedAttempts: 4 });
    expect(JSON.stringify(entry)).not.toContain(TEST_PASSWORD);

    expect((await request(target).post(`${ADMIN}/auth/login`).send({ email: 'rider@example.test', password: TEST_PASSWORD })).status).toBe(200);
    expect((await owner.get(`${ADMIN}/staff`)).body.data.items.every((item: { signInLockedUntil: unknown }) => item.signInLockedUntil === null)).toBe(true);
  });

  it('clears only that account\'s per-email count: per-address limits and other accounts stay as they were', async () => {
    const { owner, ownerId, rider } = await lockedOut();
    // Someone also failing at another account from the same address.
    const target = limitedApp();
    await request(target).post(`${ADMIN}/auth/login`).send({ email: 'plain@example.test', password: 'wrong-password' });
    const before = await prisma.rateLimitBucket.findMany();
    const riderEmailKey = rateLimitKey('staff-login:email', 'rider@example.test');
    expect(before.map((row) => row.key)).toContain(riderEmailKey);

    expect((await owner.post(`${ADMIN}/staff/${rider.id}/unlock-sign-in`).send({ currentPassword: TEST_PASSWORD })).status).toBe(200);
    // The unlock's own password check is counted under the owner's account (and forgotten on success).
    const ownCheck = rateLimitKey('staff-password-check', ownerId);
    const after = (await prisma.rateLimitBucket.findMany()).filter((row) => row.key !== ownCheck);
    expect(after.map((row) => row.key).sort()).toEqual(before.map((row) => row.key).filter((key) => key !== riderEmailKey).sort());
    for (const row of after) expect(row.hits).toBe(before.find((old) => old.key === row.key)?.hits);
  });

  it('is for super admins only', async () => {
    const { target, rider } = await lockedOut();
    const plain = request.agent(target);
    expect((await plain.post(`${ADMIN}/auth/login`).send({ email: 'plain@example.test', password: TEST_PASSWORD })).status).toBe(200);
    expect((await plain.post(`${ADMIN}/staff/${rider.id}/unlock-sign-in`).send({ currentPassword: TEST_PASSWORD })).status).toBe(403);
    expect((await plain.get(`${ADMIN}/staff`)).status).toBe(403);
    expect(await prisma.securityAuditEvent.count({ where: { action: 'STAFF_LOGIN_UNLOCKED' } })).toBe(0);
  });
});

// ------------------------------------------------------------------------------------------------
describe('audit records against an application database role', () => {
  it('a non-owner, non-superuser role with full table rights cannot edit, empty or switch off the audit log', async () => {
    await prisma.$executeRawUnsafe(`DO $$ BEGIN CREATE ROLE doorkart_app_probe NOLOGIN NOSUPERUSER; EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
    await prisma.$executeRawUnsafe('GRANT USAGE ON SCHEMA public TO doorkart_app_probe');
    await prisma.$executeRawUnsafe('GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO doorkart_app_probe');
    const recent = await prisma.securityAuditEvent.create({ data: { action: 'SETTINGS_CHANGED' } });
    const old = await prisma.securityAuditEvent.create({ data: { action: 'STAFF_LOGIN_UNLOCKED', createdAt: new Date(Date.now() - 400 * 86_400_000) } });

    const asApp = (statements: string[]) =>
      prisma.$transaction([prisma.$executeRawUnsafe('SET LOCAL ROLE doorkart_app_probe'), ...statements.map((sql) => prisma.$executeRawUnsafe(sql))]);
    const sweepSwitch = `SELECT set_config('doorkart.audit_retention_sweep', 'on', true)`;

    await expect(asApp([`UPDATE "SecurityAuditEvent" SET "actorName" = 'x' WHERE "id" = '${recent.id}'`])).rejects.toThrow(/permanent/);
    await expect(asApp([`DELETE FROM "SecurityAuditEvent" WHERE "id" = '${recent.id}'`])).rejects.toThrow(/retention sweep/);
    await expect(asApp([sweepSwitch, `DELETE FROM "SecurityAuditEvent" WHERE "id" = '${recent.id}'`])).rejects.toThrow(/after 30 days/);
    await expect(asApp(['TRUNCATE "SecurityAuditEvent"'])).rejects.toThrow(/cannot be truncated/);
    await expect(asApp(['SET LOCAL session_replication_role = replica'])).rejects.toThrow(/permission denied/);
    await expect(asApp(['ALTER TABLE "SecurityAuditEvent" DISABLE TRIGGER ALL'])).rejects.toThrow(/must be owner/);
    await expect(asApp(['DROP TABLE "SecurityAuditEvent"'])).rejects.toThrow(/must be owner/);
    // The one authorised removal: the retention sweep, for entries past 30 days.
    await asApp([sweepSwitch, `DELETE FROM "SecurityAuditEvent" WHERE "id" = '${old.id}'`]);
    expect((await prisma.securityAuditEvent.findMany()).map((entry) => entry.id)).toEqual([recent.id]);
  });
});
