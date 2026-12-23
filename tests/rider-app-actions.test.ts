import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';

import type { Draft } from '../../App/DoorKartRider/src/features/record/record-model.js';
import { deliveredDraft, failedDraft, missedDraft, pickedUpDraft, startDraft } from '../../App/DoorKartRider/src/features/record/record-model.js';
import { OperationSender } from '../../App/DoorKartRider/src/features/operations/operation-sender.js';
import { OperationStore } from '../../App/DoorKartRider/src/features/operations/operation-store-protocol.js';
import { ApiError } from '../../App/DoorKartRider/src/services/api/rider-errors.js';
import { parseActionAnswer, parseLookup, parseReport, parseToday } from '../../App/DoorKartRider/src/services/api/rider-parse.js';
import { prisma } from './helpers.js';
import { fakePhone } from './rider-app-fakes.js';
import { api, appGet, appPost, riderWorld, type Rider, type RiderWorld } from './rider-world.js';

/** The rider app's own sender, storage and parsers against the real API, including answers lost on the way. */

let w: RiderWorld;
beforeEach(async () => {
  w = await riderWorld();
});

const OUT = ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY'];
type Answer = { status: number; body: { data?: unknown; error?: { code: string; message: string } } };
const unwrap = <T,>(res: Answer, parse: (data: unknown) => T): T => {
  if (res.status >= 400) throw new ApiError(res.body.error!.code, { status: res.status, serverMessage: res.body.error!.message });
  return parse(res.body.data);
};

/** The app of one signed-in rider. `lost.answers` is how many of the next answers never arrive. */
async function phoneOf(rider: Rider, phone = fakePhone()) {
  const lost = { answers: 0 };
  const today = async () => unwrap(await appGet(rider.auth, '/today'), parseToday);
  const sender = new OperationSender({
    riderId: rider.id, store: new OperationStore(phone), now: Date.now, newId: () => randomUUID(), later: () => () => undefined,
    onChange: () => undefined, onConfirmed: () => undefined, onRefused: () => undefined,
    api: {
      act: async ({ path, body }) => {
        const res = await appPost(rider.auth, path.replace('/rider', ''), body);
        if (lost.answers > 0) {
          lost.answers -= 1;
          throw new ApiError('TIMEOUT');
        }
        return unwrap(res, parseActionAnswer);
      },
      lookup: async (id) => unwrap(await appGet(rider.auth, `/operations/${id}`), parseLookup),
      report: async (body) => unwrap(await appPost(rider.auth, '/reports', body), parseReport),
      currentKeys: async () => {
        const list = await today();
        return new Map([...list.deliveries, ...list.pickups].map((task) => [task.id, task.attemptKey]));
      },
    },
  });
  await sender.start();
  sender.setCanRepeat(true);
  /** Records it and waits until the first answer (or its loss) is in. */
  const record = async (draft: Draft) => {
    const saved = await sender.submit(draft, { send: true });
    if (!saved.ok) throw new Error(saved.reason);
    while (sender.getState().operations.some((entry) => entry.id === saved.id && entry.state === 'SENDING')) await new Promise((resolve) => setTimeout(resolve, 5));
    return saved.id;
  };
  const delivery = async (id: string) => (await today()).deliveries.find((entry) => entry.id === id)!;
  const pickup = async (id: string) => (await today()).pickups.find((entry) => entry.id === id)!;
  return { sender, lost, phone, record, today, delivery, pickup, open: () => sender.getState().operations };
}
const move = async (orderId: string, riderId: string) => {
  const res = await w.helper.post(`${api}/orders/${orderId}/rider`).send({ requestId: randomUUID(), riderId, reason: 'Moved by the shop' });
  expect(res.status).toBeLessThan(300);
};

describe('the five updates', () => {
  it('start and deliver with cash, and could not deliver', async () => {
    const o = await w.orderFor(w.ravi.id);
    const other = await w.orderFor(w.ravi.id, OUT);
    const app = await phoneOf(w.ravi);
    await app.record(startDraft(await app.delivery(o.id)));
    const started = await app.delivery(o.id);
    expect(started.orderStatus).toBe('OUT_FOR_DELIVERY');
    await app.record(deliveredDraft(started, 1000));
    await app.record(failedDraft(await app.delivery(other.id), 'Customer not at home'));
    expect(app.open()).toEqual([]);
    expect((await prisma.order.findMany({ where: { id: { in: [o.id, other.id] } }, orderBy: { createdAt: 'asc' }, select: { orderStatus: true, amountPaidPaise: true } })))
      .toEqual([{ orderStatus: 'DELIVERED', amountPaidPaise: 1000 }, { orderStatus: 'DELIVERY_FAILED', amountPaidPaise: 0 }]);
    expect((await app.today()).cashInHandPaise).toBe(1000);
  });

  it('pick up with a refund at the door, and could not pick up', async () => {
    const { id } = await w.pickupFor(w.ravi, 'AT_PICKUP');
    const app = await phoneOf(w.ravi);
    const before = (await app.today()).cashInHandPaise;
    await app.record(missedDraft(await app.pickup(id), 'Phone not answered'));
    expect(await app.pickup(id)).toMatchObject({ isScheduled: false });
    expect((await w.helper.post(`${api}/returns/${id}/actions`).send({ requestId: randomUUID(), note: 'Again', action: 'SCHEDULE_PICKUP', pickupDate: '2026-12-31', riderId: w.ravi.id })).status).toBeLessThan(300);
    await app.record(pickedUpDraft(await app.pickup(id), 'R-1001', ''));
    expect(app.open()).toEqual([]);
    expect((await app.today()).cashInHandPaise).toBe(before - 5000);
  });
});

describe('an answer that was lost', () => {
  it('is found by the lookup, with one payment only', async () => {
    const o = await w.orderFor(w.ravi.id, OUT);
    const app = await phoneOf(w.ravi);
    app.lost.answers = 1;
    const id = await app.record(deliveredDraft(await app.delivery(o.id), o.grandTotalPaise));
    expect(app.open()).toMatchObject([{ id, state: 'UNCONFIRMED' }]);
    // The app is closed and opened again.
    const again = await phoneOf(w.ravi, app.phone);
    await again.sender.check(id);
    expect(again.open()).toEqual([]);
    expect(await prisma.orderPayment.count({ where: { orderId: o.id } })).toBe(1);
  });

  it('changes nothing when the shop failed the order and sent it out again meanwhile', async () => {
    const o = await w.orderFor(w.ravi.id, OUT);
    const app = await phoneOf(w.ravi);
    const seen = await app.delivery(o.id);
    await w.advance(o.id, ['DELIVERY_FAILED', 'OUT_FOR_DELIVERY']);
    const id = await app.record(failedDraft(seen, 'Customer not at home'));
    expect(app.open()).toMatchObject([{ id, state: 'REFUSED', problem: { code: 'TASK_CHANGED' } }]);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).orderStatus).toBe('OUT_FOR_DELIVERY');
    expect(await app.sender.dismiss(id)).toBe(true);
  });
});

describe('cash for an order the shop moved away', () => {
  it('goes to the shop and clears only when the shop closes it', async () => {
    const o = await w.orderFor(w.ravi.id, OUT);
    const app = await phoneOf(w.ravi);
    const seen = await app.delivery(o.id);
    await move(o.id, w.sunil.id);
    const id = await app.record(deliveredDraft(seen, o.grandTotalPaise));
    expect(app.open()).toMatchObject([{ state: 'REFUSED' }]);
    expect(await app.sender.report(id)).toBeNull();
    expect(app.open()[0]!.reportedAt).toBeTruthy();
    expect(await app.sender.report(id)).toBeNull();
    expect(await prisma.riderOperationSettlement.count()).toBe(1);

    const paid = await w.helper.post(`${api}/orders/${o.id}/payments`).send({ requestId: randomUUID(), amountPaise: o.grandTotalPaise, method: 'CASH', collectedByRiderId: w.ravi.id });
    expect(paid.status).toBeLessThan(300);
    // The cash alone does not close it: the shop has to say that this update is what it belongs to.
    await app.sender.check(id);
    expect(app.open()).toMatchObject([{ state: 'REFUSED' }]);
    const payment = await prisma.orderPayment.findFirstOrThrow({ where: { orderId: o.id } });
    const report = await prisma.riderOperationSettlement.findFirstOrThrow({ where: { kind: 'REPORT' } });
    const closed = await w.helper.post(`${api}/riders/${w.ravi.id}/settlements`).send({ requestId: randomUUID(), reportId: report.id, reason: 'Checked with Ravi', resolution: 'PAYMENT_RECORDED', orderPaymentId: payment.id });
    expect(closed.status, JSON.stringify(closed.body)).toBeLessThan(300);
    await app.sender.check(id);
    expect(app.open()).toMatchObject([{ state: 'SETTLED', settlement: { resolution: 'PAYMENT_RECORDED', recordedAmountPaise: o.grandTotalPaise, settledByName: 'Helper' } }]);
    expect(await app.sender.dismiss(id)).toBe(true);
  });
});
