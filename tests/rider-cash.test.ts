import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { shopDayKey } from '../src/lib/time.js';
import { binary, unzip } from './unzip.js';
import { advance, createTestAdmin, placeTestOrder, prisma, resetDatabase, seedFixtures, signIn, type AdminAgent, type Fixtures, TEST_PASSWORD } from './helpers.js';

let owner: AdminAgent;
let helper: AdminAgent;
let fixtures: Fixtures;
let ravi: { id: string; agent: AdminAgent };
let sunil: { id: string };
const api = '/api/v1/admin';
const today = () => shopDayKey(new Date());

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
  sunil = { id: s.id };
});

/** An order out for delivery with Ravi, total known. */
async function outWithRavi(quantity = 2) {
  const o = await placeTestOrder(fixtures, [{ productId: fixtures.products.notebook.id, quantity }]);
  await helper.post(`${api}/orders/${o.id}/rider`).send({ requestId: randomUUID(), riderId: ravi.id });
  await advance(helper, o.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERED']);
  return o;
}
const collect = (orderId: string, riderId?: string) =>
  helper.patch(`${api}/orders/${orderId}/payment`).send({ paymentStatus: 'COLLECTED', ...(riderId ? { collectedByRiderId: riderId } : {}) });
const held = async (riderId: string) => (await helper.get(`${api}/riders/${riderId}`)).body.data.cashInHandPaise as number;
const handover = (riderId: string, amountPaise: number, requestId = randomUUID()) =>
  helper.post(`${api}/riders/${riderId}/handovers`).send({ requestId, amountPaise, note: 'Handed in at the counter' });

describe('cash a rider collects', () => {
  it('counts as the rider\'s until handed over, everywhere it is shown', async () => {
    const o = await outWithRavi();
    const collected = await collect(o.id, ravi.id);
    expect(collected.status).toBe(200);
    expect(collected.body.data.payments[0]).toMatchObject({ method: 'CASH', collectedByRider: { id: ravi.id, name: 'Ravi' } });
    expect(await held(ravi.id)).toBe(o.grandTotalPaise);
    expect((await ravi.agent.get(`${api}/rider/cash`)).body.data.cashInHandPaise).toBe(o.grandTotalPaise);
    expect((await helper.get(`${api}/riders`)).body.data.find((r: { id: string }) => r.id === ravi.id).cashInHandPaise).toBe(o.grandTotalPaise);
    expect((await helper.get(`${api}/dashboard`)).body.data.cashWithRidersPaise).toBe(o.grandTotalPaise);
  });

  it('only takes cash, and only by an active rider', async () => {
    const o = await outWithRavi();
    const upi = await helper.post(`${api}/orders/${o.id}/payments`).send({ requestId: randomUUID(), amountPaise: 100, method: 'UPI', collectedByRiderId: ravi.id });
    expect(upi.body.error.code).toBe('PAYMENT_NOT_ALLOWED');
    await prisma.adminUser.update({ where: { id: sunil.id }, data: { isActive: false } });
    expect((await collect(o.id, sunil.id)).body.error.code).toBe('RIDER_NOT_AVAILABLE');
    expect(await prisma.riderCashEntry.count()).toBe(0);
  });

  it('is taken back automatically when the payment is reversed', async () => {
    const o = await outWithRavi();
    await collect(o.id, ravi.id);
    expect((await owner.post(`${api}/orders/${o.id}/undo-collection`).send({ reason: 'Customer had not paid yet' })).status).toBe(200);
    expect(await held(ravi.id)).toBe(0);
    const entries = await prisma.riderCashEntry.findMany({ orderBy: { createdAt: 'asc' } });
    expect(entries.map((e) => [e.type, e.amountPaise])).toEqual([['COD_COLLECTED', o.grandTotalPaise], ['CORRECTION', -o.grandTotalPaise]]);
  });
});

describe('handovers', () => {
  it('never take more than the rider holds, and count once per retry key', async () => {
    const o = await outWithRavi();
    await collect(o.id, ravi.id);
    expect((await handover(ravi.id, o.grandTotalPaise + 1)).body.error.code).toBe('CASH_LIMIT_EXCEEDED');
    const key = randomUUID();
    const twice = await Promise.all([handover(ravi.id, 20000, key), handover(ravi.id, 20000, key)]);
    expect(twice.map((r) => r.status)).toEqual([201, 201]);
    expect(await held(ravi.id)).toBe(o.grandTotalPaise - 20000);
    expect((await helper.post(`${api}/riders/${ravi.id}/handovers`).send({ requestId: key, amountPaise: 1 })).body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect((await ravi.agent.post(`${api}/riders/${ravi.id}/handovers`).send({ requestId: randomUUID(), amountPaise: 1 })).status).toBe(403);
  });

  it('cannot both pass when two arrive together for more than the rider holds', async () => {
    const o = await outWithRavi();
    await collect(o.id, ravi.id);
    const big = Math.ceil(o.grandTotalPaise * 0.6);
    const results = await Promise.all([handover(ravi.id, big), handover(ravi.id, big)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 422]);
    expect(await held(ravi.id)).toBe(o.grandTotalPaise - big);
  });
});

describe('corrections', () => {
  it('are for super admins only, with a reason and a non-zero amount', async () => {
    const correct = (agent: AdminAgent, body: object) => agent.post(`${api}/riders/${ravi.id}/corrections`).send({ requestId: randomUUID(), ...body });
    expect((await correct(helper, { amountPaise: 500, reason: 'Counted short yesterday' })).status).toBe(403);
    expect((await correct(owner, { amountPaise: 0, reason: 'Nothing at all' })).status).toBe(400);
    expect((await correct(owner, { amountPaise: 500, reason: 'no' })).status).toBe(400);
    expect((await correct(owner, { amountPaise: -500, reason: 'Counted 5 rupees short' })).body.data.cashInHandPaise).toBe(-500);
  });

  it('keeps every entry permanent', async () => {
    await owner.post(`${api}/riders/${ravi.id}/corrections`).send({ requestId: randomUUID(), amountPaise: 300, reason: 'Opening float' });
    const entry = await prisma.riderCashEntry.findFirstOrThrow();
    await expect(prisma.riderCashEntry.update({ where: { id: entry.id }, data: { amountPaise: 1 } })).rejects.toThrow(/permanent/);
    await expect(prisma.riderCashEntry.delete({ where: { id: entry.id } })).rejects.toThrow(/permanent/);
  });
});

describe('refunds handed back by a rider', () => {
  it('come out of the pickup rider\'s cash at the door', async () => {
    const o = await outWithRavi();
    await collect(o.id, ravi.id);
    const line = await prisma.orderItem.findFirstOrThrow({ where: { orderId: o.id } });
    const id = (await helper.post(`${api}/returns`).send({ clientRequestId: randomUUID(), orderId: o.id, kind: 'RETURN_REFUND', reason: 'Wrong colour', requestedAmountPaise: 5000, items: [{ orderItemId: line.id, quantity: 1 }] })).body.data.id as string;
    const act = (body: object) => helper.post(`${api}/returns/${id}/actions`).send({ requestId: randomUUID(), note: 'As agreed', ...body });
    await act({ action: 'APPROVE', approvedAmountPaise: 5000, refundTiming: 'AT_PICKUP' });
    await act({ action: 'SCHEDULE_PICKUP', pickupDate: today(), riderId: ravi.id });
    const picked = await act({ action: 'PICK_UP', payoutReference: 'DOOR-77' });
    expect(picked.body.data).toMatchObject({ pickedUpByName: 'Ravi', refundPaidByName: 'Ravi' });
    expect(await held(ravi.id)).toBe(o.grandTotalPaise - 5000);
  });

  it('stay with the shop when the pickup step names someone other than the assigned rider', async () => {
    const o = await outWithRavi();
    await collect(o.id, ravi.id);
    const line = await prisma.orderItem.findFirstOrThrow({ where: { orderId: o.id } });
    const id = (await helper.post(`${api}/returns`).send({ clientRequestId: randomUUID(), orderId: o.id, kind: 'RETURN_REFUND', reason: 'Wrong colour', requestedAmountPaise: 5000, items: [{ orderItemId: line.id, quantity: 1 }] })).body.data.id as string;
    const act = (body: object) => helper.post(`${api}/returns/${id}/actions`).send({ requestId: randomUUID(), note: 'As agreed', ...body });
    await act({ action: 'APPROVE', approvedAmountPaise: 5000, refundTiming: 'AT_PICKUP' });
    await act({ action: 'SCHEDULE_PICKUP', pickupDate: today(), riderId: ravi.id });
    const picked = await act({ action: 'PICK_UP', payoutReference: 'DOOR-78', performedByName: 'Shop owner' });
    expect(picked.body.data).toMatchObject({ pickedUpByName: 'Shop owner', refundPaidByName: 'Shop owner' });
    expect(await held(ravi.id)).toBe(o.grandTotalPaise);
    expect(await prisma.riderCashEntry.count({ where: { type: 'REFUND_PAID' } })).toBe(0);
  });

  it('can be paid by a rider later, in cash only', async () => {
    const o = await outWithRavi();
    await collect(o.id);
    const id = (await helper.post(`${api}/returns`).send({ clientRequestId: randomUUID(), orderId: o.id, kind: 'REFUND_ONLY', reason: 'Late', requestedAmountPaise: 2000, items: [] })).body.data.id as string;
    const act = (body: object) => helper.post(`${api}/returns/${id}/actions`).send({ requestId: randomUUID(), note: 'As agreed', ...body });
    await act({ action: 'APPROVE', approvedAmountPaise: 2000 });
    expect((await act({ action: 'PAY_REFUND', payoutReference: 'UPI-9', method: 'UPI', paidByRiderId: ravi.id })).body.error.code).toBe('PAYMENT_NOT_ALLOWED');
    const paid = await act({ action: 'PAY_REFUND', payoutReference: 'CASH-9', paidByRiderId: ravi.id });
    expect(paid.body.data).toMatchObject({ status: 'COMPLETED', refundPaidByName: 'Ravi' });
    expect(await held(ravi.id)).toBe(-2000);
  });
});

describe('deactivating a rider who holds cash', () => {
  it('waits until the cash is handed over', async () => {
    const o = await outWithRavi();
    await collect(o.id, ravi.id);
    const refused = await owner.patch(`${api}/staff/${ravi.id}`).send({ currentPassword: TEST_PASSWORD, isActive: false });
    expect(refused.body.error.code).toBe('RIDER_HOLDS_CASH');
    await handover(ravi.id, o.grandTotalPaise);
    expect((await owner.patch(`${api}/staff/${ravi.id}`).send({ currentPassword: TEST_PASSWORD, isActive: false })).status).toBe(200);
  });
});

describe('daily reconciliation and history', () => {
  it('splits counter and rider cash, and carries each rider\'s balance from the day before', async () => {
    const a = await outWithRavi();
    const b = await outWithRavi(1);
    await collect(a.id, ravi.id);
    await helper.post(`${api}/orders/${b.id}/payments`).send({ requestId: randomUUID(), amountPaise: 1000, method: 'UPI' });
    await collect(b.id);
    await handover(ravi.id, 10000);
    // Move Ravi's collection to yesterday, so today opens with it (entries are permanent: the test lifts the rule briefly).
    const yesterday = new Date(Date.now() - 86_400_000);
    await prisma.$executeRawUnsafe('ALTER TABLE "RiderCashEntry" DISABLE TRIGGER "RiderCashEntry_permanent"');
    try { await prisma.$executeRaw`UPDATE "RiderCashEntry" SET "happenedAt" = ${yesterday} WHERE "type" = 'COD_COLLECTED'`; }
    finally { await prisma.$executeRawUnsafe('ALTER TABLE "RiderCashEntry" ENABLE TRIGGER "RiderCashEntry_permanent"'); }

    const day = (await helper.get(`${api}/cash/daily?date=${today()}`)).body.data;
    expect(day.received).toMatchObject({ UPI: 1000, CASH: a.grandTotalPaise + b.grandTotalPaise - 1000 });
    expect(day.cash).toMatchObject({ atCounterPaise: b.grandTotalPaise - 1000, byRidersPaise: a.grandTotalPaise, handedOverByRidersPaise: 10000, intoShopPaise: b.grandTotalPaise - 1000 + 10000 });
    expect(day.riders).toEqual([expect.objectContaining({ name: 'Ravi', openingPaise: a.grandTotalPaise, collectedPaise: 0, handedOverPaise: 10000, closingPaise: a.grandTotalPaise - 10000 })]);
    expect((await ravi.agent.get(`${api}/cash/daily`)).status).toBe(403);
  });

  it('lists a rider\'s deliveries with failure reasons, moves and cash for a period', async () => {
    const delivered = await outWithRavi();
    await collect(delivered.id, ravi.id);
    const failed = await placeTestOrder(fixtures, [{ productId: fixtures.products.notebook.id, quantity: 1 }]);
    await helper.post(`${api}/orders/${failed.id}/rider`).send({ requestId: randomUUID(), riderId: sunil.id });
    await helper.post(`${api}/orders/${failed.id}/rider`).send({ requestId: randomUUID(), riderId: ravi.id, reason: 'Sunil went home early' });
    await advance(helper, failed.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY']);
    await helper.patch(`${api}/orders/${failed.id}/status`).send({ status: 'DELIVERY_FAILED', note: 'Gate locked, no answer' });

    const history = (await helper.get(`${api}/riders/${ravi.id}/history?from=${today()}&to=${today()}`)).body.data;
    expect(history.deliveries.map((d: { orderNumber: string; orderStatus: string; failedReason: string | null }) => [d.orderNumber, d.orderStatus, d.failedReason])).toEqual([
      [delivered.orderNumber, 'DELIVERED', null],
      [failed.orderNumber, 'DELIVERY_FAILED', 'Gate locked, no answer'],
    ]);
    expect(history.moves).toEqual(expect.arrayContaining([expect.objectContaining({ from: 'Sunil', to: 'Ravi', reason: 'Sunil went home early' })]));
    expect(history.cash).toMatchObject({ openingPaise: 0, collectedPaise: delivered.grandTotalPaise, closingPaise: delivered.grandTotalPaise });
    const ledger = (await helper.get(`${api}/riders/${ravi.id}/ledger?limit=1`)).body.data;
    expect(ledger.pagination.total).toBe(1);
    expect(ledger.items[0]).toMatchObject({ type: 'COD_COLLECTED', order: { orderNumber: delivered.orderNumber } });
    expect((await ravi.agent.get(`${api}/riders/${ravi.id}/history`)).status).toBe(403);
  });
});

describe('Excel exports', () => {
  it('download the day and a rider\'s history as workbooks with the same figures', async () => {
    const o = await outWithRavi();
    await collect(o.id, ravi.id);
    await handover(ravi.id, 10000);
    const day = await helper.get(`${api}/cash/daily/export?date=${today()}`).buffer(true).parse(binary);
    expect(day.status).toBe(200);
    expect(day.headers['content-type']).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(day.headers['content-disposition']).toBe(`attachment; filename="doorkart-cash-${today()}.xlsx"`);
    const dayFiles = unzip(day.body as Buffer);
    expect([...dayFiles.get('xl/workbook.xml')!.matchAll(/<sheet name="([^"]*)"/g)].map((m) => m[1])).toEqual(['Summary', 'Riders', 'Payments', 'Rider cash', 'Refunds']);
    // Riders sheet: Ravi's closing balance in rupees; Payments sheet: the order and who collected it.
    expect(dayFiles.get('xl/worksheets/sheet2.xml')).toContain(`<v>${((o.grandTotalPaise - 10000) / 100).toFixed(2)}</v>`);
    expect(dayFiles.get('xl/worksheets/sheet3.xml')).toContain(o.orderNumber);
    expect(dayFiles.get('xl/worksheets/sheet3.xml')).toContain('<t>Ravi</t>');
    expect(dayFiles.get('xl/worksheets/sheet4.xml')).toContain('<t>Handed to shop</t>');

    const history = await helper.get(`${api}/riders/${ravi.id}/history/export?from=${today()}&to=${today()}`).buffer(true).parse(binary);
    expect(history.headers['content-disposition']).toBe(`attachment; filename="doorkart-rider-ravi-${today()}.xlsx"`);
    const historyFiles = unzip(history.body as Buffer);
    expect([...historyFiles.get('xl/workbook.xml')!.matchAll(/<sheet name="([^"]*)"/g)].map((m) => m[1])).toEqual(['Summary', 'Deliveries', 'Pickups', 'Moves', 'Cash']);
    expect(historyFiles.get('xl/worksheets/sheet2.xml')).toContain(o.orderNumber);
  });

  it('are for the shop only, and a history covers at most a year', async () => {
    expect((await ravi.agent.get(`${api}/cash/daily/export`)).status).toBe(403);
    expect((await ravi.agent.get(`${api}/riders/${ravi.id}/history/export`)).status).toBe(403);
    expect((await helper.get(`${api}/riders/${ravi.id}/history/export?from=2025-01-01&to=2026-12-17`)).status).toBe(400);
    expect((await helper.get(`${api}/riders/${sunil.id}x/history/export`)).status).toBe(404);
  });
});
