import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { advance, createTestAdmin, placeTestOrder, prisma, resetDatabase, seedFixtures, signIn, type AdminAgent, type Fixtures, TEST_PASSWORD } from './helpers.js';

const OWNER = 'owner@example.test';
const HELPER = 'helper@example.test';
let owner: AdminAgent;
let helper: AdminAgent;
let fixtures: Fixtures;
let ravi: { id: string; agent: AdminAgent };
let sunil: { id: string; agent: AdminAgent };
const api = '/api/v1/admin';

beforeEach(async () => {
  await resetDatabase();
  fixtures = await seedFixtures();
  await createTestAdmin({ email: OWNER, name: 'Owner', role: 'SUPER_ADMIN' });
  await createTestAdmin({ email: HELPER, name: 'Helper', role: 'ADMIN' });
  const r = await createTestAdmin({ email: 'ravi@example.test', name: 'Ravi', role: 'RIDER' });
  const s = await createTestAdmin({ email: 'sunil@example.test', name: 'Sunil', role: 'RIDER' });
  owner = await signIn(OWNER);
  helper = await signIn(HELPER);
  ravi = { id: r.id, agent: await signIn('ravi@example.test') };
  sunil = { id: s.id, agent: await signIn('sunil@example.test') };
});

const order = () => placeTestOrder(fixtures, [{ productId: fixtures.products.notebook.id, quantity: 2 }]);
const assign = (agent: AdminAgent, orderId: string, riderId: string | null, reason?: string) =>
  agent.post(`${api}/orders/${orderId}/rider`).send({ requestId: randomUUID(), riderId, ...(reason ? { reason } : {}) });
const today = async (rider: { agent: AdminAgent }) => (await rider.agent.get(`${api}/rider/today`)).body.data;

describe('who can use what', () => {
  it('closes every shop page to riders and the rider page to shop staff', async () => {
    for (const path of ['/orders', '/dashboard', '/customers', '/products', '/returns', '/riders', '/settings', '/staff', '/notifications/templates', '/insights']) {
      expect((await ravi.agent.get(`${api}${path}`)).status, path).toBe(403);
    }
    expect((await ravi.agent.post(`${api}/orders/assign-rider`).send({ requestId: randomUUID(), orderIds: ['x'], riderId: ravi.id })).status).toBe(403);
    expect((await ravi.agent.get(`${api}/auth/me`)).body.data.admin).toMatchObject({ role: 'RIDER', name: 'Ravi' });
    expect((await ravi.agent.get(`${api}/rider/today`)).status).toBe(200);
    expect((await helper.get(`${api}/rider/today`)).status).toBe(403);
    expect((await owner.get(`${api}/rider/today`)).status).toBe(403);
  });

  it('lists riders with their open work for the shop', async () => {
    const o = await order();
    await assign(helper, o.id, ravi.id);
    const riders = (await helper.get(`${api}/riders`)).body.data;
    expect(riders.map((r: { name: string; openDeliveries: number }) => [r.name, r.openDeliveries])).toEqual([['Ravi', 1], ['Sunil', 0]]);
  });
});

describe('assigning deliveries', () => {
  it('shows a rider only their own deliveries, with what to collect', async () => {
    const o = await order();
    const assigned = await assign(helper, o.id, ravi.id);
    expect(assigned.body.data).toMatchObject({ rider: { id: ravi.id, name: 'Ravi' }, canChangeRider: true });
    expect(assigned.body.data.riderHistory).toEqual([expect.objectContaining({ fromRider: null, toRider: { id: ravi.id, name: 'Ravi' }, assignedByName: 'Helper', reason: null })]);
    const mine = await today(ravi);
    expect(mine.deliveries).toEqual([expect.objectContaining({ id: o.id, orderNumber: o.orderNumber, amountDuePaise: o.grandTotalPaise, customerPhone: expect.any(String) })]);
    expect(mine.deliveries[0]).not.toHaveProperty('trackingToken');
    expect((await today(sunil)).deliveries).toEqual([]);
  });

  it('moves a delivery only with a reason, and the old rider loses it at once', async () => {
    const o = await order();
    await assign(helper, o.id, ravi.id);
    expect((await assign(helper, o.id, sunil.id)).body.error.code).toBe('REASON_REQUIRED');
    expect((await assign(helper, o.id, sunil.id, 'no')).status).toBe(400);
    const moved = await assign(helper, o.id, sunil.id, 'Ravi is off sick today');
    expect(moved.body.data.rider.name).toBe('Sunil');
    expect((await today(ravi)).deliveries).toEqual([]);
    expect((await today(sunil)).deliveries).toHaveLength(1);
    expect((await assign(helper, o.id, null)).body.error.code).toBe('REASON_REQUIRED');
    const back = await assign(helper, o.id, null, 'Customer will collect from the shop');
    expect(back.body.data.rider).toBeNull();
    expect(back.body.data.riderHistory.map((h: { reason: string | null }) => h.reason)).toEqual([null, 'Ravi is off sick today', 'Customer will collect from the shop']);
  });

  it('only gives work to active riders, and only for orders not yet finished', async () => {
    const o = await order();
    const helperId = (await prisma.adminUser.findUniqueOrThrow({ where: { email: HELPER } })).id;
    expect((await assign(helper, o.id, helperId)).body.error.code).toBe('RIDER_NOT_AVAILABLE');
    await prisma.adminUser.update({ where: { id: sunil.id }, data: { isActive: false } });
    expect((await assign(helper, o.id, sunil.id)).body.error.code).toBe('RIDER_NOT_AVAILABLE');
    await advance(helper, o.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    const late = await assign(helper, o.id, ravi.id);
    expect(late.body.error.code).toBe('ASSIGNMENT_NOT_ALLOWED');
    expect((await helper.get(`${api}/orders/${o.id}`)).body.data.canChangeRider).toBe(false);
  });

  it('assigns in bulk all or nothing, once per retry key', async () => {
    const a = await order(); const b = await order(); const done = await order();
    await advance(helper, done.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    const refused = await helper.post(`${api}/orders/assign-rider`).send({ requestId: randomUUID(), orderIds: [a.id, b.id, done.id], riderId: ravi.id });
    expect(refused.body.error.code).toBe('ASSIGNMENT_NOT_ALLOWED');
    expect(await prisma.order.count({ where: { riderId: ravi.id } })).toBe(0);
    const body = { requestId: randomUUID(), orderIds: [a.id, b.id], riderId: ravi.id };
    const results = await Promise.all([1, 2].map(() => helper.post(`${api}/orders/assign-rider`).send(body)));
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(await prisma.riderAssignment.count()).toBe(2);
    expect((await helper.post(`${api}/orders/assign-rider`).send({ ...body, riderId: sunil.id })).body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    const list = (await helper.get(`${api}/orders?riderId=${ravi.id}`)).body.data;
    expect(list.items.map((i: { rider: { name: string } }) => i.rider.name)).toEqual(['Ravi', 'Ravi']);
    expect((await helper.get(`${api}/orders?riderId=none`)).body.data.pagination.total).toBe(1);
  });

  it('keeps assignment history permanent', async () => {
    const o = await order();
    await assign(helper, o.id, ravi.id);
    const row = await prisma.riderAssignment.findFirstOrThrow();
    await expect(prisma.riderAssignment.update({ where: { id: row.id }, data: { reason: 'edited' } })).rejects.toThrow(/permanent/);
    await expect(prisma.riderAssignment.delete({ where: { id: row.id } })).rejects.toThrow(/permanent/);
  });
});

describe('failed deliveries need a reason', () => {
  it('refuses "delivery failed" without saying what happened', async () => {
    const o = await order();
    await advance(helper, o.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY']);
    expect((await helper.patch(`${api}/orders/${o.id}/status`).send({ status: 'DELIVERY_FAILED' })).status).toBe(400);
    expect((await helper.patch(`${api}/orders/${o.id}/status`).send({ status: 'DELIVERY_FAILED', note: 'Gate locked, no answer' })).status).toBe(200);
  });
});

describe('pickups', () => {
  async function approvedReturn() {
    const o = await order();
    await advance(helper, o.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    await helper.patch(`${api}/orders/${o.id}/payment`).send({ paymentStatus: 'COLLECTED' });
    const line = await prisma.orderItem.findFirstOrThrow({ where: { orderId: o.id } });
    const created = await helper.post(`${api}/returns`).send({ clientRequestId: randomUUID(), orderId: o.id, kind: 'RETURN_REFUND', reason: 'Wrong colour', requestedAmountPaise: 5000, items: [{ orderItemId: line.id, quantity: 1 }] });
    const id = created.body.data.id as string;
    await helper.post(`${api}/returns/${id}/actions`).send({ requestId: randomUUID(), action: 'APPROVE', approvedAmountPaise: 5000, refundTiming: 'AT_PICKUP', note: 'Agreed' });
    return id;
  }
  const act = (id: string, body: object) => helper.post(`${api}/returns/${id}/actions`).send({ requestId: randomUUID(), note: 'Planned with the customer', ...body });

  it('plans a pickup with a rider, who sees it with the cash to hand back', async () => {
    const id = await approvedReturn();
    const day = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const planned = await act(id, { action: 'SCHEDULE_PICKUP', pickupDate: day, riderId: ravi.id, assigneeName: 'ignored' });
    expect(planned.body.data).toMatchObject({ pickupRider: { id: ravi.id, name: 'Ravi' }, pickupAssigneeName: 'Ravi' });
    const mine = await today(ravi);
    expect(mine.pickups).toEqual([expect.objectContaining({ id, refundAtDoorPaise: 5000, reference: expect.stringMatching(/^RT-/) })]);
    expect((await today(sunil)).pickups).toEqual([]);
    const move = (reason?: string) => helper.post(`${api}/returns/${id}/pickup-rider`).send({ requestId: randomUUID(), riderId: sunil.id, ...(reason ? { reason } : {}) });
    expect((await move()).body.error.code).toBe('REASON_REQUIRED');
    expect((await move('Ravi covers another area today')).body.data.pickupRider.name).toBe('Sunil');
    expect((await today(ravi)).pickups).toEqual([]);
    await act(id, { action: 'PICK_UP', payoutReference: 'DOOR-1' });
    expect((await today(sunil)).pickups).toEqual([]);
    expect((await helper.post(`${api}/returns/${id}/pickup-rider`).send({ requestId: randomUUID(), riderId: ravi.id, reason: 'Too late to move' })).body.error.code).toBe('ASSIGNMENT_NOT_ALLOWED');
  });
});

describe('replanning a pickup with someone else', () => {
  it('takes the pickup off its rider, only with a reason', async () => {
    const o = await order();
    await advance(helper, o.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    await helper.patch(`${api}/orders/${o.id}/payment`).send({ paymentStatus: 'COLLECTED' });
    const line = await prisma.orderItem.findFirstOrThrow({ where: { orderId: o.id } });
    const id = (await helper.post(`${api}/returns`).send({ clientRequestId: randomUUID(), orderId: o.id, kind: 'RETURN_ONLY', reason: 'Exchange', requestedAmountPaise: 0, items: [{ orderItemId: line.id, quantity: 1 }] })).body.data.id as string;
    const act = (body: object) => helper.post(`${api}/returns/${id}/actions`).send({ requestId: randomUUID(), ...body });
    await act({ action: 'APPROVE', approvedAmountPaise: 0, note: 'Fine' });
    const day = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    await act({ action: 'SCHEDULE_PICKUP', pickupDate: day, riderId: ravi.id, note: 'Planned' });
    expect((await act({ action: 'SCHEDULE_PICKUP', pickupDate: day, riderId: null, assigneeName: 'Shop helper', note: 'ok!' })).body.error.code).toBe('REASON_REQUIRED');
    const replanned = await act({ action: 'SCHEDULE_PICKUP', pickupDate: day, riderId: null, assigneeName: 'Shop helper', note: 'Ravi has too many pickups today' });
    expect(replanned.body.data).toMatchObject({ pickupRider: null, pickupAssigneeName: 'Shop helper' });
    expect((await today(ravi)).pickups).toEqual([]);
    expect(await prisma.riderAssignment.count({ where: { returnCaseId: id } })).toBe(2);
  });
});

describe('deactivating a rider', () => {
  const deactivate = (id: string) => owner.patch(`${api}/staff/${id}`).send({ currentPassword: TEST_PASSWORD, isActive: false });

  it('waits until their open work is moved, then signs them out everywhere', async () => {
    const o = await order();
    await assign(helper, o.id, ravi.id);
    const refused = await deactivate(ravi.id);
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('RIDER_HAS_OPEN_WORK');
    expect((await owner.patch(`${api}/staff/${ravi.id}`).send({ currentPassword: TEST_PASSWORD, role: 'ADMIN' })).body.error.code).toBe('RIDER_HAS_OPEN_WORK');
    await assign(helper, o.id, sunil.id, 'Ravi is leaving');
    expect((await deactivate(ravi.id)).status).toBe(200);
    expect((await ravi.agent.get(`${api}/rider/today`)).status).toBe(401);
  });

  it('ends every session on a role change, and the new role applies after signing in again', async () => {
    expect((await owner.patch(`${api}/staff/${sunil.id}`).send({ currentPassword: TEST_PASSWORD, role: 'ADMIN' })).status).toBe(200);
    // The old session is gone at once, on every route.
    expect((await sunil.agent.get(`${api}/rider/today`)).status).toBe(401);
    expect((await sunil.agent.get(`${api}/orders`)).status).toBe(401);
    const again = await signIn('sunil@example.test');
    expect((await again.get(`${api}/rider/today`)).status).toBe(403);
    expect((await again.get(`${api}/orders`)).status).toBe(200);
  });
});
