import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';

import { prisma, signIn, TEST_PASSWORD } from './helpers.js';
import { api, appGet, appPost, riderWorld, type Rider, type RiderWorld } from './rider-world.js';

/**
 * Rider app, Phase 3: a money update the server refused is sent to the shop with its full request key, is never
 * applied after that, and is closed once by the shop with the money's own record, or none. Closing never moves money.
 */

let w: RiderWorld;
beforeEach(async () => {
  w = await riderWorld();
});

const OUT = ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY'];
const report = (rider: Rider, body: object) => appPost(rider.auth, '/reports', body);
const lookup = async (rider: Rider, requestId: string) => (await appGet(rider.auth, `/operations/${requestId}`)).body.data;
const list = async (riderId: string) => (await w.helper.get(`${api}/riders/${riderId}/settlements`)).body.data;
const settle = (by: { post: RiderWorld['helper']['post'] }, riderId: string, body: object) =>
  by.post(`${api}/riders/${riderId}/settlements`).send({ requestId: randomUUID(), reason: 'Checked with the rider', ...body });
const money = async () => ({
  payments: await prisma.orderPayment.findMany({ orderBy: { id: 'asc' } }),
  cash: await prisma.riderCashEntry.findMany({ orderBy: { id: 'asc' } }),
});

/** Ravi took the cash, but the shop moved the order to Sunil first: the phone's Delivered is refused, then reported. */
async function refusedDelivery(options: { send?: boolean } = {}) {
  const o = await w.orderFor(w.ravi.id, OUT);
  const action = { requestId: randomUUID(), attemptKey: await w.deliveryKey(w.ravi, o.id), cashCollectedPaise: o.grandTotalPaise };
  const moved = await w.helper.post(`${api}/orders/${o.id}/rider`).send({ requestId: randomUUID(), riderId: w.sunil.id, reason: 'Ravi is off sick' });
  expect(moved.status).toBeLessThan(300);
  expect((await appPost(w.ravi.auth, `/orders/${o.id}/delivered`, action)).status).toBe(404);
  const sent = { requestId: action.requestId, action: 'DELIVERED', orderId: o.id, amountPaise: o.grandTotalPaise, refusalCode: 'ORDER_NOT_FOUND', phoneTime: '2026-12-23T09:30:00.000Z' };
  if (options.send !== false) expect((await report(w.ravi, sent)).body.data.result).toBe('REPORTED');
  return { o, action, sent };
}

/** The shop records the cash as taken by Ravi, in the usual way. */
async function recordCash(orderId: string, amountPaise: number, riderId = w.ravi.id) {
  const res = await w.helper.post(`${api}/orders/${orderId}/payments`).send({ requestId: randomUUID(), amountPaise, method: 'CASH', collectedByRiderId: riderId });
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  return prisma.orderPayment.findFirstOrThrow({ where: { orderId, kind: 'RECEIVED' }, orderBy: { createdAt: 'desc' } });
}

describe('"Send to the shop"', () => {
  it('keeps the full key, says so in the lookup, and answers the same when sent again', async () => {
    const { o, action, sent } = await refusedDelivery();
    expect((await report(w.ravi, sent)).body.data).toMatchObject({ result: 'ALREADY_REPORTED', requestId: action.requestId, applied: null, settlement: null });
    expect((await lookup(w.ravi, action.requestId)).report.reportedAt).toBeTruthy();
    // Another rider learns nothing about it.
    expect(await lookup(w.sunil, action.requestId)).toMatchObject({ applied: null, report: null, settlement: null });
    const other = await report(w.ravi, { ...sent, amountPaise: 100 });
    expect([other.status, other.body.error.code]).toEqual([409, 'IDEMPOTENCY_CONFLICT']);

    const data = await list(w.ravi.id);
    expect(data.open).toHaveLength(1);
    expect(data.open[0]).toMatchObject({
      operationRef: `${action.requestId.slice(0, 4)}-${action.requestId.slice(4, 8)}`.toUpperCase(), action: 'DELIVERED',
      order: { id: o.id, orderNumber: o.orderNumber }, phoneAmountPaise: o.grandTotalPaise, refusalCode: 'ORDER_NOT_FOUND', phoneTime: '2026-12-23T09:30:00.000Z',
    });
    const riders = (await w.helper.get(`${api}/riders`)).body.data as Array<{ id: string; openReports: number }>;
    expect(Object.fromEntries(riders.map((row) => [row.id, row.openReports]))).toEqual({ [w.ravi.id]: 1, [w.sunil.id]: 0 });
  });

  it('writes nothing when the update went through after all', async () => {
    const o = await w.orderFor(w.ravi.id, OUT);
    const requestId = randomUUID();
    await appPost(w.ravi.auth, `/orders/${o.id}/delivered`, { requestId, attemptKey: await w.deliveryKey(w.ravi, o.id), cashCollectedPaise: o.grandTotalPaise });
    const res = await report(w.ravi, { requestId, action: 'DELIVERED', orderId: o.id, amountPaise: o.grandTotalPaise });
    expect(res.body.data).toMatchObject({ result: 'ALREADY_APPLIED', applied: { action: 'DELIVERED', taskId: o.id }, report: null });
    expect(await prisma.riderOperationSettlement.count()).toBe(0);
  });

  it('is only for money, for tasks that are or were the rider\'s, and only from the app', async () => {
    const { o, sent } = await refusedDelivery({ send: false });
    const pickup = await w.pickupFor(w.sunil, 'AT_PICKUP');
    const refused: Array<[object, number]> = [
      [{ ...sent, amountPaise: 0 }, 400],
      [{ ...sent, action: 'FAILED' }, 400],
      [{ ...sent, returnCaseId: pickup.id }, 400],
      [{ ...sent, requestId: 'short' }, 400],
      [{ ...sent, orderId: pickup.o.id }, 404],
      [{ requestId: randomUUID(), action: 'PICKED_UP', returnCaseId: pickup.id, amountPaise: 5000 }, 404],
      [{ ...sent, orderId: 'nothing' }, 404],
    ];
    for (const [body, status] of refused) expect((await report(w.ravi, body)).status, JSON.stringify(body)).toBe(status);
    const myDay = await signIn('ravi@example.test');
    // My day has no such address, so the request meets the shop-only rule behind it.
    expect((await myDay.post(`${api}/rider/reports`).send(sent)).status).toBe(403);
    expect(await prisma.riderOperationSettlement.count({ where: { orderId: o.id } })).toBe(0);
  });
});

describe('a reported or settled key', () => {
  it('is never applied, even when its request arrives later and still matches the task', async () => {
    // Nothing changes about the task here, so the attempt key alone would let these through.
    const o = await w.orderFor(w.ravi.id, OUT);
    const door = await w.pickupFor(w.ravi, 'AT_PICKUP');
    const delivered = { requestId: randomUUID(), attemptKey: await w.deliveryKey(w.ravi, o.id), cashCollectedPaise: o.grandTotalPaise };
    const picked = { requestId: randomUUID(), attemptKey: await w.pickupKey(w.ravi, door.id), receiptNumber: 'DOOR-9' };
    await report(w.ravi, { requestId: delivered.requestId, action: 'DELIVERED', orderId: o.id, amountPaise: o.grandTotalPaise });
    await report(w.ravi, { requestId: picked.requestId, action: 'PICKED_UP', returnCaseId: door.id, amountPaise: 5000, receiptNumber: 'DOOR-9' });
    const before = await money();
    const late = async () => {
      for (const res of [await appPost(w.ravi.auth, `/orders/${o.id}/delivered`, delivered), await appPost(w.ravi.auth, `/pickups/${door.id}/picked-up`, picked)]) {
        expect([res.status, res.body.error.code]).toEqual([409, 'OPERATION_REPORTED']);
      }
    };
    await late();
    // "No money moved" changes nothing about the task either.
    for (const row of (await list(w.ravi.id)).open) {
      expect((await settle(w.owner, w.ravi.id, { reportId: row.id, resolution: 'NO_MONEY_MOVED', currentPassword: TEST_PASSWORD })).status).toBe(201);
    }
    await late();
    expect(await money()).toEqual(before);
    // The same task can still be recorded, with a new key.
    expect((await appPost(w.ravi.auth, `/orders/${o.id}/delivered`, { ...delivered, requestId: randomUUID() })).status).toBe(200);
  });

  it('never ends up both applied and reported when the two arrive together', async () => {
    for (let round = 0; round < 3; round += 1) {
      const o = await w.orderFor(w.ravi.id, OUT);
      const requestId = randomUUID();
      const attemptKey = await w.deliveryKey(w.ravi, o.id);
      const [applied, reported] = await Promise.all([
        appPost(w.ravi.auth, `/orders/${o.id}/delivered`, { requestId, attemptKey, cashCollectedPaise: o.grandTotalPaise }),
        report(w.ravi, { requestId, action: 'DELIVERED', orderId: o.id, amountPaise: o.grandTotalPaise }),
      ]);
      const wasApplied = applied.status === 200;
      expect(reported.body.data.result).toBe(wasApplied ? 'ALREADY_APPLIED' : 'REPORTED');
      expect(await prisma.orderPayment.count({ where: { orderId: o.id } })).toBe(wasApplied ? 1 : 0);
      expect(await prisma.riderOperationSettlement.count({ where: { orderId: o.id } })).toBe(wasApplied ? 0 : 1);
    }
  });
});

describe('closing an update', () => {
  it('links the payment the shop recorded, moves no money, and tells only that rider\'s phone', async () => {
    const { o, action } = await refusedDelivery();
    const [waiting] = (await list(w.ravi.id)).open;
    expect((await w.helper.get(`${api}/riders/${w.ravi.id}/settlements/${waiting.id}`)).body.data).toMatchObject({ payments: [], refunds: [], corrections: [] });
    const payment = await recordCash(o.id, o.grandTotalPaise);
    expect((await w.helper.get(`${api}/riders/${w.ravi.id}/settlements/${waiting.id}`)).body.data.payments).toMatchObject([{ id: payment.id, amountPaise: o.grandTotalPaise }]);
    const before = await money();
    const body = { requestId: randomUUID(), reportId: waiting.id, resolution: 'PAYMENT_RECORDED', orderPaymentId: payment.id };
    const done = await settle(w.helper, w.ravi.id, body);
    expect(done.status).toBe(201);
    expect(done.body.data).toMatchObject({ open: [], settled: { items: [{ resolution: 'PAYMENT_RECORDED', recordedAmountPaise: o.grandTotalPaise, settledByName: 'Helper', reason: 'Checked with the rider', paymentReversed: false }] } });
    // A retry of the same request changes nothing; the same key with other details is refused.
    expect((await settle(w.helper, w.ravi.id, body)).status).toBe(201);
    expect((await settle(w.helper, w.ravi.id, { ...body, reason: 'Another reason' })).body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(await money()).toEqual(before);
    expect(await prisma.riderOperationSettlement.count()).toBe(2);

    const seen = await lookup(w.ravi, action.requestId);
    expect(seen).toMatchObject({ applied: null, settlement: { resolution: 'PAYMENT_RECORDED', action: 'DELIVERED', taskType: 'ORDER', taskId: o.id, reference: o.orderNumber, phoneAmountPaise: o.grandTotalPaise, recordedAmountPaise: o.grandTotalPaise, settledByName: 'Helper' } });
    expect(JSON.stringify(seen)).not.toContain('Checked with the rider');
    expect((await lookup(w.sunil, action.requestId)).settlement).toBeNull();
  });

  it('closes each update once and uses each record once', async () => {
    const first = await refusedDelivery();
    const payment = await recordCash(first.o.id, first.o.grandTotalPaise);
    // A second refused try for the same order, reported too.
    await report(w.ravi, { ...first.sent, requestId: randomUUID() });
    const [one, two] = (await list(w.ravi.id)).open;
    expect((await settle(w.helper, w.ravi.id, { reportId: one.id, resolution: 'PAYMENT_RECORDED', orderPaymentId: payment.id })).status).toBe(201);
    for (const reportId of [one.id, two.id]) {
      const again = await settle(w.helper, w.ravi.id, { reportId, resolution: 'PAYMENT_RECORDED', orderPaymentId: payment.id });
      expect([again.status, again.body.error.code]).toEqual([409, 'OPERATION_ALREADY_SETTLED']);
    }
    const both = await Promise.all([1, 2].map(() => settle(w.owner, w.ravi.id, { reportId: two.id, resolution: 'NO_MONEY_MOVED', currentPassword: TEST_PASSWORD })));
    expect(both.map((res) => res.status).sort()).toEqual([201, 409]);
  });

  it('refuses a record that is not this rider\'s money for this update', async () => {
    const { o } = await refusedDelivery();
    const [waiting] = (await list(w.ravi.id)).open;
    const elsewhere = await w.deliveredBy(w.ravi);
    const otherOrder = await prisma.orderPayment.findFirstOrThrow({ where: { orderId: elsewhere.id } });
    const sunils = await recordCash(o.id, 1000, w.sunil.id);
    const reversed = await recordCash(o.id, 1000);
    expect((await w.owner.post(`${api}/orders/${o.id}/payments/${reversed.id}/reverse`).send({ requestId: randomUUID(), reason: 'Typed twice' })).status).toBeLessThan(300);
    const reversal = await prisma.riderCashEntry.findFirstOrThrow({ where: { riderId: w.ravi.id, type: 'CORRECTION' } });
    await w.owner.post(`${api}/riders/${w.ravi.id}/corrections`).send({ requestId: randomUUID(), amountPaise: -500, reason: 'Counted short' });
    const short = await prisma.riderCashEntry.findFirstOrThrow({ where: { riderId: w.ravi.id, type: 'CORRECTION', orderPaymentId: null } });
    const tries = [
      ...[otherOrder, sunils, reversed].map((row) => ({ resolution: 'PAYMENT_RECORDED', orderPaymentId: row.id })),
      ...[reversal, short].map((row) => ({ resolution: 'CORRECTION_RECORDED', cashEntryId: row.id })),
      { resolution: 'REFUND_RECORDED', cashEntryId: short.id },
    ];
    for (const body of tries) {
      const res = await settle(w.helper, w.ravi.id, { reportId: waiting.id, ...body });
      expect([res.status, res.body.error.code], JSON.stringify(body)).toEqual([422, 'SETTLEMENT_NOT_ALLOWED']);
    }
    // Another rider's page does not know this update.
    expect((await settle(w.helper, w.sunil.id, { reportId: waiting.id, resolution: 'PAYMENT_RECORDED', orderPaymentId: sunils.id })).body.error.code).toBe('SETTLEMENT_NOT_FOUND');
    expect((await list(w.ravi.id)).open).toHaveLength(1);
  });

  it('closes a door refund with the refund the shop recorded for this rider, and keeps its receipt number', async () => {
    const door = await w.pickupFor(w.ravi, 'AT_PICKUP');
    const requestId = randomUUID();
    await report(w.ravi, { requestId, action: 'PICKED_UP', returnCaseId: door.id, amountPaise: 5000, receiptNumber: 'DOOR-7', refusalCode: 'TASK_CHANGED' });
    expect((await door.act({ action: 'PICK_UP', performedByName: 'Ravi', payoutReference: 'DOOR-7' })).status).toBeLessThan(300);
    const [waiting] = (await list(w.ravi.id)).open;
    expect(waiting).toMatchObject({ action: 'PICKED_UP', returnReference: `RT-${door.id.slice(-6).toUpperCase()}`, receiptNumber: 'DOOR-7' });
    const { refunds } = (await w.helper.get(`${api}/riders/${w.ravi.id}/settlements/${waiting.id}`)).body.data;
    expect(refunds).toMatchObject([{ amountPaise: 5000, receiptNumber: 'DOOR-7' }]);
    expect((await settle(w.helper, w.ravi.id, { reportId: waiting.id, resolution: 'REFUND_RECORDED', cashEntryId: refunds[0].id })).status).toBe(201);
    expect((await lookup(w.ravi, requestId)).settlement).toMatchObject({ resolution: 'REFUND_RECORDED', action: 'PICKED_UP', taskType: 'RETURN', taskId: door.id, recordedAmountPaise: 5000 });
  });

  it('accepts a super admin\'s correction, and is not closed by a handover or correction on its own', async () => {
    const { action, o } = await refusedDelivery();
    await w.deliveredBy(w.ravi);
    await w.helper.post(`${api}/riders/${w.ravi.id}/handovers`).send({ requestId: randomUUID(), amountPaise: 100 });
    await w.owner.post(`${api}/riders/${w.ravi.id}/corrections`).send({ requestId: randomUUID(), amountPaise: 4000, reason: 'Cash from the moved order' });
    expect((await lookup(w.ravi, action.requestId)).settlement).toBeNull();
    const [waiting] = (await list(w.ravi.id)).open;
    const { corrections } = (await w.helper.get(`${api}/riders/${w.ravi.id}/settlements/${waiting.id}`)).body.data;
    expect(corrections).toHaveLength(1);
    expect((await settle(w.helper, w.ravi.id, { reportId: waiting.id, resolution: 'CORRECTION_RECORDED', cashEntryId: corrections[0].id })).status).toBe(201);
    // Both amounts are kept, so a difference stays visible.
    expect((await lookup(w.ravi, action.requestId)).settlement).toMatchObject({ phoneAmountPaise: o.grandTotalPaise, recordedAmountPaise: 4000 });
  });

  it('shows when the linked payment was reversed later', async () => {
    const { o } = await refusedDelivery();
    const payment = await recordCash(o.id, o.grandTotalPaise);
    const [waiting] = (await list(w.ravi.id)).open;
    await settle(w.helper, w.ravi.id, { reportId: waiting.id, resolution: 'PAYMENT_RECORDED', orderPaymentId: payment.id });
    await w.owner.post(`${api}/orders/${o.id}/payments/${payment.id}/reverse`).send({ requestId: randomUUID(), reason: 'Typed twice' });
    expect((await list(w.ravi.id)).settled.items[0].paymentReversed).toBe(true);
  });
});

describe('who may close an update', () => {
  it('needs a super admin and their password when no money moved, and never a rider', async () => {
    await refusedDelivery();
    const [waiting] = (await list(w.ravi.id)).open;
    const none = { reportId: waiting.id, resolution: 'NO_MONEY_MOVED' };
    expect((await settle(w.helper, w.ravi.id, { ...none, currentPassword: TEST_PASSWORD })).status).toBe(403);
    expect((await settle(w.owner, w.ravi.id, none)).body.error.code).toBe('REAUTH_REQUIRED');
    expect((await settle(w.owner, w.ravi.id, { ...none, currentPassword: 'wrong-password' })).body.error.code).toBe('INVALID_CREDENTIALS');
    expect(await prisma.securityAuditEvent.count({ where: { action: 'REAUTH_FAILED' } })).toBe(1);
    const riderPanel = await signIn('ravi@example.test');
    expect((await settle(riderPanel, w.ravi.id, { ...none, currentPassword: TEST_PASSWORD })).status).toBe(403);
    expect((await riderPanel.get(`${api}/riders/${w.ravi.id}/settlements`)).status).toBe(403);
    expect((await settle(w.owner, w.ravi.id, { ...none, reason: 'no', currentPassword: TEST_PASSWORD })).status).toBe(400);
    expect((await list(w.ravi.id)).open).toHaveLength(1);
    const done = await settle(w.owner, w.ravi.id, { ...none, currentPassword: TEST_PASSWORD });
    expect(done.body.data.settled.items[0]).toMatchObject({ resolution: 'NO_MONEY_MOVED', recordedAmountPaise: null, settledByName: 'Owner' });
    expect(JSON.stringify(done.body)).not.toContain(TEST_PASSWORD);
  });

  it('keeps every row for good, and the database refuses a settlement without its record', async () => {
    const { o } = await refusedDelivery();
    const row = await prisma.riderOperationSettlement.findFirstOrThrow();
    await expect(prisma.riderOperationSettlement.update({ where: { id: row.id }, data: { phoneAmountPaise: 1 } })).rejects.toThrow();
    await expect(prisma.riderOperationSettlement.delete({ where: { id: row.id } })).rejects.toThrow();
    const base = {
      riderId: w.ravi.id, operationRequestId: row.operationRequestId, action: 'DELIVERED' as const, orderId: o.id, phoneAmountPaise: 100,
      requestFingerprint: 'a'.repeat(64), recordedById: 'x', recordedByName: 'X',
    };
    const wrong = [
      { ...base, kind: 'SETTLEMENT' as const, reportId: row.id, requestId: 'r1', reason: 'Long enough', resolution: 'PAYMENT_RECORDED' as const },
      { ...base, kind: 'SETTLEMENT' as const, requestId: 'r2', reason: 'Long enough', resolution: 'NO_MONEY_MOVED' as const },
      { ...base, kind: 'REPORT' as const, operationRequestId: 'other', reason: 'Not on a report' },
      { ...base, kind: 'REPORT' as const, operationRequestId: 'other', action: 'PICKED_UP' as const },
      { ...base, kind: 'REPORT' as const },
    ];
    for (const data of wrong) await expect(prisma.riderOperationSettlement.create({ data }), JSON.stringify(data)).rejects.toThrow();
  });
});
