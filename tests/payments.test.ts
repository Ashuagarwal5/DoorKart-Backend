import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { shopDayKey } from '../src/lib/time.js';
import { advance, app, createTestAdmin, placeTestOrder, prisma, resetDatabase, seedFixtures, signIn, type AdminAgent, type Fixtures } from './helpers.js';

const OWNER = 'owner@example.test';
const HELPER = 'helper@example.test';
let owner: AdminAgent;
let helper: AdminAgent;
let fixtures: Fixtures;
const orders = '/api/v1/admin/orders';

beforeEach(async () => {
  await resetDatabase();
  fixtures = await seedFixtures();
  await createTestAdmin({ email: OWNER, name: 'Owner', role: 'SUPER_ADMIN' });
  await createTestAdmin({ email: HELPER, name: 'Helper', role: 'ADMIN' });
  owner = await signIn(OWNER);
  helper = await signIn(HELPER);
});

const order = (quantity = 2) => placeTestOrder(fixtures, [{ productId: fixtures.products.notebook.id, quantity }]);
const pay = (agent: AdminAgent, id: string, body: object) =>
  agent.post(`${orders}/${id}/payments`).send({ requestId: randomUUID(), method: 'CASH', ...body });
const refund = (agent: AdminAgent, id: string, body: object) =>
  agent.post(`${orders}/${id}/payments/refund-advance`).send({ requestId: randomUUID(), method: 'UPI', reason: 'Customer cancelled on the phone', ...body });
const row = (id: string) => prisma.order.findUniqueOrThrow({ where: { id }, select: { paymentStatus: true, amountPaidPaise: true, paymentCollectedAt: true, grandTotalPaise: true } });

describe('"Mark cash collected" keeps working as before', () => {
  it('records the whole amount as one cash payment and refuses a second time', async () => {
    const o = await order();
    await advance(helper, o.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    const done = await helper.patch(`${orders}/${o.id}/payment`).send({ paymentStatus: 'COLLECTED' });
    expect(done.status).toBe(200);
    expect(done.body.data).toMatchObject({ paymentStatus: 'COLLECTED', amountPaidPaise: o.grandTotalPaise, amountDuePaise: 0, canCollectPayment: false });
    expect(done.body.data.payments).toEqual([expect.objectContaining({ kind: 'RECEIVED', method: 'CASH', amountPaise: o.grandTotalPaise, recordedByName: 'Helper', reversed: false })]);
    expect((await helper.patch(`${orders}/${o.id}/payment`).send({ paymentStatus: 'COLLECTED' })).status).toBe(409);
  });

  it('still refuses before the goods are on the road', async () => {
    const o = await order();
    expect((await helper.patch(`${orders}/${o.id}/payment`).send({ paymentStatus: 'COLLECTED' })).body.error.code).toBe('PAYMENT_NOT_ALLOWED');
  });
});

describe('advance and part payments', () => {
  it('takes an advance before delivery and collects only the rest at the door', async () => {
    const o = await order();
    const advanced = await pay(helper, o.id, { amountPaise: 5000, method: 'UPI', reference: 'UPI-123456' });
    expect(advanced.status).toBe(200);
    expect(advanced.body.data).toMatchObject({ paymentStatus: 'PENDING', amountPaidPaise: 5000, amountDuePaise: o.grandTotalPaise - 5000 });
    await advance(helper, o.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    const collected = await helper.patch(`${orders}/${o.id}/payment`).send({ paymentStatus: 'COLLECTED' });
    expect(collected.body.data).toMatchObject({ paymentStatus: 'COLLECTED', amountDuePaise: 0 });
    expect(collected.body.data.payments.map((p: { method: string; amountPaise: number }) => [p.method, p.amountPaise])).toEqual([['UPI', 5000], ['CASH', o.grandTotalPaise - 5000]]);
    // Cash reports count only the cash.
    const today = shopDayKey(new Date());
    expect((await helper.get(`/api/v1/admin/returns/reconciliation?from=${today}&to=${today}`)).body.data.collectedPaise).toBe(o.grandTotalPaise - 5000);
    expect((await helper.get('/api/v1/admin/dashboard')).body.data.cashCollectedTodayPaise).toBe(o.grandTotalPaise - 5000);
  });

  it('counts only what is still owed as pending on a delivered, partly paid order', async () => {
    const o = await order();
    await advance(helper, o.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    await pay(helper, o.id, { amountPaise: 3000 });
    const dashboard = (await helper.get('/api/v1/admin/dashboard')).body.data;
    expect(dashboard).toMatchObject({ cashPendingPaise: o.grandTotalPaise - 3000, deliveredUnpaidOrders: 1, cashCollectedTodayPaise: 3000 });
    const detail = (await helper.get(`${orders}/${o.id}`)).body.data;
    expect(detail.customer.cashPendingPaise).toBe(o.grandTotalPaise - 3000);
  });

  it('refuses more than is due, payments on closed orders, and bad input', async () => {
    const o = await order();
    expect((await pay(helper, o.id, { amountPaise: o.grandTotalPaise + 1 })).body.error.code).toBe('PAYMENT_NOT_ALLOWED');
    for (const bad of [{ amountPaise: 0 }, { amountPaise: 1.5 }, { amountPaise: 100, method: 'CHEQUE' }, { amountPaise: 100, requestId: 'not-a-uuid' }, { amountPaise: 100, extra: true }]) {
      expect((await pay(helper, o.id, bad)).status).toBe(400);
    }
    await advance(helper, o.id, ['CANCELLED']);
    expect((await pay(helper, o.id, { amountPaise: 100 })).body.error.code).toBe('PAYMENT_NOT_ALLOWED');
    expect(await prisma.orderPayment.count()).toBe(0);
  });

  it('records a retried payment once and refuses a reused key with other details', async () => {
    const o = await order();
    const body = { requestId: randomUUID(), method: 'UPI', amountPaise: 2500 };
    const results = await Promise.all([1, 2, 3].map(() => helper.post(`${orders}/${o.id}/payments`).send(body)));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(await prisma.orderPayment.count({ where: { orderId: o.id } })).toBe(1);
    expect((await row(o.id)).amountPaidPaise).toBe(2500);
    expect((await helper.post(`${orders}/${o.id}/payments`).send({ ...body, amountPaise: 2600 })).body.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});

describe('money held blocks cancellation until it is refunded', () => {
  it('stops the shop and the customer cancelling, then allows it after an advance refund', async () => {
    const o = await order();
    await pay(helper, o.id, { amountPaise: 4000, method: 'UPI' });
    const shop = await helper.patch(`${orders}/${o.id}/status`).send({ status: 'CANCELLED' });
    expect(shop.status).toBe(409);
    expect(shop.body.error.message).toMatch(/Refund the advance first/);
    const customer = await request(app).post(`/api/v1/orders/${o.orderNumber}/cancel`).set('x-tracking-token', o.trackingToken);
    expect(customer.status).toBe(409);
    expect(customer.body.error.message).toMatch(/contact the shop/);

    expect((await refund(helper, o.id, { amountPaise: 4001 })).body.error.code).toBe('PAYMENT_NOT_ALLOWED');
    expect((await helper.post(`${orders}/${o.id}/payments/refund-advance`).send({ requestId: randomUUID(), method: 'UPI', amountPaise: 4000, reason: 'x' })).status).toBe(400);
    const refunded = await refund(helper, o.id, { amountPaise: 4000 });
    expect(refunded.body.data).toMatchObject({ amountPaidPaise: 0, paymentStatus: 'PENDING' });
    expect(refunded.body.data.payments.map((p: { kind: string }) => p.kind)).toEqual(['RECEIVED', 'REFUNDED']);
    expect((await helper.patch(`${orders}/${o.id}/status`).send({ status: 'CANCELLED' })).status).toBe(200);
  });

  it('does not refund an advance on a delivered order (that is a return case)', async () => {
    const o = await order();
    await pay(helper, o.id, { amountPaise: 1000 });
    await advance(helper, o.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    expect((await refund(helper, o.id, { amountPaise: 1000 })).body.error.code).toBe('PAYMENT_NOT_ALLOWED');
  });

  it('marks a fully prepaid order collected, and pending again after its advance is refunded', async () => {
    const o = await order();
    const paid = await pay(helper, o.id, { amountPaise: o.grandTotalPaise, method: 'BANK_TRANSFER', reference: 'NEFT-0001' });
    expect(paid.body.data).toMatchObject({ paymentStatus: 'COLLECTED', amountDuePaise: 0 });
    expect((await helper.patch(`${orders}/${o.id}/status`).send({ status: 'CANCELLED' })).status).toBe(409);
    const back = await refund(helper, o.id, { amountPaise: o.grandTotalPaise, method: 'BANK_TRANSFER' });
    expect(back.body.data).toMatchObject({ paymentStatus: 'PENDING', amountPaidPaise: 0 });
    expect(back.body.data.paymentHistory.map((h: { toStatus: string }) => h.toStatus)).toEqual(['COLLECTED', 'PENDING']);
  });
});

describe('corrections never edit a payment', () => {
  it('lets only a super admin reverse a payment, once, with a reason', async () => {
    const o = await order();
    const paid = await pay(helper, o.id, { amountPaise: 2000, method: 'UPI' });
    const paymentId = paid.body.data.payments[0].id as string;
    const reverse = (agent: AdminAgent, reason = 'Entered on the wrong order') =>
      agent.post(`${orders}/${o.id}/payments/${paymentId}/reverse`).send({ requestId: randomUUID(), reason });
    expect((await reverse(helper)).status).toBe(403);
    expect((await reverse(owner, 'no')).status).toBe(400);
    const done = await reverse(owner);
    expect(done.body.data).toMatchObject({ amountPaidPaise: 0 });
    expect(done.body.data.payments).toEqual([
      expect.objectContaining({ kind: 'RECEIVED', reversed: true }),
      expect.objectContaining({ kind: 'REVERSED', reversesId: paymentId, recordedByName: 'Owner' }),
    ]);
    expect((await reverse(owner)).status).toBe(409);
  });

  it('undoes a cash collection with reversing entries, keeping the original', async () => {
    const o = await order();
    await advance(helper, o.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    await helper.patch(`${orders}/${o.id}/payment`).send({ paymentStatus: 'COLLECTED' });
    expect((await helper.post(`${orders}/${o.id}/undo-collection`).send({ reason: 'Customer had not paid yet' })).status).toBe(403);
    const undone = await owner.post(`${orders}/${o.id}/undo-collection`).send({ reason: 'Customer had not paid yet' });
    expect(undone.body.data).toMatchObject({ paymentStatus: 'PENDING', amountPaidPaise: 0, paymentCollectedAt: null });
    expect(undone.body.data.payments.map((p: { kind: string }) => p.kind)).toEqual(['RECEIVED', 'REVERSED']);
    expect((await helper.get('/api/v1/admin/dashboard')).body.data.cashCollectedTodayPaise).toBe(0);
  });

  it('refuses edits and deletes of payment rows at the database itself', async () => {
    const o = await order();
    await pay(helper, o.id, { amountPaise: 1500 });
    const payment = await prisma.orderPayment.findFirstOrThrow({ where: { orderId: o.id } });
    await expect(prisma.orderPayment.update({ where: { id: payment.id }, data: { amountPaise: 1 } })).rejects.toThrow(/permanent/);
    await expect(prisma.orderPayment.delete({ where: { id: payment.id } })).rejects.toThrow(/permanent/);
    // The running total can never disagree with "collected".
    await expect(prisma.order.update({ where: { id: o.id }, data: { paymentStatus: 'COLLECTED' } })).rejects.toThrow();
  });
});

describe('migration backfill', () => {
  it('gives every already-collected order one cash payment for its total, at the time it was collected', async () => {
    const o = await order();
    const collectedAt = new Date('2026-10-12T10:00:00.000Z');
    // An order collected before payment entries existed: status and total only.
    await prisma.$executeRaw`UPDATE "Order" SET "paymentStatus" = 'COLLECTED', "paymentCollectedAt" = ${collectedAt}, "amountPaidPaise" = "grandTotalPaise" WHERE "id" = ${o.id}`;
    const sql = readFileSync(new URL('../prisma/migrations/20261217120000_order_payments/migration.sql', import.meta.url), 'utf8');
    const backfill = sql.replace(/--[^\n]*/g, '').split(';').map((s) => s.trim()).filter((s) => s.startsWith('INSERT INTO "OrderPayment"'));
    expect(backfill).toHaveLength(1);
    await prisma.$executeRawUnsafe(backfill[0]!);
    const rows = await prisma.orderPayment.findMany({ where: { orderId: o.id } });
    expect(rows).toEqual([expect.objectContaining({ kind: 'RECEIVED', method: 'CASH', amountPaise: o.grandTotalPaise, happenedAt: collectedAt, recordedByName: 'Shop' })]);
    expect((await helper.get(`/api/v1/admin/returns/reconciliation?from=2026-10-12&to=2026-10-12`)).body.data.collectedPaise).toBe(o.grandTotalPaise);
  });
});
