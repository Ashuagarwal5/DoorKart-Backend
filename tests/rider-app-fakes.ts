import type { Operation, OperationDraft } from '../../App/DoorKartRider/src/features/operations/operation-model.js';
import { newOperation } from '../../App/DoorKartRider/src/features/operations/operation-model.js';
import type { KeyValueStore } from '../../App/DoorKartRider/src/features/operations/operation-store-protocol.js';

/** Made-up parts for testing the rider app's saved updates: a phone store that can fail, and updates to put in it. */

export const T0 = Date.parse('2026-12-23T09:30:00.000Z');
export const uuid = (n: number) => `${n.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;

export type FakePhone = KeyValueStore & {
  data: Map<string, string>;
  /** Every change made, in order: "set key" or "remove key". */
  log: string[];
  /** Set to make matching steps reject, like a full or broken phone. */
  failOn: ((step: 'get' | 'set' | 'remove', key: string) => boolean) | null;
};

export function fakePhone(): FakePhone {
  const phone: FakePhone = {
    data: new Map(),
    log: [],
    failOn: null,
    get: async (key) => {
      await step('get', key);
      return phone.data.get(key) ?? null;
    },
    set: async (key, value) => {
      await step('set', key);
      phone.data.set(key, value);
      phone.log.push(`set ${key}`);
    },
    remove: async (key) => {
      await step('remove', key);
      phone.data.delete(key);
      phone.log.push(`remove ${key}`);
    },
  };
  const step = async (kind: 'get' | 'set' | 'remove', key: string) => {
    // Lets other work in between, as on a real phone.
    await new Promise((resolve) => setImmediate(resolve));
    if (phone.failOn?.(kind, key)) throw new Error('the phone refused');
  };
  return phone;
}

export const draft = (extra: Partial<OperationDraft> = {}): OperationDraft => ({
  riderId: 'ravi', action: 'DELIVERED', taskId: 'order-1', reference: 'DK-1', attemptKey: 'a1.key', body: { cashCollectedPaise: 45000 }, amountPaise: 45000, ...extra,
});

/** An update as it is after being saved, in any later state. */
export function operation(n: number, extra: Partial<Operation> = {}): Operation {
  const { riderId, action, taskId, reference, body, amountPaise } = extra;
  const base = newOperation(draft({
    taskId: `order-${n}`, ...(riderId && { riderId }), ...(action && { action }), ...(taskId && { taskId }), ...(reference && { reference }),
    ...(body && { body }), ...(amountPaise !== undefined && { amountPaise }),
  }), uuid(n), T0, true)!;
  return { ...base, ...extra };
}
/** Without cash: Couldn't deliver. */
export const plain = (n: number, extra: Partial<Operation> = {}) => operation(n, { action: 'FAILED', body: { reason: 'Customer not at home' }, amountPaise: 0, ...extra });
