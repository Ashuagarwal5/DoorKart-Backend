import { beforeEach, describe, expect, it } from 'vitest';

import { MAX_OPERATIONS, OperationStore } from '../../App/DoorKartRider/src/features/operations/operation-store-protocol.js';
import { type FakePhone, fakePhone, operation, plain, T0, uuid } from './rider-app-fakes.js';

/**
 * How the rider app keeps unfinished updates on the phone (plan section 4.5), with a phone that fails on any step.
 * The promise: a saved update is never lost, never in someone else's hands, and never sent unless it was saved.
 */

let phone: FakePhone;
let store: OperationStore;
beforeEach(() => {
  phone = fakePhone();
  store = new OperationStore(phone);
});

const DAY = 24 * 60 * 60 * 1000;
const INDEX = 'doorkart-rider.updates.of.ravi';
const recordOf = (n: number) => `doorkart-rider.update.${uuid(n)}`;
const load = async (riderId = 'ravi', now = T0) => {
  // A new store on the same phone: the app was closed and opened again.
  const result = await new OperationStore(phone).load(riderId, now);
  if (!result.ok) throw new Error('could not be read');
  return result;
};
const ids = (operations: { id: string }[]) => operations.map((entry) => entry.id);

describe('saving an update', () => {
  it('writes the index before the record, under keys the phone accepts, and keeps no customer details', async () => {
    expect(await store.create(operation(1))).toBe('SAVED');
    expect(phone.log).toEqual(['set doorkart-rider.updates.riders', `set ${INDEX}`, `set ${recordOf(1)}`]);
    for (const key of phone.data.keys()) expect(key).toMatch(/^[\w.-]+$/);
    expect(phone.data.get(recordOf(1))!.length).toBeLessThan(1024);
    expect((await load()).operations).toEqual([{ ...operation(1), state: 'UNCONFIRMED' }]);
  });

  it('reports a failure at every step, and what is left is never a record outside its index', async () => {
    const keys = ['doorkart-rider.updates.riders', INDEX, recordOf(1)];
    for (const failing of keys) {
      phone = fakePhone();
      phone.failOn = (step, key) => step === 'set' && key === failing;
      expect(await new OperationStore(phone).create(operation(1)), failing).toBe('FAILED');
      phone.failOn = null;
      expect(phone.data.has(recordOf(1))).toBe(false);
      // It was never sent, so nothing of it stays, and the next one can be saved.
      expect((await load()).operations).toEqual([]);
      expect(await new OperationStore(phone).create(operation(2))).toBe('SAVED');
      expect(ids((await load()).operations)).toEqual([uuid(2)]);
      expect(JSON.parse(phone.data.get(INDEX)!)).toEqual([uuid(2)]);
    }
  });

  it('keeps every one of many saved, changed and removed at the same moment', async () => {
    const all = Array.from({ length: 12 }, (_, n) => operation(n + 1));
    await Promise.all(all.map((entry) => store.create(entry)));
    await Promise.all([
      ...all.slice(0, 6).map((entry) => store.update({ ...entry, state: 'REFUSED' as const })),
      ...all.slice(6, 9).map((entry) => store.remove(entry)),
      store.create(operation(20)),
    ]);
    const { operations } = await load();
    expect(ids(operations)).toEqual([1, 2, 3, 4, 5, 6, 10, 11, 12, 20].map(uuid));
    expect(operations.filter((entry) => entry.state === 'REFUSED')).toHaveLength(6);
  });

  it('refuses the 21st and removes none to make room', async () => {
    for (let n = 1; n <= MAX_OPERATIONS; n += 1) expect(await store.create(plain(n))).toBe('SAVED');
    expect(await store.create(operation(99))).toBe('FULL');
    expect((await load()).operations).toHaveLength(MAX_OPERATIONS);
    // Another rider has their own twenty.
    expect(await store.create(operation(100, { riderId: 'sunil' }))).toBe('SAVED');
  });
});

describe('removing an update', () => {
  it('is finished by the next opening when it was interrupted', async () => {
    await store.create(operation(1));
    await store.create(operation(2));
    phone.failOn = (step, key) => step === 'set' && key === INDEX;
    expect(await store.remove(operation(1))).toBe(false);
    phone.failOn = null;
    expect(ids((await load()).operations)).toEqual([uuid(2)]);
    expect(JSON.parse(phone.data.get(INDEX)!)).toEqual([uuid(2)]);
  });

  it('stays removed when a late answer still wants to change it', async () => {
    await store.create(operation(1));
    await store.remove(operation(1));
    expect(await store.update({ ...operation(1), state: 'REFUSED' })).toBe(true);
    expect(phone.data.has(recordOf(1))).toBe(false);
  });
});

describe('a phone that cannot be read', () => {
  it('is never taken for an empty one: loading fails, saving fails, and nothing is deleted', async () => {
    await store.create(operation(1));
    const before = new Map(phone.data);
    for (const failing of ['doorkart-rider.updates.riders', INDEX, recordOf(1)]) {
      phone.failOn = (step, key) => step === 'get' && key === failing;
      expect(await new OperationStore(phone).load('ravi', T0 + 30 * DAY), failing).toEqual({ ok: false });
    }
    phone.failOn = (step, key) => step === 'get' && key === INDEX;
    expect(await store.create(operation(2))).toBe('FAILED');
    expect(phone.data).toEqual(before);
  });

  it('treats a damaged or half-understood record the same way', async () => {
    await store.create(operation(1));
    const good = phone.data.get(recordOf(1))!;
    const bad = [
      'not json', '[]', '{}', good.replace('"DELIVERED"', '"SOMETHING_NEW"'), good.replace('45000', '-1'), good.replace('45000', '"45000"'),
      good.replace(uuid(1), uuid(2)), good.replace('"ravi"', '"sunil"'),
    ];
    for (const text of bad) {
      phone.data.set(recordOf(1), text);
      expect(await store.load('ravi', T0), text).toEqual({ ok: false });
      expect(phone.data.get(recordOf(1))).toBe(text);
    }
    phone.data.set(INDEX, '{"broken":');
    expect(await store.load('ravi', T0)).toEqual({ ok: false });
  });
});

describe('how long an update stays', () => {
  it('drops only an old reminder without cash, and never cash, whatever its state', async () => {
    const kept = [
      operation(1, { state: 'NOT_SENT' }), operation(2, { state: 'UNCONFIRMED' }), operation(3, { state: 'REFUSED' }), operation(4, { state: 'SETTLED' }),
      plain(5, { state: 'UNCONFIRMED' }), plain(6, { state: 'REFUSED' }),
    ];
    for (const entry of [...kept, plain(7, { state: 'NOT_SENT' })]) await store.create(entry);
    expect(ids((await load('ravi', T0 + 7 * DAY)).operations)).toHaveLength(7);
    expect(ids((await load('ravi', T0 + 8 * DAY)).operations)).toEqual(ids(kept));
    expect(ids((await load('ravi', T0 + 4000 * DAY)).operations)).toEqual(ids(kept));
    expect(phone.data.has(recordOf(7))).toBe(false);
  });
});

describe('two riders on one phone', () => {
  it('shows each only their own, and the other\'s as a number', async () => {
    await store.create(operation(1));
    await store.create(plain(2));
    await store.create(operation(3, { riderId: 'sunil' }));
    expect(await load('ravi')).toMatchObject({ othersCount: 1, operations: [{ id: uuid(1), riderId: 'ravi' }, { id: uuid(2) }] });
    expect(await load('sunil')).toMatchObject({ othersCount: 2, operations: [{ id: uuid(3), riderId: 'sunil' }] });
    expect(await load('someone-new')).toEqual({ ok: true, operations: [], othersCount: 3 });
    // Months later, never having come back, Ravi's cash update is still there and still Ravi's.
    await load('sunil', T0 + 400 * DAY);
    expect((await load('ravi', T0 + 400 * DAY)).operations.map((entry) => entry.riderId)).toEqual(['ravi', 'ravi']);
  });
});
