import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';

import { shopDayKey } from '../src/lib/time.js';
import { prisma } from './helpers.js';
import { api, appLogin, appPost, riderWorld, type RiderWorld } from './rider-world.js';

/**
 * Rider app, Phase 1: request keys (a repeat returns the first result; a reused key with other content is refused)
 * and attempt keys (an action made against an earlier state of the task is refused with TASK_CHANGED, so a late or
 * repeated request never lands on a newer attempt), on all five rider actions.
 */

let w: RiderWorld;
beforeEach(async () => {
  w = await riderWorld();
});

const count = (where: Parameters<typeof prisma.orderStatusHistory.count>[0]) => prisma.orderStatusHistory.count(where);

describe('attempt keys', () => {
  it('stay the same until the task changes, then never come back', async () => {
    const o = await w.orderFor(w.ravi.id);
    const first = await w.deliveryKey(w.ravi, o.id);
    expect(first).toMatch(/^a1\.[0-9a-f]{32}$/);
    expect(await w.deliveryKey(w.ravi, o.id)).toBe(first);

    expect((await w.helper.post(`${api}/orders/${o.id}/payments`).send({ requestId: randomUUID(), amountPaise: 1000, method: 'UPI', reference: 'UPI-445566' })).status).toBeLessThan(300);
    const afterPayment = await w.deliveryKey(w.ravi, o.id);
    // Moving the order away and back ends with the same rider, but it is still a change.
    await w.helper.post(`${api}/orders/${o.id}/rider`).send({ requestId: randomUUID(), riderId: w.sunil.id, reason: 'Ravi is stuck in traffic' });
    await w.helper.post(`${api}/orders/${o.id}/rider`).send({ requestId: randomUUID(), riderId: w.ravi.id, reason: 'Ravi is free again' });
    const afterMoves = await w.deliveryKey(w.ravi, o.id);
    expect(new Set([first, afterPayment, afterMoves]).size).toBe(3);
  });

  it('refuse a delayed Start after the shop sent the order out itself, or moved it away and back', async () => {
    const o = await w.orderFor(w.ravi.id);
    const seen = await w.deliveryKey(w.ravi, o.id);
    await w.advance(o.id, ['OUT_FOR_DELIVERY']);
    const late = await appPost(w.ravi.auth, `/orders/${o.id}/start`, { requestId: randomUUID(), attemptKey: seen });
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('TASK_CHANGED');
    expect(late.body.error.details).toEqual({ orderStatus: 'OUT_FOR_DELIVERY', attemptKey: await w.deliveryKey(w.ravi, o.id) });
    expect(await count({ where: { orderId: o.id, status: 'OUT_FOR_DELIVERY' } })).toBe(1);

    const moved = await w.orderFor(w.ravi.id);
    const before = await w.deliveryKey(w.ravi, moved.id);
    await w.helper.post(`${api}/orders/${moved.id}/rider`).send({ requestId: randomUUID(), riderId: w.sunil.id, reason: 'Ravi is stuck in traffic' });
    await w.helper.post(`${api}/orders/${moved.id}/rider`).send({ requestId: randomUUID(), riderId: w.ravi.id, reason: 'Ravi is free again' });
    expect((await appPost(w.ravi.auth, `/orders/${moved.id}/start`, { requestId: randomUUID(), attemptKey: before })).body.error.code).toBe('TASK_CHANGED');
    expect((await prisma.order.findUniqueOrThrow({ where: { id: moved.id } })).orderStatus).toBe('PACKED');
  });

  it('record nothing for a delivery made against an earlier trip, even with the same amount', async () => {
    const o = await w.orderFor(w.ravi.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY']);
    const trip1 = await w.deliveryKey(w.ravi, o.id);
    await w.advance(o.id, ['DELIVERY_FAILED', 'OUT_FOR_DELIVERY']);
    const stale = await appPost(w.ravi.auth, `/orders/${o.id}/delivered`, { requestId: randomUUID(), attemptKey: trip1, cashCollectedPaise: o.grandTotalPaise });
    expect(stale.body.error.code).toBe('TASK_CHANGED');
    expect(await prisma.orderPayment.count({ where: { orderId: o.id } })).toBe(0);

    const trip2 = await w.deliveryKey(w.ravi, o.id);
    expect(trip2).not.toBe(trip1);
    const fresh = await appPost(w.ravi.auth, `/orders/${o.id}/delivered`, { requestId: randomUUID(), attemptKey: trip2, cashCollectedPaise: o.grandTotalPaise });
    expect(fresh.body.data).toMatchObject({ result: 'APPLIED', order: { orderStatus: 'DELIVERED', paymentStatus: 'COLLECTED' } });
    expect(await prisma.orderPayment.count({ where: { orderId: o.id } })).toBe(1);
  });

  it('never let a late "couldn\'t deliver" fail a newer trip, yet recognise its own repeat', async () => {
    const o = await w.orderFor(w.ravi.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY']);
    const trip1 = await w.deliveryKey(w.ravi, o.id);
    // Ravi's request is held up; meanwhile the shop records the failure itself and sends the order out again.
    await w.advance(o.id, ['DELIVERY_FAILED', 'OUT_FOR_DELIVERY']);
    const late = await appPost(w.ravi.auth, `/orders/${o.id}/failed`, { requestId: randomUUID(), attemptKey: trip1, reason: 'Customer not at home' });
    expect(late.body.error.code).toBe('TASK_CHANGED');
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).orderStatus).toBe('OUT_FOR_DELIVERY');

    // This time Ravi's failure goes through, his answer is lost, and the shop sends the order out again before he retries.
    const failure = { requestId: randomUUID(), attemptKey: await w.deliveryKey(w.ravi, o.id), reason: 'Phone switched off' };
    const applied = await appPost(w.ravi.auth, `/orders/${o.id}/failed`, failure);
    expect(applied.body.data.result).toBe('APPLIED');
    await w.advance(o.id, ['OUT_FOR_DELIVERY']);
    const retry = await appPost(w.ravi.auth, `/orders/${o.id}/failed`, failure);
    expect(retry.status).toBe(200);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body.data).toMatchObject({ result: 'REPLAYED', appliedAt: applied.body.data.appliedAt, order: { orderStatus: 'OUT_FOR_DELIVERY' } });
    expect(await count({ where: { orderId: o.id, status: 'DELIVERY_FAILED' } })).toBe(2);
  });

  it('never complete a reopened delivery with an old request', async () => {
    const o = await w.orderFor(w.ravi.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY']);
    const trip = await w.deliveryKey(w.ravi, o.id);
    // Nothing collected, so the shop may reopen it.
    const done = { requestId: randomUUID(), attemptKey: trip, cashCollectedPaise: 0 };
    expect((await appPost(w.ravi.auth, `/orders/${o.id}/delivered`, done)).body.data.order.orderStatus).toBe('DELIVERED');
    expect((await w.owner.post(`${api}/orders/${o.id}/reopen-delivery`).send({ reason: 'Customer says it never arrived' })).status).toBe(200);

    const repeat = await appPost(w.ravi.auth, `/orders/${o.id}/delivered`, done);
    expect(repeat.body.data).toMatchObject({ result: 'REPLAYED', order: { orderStatus: 'OUT_FOR_DELIVERY' } });
    const older = await appPost(w.ravi.auth, `/orders/${o.id}/delivered`, { requestId: randomUUID(), attemptKey: trip, cashCollectedPaise: 0 });
    expect(older.body.error.code).toBe('TASK_CHANGED');
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).orderStatus).toBe('OUT_FOR_DELIVERY');
    expect(await count({ where: { orderId: o.id, status: 'DELIVERED' } })).toBe(1);
  });

  it('treat a recorded payment and its reversal as changes', async () => {
    const o = await w.orderFor(w.ravi.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY']);
    const seen = await w.deliveryKey(w.ravi, o.id);
    expect((await w.helper.post(`${api}/orders/${o.id}/payments`).send({ requestId: randomUUID(), amountPaise: 1000, method: 'UPI', reference: 'UPI-778899' })).status).toBeLessThan(300);
    expect((await appPost(w.ravi.auth, `/orders/${o.id}/delivered`, { requestId: randomUUID(), attemptKey: seen, cashCollectedPaise: 100 })).body.error.code).toBe('TASK_CHANGED');

    const afterPayment = await w.deliveryKey(w.ravi, o.id);
    const payment = await prisma.orderPayment.findFirstOrThrow({ where: { orderId: o.id } });
    expect((await w.owner.post(`${api}/orders/${o.id}/payments/${payment.id}/reverse`).send({ requestId: randomUUID(), reason: 'Recorded on the wrong order' })).status).toBeLessThan(300);
    expect((await appPost(w.ravi.auth, `/orders/${o.id}/delivered`, { requestId: randomUUID(), attemptKey: afterPayment, cashCollectedPaise: 100 })).body.error.code).toBe('TASK_CHANGED');
    expect(await prisma.riderCashEntry.count({ where: { riderId: w.ravi.id } })).toBe(0);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).orderStatus).toBe('OUT_FOR_DELIVERY');
  });
});

describe('request keys', () => {
  it('answer a repeat from the first request and refuse a reused key with other content', async () => {
    const o = await w.orderFor(w.ravi.id);
    const start = { requestId: randomUUID(), attemptKey: await w.deliveryKey(w.ravi, o.id) };
    const first = await appPost(w.ravi.auth, `/orders/${o.id}/start`, start);
    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({ result: 'APPLIED', order: { orderStatus: 'OUT_FOR_DELIVERY' } });
    const again = await appPost(w.ravi.auth, `/orders/${o.id}/start`, start);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.body.data).toMatchObject({ result: 'REPLAYED', appliedAt: first.body.data.appliedAt });
    expect(await count({ where: { orderId: o.id, status: 'OUT_FOR_DELIVERY' } })).toBe(1);

    const deliver = { requestId: randomUUID(), attemptKey: first.body.data.attemptKey as string, cashCollectedPaise: o.grandTotalPaise };
    expect((await appPost(w.ravi.auth, `/orders/${o.id}/delivered`, deliver)).body.data.result).toBe('APPLIED');
    expect((await appPost(w.ravi.auth, `/orders/${o.id}/delivered`, deliver)).body.data).toMatchObject({ result: 'REPLAYED', cashInHandPaise: o.grandTotalPaise });
    expect(await prisma.orderPayment.count({ where: { orderId: o.id } })).toBe(1);
    expect(await prisma.riderCashEntry.count({ where: { riderId: w.ravi.id, type: 'COD_COLLECTED' } })).toBe(1);

    const otherCash = await appPost(w.ravi.auth, `/orders/${o.id}/delivered`, { ...deliver, cashCollectedPaise: 100 });
    expect(otherCash.status).toBe(409);
    expect(otherCash.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    const reused = await appPost(w.ravi.auth, `/orders/${o.id}/failed`, { requestId: start.requestId, attemptKey: deliver.attemptKey, reason: 'Customer not at home' });
    expect(reused.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    // A key used on one order means nothing on another rider's order: it is simply not on the list.
    const sunils = await w.orderFor(w.sunil.id);
    expect((await appPost(w.ravi.auth, `/orders/${sunils.id}/start`, start)).status).toBe(404);
  });

  it('record the cash once when two phones send "delivered" at the same moment', async () => {
    const o = await w.orderFor(w.ravi.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY']);
    const attemptKey = await w.deliveryKey(w.ravi, o.id);
    const secondPhone = await appLogin('ravi@example.test');
    const send = (auth: { Authorization: string }) => appPost(auth, `/orders/${o.id}/delivered`, { requestId: randomUUID(), attemptKey, cashCollectedPaise: o.grandTotalPaise });
    const answers = await Promise.all([send(w.ravi.auth), send(secondPhone)]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    expect(answers.find((answer) => answer.status === 409)!.body.error.code).toBe('TASK_CHANGED');
    expect(await prisma.orderPayment.count({ where: { orderId: o.id } })).toBe(1);
    expect(await prisma.riderCashEntry.count({ where: { riderId: w.ravi.id, type: 'COD_COLLECTED' } })).toBe(1);
  });
});

describe('pickup attempts', () => {
  it('refuse a step made before a reschedule, and recognise a repeat even after the pickup moved away', async () => {
    const { id, act } = await w.pickupFor(w.ravi, 'AFTER_INSPECTION');
    const before = await w.pickupKey(w.ravi, id);
    // The shop moves the visit to a later slot the same day.
    expect((await act({ action: 'SCHEDULE_PICKUP', pickupDate: shopDayKey(new Date()), pickupSlot: '4-6 pm', riderId: w.ravi.id })).status).toBeLessThan(300);
    const late = await appPost(w.ravi.auth, `/pickups/${id}/missed`, { requestId: randomUUID(), attemptKey: before, reason: 'Nobody at home' });
    expect(late.status).toBe(409);
    expect(late.body.error).toMatchObject({ code: 'TASK_CHANGED', details: { goodsStage: 'PICKUP_SCHEDULED' } });

    const missed = { requestId: randomUUID(), attemptKey: await w.pickupKey(w.ravi, id), reason: 'Nobody at home' };
    const applied = await appPost(w.ravi.auth, `/pickups/${id}/missed`, missed);
    expect(applied.body.data).toMatchObject({ result: 'APPLIED', pickup: { goodsStage: 'WAITING' } });
    await w.helper.post(`${api}/returns/${id}/pickup-rider`).send({ requestId: randomUUID(), riderId: w.sunil.id, reason: 'Sunil lives nearby' });
    const repeat = await appPost(w.ravi.auth, `/pickups/${id}/missed`, missed);
    expect(repeat.status).toBe(200);
    expect(repeat.headers['idempotent-replayed']).toBe('true');
    expect(repeat.body.data).toMatchObject({ result: 'REPLAYED', appliedAt: applied.body.data.appliedAt, pickup: null, attemptKey: null });
    expect(await prisma.returnCaseEvent.count({ where: { caseId: id, action: 'PICKUP_FAILED' } })).toBe(1);
  });

  it('hand back a door refund once, however often or from however many phones it is sent', async () => {
    const { o, id } = await w.pickupFor(w.ravi, 'AT_PICKUP');
    const step = { requestId: randomUUID(), attemptKey: await w.pickupKey(w.ravi, id), receiptNumber: 'door-77' };
    expect((await appPost(w.ravi.auth, `/pickups/${id}/picked-up`, step)).body.data).toMatchObject({ result: 'APPLIED', pickup: { goodsStage: 'PICKED_UP', refundPaid: true } });
    expect((await appPost(w.ravi.auth, `/pickups/${id}/picked-up`, step)).body.data).toMatchObject({ result: 'REPLAYED', cashInHandPaise: o.grandTotalPaise - 5000 });
    const otherReceipt = await appPost(w.ravi.auth, `/pickups/${id}/picked-up`, { ...step, receiptNumber: 'door-78' });
    expect(otherReceipt.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    const secondPhone = await appPost(await appLogin('ravi@example.test'), `/pickups/${id}/picked-up`, { ...step, requestId: randomUUID() });
    expect(secondPhone.status).toBe(409);
    expect(await prisma.riderCashEntry.count({ where: { type: 'REFUND_PAID' } })).toBe(1);
  });
});
