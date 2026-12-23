import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  parseCash, parseHistory, parseLedger, parseMe, parseShop, parseSignIn, parseToday,
} from '../../App/DoorKartRider/src/services/api/rider-parse.js';
import { app, createTestBuyer, orderPayload, prisma, signIn, TEST_PASSWORD } from './helpers.js';
import { api, appApi, appGet, appPost, riderWorld, type RiderWorld } from './rider-world.js';

/**
 * Rider app, Phase 1: the app's door requires request and attempt keys and reports its API version; My day's door
 * keeps working without them (pages opened before they existed) and checks them when sent; /today's cash-risk flag
 * is a yes or no only. Phase 2: so is its pin warning.
 */

let w: RiderWorld;
beforeEach(async () => {
  w = await riderWorld();
});

describe('the rider app\'s door', () => {
  it('refuses every action without both keys, or with fields it does not know', async () => {
    const o = await w.orderFor(w.ravi.id);
    const attemptKey = await w.deliveryKey(w.ravi, o.id);
    const refused: Array<[string, object]> = [
      [`/orders/${o.id}/start`, {}],
      [`/orders/${o.id}/start`, { requestId: randomUUID() }],
      [`/orders/${o.id}/start`, { attemptKey }],
      [`/orders/${o.id}/start`, { requestId: randomUUID(), attemptKey, extra: 'x' }],
      [`/orders/${o.id}/delivered`, { requestId: randomUUID(), cashCollectedPaise: 0 }],
      [`/orders/${o.id}/failed`, { attemptKey, reason: 'Customer not at home' }],
      [`/orders/${o.id}/failed`, { requestId: randomUUID(), reason: 'Customer not at home' }],
      [`/pickups/${o.id}/picked-up`, { requestId: randomUUID() }],
      [`/pickups/${o.id}/missed`, { requestId: randomUUID(), reason: 'Nobody at home' }],
    ];
    for (const [path, body] of refused) {
      const res = await appPost(w.ravi.auth, path, body);
      expect(res.status, `${path} ${JSON.stringify(body)}`).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).orderStatus).toBe('PACKED');
    const started = await appPost(w.ravi.auth, `/orders/${o.id}/start`, { requestId: randomUUID(), attemptKey });
    expect(started.body.data).toMatchObject({ result: 'APPLIED', order: { orderStatus: 'OUT_FOR_DELIVERY' } });
  });

  it('reports its API version at sign-in and in /auth/me', async () => {
    const login = await request(app).post(`${appApi}/auth/login`).send({ email: 'ravi@example.test', password: TEST_PASSWORD });
    expect(login.body.data.api).toEqual({ version: 3 });
    expect((await appGet(w.ravi.auth, '/auth/me')).body.data).toMatchObject({ rider: { name: 'Ravi' }, api: { version: 3 } });
  });
});

describe('My day\'s door', () => {
  it('works without keys, as before, and checks an attempt key when one is sent', async () => {
    const myDay = await signIn('ravi@example.test');
    const o = await w.orderFor(w.ravi.id);
    expect((await myDay.post(`${api}/rider/orders/${o.id}/start`)).status).toBe(200);
    const stale = await myDay.post(`${api}/rider/orders/${o.id}/delivered`).send({ requestId: randomUUID(), cashCollectedPaise: 0, attemptKey: `a1.${'0'.repeat(32)}` });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('TASK_CHANGED');
    const task = (await myDay.get(`${api}/rider/today`)).body.data.deliveries[0];
    const done = await myDay.post(`${api}/rider/orders/${o.id}/delivered`).send({ requestId: randomUUID(), cashCollectedPaise: 0, attemptKey: task.attemptKey });
    expect(done.body.data).toMatchObject({ result: 'APPLIED', order: { orderStatus: 'DELIVERED' } });
    // "Couldn't deliver" without a key still recognises its own retry by rider and reason, as before.
    const other = await w.orderFor(w.ravi.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY']);
    const fail = () => myDay.post(`${api}/rider/orders/${other.id}/failed`).send({ reason: 'Customer not at home' });
    expect((await fail()).status).toBe(200);
    expect((await fail()).body.data.result).toBe('REPLAYED');
  });
});

describe('the cash-risk flag on /today', () => {
  it('is a yes or no only, never which flag the shop set or its note', async () => {
    const risky = await w.orderFor(w.ravi.id, ['CONFIRMED'], { mobile: '9876500001' });
    const blocked = await w.orderFor(w.ravi.id, ['CONFIRMED'], { mobile: '9876500002' });
    const normal = await w.orderFor(w.ravi.id, ['CONFIRMED'], { mobile: '9876500003' });
    const customerOf = async (orderId: string) => (await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).customerId;
    await prisma.customer.update({ where: { id: await customerOf(risky.id) }, data: { flag: 'RISKY_COD', flagNote: 'Refused twice at the door' } });
    await prisma.customer.update({ where: { id: await customerOf(blocked.id) }, data: { flag: 'BLOCKED', flagNote: 'Abusive to staff' } });

    for (const read of [() => appGet(w.ravi.auth, '/today'), async () => (await signIn('ravi@example.test')).get(`${api}/rider/today`)]) {
      const today = await read();
      const risk = Object.fromEntries(today.body.data.deliveries.map((row: { id: string; cashRisk: boolean }) => [row.id, row.cashRisk]));
      expect(risk).toEqual({ [risky.id]: true, [blocked.id]: true, [normal.id]: false });
      const text = JSON.stringify(today.body);
      for (const secret of ['Refused twice', 'Abusive', 'RISKY_COD', 'BLOCKED', 'flagNote', '"flag"']) expect(text).not.toContain(secret);
    }
  });
});

describe('the pin warning on /today', () => {
  const PIN = { latitude: 26.9389, longitude: 75.7873 };
  const doors = () => [() => appGet(w.ravi.auth, '/today'), async () => (await signIn('ravi@example.test')).get(`${api}/rider/today`)];

  it('is yes only for deliveries whose pin and typed pincode differ', async () => {
    const differs = await w.orderFor(w.ravi.id, ['CONFIRMED']);
    const matches = await w.orderFor(w.ravi.id, ['CONFIRMED']);
    const noPin = await w.orderFor(w.ravi.id, ['CONFIRMED']);
    await prisma.order.update({ where: { id: differs.id }, data: { ...PIN, pinPincodeMismatch: true } });
    await prisma.order.update({ where: { id: matches.id }, data: PIN });
    for (const read of doors()) {
      const today = await read();
      const warned = Object.fromEntries(today.body.data.deliveries.map((row: { id: string; pinPincodeMismatch: boolean }) => [row.id, row.pinPincodeMismatch]));
      expect(warned).toEqual({ [differs.id]: true, [matches.id]: false, [noPin.id]: false });
    }
  });

  it('is on a pickup\'s order too', async () => {
    const { o } = await w.pickupFor(w.ravi, 'AFTER_INSPECTION');
    for (const read of doors()) expect((await read()).body.data.pickups[0].order.pinPincodeMismatch).toBe(false);
    await prisma.order.update({ where: { id: o.id }, data: { ...PIN, pinPincodeMismatch: true } });
    for (const read of doors()) expect((await read()).body.data.pickups[0].order.pinPincodeMismatch).toBe(true);
  });

  it('never sends the pin\'s own pincode', async () => {
    // Placed the way a phone does it: the pin's pincode (302019) is sent with the order and compared to 226001.
    const buyer = await createTestBuyer();
    const payload = orderPayload({ deliveryAreaId: w.fixtures.areas.standard.id, items: [{ productId: w.fixtures.products.notebook.id, quantity: 1 }] });
    Object.assign(payload.address, { ...PIN, pinPincode: '302019' });
    const placed = await request(app).post('/api/v1/orders').auth(buyer.token, { type: 'bearer' }).send(payload);
    expect(placed.status).toBe(201);
    const order = await prisma.order.findUniqueOrThrow({ where: { orderNumber: placed.body.data.orderNumber } });
    expect((await w.helper.post(`${api}/orders/${order.id}/rider`).send({ requestId: randomUUID(), riderId: w.ravi.id })).status).toBeLessThan(300);
    for (const read of doors()) {
      const today = await read();
      expect(today.body.data.deliveries[0]).toMatchObject({ id: order.id, pincode: '226001', pinPincodeMismatch: true });
      expect(JSON.stringify(today.body)).not.toContain('302019');
      expect(JSON.stringify(today.body)).not.toContain('pinPincode"');
    }
  });
});

describe('the rider app reads the real answers', () => {
  it('understands sign-in, today, cash, the ledger, the history and the shop', async () => {
    const { o } = await w.pickupFor(w.ravi, 'AT_PICKUP');
    const next = await w.orderFor(w.ravi.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY']);
    await prisma.order.update({ where: { id: next.id }, data: { latitude: 26.9389, longitude: 75.7873, pinPincodeMismatch: true, deliveryInstructions: 'Ring twice' } });

    const login = await request(app).post(`${appApi}/auth/login`).send({ email: 'ravi@example.test', password: TEST_PASSWORD });
    expect(parseSignIn(login.body.data)).toMatchObject({ rider: { id: w.ravi.id, name: 'Ravi' }, apiVersion: 3 });
    const read = async (path: string) => (await appGet(w.ravi.auth, path)).body.data as unknown;
    expect(parseMe(await read('/auth/me'))).toEqual({ rider: { id: w.ravi.id, name: 'Ravi', email: 'ravi@example.test' }, apiVersion: 3 });

    const today = parseToday(await read('/today'));
    expect(today.deliveries).toHaveLength(1);
    expect(today.deliveries[0]).toMatchObject({
      id: next.id, orderStatus: 'OUT_FOR_DELIVERY', amountDuePaise: next.grandTotalPaise, deliveryInstructions: 'Ring twice',
      latitude: 26.9389, longitude: 75.7873, pinPincodeMismatch: true, attemptKey: expect.stringMatching(/^a1\./),
    });
    expect(today.pickups).toHaveLength(1);
    expect(today.pickups[0]).toMatchObject({ isScheduled: true, refundAtDoorPaise: 5000, order: { orderNumber: o.orderNumber, pinPincodeMismatch: false } });

    expect(parseCash(await read('/cash'))).toBe(o.grandTotalPaise);
    const ledger = parseLedger(await read('/ledger'));
    expect(ledger).toMatchObject({ page: 1, total: 1, items: [{ type: 'COD_COLLECTED', amountPaise: o.grandTotalPaise, orderNumber: o.orderNumber, returnReference: null }] });
    const history = parseHistory(await read('/history'));
    expect(history.cash).toMatchObject({ openingPaise: 0, collectedPaise: o.grandTotalPaise, closingPaise: o.grandTotalPaise });
    expect(history.events.items[0]).toMatchObject({ type: 'DELIVERED', orderNumber: o.orderNumber, cashPaise: o.grandTotalPaise, recordedBy: 'YOU' });
    expect(parseShop((await request(app).get('/api/v1/shop')).body.data)).toHaveProperty('phone');
  });
});
