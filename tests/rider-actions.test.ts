import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createSession } from '../src/modules/admin/auth/session.js';
import { shopDayKey } from '../src/lib/time.js';
import { advance, app, createTestAdmin, placeTestOrder, prisma, resetDatabase, seedFixtures, signIn, TEST_PASSWORD, type AdminAgent, type Fixtures } from './helpers.js';

let owner: AdminAgent;
let helper: AdminAgent;
let fixtures: Fixtures;
let ravi: { id: string; agent: AdminAgent };
let sunil: { id: string; agent: AdminAgent };
const api = '/api/v1/admin';
const me = `${api}/rider`;

beforeEach(async () => {
  await resetDatabase();
  fixtures = await seedFixtures();
  await createTestAdmin({ email: 'owner@example.test', name: 'Owner', role: 'SUPER_ADMIN' });
  await createTestAdmin({ email: 'helper@example.test', name: 'Helper', role: 'ADMIN' });
  const r = await createTestAdmin({ email: 'ravi@example.test', name: 'Ravi', role: 'RIDER' });
  const s = await createTestAdmin({ email: 'sunil@example.test', name: 'Sunil', role: 'RIDER' });
  owner = await signIn('owner@example.test');
  helper = await signIn('helper@example.test');
  ravi = { id: r.id, agent: await signIn('ravi@example.test') };
  sunil = { id: s.id, agent: await signIn('sunil@example.test') };
});

/** An order given to Ravi and moved to `statuses` by the shop. */
async function ravisOrder(statuses: string[] = ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY'], quantity = 2) {
  const o = await placeTestOrder(fixtures, [{ productId: fixtures.products.notebook.id, quantity }]);
  await helper.post(`${api}/orders/${o.id}/rider`).send({ requestId: randomUUID(), riderId: ravi.id });
  await advance(helper, o.id, statuses);
  return o;
}
const delivered = (agent: AdminAgent, orderId: string, cashCollectedPaise: number, requestId = randomUUID()) =>
  agent.post(`${me}/orders/${orderId}/delivered`).send({ requestId, cashCollectedPaise });
const failed = (agent: AdminAgent, orderId: string, reason: string) => agent.post(`${me}/orders/${orderId}/failed`).send({ reason });

describe('a rider delivering their own order', () => {
  it('saves the delivery and the cash together, once, however often it is retried', async () => {
    const o = await ravisOrder();
    const key = randomUUID();
    const results = await Promise.all([1, 2, 3].map(() => delivered(ravi.agent, o.id, o.grandTotalPaise, key)));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(results[0]!.body.data).toMatchObject({ order: { orderStatus: 'DELIVERED', paymentStatus: 'COLLECTED', amountDuePaise: 0 }, cashInHandPaise: o.grandTotalPaise });
    expect(await prisma.orderPayment.count({ where: { orderId: o.id } })).toBe(1);
    expect(await prisma.riderCashEntry.count()).toBe(1);
    const history = await prisma.orderStatusHistory.findFirstOrThrow({ where: { orderId: o.id, status: 'DELIVERED' } });
    expect(history.adminUserId).toBe(ravi.id);
    // A second, different delivery report is refused rather than counted.
    expect((await delivered(ravi.agent, o.id, 100)).status).toBe(409);
  });

  it('allows less cash than due (the rest stays due), never more', async () => {
    const o = await ravisOrder();
    const over = await delivered(ravi.agent, o.id, o.grandTotalPaise + 1);
    expect(over.body.error.code).toBe('PAYMENT_NOT_ALLOWED');
    expect(over.body.error.message).toBe(`Only ₹${(o.grandTotalPaise / 100).toFixed(2)} is due on this order.`);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).orderStatus).toBe('OUT_FOR_DELIVERY');
    const part = await delivered(ravi.agent, o.id, 1000);
    expect(part.body.data.order).toMatchObject({ orderStatus: 'DELIVERED', paymentStatus: 'PENDING', amountPaidPaise: 1000, amountDuePaise: o.grandTotalPaise - 1000 });
  });

  it('delivers a prepaid order with no cash', async () => {
    const o = await ravisOrder();
    await helper.post(`${api}/orders/${o.id}/payments`).send({ requestId: randomUUID(), method: 'UPI', amountPaise: o.grandTotalPaise });
    expect((await delivered(ravi.agent, o.id, 1)).body.error.code).toBe('PAYMENT_NOT_ALLOWED');
    const done = await delivered(ravi.agent, o.id, 0);
    expect(done.body.data).toMatchObject({ order: { orderStatus: 'DELIVERED', paymentStatus: 'COLLECTED' }, cashInHandPaise: 0 });
  });

  it('starts a packed delivery, and only that', async () => {
    const o = await ravisOrder(['CONFIRMED']);
    expect((await ravi.agent.post(`${me}/orders/${o.id}/start`)).status).toBe(409);
    await advance(helper, o.id, ['PACKED']);
    expect((await delivered(ravi.agent, o.id, 0)).status).toBe(409);
    const started = await ravi.agent.post(`${me}/orders/${o.id}/start`);
    expect(started.body.data.order.orderStatus).toBe('OUT_FOR_DELIVERY');
    expect((await ravi.agent.post(`${me}/orders/${o.id}/start`)).status).toBe(200);
  });
});

describe('a failed delivery', () => {
  it('needs a reason, is recorded as the rider\'s, and is safe to retry', async () => {
    const o = await ravisOrder();
    expect((await failed(ravi.agent, o.id, 'no')).status).toBe(400);
    const first = await failed(ravi.agent, o.id, 'Gate locked, no answer');
    expect(first.body.data.order.orderStatus).toBe('DELIVERY_FAILED');
    expect((await failed(ravi.agent, o.id, 'Gate locked, no answer')).status).toBe(200);
    expect((await failed(ravi.agent, o.id, 'Something else')).status).toBe(409);
    const history = await prisma.orderStatusHistory.findMany({ where: { orderId: o.id, status: 'DELIVERY_FAILED' } });
    expect(history).toEqual([expect.objectContaining({ adminUserId: ravi.id, note: 'Gate locked, no answer' })]);
  });

  it('is possible for an order paid before it went out, which can then go out again', async () => {
    const o = await ravisOrder(['CONFIRMED', 'PACKED']);
    await helper.post(`${api}/orders/${o.id}/payments`).send({ requestId: randomUUID(), method: 'UPI', amountPaise: o.grandTotalPaise });
    await advance(helper, o.id, ['OUT_FOR_DELIVERY']);
    expect((await failed(ravi.agent, o.id, 'Customer travelling this week')).body.data.order).toMatchObject({ orderStatus: 'DELIVERY_FAILED', paymentStatus: 'COLLECTED' });
    await advance(helper, o.id, ['OUT_FOR_DELIVERY']);
    expect((await delivered(ravi.agent, o.id, 0)).body.data.order.orderStatus).toBe('DELIVERED');
  });

  it('cancels a failed prepaid order only after the advance is refunded', async () => {
    const o = await ravisOrder(['CONFIRMED', 'PACKED']);
    await helper.post(`${api}/orders/${o.id}/payments`).send({ requestId: randomUUID(), method: 'UPI', amountPaise: 5000 });
    await advance(helper, o.id, ['OUT_FOR_DELIVERY']);
    await failed(ravi.agent, o.id, 'Customer changed their mind');
    const cancel = await helper.patch(`${api}/orders/${o.id}/status`).send({ status: 'CANCELLED' });
    expect(cancel.status).toBe(409);
    expect(cancel.body.error.message).toMatch(/Refund the advance first/);
    const refund = await helper.post(`${api}/orders/${o.id}/payments/refund-advance`).send({ requestId: randomUUID(), method: 'UPI', amountPaise: 5000, reason: 'Order cancelled after a failed delivery' });
    expect(refund.status).toBe(200);
    expect((await helper.patch(`${api}/orders/${o.id}/status`).send({ status: 'CANCELLED' })).body.data.orderStatus).toBe('CANCELLED');
  });

  it('is refused once money was taken on this delivery, until that is undone', async () => {
    const o = await ravisOrder();
    const paid = await helper.post(`${api}/orders/${o.id}/payments`).send({ requestId: randomUUID(), method: 'CASH', amountPaise: 1000, collectedByRiderId: ravi.id });
    const refused = await failed(ravi.agent, o.id, 'Customer refused the parcel');
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toMatch(/Money was taken on this delivery/);
    // A part payment recorded by mistake is reversed on its own (super admins), which also clears it from Ravi's cash.
    const paymentId = paid.body.data.payments[0].id as string;
    expect((await owner.post(`${api}/orders/${o.id}/payments/${paymentId}/reverse`).send({ requestId: randomUUID(), reason: 'Recorded on the wrong order' })).status).toBe(200);
    expect((await sunil.agent.get(`${me}/cash`)).body.data.cashInHandPaise).toBe(0);
    expect((await ravi.agent.get(`${me}/cash`)).body.data.cashInHandPaise).toBe(0);
    expect((await failed(ravi.agent, o.id, 'Customer refused the parcel')).body.data.order.orderStatus).toBe('DELIVERY_FAILED');
  });
});

describe('money taken on the trip, then given back', () => {
  it('lets the delivery fail once the money is refunded', async () => {
    const o = await ravisOrder();
    await helper.post(`${api}/orders/${o.id}/payments`).send({ requestId: randomUUID(), method: 'UPI', amountPaise: 5000 });
    expect((await failed(ravi.agent, o.id, 'Customer refused the parcel')).status).toBe(409);
    const refund = await helper.post(`${api}/orders/${o.id}/payments/refund-advance`).send({ requestId: randomUUID(), method: 'UPI', amountPaise: 5000, reason: 'Customer refused the parcel' });
    expect(refund.status).toBe(200);
    expect((await failed(ravi.agent, o.id, 'Customer refused the parcel')).body.data.order.orderStatus).toBe('DELIVERY_FAILED');
  });
});

describe('a rider with a one-letter name', () => {
  it('can still record pickups', async () => {
    await prisma.adminUser.update({ where: { id: ravi.id }, data: { name: 'R' } });
    const o = await ravisOrder();
    await delivered(ravi.agent, o.id, o.grandTotalPaise);
    const line = await prisma.orderItem.findFirstOrThrow({ where: { orderId: o.id } });
    const id = (await helper.post(`${api}/returns`).send({ clientRequestId: randomUUID(), orderId: o.id, kind: 'RETURN_ONLY', reason: 'Wrong colour', requestedAmountPaise: 0, items: [{ orderItemId: line.id, quantity: 1 }] })).body.data.id as string;
    await helper.post(`${api}/returns/${id}/actions`).send({ requestId: randomUUID(), note: 'As agreed', action: 'APPROVE', approvedAmountPaise: 0 });
    await helper.post(`${api}/returns/${id}/actions`).send({ requestId: randomUUID(), note: 'As agreed', action: 'SCHEDULE_PICKUP', pickupDate: shopDayKey(new Date()), riderId: ravi.id });
    const done = await ravi.agent.post(`${me}/pickups/${id}/picked-up`).send({ requestId: randomUUID() });
    expect(done.status).toBe(200);
    expect((await prisma.returnCase.findUniqueOrThrow({ where: { id } })).pickedUpByName).toBe('R');
  });
});

describe('only their own work', () => {
  it('is reachable: another rider\'s order is not on their list, and shop staff use the shop routes', async () => {
    const o = await ravisOrder();
    for (const call of [
      () => sunil.agent.post(`${me}/orders/${o.id}/start`),
      () => delivered(sunil.agent, o.id, 0),
      () => failed(sunil.agent, o.id, 'Not my order at all'),
      () => sunil.agent.post(`${me}/orders/nonexistent-order/start`),
    ]) {
      const response = await call();
      expect(response.status).toBe(404);
      expect(response.body.error.message).toBe('This order is not on your list.');
    }
    expect((await delivered(helper, o.id, 0)).status).toBe(403);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).orderStatus).toBe('OUT_FOR_DELIVERY');
  });

  it('follows the order when the shop moves it to another rider', async () => {
    const o = await ravisOrder();
    await helper.post(`${api}/orders/${o.id}/rider`).send({ requestId: randomUUID(), riderId: sunil.id, reason: 'Ravi is off sick today' });
    expect((await delivered(ravi.agent, o.id, 0)).status).toBe(404);
    expect((await delivered(sunil.agent, o.id, o.grandTotalPaise)).body.data.cashInHandPaise).toBe(o.grandTotalPaise);
  });
});

describe('pickups', () => {
  async function ravisPickup(refundTiming: 'AT_PICKUP' | 'AFTER_INSPECTION') {
    const o = await ravisOrder(['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY']);
    await delivered(ravi.agent, o.id, o.grandTotalPaise);
    const line = await prisma.orderItem.findFirstOrThrow({ where: { orderId: o.id } });
    const id = (await helper.post(`${api}/returns`).send({ clientRequestId: randomUUID(), orderId: o.id, kind: 'RETURN_REFUND', reason: 'Wrong colour', requestedAmountPaise: 5000, items: [{ orderItemId: line.id, quantity: 1 }] })).body.data.id as string;
    const act = (body: object) => helper.post(`${api}/returns/${id}/actions`).send({ requestId: randomUUID(), note: 'As agreed', ...body });
    await act({ action: 'APPROVE', approvedAmountPaise: 5000, refundTiming });
    await act({ action: 'SCHEDULE_PICKUP', pickupDate: shopDayKey(new Date()), riderId: ravi.id });
    return { o, id };
  }

  it('picked up with the door refund takes the receipt and comes out of the rider\'s cash', async () => {
    const { o, id } = await ravisPickup('AT_PICKUP');
    const url = `${me}/pickups/${id}/picked-up`;
    const noReceipt = await ravi.agent.post(url).send({ requestId: randomUUID() });
    expect(noReceipt.status).toBe(409);
    expect(noReceipt.body.error.message).toMatch(/record the receipt number/);
    const key = randomUUID();
    const done = await ravi.agent.post(url).send({ requestId: key, receiptNumber: 'door-41' });
    expect(done.body.data).toMatchObject({ pickup: { goodsStage: 'PICKED_UP', refundPaid: true }, cashInHandPaise: o.grandTotalPaise - 5000 });
    expect((await ravi.agent.post(url).send({ requestId: key, receiptNumber: 'door-41' })).status).toBe(200);
    expect(await prisma.riderCashEntry.count({ where: { type: 'REFUND_PAID' } })).toBe(1);
    const row = await prisma.returnCase.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ pickedUpByName: 'Ravi', refundPaidByName: 'Ravi', payoutReference: 'DOOR-41' });
  });

  it('says plainly when the receipt number is already used, and records nothing', async () => {
    const first = await ravisPickup('AT_PICKUP');
    const second = await ravisPickup('AT_PICKUP');
    const pickUp = (id: string, receiptNumber: string) => ravi.agent.post(`${me}/pickups/${id}/picked-up`).send({ requestId: randomUUID(), receiptNumber });
    expect((await pickUp(first.id, 'door-50')).status).toBe(200);
    const reused = await pickUp(second.id, 'DOOR-50');
    expect(reused.status).toBe(409);
    expect(reused.body.error.message).toBe('This receipt number is already used for another refund.');
    expect(await prisma.riderCashEntry.count({ where: { type: 'REFUND_PAID' } })).toBe(1);
    expect((await pickUp(second.id, 'door-51')).status).toBe(200);
  });

  it('missed needs a reason, goes back to the shop to reschedule, and is only for the assigned rider', async () => {
    const { id } = await ravisPickup('AFTER_INSPECTION');
    expect((await sunil.agent.post(`${me}/pickups/${id}/missed`).send({ requestId: randomUUID(), reason: 'Not mine at all' })).status).toBe(404);
    expect((await ravi.agent.post(`${me}/pickups/${id}/missed`).send({ requestId: randomUUID(), reason: 'no' })).status).toBe(400);
    const missed = await ravi.agent.post(`${me}/pickups/${id}/missed`).send({ requestId: randomUUID(), reason: 'Nobody home, phone off' });
    expect(missed.body.data.pickup.goodsStage).toBe('WAITING');
    const event = await prisma.returnCaseEvent.findFirstOrThrow({ where: { caseId: id, action: 'PICKUP_FAILED' } });
    expect(event).toMatchObject({ note: 'Nobody home, phone off', performedByName: 'Ravi', adminId: ravi.id });
  });
});

describe('the rider app sign-in', () => {
  const appApi = '/api/v1/rider';
  const login = (email: string, password = TEST_PASSWORD) => request(app).post(`${appApi}/auth/login`).send({ email, password });

  it('gives riders a token for their own work, and nothing to shop accounts', async () => {
    const signedIn = await login('RAVI@example.test');
    expect(signedIn.status).toBe(200);
    expect(signedIn.body.data.rider).toEqual({ id: ravi.id, name: 'Ravi', email: 'ravi@example.test' });
    const token = signedIn.body.data.token as string;
    const today = await request(app).get(`${appApi}/today`).set('Authorization', `Bearer ${token}`);
    expect(today.status).toBe(200);
    expect(today.body.data).toMatchObject({ cashInHandPaise: 0, deliveries: [], pickups: [] });
    expect(today.headers['cache-control']).toBe('no-store');

    const shop = await login('owner@example.test');
    expect(shop.status).toBe(401);
    expect(shop.body.error.code).toBe('INVALID_CREDENTIALS');
    expect((await login('ravi@example.test', 'wrong-password')).status).toBe(401);
    // A shop session's token is refused, and a cookie alone never works here.
    const ownerRow = await prisma.adminUser.findUniqueOrThrow({ where: { email: 'owner@example.test' } });
    const ownerToken = (await createSession(ownerRow.id, new Date())).token;
    expect((await request(app).get(`${appApi}/today`).set('Authorization', `Bearer ${ownerToken}`)).status).toBe(403);
    expect((await ravi.agent.get(`${appApi}/today`)).status).toBe(401);
    expect((await request(app).get(`${appApi}/today`).set('Authorization', 'Bearer not-a-real-token-at-all-xx')).status).toBe(401);
  });

  it('acts with the same rules as My day, and stops working on sign-out or deactivation', async () => {
    const o = await ravisOrder();
    const token = (await login('ravi@example.test')).body.data.token as string;
    const auth = { Authorization: `Bearer ${token}` };
    // The app's door needs the attempt key the task came with (My day's may leave it out).
    const withoutKey = await request(app).post(`${appApi}/orders/${o.id}/delivered`).set(auth).send({ requestId: randomUUID(), cashCollectedPaise: o.grandTotalPaise });
    expect(withoutKey.status).toBe(400);
    const { attemptKey } = (await request(app).get(`${appApi}/today`).set(auth)).body.data.deliveries[0];
    const done = await request(app).post(`${appApi}/orders/${o.id}/delivered`).set(auth).send({ requestId: randomUUID(), attemptKey, cashCollectedPaise: o.grandTotalPaise });
    expect(done.body.data.cashInHandPaise).toBe(o.grandTotalPaise);
    await helper.post(`${api}/riders/${ravi.id}/handovers`).send({ requestId: randomUUID(), amountPaise: o.grandTotalPaise });

    expect((await request(app).post(`${appApi}/auth/logout`).set(auth)).status).toBe(200);
    expect((await request(app).get(`${appApi}/today`).set(auth)).status).toBe(401);

    const second = { Authorization: `Bearer ${(await login('ravi@example.test')).body.data.token as string}` };
    expect((await request(app).get(`${appApi}/auth/me`).set(second)).body.data.rider.name).toBe('Ravi');
    expect((await owner.patch(`${api}/staff/${ravi.id}`).send({ currentPassword: TEST_PASSWORD, isActive: false })).status).toBe(200);
    expect((await request(app).get(`${appApi}/today`).set(second)).status).toBe(401);
  });

  it('shares its sign-in attempt limit with the panel', async () => {
    const limited = createApp({ loginRateLimit: { limit: 3, windowMs: 60_000 } });
    for (let i = 0; i < 2; i += 1) await request(limited).post(`${appApi}/auth/login`).send({ email: 'ravi@example.test', password: 'wrong-password' });
    await request(limited).post(`${api}/auth/login`).send({ email: 'ravi@example.test', password: 'wrong-password' });
    expect((await request(limited).post(`${api}/auth/login`).send({ email: 'ravi@example.test', password: TEST_PASSWORD })).status).toBe(429);
    expect((await request(limited).post(`${appApi}/auth/login`).send({ email: 'ravi@example.test', password: TEST_PASSWORD })).status).toBe(429);
  });
});
