import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';

import { shopDateRange, shopDayKey } from '../src/lib/time.js';
import { prisma, signIn } from './helpers.js';
import { api, appGet, appPost, riderWorld, type RiderWorld } from './rider-world.js';

/**
 * Rider app, Phase 1 (G2): the rider's own history of finished work and cash, by IST shop day, paged, and with
 * nothing beyond what the rider needs: never another rider's work, phone numbers, addresses, staff names, why a
 * task was moved, staff notes or customer flags.
 */

let w: RiderWorld;
beforeEach(async () => {
  w = await riderWorld();
});

type HistoryEvent = { type: string; orderNumber: string; returnReference: string | null; cashPaise: number | null; reason: string | null; recordedBy: string; customerName: string; area: string };
const day = (offsetDays: number) => shopDayKey(new Date(Date.now() + offsetDays * 86_400_000));

describe('a rider\'s own history', () => {
  it('shows their finished work and cash, and nothing private or anyone else\'s', async () => {
    const delivered = await w.deliveredBy(w.ravi, { mobile: '9876500011' });
    const failing = await w.orderFor(w.ravi.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY']);
    await appPost(w.ravi.auth, `/orders/${failing.id}/failed`, { requestId: randomUUID(), attemptKey: await w.deliveryKey(w.ravi, failing.id), reason: 'Phone switched off' });
    const shopFailed = await w.orderFor(w.ravi.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERY_FAILED']);
    const door = await w.pickupFor(w.ravi, 'AT_PICKUP');
    await appPost(w.ravi.auth, `/pickups/${door.id}/picked-up`, { requestId: randomUUID(), attemptKey: await w.pickupKey(w.ravi, door.id), receiptNumber: 'door-31' });
    const later = await w.pickupFor(w.ravi, 'AFTER_INSPECTION');
    await appPost(w.ravi.auth, `/pickups/${later.id}/missed`, { requestId: randomUUID(), attemptKey: await w.pickupKey(w.ravi, later.id), reason: 'Nobody at home' });
    const moved = await w.orderFor(w.ravi.id);
    await w.helper.post(`${api}/orders/${moved.id}/rider`).send({ requestId: randomUUID(), riderId: w.sunil.id, reason: 'Ravi is off sick today' });
    const sunils = await w.deliveredBy(w.sunil);
    const customer = await prisma.order.findUniqueOrThrow({ where: { id: delivered.id } });
    await prisma.customer.update({ where: { id: customer.customerId }, data: { flag: 'RISKY_COD', flagNote: 'Refused twice at the door' } });

    const res = await appGet(w.ravi.auth, '/history?limit=100');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const { from, to, cash, events } = res.body.data;
    expect([from, to]).toEqual([day(0), day(0)]);
    const items = events.items as HistoryEvent[];
    const find = (type: string, orderNumber: string) => items.find((event) => event.type === type && event.orderNumber === orderNumber);

    expect(find('DELIVERED', delivered.orderNumber)).toMatchObject({ recordedBy: 'YOU', cashPaise: delivered.grandTotalPaise, customerName: customer.customerName, area: customer.area, reason: null });
    expect(find('DELIVERY_FAILED', failing.orderNumber)).toMatchObject({ recordedBy: 'YOU', reason: 'Phone switched off' });
    expect(find('DELIVERY_FAILED', shopFailed.orderNumber)).toMatchObject({ recordedBy: 'SHOP', reason: null });
    expect(find('PICKED_UP', door.o.orderNumber)).toMatchObject({ recordedBy: 'YOU', cashPaise: 5000, returnReference: `RT-${door.id.slice(-6).toUpperCase()}` });
    expect(find('PICKUP_MISSED', later.o.orderNumber)).toMatchObject({ recordedBy: 'YOU', reason: 'Nobody at home' });
    expect(find('MOVED_AWAY', moved.orderNumber)).toMatchObject({ recordedBy: 'SHOP', reason: null, cashPaise: null });
    expect(items.some((event) => event.orderNumber === sunils.orderNumber)).toBe(false);
    expect(items.map((event) => event.type)).not.toContain('UNKNOWN');

    const text = JSON.stringify(res.body);
    for (const secret of [customer.customerPhone, customer.addressLine1, 'Sunil', 'Helper', 'Owner', 'Ravi is off sick', 'As agreed', 'Refused twice', 'RISKY_COD']) {
      expect(text, secret).not.toContain(secret);
    }

    // The cash summary matches the rider's ledger and cash in hand.
    const entries = await prisma.riderCashEntry.findMany({ where: { riderId: w.ravi.id } });
    const sum = (type: string) => entries.filter((entry) => entry.type === type).reduce((total, entry) => total + entry.amountPaise, 0);
    expect(cash).toEqual({
      openingPaise: 0, collectedPaise: sum('COD_COLLECTED'), refundsPaidPaise: 5000, handedOverPaise: 0, correctionsPaise: 0,
      closingPaise: (await appGet(w.ravi.auth, '/cash')).body.data.cashInHandPaise,
    });

    // Sunil sees his own delivery, and none of Ravi's work (the order moved to him is not done yet).
    const sunilsItems = (await appGet(w.sunil.auth, '/history')).body.data.events.items as HistoryEvent[];
    expect(sunilsItems.map((event) => event.orderNumber)).toEqual([sunils.orderNumber]);
  });

  it('uses IST shop days, newest first, a page at a time', async () => {
    const lateYesterday = await w.deliveredBy(w.ravi);
    const atMidnight = await w.deliveredBy(w.ravi);
    const justAfter = await w.deliveredBy(w.ravi);
    const todayStart = shopDateRange(day(0), day(0)).start!;
    const at = async (orderId: string, when: Date) => prisma.orderStatusHistory.updateMany({ where: { orderId, status: 'DELIVERED' }, data: { createdAt: when } });
    await at(lateYesterday.id, new Date(todayStart.getTime() - 60_000));   // 23:59 IST yesterday
    await at(atMidnight.id, todayStart);                                    // 00:00 IST today
    await at(justAfter.id, new Date(todayStart.getTime() + 60_000));       // 00:01 IST today

    const delivered = (items: HistoryEvent[]) => items.filter((event) => event.type === 'DELIVERED').map((event) => event.orderNumber);
    const today = (await appGet(w.ravi.auth, '/history')).body.data.events;
    expect(delivered(today.items)).toEqual([justAfter.orderNumber, atMidnight.orderNumber]);
    const yesterday = (await appGet(w.ravi.auth, `/history?from=${day(-1)}&to=${day(-1)}`)).body.data.events;
    expect(delivered(yesterday.items)).toEqual([lateYesterday.orderNumber]);

    const both = `/history?from=${day(-1)}&to=${day(0)}&limit=2`;
    const page1 = (await appGet(w.ravi.auth, `${both}&page=1`)).body.data.events;
    const page2 = (await appGet(w.ravi.auth, `${both}&page=2`)).body.data.events;
    expect(page1.pagination).toEqual({ page: 1, limit: 2, total: 3, totalPages: 2 });
    expect([...delivered(page1.items), ...delivered(page2.items)]).toEqual([justAfter.orderNumber, atMidnight.orderNumber, lateYesterday.orderNumber]);
  });

  it('refuses a reversed or future period, longer than 31 days, or an unknown filter', async () => {
    const refused = [
      `/history?from=${day(0)}&to=${day(-1)}`,
      `/history?to=${day(1)}`,
      `/history?from=${day(-31)}&to=${day(0)}`,
      '/history?rider=someone-else',
      '/history?from=2026-02-30',
    ];
    for (const path of refused) expect((await appGet(w.ravi.auth, path)).status, path).toBe(400);
    expect((await appGet(w.ravi.auth, `/history?from=${day(-30)}&to=${day(0)}`)).status).toBe(200);
  });

  it('is the same for My day', async () => {
    const o = await w.deliveredBy(w.ravi);
    const myDay = await signIn('ravi@example.test');
    const items = (await myDay.get(`${api}/rider/history`)).body.data.events.items as HistoryEvent[];
    expect(items.map((event) => [event.type, event.orderNumber])).toEqual([['DELIVERED', o.orderNumber]]);
  });
});
