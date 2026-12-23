import { describe, expect, it } from 'vitest';

import { type AppliedTasks, withApplied } from '../../App/DoorKartRider/src/features/operations/applied-tasks.js';
import {
  afterError, afterLookup, canDismiss, type LookupAnswer, newOperation, nextTryAt, operationCode, reportOf, requestOf, sending, unconfirmedCash,
} from '../../App/DoorKartRider/src/features/operations/operation-model.js';
import { type ActionAnswer, OperationSender, type SenderApi } from '../../App/DoorKartRider/src/features/operations/operation-sender.js';
import { OperationStore } from '../../App/DoorKartRider/src/features/operations/operation-store-protocol.js';
import { hidesMoney, pendingText } from '../../App/DoorKartRider/src/features/operations/pending-text.js';
import {
  cashCollected, deliveredSteps, FAILED_REASONS, MISSED_REASONS, ownMoneyPaise, pickedUpDraft, reasonText, receiptNumber,
} from '../../App/DoorKartRider/src/features/record/record-model.js';
import { cashTotals } from '../../App/DoorKartRider/src/features/today/today-model.js';
import { ApiError } from '../../App/DoorKartRider/src/services/api/rider-errors.js';
import type { Pickup, Today } from '../../App/DoorKartRider/src/types/rider.js';
import { parseRupees } from '../../App/DoorKartRider/src/utils/money.js';
import { newRequestId } from '../../App/DoorKartRider/src/utils/request-id.js';
import { draft, fakePhone, operation, plain, T0, uuid } from './rider-app-fakes.js';

/** What the rider app does with an update from the tap to the answer (plan section 4), with a made-up server and clock. */

const noAnswer = () => new ApiError('NETWORK_ERROR');
const refusal = (code: string, status = 409, serverMessage = 'The server said no.') => new ApiError(code, { status, serverMessage });
const NOTHING: LookupAnswer = { applied: null, report: null, settlement: null };
const settledAs = (action: string, taskId: string): LookupAnswer => ({
  applied: null, report: { reportedAt: '2026-12-23T10:00:00.000Z' },
  settlement: { action, taskId, resolution: 'PAYMENT_RECORDED', recordedAmountPaise: 44000, settledByName: 'Helper', settledAt: '2026-12-23T11:00:00.000Z' },
});
const flush = async () => {
  for (let i = 0; i < 60; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** One rider's sender on a made-up phone. `answers` holds what the server says to each try, in order. */
function setUp({ phone = fakePhone(), riderId = 'ravi', firstId = 1 } = {}) {
  const world = {
    phone,
    time: T0,
    answers: [] as Array<ActionAnswer | ApiError | Promise<ActionAnswer>>,
    lookupAnswer: NOTHING as LookupAnswer | ApiError,
    keys: new Map<string, string | null>([['order-1', 'a1.key']]) as Map<string, string | null> | ApiError,
    sent: [] as string[],
    lookups: 0,
    reports: [] as Record<string, unknown>[],
    reportAnswer: { ...NOTHING, report: { reportedAt: '2026-12-23T10:00:00.000Z' }, result: 'REPORTED' } as (LookupAnswer & { result: string }) | ApiError,
    confirmed: [] as Array<[string, ActionAnswer | null]>,
    refusals: 0,
    timer: null as { at: number; work: () => void } | null,
    /** Lets time pass, running what is due. Returns when each automatic try went out, in ms after T0. */
    async pass(ms: number) {
      const end = world.time + ms;
      while (world.timer && world.timer.at <= end) {
        const { at, work } = world.timer;
        world.time = Math.max(world.time, at);
        world.timer = null;
        work();
        await flush();
      }
      world.time = end;
    },
  };
  const give = <T,>(value: T | ApiError) => (value instanceof ApiError ? Promise.reject(value) : Promise.resolve(value));
  const api: SenderApi = {
    act: (request) => {
      world.sent.push(JSON.stringify(request));
      const answer = world.answers.shift() ?? noAnswer();
      return answer instanceof Promise ? answer : give(answer);
    },
    lookup: () => {
      world.lookups += 1;
      return give(world.lookupAnswer);
    },
    report: (body) => {
      world.reports.push(body);
      return give(world.reportAnswer);
    },
    currentKeys: () => give(world.keys),
  };
  let id = firstId - 1;
  const sender: OperationSender = new OperationSender({
    riderId, store: new OperationStore(phone), api, now: () => world.time, newId: () => uuid((id += 1)),
    later: (work, ms) => {
      const timer = { at: world.time + ms, work };
      world.timer = timer;
      return () => {
        if (world.timer === timer) world.timer = null;
      };
    },
    onChange: () => undefined,
    onConfirmed: (entry, answer) => world.confirmed.push([entry.id, answer]),
    onRefused: () => {
      world.refusals += 1;
    },
  });
  return { world, sender, state: () => sender.getState().operations.map((entry) => entry.state) };
}
async function opened(options: Parameters<typeof setUp>[0] = {}) {
  const made = setUp(options);
  await made.sender.start();
  made.sender.setCanRepeat(true);
  await flush();
  return made;
}
const mine = ({ riderId: _riderId, ...rest } = draft()) => rest;
const DONE: ActionAnswer = { attemptKey: null, orderStatus: 'DELIVERED', cashInHandPaise: 45000 };

describe('sending', () => {
  it('saves first, then sends exactly what was saved, and removes it once confirmed', async () => {
    const { world, sender } = await opened();
    world.answers = [DONE];
    expect(await sender.submit(mine(), { send: true })).toEqual({ ok: true, id: uuid(1) });
    await flush();
    expect(world.sent).toEqual([JSON.stringify({ path: '/rider/orders/order-1/delivered', body: { requestId: uuid(1), attemptKey: 'a1.key', cashCollectedPaise: 45000 } })]);
    expect(world.confirmed).toEqual([[uuid(1), DONE]]);
    expect(sender.getState()).toMatchObject({ operations: [], confirmed: new Set([uuid(1)]) });
    expect([...world.phone.data.keys()].filter((key) => key.startsWith('doorkart-rider.update.'))).toEqual([]);
  });

  it('sends nothing when the phone cannot save it, or cannot read what it holds', async () => {
    const { world, sender } = await opened();
    world.phone.failOn = (step) => step === 'set';
    expect(await sender.submit(mine(), { send: true })).toEqual({ ok: false, reason: 'STORAGE' });
    const phone = fakePhone();
    phone.data.set('doorkart-rider.updates.of.ravi', 'damaged');
    const other = await opened({ phone });
    expect(other.sender.getState().status).toBe('unreadable');
    expect(await other.sender.submit(mine(), { send: true })).toEqual({ ok: false, reason: 'NOT_READY' });
    expect([...world.sent, ...other.world.sent]).toEqual([]);
    expect(phone.data.size).toBe(1);
  });

  it('refuses to make an update without both keys', async () => {
    const { world, sender } = await opened();
    expect(await sender.submit(mine(draft({ attemptKey: null })), { send: true })).toEqual({ ok: false, reason: 'NO_KEYS' });
    expect(newOperation(draft(), '', T0, true)).toBeNull();
    expect(world.sent).toEqual([]);
  });

  it('takes one update per task, also when the button is tapped twice', async () => {
    const { world, sender } = await opened();
    const results = await Promise.all([sender.submit(mine(), { send: true }), sender.submit(mine(), { send: true })]);
    expect(results).toEqual([{ ok: true, id: uuid(1) }, { ok: false, reason: 'TASK_BUSY' }]);
    await flush();
    expect(await sender.submit(mine(draft({ action: 'FAILED', body: { reason: 'Customer not at home' }, amountPaise: 0 })), { send: true })).toEqual({ ok: false, reason: 'TASK_BUSY' });
    expect(world.sent).toHaveLength(1);
  });
});

describe('no answer', () => {
  it('repeats the identical request after about 2 s, 10 s, 30 s, 2 min and 5 min, then waits for the rider', async () => {
    const { world, sender, state } = await opened();
    await sender.submit(mine(), { send: true });
    await flush();
    const times: number[] = [];
    let seen = world.sent.length;
    for (let second = 1; second <= 900; second += 1) {
      await world.pass(1000);
      if (world.sent.length > seen) times.push(second);
      seen = world.sent.length;
    }
    expect(times).toEqual([2, 10, 30, 120, 300]);
    expect(new Set(world.sent).size).toBe(1);
    expect(state()).toEqual(['UNCONFIRMED']);
    expect(world.timer).toBeNull();
    world.answers = [DONE];
    await sender.check(uuid(1));
    expect(world.confirmed).toHaveLength(1);
    expect(new Set(world.sent).size).toBe(1);
  }, 30_000);

  it('does not repeat without signal, and checks once as soon as it is back', async () => {
    const { world, sender } = await opened();
    await sender.submit(mine(), { send: true });
    await flush();
    sender.setCanRepeat(false);
    await world.pass(3_600_000);
    expect(world.sent).toHaveLength(1);
    world.lookupAnswer = { ...NOTHING, applied: { action: 'DELIVERED', taskId: 'order-1' } };
    sender.setCanRepeat(true);
    await flush();
    // The lost answer was a yes: learnt from the lookup, without sending again.
    expect(world.sent).toHaveLength(1);
    expect(world.confirmed).toEqual([[uuid(1), null]]);
  });

  it('survives closing the app in the middle of sending, with several waiting', async () => {
    const first = await opened();
    first.world.answers = [new Promise<ActionAnswer>(() => undefined)];
    await first.sender.submit(mine(), { send: true });
    await first.sender.submit(mine(draft({ taskId: 'order-2' })), { send: true });
    await first.sender.submit(mine(draft({ taskId: 'order-3' })), { send: false });
    first.sender.stop();
    const again = await setUp({ phone: first.world.phone, firstId: 50 });
    await again.sender.start();
    expect(again.state()).toEqual(['UNCONFIRMED', 'UNCONFIRMED', 'NOT_SENT']);
    again.world.answers = [DONE, DONE];
    again.sender.setCanRepeat(true);
    await flush();
    expect(again.world.sent.map((entry) => JSON.parse(entry).body.requestId)).toEqual([uuid(1), uuid(2)]);
    expect(again.world.sent[0]).toBe(first.world.sent[0]);
    expect(again.state()).toEqual(['NOT_SENT']);
  });

  it('keeps the update when the sign-in ends, and never sends it as the next rider', async () => {
    const ravi = await opened();
    ravi.world.answers = [refusal('UNAUTHENTICATED', 401)];
    await ravi.sender.submit(mine(), { send: true });
    await flush();
    expect(ravi.state()).toEqual(['UNCONFIRMED']);
    ravi.sender.stop();
    await ravi.world.pass(3_600_000);
    const sunil = await opened({ phone: ravi.world.phone, riderId: 'sunil' });
    expect(sunil.sender.getState()).toMatchObject({ operations: [], othersCount: 1 });
    sunil.sender.nudge();
    await flush();
    expect(sunil.world.sent).toEqual([]);
    expect(ravi.world.sent).toHaveLength(1);
    const back = await setUp({ phone: ravi.world.phone });
    await back.sender.start();
    expect(back.sender.getState().operations).toMatchObject([{ id: uuid(1), riderId: 'ravi', amountPaise: 45000 }]);
  });

  it('counts only a definite no as a no', () => {
    const tried = sending(operation(1), T0);
    const maybe = [noAnswer(), new ApiError('TIMEOUT'), refusal('INTERNAL_ERROR', 500), refusal('TASK_CHANGED', 503), refusal('TOO_MANY_REQUESTS', 429), refusal('UNAUTHENTICATED', 401), refusal('ROUTE_NOT_FOUND', 404), new ApiError('OTHER_RIDER')];
    for (const error of maybe) expect(afterError(tried, error).state, error.code).toBe('UNCONFIRMED');
    for (const error of [refusal('TASK_CHANGED'), refusal('PAYMENT_NOT_ALLOWED', 422), refusal('ORDER_NOT_FOUND', 404), refusal('SOMETHING_NEW')]) {
      expect(afterError(tried, error), error.code).toMatchObject({ state: 'REFUSED', problem: { code: error.code } });
    }
  });

  it('does not wait for hours because the phone\'s clock was set back', () => {
    const tried = { ...sending(operation(1), T0), state: 'UNCONFIRMED' as const };
    expect(nextTryAt(tried, T0 - 86_400_000)! - (T0 - 86_400_000)).toBeLessThanOrEqual(2_000);
  });
});

describe('saved without signal', () => {
  it('is never sent by itself, and goes out only after the rider looks again', async () => {
    const { world, sender, state } = await opened();
    await sender.submit(mine(), { send: false });
    sender.setCanRepeat(false);
    sender.setCanRepeat(true);
    sender.nudge();
    await world.pass(3_600_000);
    expect([world.sent, state()]).toEqual([[], ['NOT_SENT']]);
    world.keys = noAnswer();
    expect(await sender.prepareToSend(uuid(1))).toBe('NO_ANSWER');
    world.keys = new Map([['order-1', 'a1.key']]);
    expect(await sender.prepareToSend(uuid(1))).toBe('READY');
    expect(world.sent).toEqual([]);
    world.answers = [DONE];
    await sender.sendSaved(uuid(1));
    expect(world.confirmed).toHaveLength(1);
  });

  it('needs the shop when the task changed meanwhile and cash was taken; without cash the rider can remove it', async () => {
    const { world, sender, state } = await opened();
    await sender.submit(mine(), { send: false });
    await sender.submit(mine(draft({ action: 'FAILED', taskId: 'order-2', body: { reason: 'Customer not at home' }, amountPaise: 0 })), { send: false });
    world.keys = new Map([['order-1', 'a1.other']]);
    expect(await sender.prepareToSend(uuid(1))).toBe('CHANGED');
    expect(await sender.prepareToSend(uuid(2))).toBe('CHANGED');
    expect(state()).toEqual(['REFUSED', 'REFUSED']);
    expect(await sender.dismiss(uuid(1))).toBe(false);
    expect(await sender.dismiss(uuid(2))).toBe(true);
    await sender.sendSaved(uuid(1));
    expect(world.sent).toEqual([]);
    expect(sender.getState().operations.map((entry) => entry.id)).toEqual([uuid(1)]);
  });

  it('is not sent while the phone could still call it "not sent" afterwards', async () => {
    const { world, sender, state } = await opened();
    await sender.submit(mine(), { send: false });
    world.phone.failOn = (step) => step === 'set';
    await sender.sendSaved(uuid(1));
    expect([world.sent, state()]).toEqual([[], ['NOT_SENT']]);
  });
});

describe('a refused update with cash', () => {
  const refused = async () => {
    const made = await opened();
    made.world.answers = [refusal('ORDER_NOT_FOUND', 404)];
    await made.sender.submit(mine(), { send: true });
    await flush();
    expect(made.state()).toEqual(['REFUSED']);
    return made;
  };

  it('is never repeated, dropped or reported by itself', async () => {
    const { world, sender, state } = await refused();
    await world.pass(3_600_000);
    sender.nudge();
    await flush();
    expect(await sender.dismiss(uuid(1))).toBe(false);
    expect([world.sent.length, world.reports, state()]).toEqual([1, [], ['REFUSED']]);
    // The list is loaded again, once, so the rider sees what changed.
    expect(world.refusals).toBe(1);
  });

  it('goes to the shop with its full key, and clears only for a closing that names the same task and action', async () => {
    const { world, sender, state } = await refused();
    expect(await sender.report(uuid(1))).toBeNull();
    expect(world.reports).toEqual([{ requestId: uuid(1), amountPaise: 45000, phoneTime: '2026-12-23T09:30:00.000Z', refusalCode: 'ORDER_NOT_FOUND', action: 'DELIVERED', orderId: 'order-1' }]);
    expect(sender.getState().operations[0]).toMatchObject({ state: 'REFUSED', reportedAt: '2026-12-23T10:00:00.000Z' });
    for (const other of [settledAs('PICKED_UP', 'order-1'), settledAs('DELIVERED', 'order-2')]) {
      world.lookupAnswer = other;
      await sender.check(uuid(1));
      expect(state()).toEqual(['REFUSED']);
    }
    world.lookupAnswer = settledAs('DELIVERED', 'order-1');
    await sender.check(uuid(1));
    expect(sender.getState().operations[0]).toMatchObject({ state: 'SETTLED', settlement: { recordedAmountPaise: 44000 } });
    // Still there until the rider has read it.
    expect((await new OperationStore(world.phone).load('ravi', T0))).toMatchObject({ operations: [{ state: 'SETTLED' }] });
    expect(await sender.dismiss(uuid(1))).toBe(true);
    expect(world.sent).toHaveLength(1);
  });

  it('is finished at once when the server did record it, and says why a report did not go through', async () => {
    const { world, sender } = await refused();
    world.reportAnswer = noAnswer();
    expect(await sender.report(uuid(1))).toMatchObject({ code: 'NETWORK_ERROR' });
    expect(sender.getState().operations[0]!.reportedAt).toBeNull();
    world.reportAnswer = { ...NOTHING, applied: { action: 'DELIVERED', taskId: 'order-1' }, result: 'ALREADY_APPLIED' };
    expect(await sender.report(uuid(1))).toBeNull();
    expect(world.confirmed).toEqual([[uuid(1), null]]);
  });

  it('never repeats one the shop has, even if this phone did not know that', () => {
    const waiting = operation(1, { state: 'UNCONFIRMED' });
    expect(afterLookup(waiting, { ...NOTHING, report: { reportedAt: '2026-12-23T10:00:00.000Z' } })).toMatchObject({ state: 'REFUSED' });
    expect(afterLookup(waiting, { ...NOTHING, applied: { action: 'DELIVERED', taskId: 'order-9' } })).toBe('NOT_FOUND');
  });

  it('reports a door refund with its receipt, and nothing without cash', () => {
    const refund = operation(2, { action: 'PICKED_UP', taskId: 'case-1', body: { receiptNumber: 'R-7' }, amountPaise: 5000 });
    expect(reportOf(refund)).toMatchObject({ action: 'PICKED_UP', returnCaseId: 'case-1', receiptNumber: 'R-7', amountPaise: 5000 });
    expect(reportOf(plain(3))).toBeNull();
    expect(operationCode('3f2a91c0-0000-4000-8000-000000000000')).toBe('3F2A-91C0');
  });
});

describe('what the rider sees meanwhile', () => {
  it('never asks for the money again', () => {
    for (const state of ['NOT_SENT', 'SENDING', 'UNCONFIRMED', 'REFUSED'] as const) {
      const cash = operation(1, { state });
      const refund = operation(2, { state, action: 'PICKED_UP', body: { receiptNumber: 'R-7' }, amountPaise: 5000 });
      expect(hidesMoney(cash) && hidesMoney(refund), state).toBe(true);
      expect(pendingText(cash)).toMatch(/₹450.*Do not collect again/);
      expect(/not sent yet/.test(pendingText(cash)) && /not sent yet/.test(pendingText(refund))).toBe(state === 'NOT_SENT');
      expect(pendingText(refund)).toMatch(/Do not (hand back cash|pay) again/);
      expect(canDismiss(cash) || canDismiss(refund)).toBe(false);
    }
    expect(hidesMoney(plain(3, { state: 'REFUSED' }))).toBe(false);
    expect(hidesMoney(plain(3, { action: 'START', body: {} }))).toBe(false);
    expect(hidesMoney(undefined)).toBe(false);
    expect(unconfirmedCash([operation(1), operation(2, { state: 'SETTLED' }), operation(4, { action: 'PICKED_UP', body: {}, amountPaise: 5000 })])).toEqual({ collectedPaise: 45000, refundedPaise: 5000 });
  });

  const list = (): Today => ({
    cashInHandPaise: 100,
    deliveries: ['a', 'b'].map((id) => ({
      id, orderNumber: id, orderStatus: 'PACKED' as const, items: [], totalPaise: 45000, amountDuePaise: 45000, cashRisk: false, attemptKey: 'a1.old', customerName: '', customerPhone: '',
      addressLine1: '', addressLine2: null, landmark: null, area: '', city: '', pincode: '', deliveryInstructions: null, latitude: null, longitude: null, pinPincodeMismatch: false,
    })),
    pickups: [],
  });

  it('uses the answer until the list is loaded again: started goes on with its new key, finished is gone', () => {
    const started = { action: 'START' as const, answer: { attemptKey: 'a1.new', orderStatus: 'OUT_FOR_DELIVERY', cashInHandPaise: 100 }, at: T0 };
    const finished = { action: 'DELIVERED' as const, answer: DONE, at: T0 + 5 };
    const both: AppliedTasks = new Map<string, typeof started | typeof finished>([['a', started], ['b', finished]]);
    const shown = withApplied(list(), T0 - 1, both);
    expect(shown).toMatchObject({ cashInHandPaise: 45000, deliveries: [{ id: 'a', orderStatus: 'OUT_FOR_DELIVERY', attemptKey: 'a1.new' }] });
    expect(shown.deliveries).toHaveLength(1);
    // Learnt from the lookup only: no key, so nothing can be recorded on it until it is loaded again.
    expect(withApplied(list(), T0 - 1, new Map([['a', { ...started, answer: null }]])).deliveries[0]!.attemptKey).toBeNull();
    expect(withApplied(list(), T0 + 10, both)).toEqual(list());
    expect(cashTotals(list(), (id) => id === 'a').toCollectPaise).toBe(45000);
  });
});

describe('what the rider types', () => {
  it('reads rupees as text, to the paisa', () => {
    expect(['450', '1,450.50', '0', ' 12.5 ', '0.29', '1.1'].map(parseRupees)).toEqual([45000, 145050, 0, 1250, 29, 110]);
    for (const text of ['', '.', '4.505', '-5', '4e3', '₹450', '12 50', '99999999']) expect(parseRupees(text), text).toBeNull();
  });

  it('accepts the due amount or less, never more', () => {
    expect(cashCollected(45000, 'full', '')).toEqual({ ok: true, value: 45000 });
    expect(cashCollected(45000, 'less', '400')).toEqual({ ok: true, value: 40000 });
    expect(cashCollected(45000, 'less', '0')).toEqual({ ok: true, value: 0 });
    expect(cashCollected(45000, 'less', '450.01').ok).toBe(false);
    expect(cashCollected(45000, 'less', '').ok).toBe(false);
    expect(cashCollected(0, 'full', '')).toEqual({ ok: true, value: 0 });
    expect([deliveredSteps({ amountDuePaise: 1 }), deliveredSteps({ amountDuePaise: 0 })]).toEqual([['cash', 'confirm'], ['confirm']]);
  });

  it('sends reasons the server accepts, and asks for words when none fits', () => {
    for (const reason of [...FAILED_REASONS, ...MISSED_REASONS]) {
      const text = reasonText([...FAILED_REASONS, ...MISSED_REASONS], reason.code, 'x'.repeat(120));
      expect(text.ok && text.value.length >= 5 && text.value.length <= 300, reason.code).toBe(true);
    }
    expect(reasonText(FAILED_REASONS, 'CUSTOMER_NOT_HOME', ' ')).toEqual({ ok: true, value: 'Customer not at home' });
    expect(reasonText(FAILED_REASONS, 'OTHER', 'abc').ok).toBe(false);
    expect(reasonText(FAILED_REASONS, null, 'whatever').ok).toBe(false);
  });

  it('takes the refund amount from the shop, and needs its receipt', () => {
    const pickup = { id: 'case-1', reference: 'RT-1', refundAtDoorPaise: 5000, attemptKey: 'a1.k' } as Pickup;
    expect(pickedUpDraft(pickup, 'R-7', 'ok')).toEqual({ taskId: 'case-1', reference: 'RT-1', attemptKey: 'a1.k', action: 'PICKED_UP', amountPaise: 5000, body: { receiptNumber: 'R-7' } });
    expect(pickedUpDraft({ ...pickup, refundAtDoorPaise: 0 }, 'R-7', 'Box open')).toMatchObject({ amountPaise: 0, body: { note: 'Box open' } });
    expect([receiptNumber(' R '), receiptNumber(' R-7 ')]).toMatchObject([{ ok: false }, { ok: true, value: 'R-7' }]);
    expect([ownMoneyPaise(5000, 3000), ownMoneyPaise(5000, 5000), ownMoneyPaise(5000, -200)]).toEqual([2000, 0, 5000]);
  });

  it('makes request keys the server accepts, also on a phone without its own generator', () => {
    const v4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    let seed = 0.123;
    const random = () => (seed = (seed * 9301 + 0.49297) % 1);
    const keys = Array.from({ length: 200 }, () => newRequestId(random));
    for (const key of [newRequestId(), ...keys]) expect(key).toMatch(v4);
    expect(new Set(keys).size).toBe(200);
    expect(requestOf(operation(1)).body.requestId).toBe(uuid(1));
  });
});
