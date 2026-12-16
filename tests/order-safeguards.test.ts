import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import {
  advance,
  app,
  createTestAdmin,
  createTestBuyer,
  getStock,
  orderPayload,
  placeTestOrder,
  prisma,
  resetDatabase,
  seedFixtures,
  signIn,
  TEST_PASSWORD,
  type Fixtures,
} from './helpers.js';

let fixtures: Fixtures;

beforeEach(async () => {
  await resetDatabase();
  fixtures = await seedFixtures();
  await createTestAdmin({ email: 'super@example.test', name: 'Owner', role: 'SUPER_ADMIN' });
  await createTestAdmin({ email: 'plain@example.test', name: 'Helper', role: 'ADMIN' });
});

const payload = (quantity = 1) =>
  orderPayload({
    deliveryAreaId: fixtures.areas.standard.id,
    items: [{ productId: fixtures.products.pencil.id, quantity }],
  });

const place = (token: string, body: object) =>
  request(app).post('/api/v1/orders').auth(token, { type: 'bearer' }).send(body);

describe('order limits', () => {
  it('caps unconfirmed orders per account, even when sent in parallel', async () => {
    const buyer = await createTestBuyer();
    const responses = await Promise.all(Array.from({ length: 7 }, () => place(buyer.token, payload())));

    expect(responses.filter((r) => r.status === 201)).toHaveLength(5);
    for (const refused of responses.filter((r) => r.status !== 201)) {
      expect(refused.body.error.code).toBe('TOO_MANY_OPEN_ORDERS');
    }
    expect((await getStock(fixtures.products.pencil.id)).reservedQuantity).toBe(5);
  });

  it('refuses more than 100 of one product in a single order', async () => {
    const buyer = await createTestBuyer();
    expect((await place(buyer.token, payload(101))).status).toBe(400);
  });

  it('refuses an order whose total is not the one the customer saw', async () => {
    const buyer = await createTestBuyer();
    const stale = await place(buyer.token, { ...payload(), expectedTotalPaise: 1 });

    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('PRICE_CHANGED');
    expect((await getStock(fixtures.products.pencil.id)).reservedQuantity).toBe(0);

    const { grandTotalPaise } = stale.body.error.details;
    expect((await place(buyer.token, { ...payload(), expectedTotalPaise: grandTotalPaise })).status).toBe(201);
  });

  it('does not rename an existing customer from a later order', async () => {
    const buyer = await createTestBuyer();
    await place(buyer.token, payload());
    const other = await createTestBuyer();
    const later = await place(other.token, { ...payload(), customer: { fullName: 'Someone Else', mobile: '9876543210' } });

    expect(later.body.data.customerName).toBe('Someone Else');
    const customer = await prisma.customer.findUniqueOrThrow({ where: { mobile: '9876543210' } });
    expect(customer.fullName).toBe('Ravi Kumar');
  });
});

describe('printed bill details', () => {
  it('sends the shop contact details with an order, also to a non super admin', async () => {
    const order = await placeTestOrder(fixtures, [{ productId: fixtures.products.pencil.id, quantity: 1 }]);
    await prisma.setting.create({ data: { key: 'shop.address', value: 'Shop 4, Main Market' } });

    const response = await (await signIn('plain@example.test')).get(`/api/v1/admin/orders/${order.id}`);
    expect(response.body.data.shop).toEqual({ address: 'Shop 4, Main Market', phone: null, email: null });
  });
});

describe('admin login limit', () => {
  it('blocks guesses at one email without locking out another', async () => {
    const limited = createApp({ loginRateLimit: { limit: 3, windowMs: 60_000 } });
    const login = (email: string, password: string) =>
      request(limited).post('/api/v1/admin/auth/login').send({ email, password });

    for (let i = 0; i < 3; i += 1) await login('plain@example.test', 'wrong-password');

    expect((await login('PLAIN@example.test', TEST_PASSWORD)).status).toBe(429);
    expect((await login('super@example.test', TEST_PASSWORD)).status).toBe(200);
  });
});

describe('POST /api/v1/admin/orders/:id/undo-collection', () => {
  const reason = { reason: 'Clicked by mistake' };

  async function collectedOrder() {
    const agent = await signIn('super@example.test');
    const order = await placeTestOrder(fixtures, [{ productId: fixtures.products.pencil.id, quantity: 1 }]);
    await advance(agent, order.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY']);
    const paid = await agent.patch(`/api/v1/admin/orders/${order.id}/payment`).send({ paymentStatus: 'COLLECTED' });
    expect(paid.status).toBe(200);
    return { agent, order };
  }

  it('returns the payment to pending so the delivery can be marked failed', async () => {
    const { agent, order } = await collectedOrder();

    const undone = await agent.post(`/api/v1/admin/orders/${order.id}/undo-collection`).send(reason);
    expect(undone.status).toBe(200);
    expect(undone.body.data.paymentStatus).toBe('PENDING');
    expect(undone.body.data.paymentCollectedAt).toBeNull();
    expect(undone.body.data.paymentHistory).toHaveLength(2);
    await advance(agent, order.id, ['DELIVERY_FAILED']);

    const again = await agent.post(`/api/v1/admin/orders/${order.id}/undo-collection`).send(reason);
    expect(again.status).toBe(409);
  });

  it('is for super admins only', async () => {
    const { order } = await collectedOrder();
    const plain = await signIn('plain@example.test');
    expect((await plain.post(`/api/v1/admin/orders/${order.id}/undo-collection`).send(reason)).status).toBe(403);
  });
});
