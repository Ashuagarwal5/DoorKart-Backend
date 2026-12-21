import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';

import { app, prisma, signIn, TEST_PASSWORD } from './helpers.js';
import { api, appApi, appGet, appPost, riderWorld, type RiderWorld } from './rider-world.js';

/**
 * Rider app, Phase 1: the app's door requires request and attempt keys and reports its API version; My day's door
 * keeps working without them (pages opened before they existed) and checks them when sent; /today's cash-risk flag
 * is a yes or no only.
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
    expect(login.body.data.api).toEqual({ version: 2 });
    expect((await appGet(w.ravi.auth, '/auth/me')).body.data).toMatchObject({ rider: { name: 'Ravi' }, api: { version: 2 } });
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
