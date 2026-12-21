import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';

import { prisma } from './helpers.js';
import { appGet, appPost, riderWorld, type RiderWorld } from './rider-world.js';

/**
 * Rider app, Phase 1: "did my request go through?", asked by request key. Exact (by the key, never by matching
 * history), only about the rider's own requests, independent of when they happened, and read-only.
 */

let w: RiderWorld;
beforeEach(async () => {
  w = await riderWorld();
});

const lookup = (auth: { Authorization: string }, requestId: string) => appGet(auth, `/operations/${requestId}`);

describe('looking up an operation by its request key', () => {
  it('finds each of the rider\'s own actions exactly, and nothing for anyone else\'s', async () => {
    const o = await w.orderFor(w.ravi.id);
    const keys = { start: randomUUID(), delivered: randomUUID(), failed: randomUUID(), picked: randomUUID(), missed: randomUUID() };
    const started = await appPost(w.ravi.auth, `/orders/${o.id}/start`, { requestId: keys.start, attemptKey: await w.deliveryKey(w.ravi, o.id) });
    await appPost(w.ravi.auth, `/orders/${o.id}/delivered`, { requestId: keys.delivered, attemptKey: started.body.data.attemptKey, cashCollectedPaise: o.grandTotalPaise });
    const failing = await w.orderFor(w.ravi.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY']);
    await appPost(w.ravi.auth, `/orders/${failing.id}/failed`, { requestId: keys.failed, attemptKey: await w.deliveryKey(w.ravi, failing.id), reason: 'Customer not at home' });
    const door = await w.pickupFor(w.ravi, 'AT_PICKUP');
    await appPost(w.ravi.auth, `/pickups/${door.id}/picked-up`, { requestId: keys.picked, attemptKey: await w.pickupKey(w.ravi, door.id), receiptNumber: 'door-12' });
    const later = await w.pickupFor(w.ravi, 'AFTER_INSPECTION');
    await appPost(w.ravi.auth, `/pickups/${later.id}/missed`, { requestId: keys.missed, attemptKey: await w.pickupKey(w.ravi, later.id), reason: 'Nobody at home' });

    const expected = {
      start: { action: 'START', taskType: 'ORDER', taskId: o.id, reference: o.orderNumber },
      delivered: { action: 'DELIVERED', taskType: 'ORDER', taskId: o.id, reference: o.orderNumber },
      failed: { action: 'FAILED', taskType: 'ORDER', taskId: failing.id, reference: failing.orderNumber },
      picked: { action: 'PICKED_UP', taskType: 'RETURN', taskId: door.id, reference: `RT-${door.id.slice(-6).toUpperCase()}` },
      missed: { action: 'MISSED', taskType: 'RETURN', taskId: later.id, reference: `RT-${later.id.slice(-6).toUpperCase()}` },
    };
    for (const [name, requestId] of Object.entries(keys)) {
      const res = await lookup(w.ravi.auth, requestId);
      expect(res.status).toBe(200);
      expect(res.body.data, name).toMatchObject({ requestId, applied: expected[name as keyof typeof expected], settlement: null });
      expect(res.body.data.operationRef).toBe(`${requestId.slice(0, 4)}-${requestId.slice(4, 8)}`.toUpperCase());
      // Another rider asking about the same key learns nothing.
      expect((await lookup(w.sunil.auth, requestId)).body.data).toMatchObject({ applied: null, settlement: null });
    }
    expect((await lookup(w.ravi.auth, randomUUID())).body.data).toMatchObject({ applied: null, settlement: null });
    expect((await lookup(w.ravi.auth, 'not-a-uuid')).status).toBe(400);
  });

  it('does not depend on when the action happened, and changes nothing', async () => {
    const o = await w.orderFor(w.ravi.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY']);
    const requestId = randomUUID();
    await appPost(w.ravi.auth, `/orders/${o.id}/delivered`, { requestId, attemptKey: await w.deliveryKey(w.ravi, o.id), cashCollectedPaise: o.grandTotalPaise });
    // Three days ago, across midnights: the lookup is by key, not by date or by history pages.
    await prisma.orderStatusHistory.updateMany({ where: { requestId: `rider:${requestId}` }, data: { createdAt: new Date(Date.now() - 3 * 86_400_000) } });
    const counts = async () => [await prisma.orderStatusHistory.count(), await prisma.orderPayment.count(), await prisma.riderCashEntry.count()];
    const before = await counts();
    expect((await lookup(w.ravi.auth, requestId)).body.data.applied).toMatchObject({ action: 'DELIVERED', taskId: o.id });
    expect(await counts()).toEqual(before);
  });

  it('still finds a delivery with cash recorded before keys were kept on the history', async () => {
    const o = await w.orderFor(w.ravi.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY']);
    const requestId = randomUUID();
    await appPost(w.ravi.auth, `/orders/${o.id}/delivered`, { requestId, attemptKey: await w.deliveryKey(w.ravi, o.id), cashCollectedPaise: o.grandTotalPaise });
    // As it was before Phase 1: the history row carries no key; only the payment does.
    await prisma.orderStatusHistory.updateMany({ where: { requestId: `rider:${requestId}` }, data: { requestId: null, requestFingerprint: null } });
    expect((await lookup(w.ravi.auth, requestId)).body.data.applied).toMatchObject({ action: 'DELIVERED', taskType: 'ORDER', taskId: o.id });
    expect((await lookup(w.sunil.auth, requestId)).body.data.applied).toBeNull();
  });
});
