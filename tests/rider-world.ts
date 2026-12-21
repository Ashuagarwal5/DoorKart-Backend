import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { expect } from 'vitest';

import { shopDayKey } from '../src/lib/time.js';
import { advance, app, createTestAdmin, placeTestOrder, prisma, resetDatabase, seedFixtures, signIn, TEST_PASSWORD } from './helpers.js';

/**
 * A shop with a super admin, an admin and two riders (Ravi, Sunil) signed in to the rider app, and helpers to give
 * them deliveries and pickups. Shared by the rider app tests (request keys, attempt keys, history, lookups).
 */

export const api = '/api/v1/admin';
export const appApi = '/api/v1/rider';
export type Auth = { Authorization: string };
export type Rider = { id: string; auth: Auth };

export async function appLogin(email: string): Promise<Auth> {
  const res = await request(app).post(`${appApi}/auth/login`).send({ email, password: TEST_PASSWORD });
  expect(res.status, `rider app sign-in for ${email}`).toBe(200);
  return { Authorization: `Bearer ${res.body.data.token as string}` };
}

export const appGet = (auth: Auth, path: string) => request(app).get(`${appApi}${path}`).set(auth);
export const appPost = (auth: Auth, path: string, body: object) => request(app).post(`${appApi}${path}`).set(auth).send(body);

export async function riderWorld() {
  await resetDatabase();
  const fixtures = await seedFixtures();
  await createTestAdmin({ email: 'owner@example.test', name: 'Owner', role: 'SUPER_ADMIN' });
  await createTestAdmin({ email: 'helper@example.test', name: 'Helper', role: 'ADMIN' });
  const r = await createTestAdmin({ email: 'ravi@example.test', name: 'Ravi', role: 'RIDER' });
  const s = await createTestAdmin({ email: 'sunil@example.test', name: 'Sunil', role: 'RIDER' });
  const owner = await signIn('owner@example.test');
  const helper = await signIn('helper@example.test');
  const ravi: Rider = { id: r.id, auth: await appLogin('ravi@example.test') };
  const sunil: Rider = { id: s.id, auth: await appLogin('sunil@example.test') };

  /** An order given to `riderId` and moved by the shop through `statuses`. */
  async function orderFor(riderId: string, statuses: string[] = ['CONFIRMED', 'PACKED'], options: { quantity?: number; mobile?: string } = {}) {
    const o = await placeTestOrder(fixtures, [{ productId: fixtures.products.notebook.id, quantity: options.quantity ?? 1 }], { mobile: options.mobile });
    const assigned = await helper.post(`${api}/orders/${o.id}/rider`).send({ requestId: randomUUID(), riderId });
    expect(assigned.status, 'assigning the order').toBeLessThan(300);
    await advance(helper, o.id, statuses);
    return o;
  }

  /** The attempt key the rider app was given with this delivery. */
  async function deliveryKey(rider: Rider, orderId: string): Promise<string> {
    const task = (await appGet(rider.auth, '/today')).body.data.deliveries.find((row: { id: string }) => row.id === orderId);
    expect(task, 'the delivery is on the rider\'s list').toBeTruthy();
    return task.attemptKey as string;
  }

  /** The attempt key the rider app was given with this pickup. */
  async function pickupKey(rider: Rider, caseId: string): Promise<string> {
    const task = (await appGet(rider.auth, '/today')).body.data.pickups.find((row: { id: string }) => row.id === caseId);
    expect(task, 'the pickup is on the rider\'s list').toBeTruthy();
    return task.attemptKey as string;
  }

  /** An order the rider took out and delivered with the full cash, through the rider app. */
  async function deliveredBy(rider: Rider, options: { mobile?: string } = {}) {
    const o = await orderFor(rider.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY'], options);
    const done = await appPost(rider.auth, `/orders/${o.id}/delivered`, {
      requestId: randomUUID(), attemptKey: await deliveryKey(rider, o.id), cashCollectedPaise: o.grandTotalPaise,
    });
    expect(done.status, 'delivering').toBe(200);
    return o;
  }

  /** A return of one item of a delivered order, approved for ₹50 and scheduled today with the rider. */
  async function pickupFor(rider: Rider, refundTiming: 'AT_PICKUP' | 'AFTER_INSPECTION') {
    const o = await deliveredBy(rider);
    const line = await prisma.orderItem.findFirstOrThrow({ where: { orderId: o.id } });
    const opened = await helper.post(`${api}/returns`).send({
      clientRequestId: randomUUID(), orderId: o.id, kind: 'RETURN_REFUND', reason: 'Wrong colour', requestedAmountPaise: 5000,
      items: [{ orderItemId: line.id, quantity: 1 }],
    });
    const id = opened.body.data.id as string;
    const act = (body: object) => helper.post(`${api}/returns/${id}/actions`).send({ requestId: randomUUID(), note: 'As agreed', ...body });
    expect((await act({ action: 'APPROVE', approvedAmountPaise: 5000, refundTiming })).status).toBeLessThan(300);
    expect((await act({ action: 'SCHEDULE_PICKUP', pickupDate: shopDayKey(new Date()), riderId: rider.id })).status).toBeLessThan(300);
    return { o, id, act };
  }

  return { fixtures, owner, helper, ravi, sunil, orderFor, deliveryKey, pickupKey, deliveredBy, pickupFor, advance: (orderId: string, statuses: string[]) => advance(helper, orderId, statuses) };
}

export type RiderWorld = Awaited<ReturnType<typeof riderWorld>>;
