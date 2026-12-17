import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { shopDayKey } from '../src/lib/time.js';
import { renderText } from '../src/modules/notifications/render.js';
import { SAMPLE_CONTEXT, SAMPLE_STORE } from '../src/modules/notifications/variables.js';
import { advance, createTestAdmin, placeTestOrder, prisma, resetDatabase, seedFixtures, signIn, type AdminAgent, type Fixtures } from './helpers.js';

let admin: AdminAgent;
let fixtures: Fixtures;
const base = '/api/v1/admin/returns';
const DAY_MS = 24 * 60 * 60 * 1000;
const today = () => shopDayKey(new Date());
const tomorrow = () => shopDayKey(new Date(Date.now() + DAY_MS));
const yesterday = () => shopDayKey(new Date(Date.now() - DAY_MS));
beforeEach(async () => { await resetDatabase(); fixtures = await seedFixtures(); await createTestAdmin(); admin = await signIn(); });

async function delivered(quantity = 2) {
  const order = await placeTestOrder(fixtures, [{ productId: fixtures.products.notebook.id, quantity }]);
  await advance(admin, order.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERED']);
  expect((await admin.patch(`/api/v1/admin/orders/${order.id}/payment`).send({ paymentStatus: 'COLLECTED' })).status).toBe(200);
  const item = await prisma.orderItem.findFirstOrThrow({ where: { orderId: order.id } });
  return { ...order, item };
}
const action = (id: string, body: object, requestId = randomUUID()) =>
  admin.post(`${base}/${id}/actions`).send({ requestId, note: 'Checked with the customer', ...body });
/** An approved return of every unit of the order's notebook line. */
async function approvedReturn(options: { kind?: string; amount?: number; refundTiming?: string; quantity?: number } = {}) {
  const { kind = 'RETURN_REFUND', amount = kind === 'RETURN_ONLY' ? 0 : 10000, refundTiming, quantity = 2 } = options;
  const order = await delivered(quantity);
  const created = await admin.post(base).send({
    clientRequestId: randomUUID(), orderId: order.id, kind, reason: 'Wrong colour delivered',
    requestedAmountPaise: amount, items: kind === 'REFUND_ONLY' ? [] : [{ orderItemId: order.item.id, quantity }],
  });
  expect(created.status).toBe(201);
  const id = created.body.data.id as string;
  expect((await action(id, { action: 'APPROVE', approvedAmountPaise: amount, ...(refundTiming ? { refundTiming } : {}) })).status).toBe(200);
  const returnItem = created.body.data.items[0] as { id: string } | undefined;
  return { order, id, returnItemId: returnItem?.id ?? '' };
}
const inspect = (itemId: string, received = 2, sellable = received, extra: object = {}) =>
  ({ action: 'RECEIVE', items: [{ itemId, receivedQuantity: received, sellableQuantity: sellable, conditionNote: 'Unopened, box fine' }], ...extra });

describe('pickup before inspection, refund at the shop', () => {
  it('runs schedule → pick up → inspect → pay and completes by itself', async () => {
    const { order, id, returnItemId } = await approvedReturn();
    const fresh = (await admin.get(`${base}/${id}`)).body.data;
    expect(fresh).toMatchObject({ goodsStage: 'WAITING', refundTiming: 'AFTER_INSPECTION', pickupAttempts: 0 });

    const scheduled = await action(id, { action: 'SCHEDULE_PICKUP', pickupDate: tomorrow(), pickupSlot: '4–6 pm', assigneeName: 'Ravi' });
    expect(scheduled.status).toBe(200);
    expect(scheduled.body.data).toMatchObject({ goodsStage: 'PICKUP_SCHEDULED', pickupSlot: '4–6 pm', pickupAssigneeName: 'Ravi' });
    expect(shopDayKey(new Date(scheduled.body.data.pickupScheduledFor))).toBe(tomorrow());

    // The day's pickup list carries the address to go to.
    const list = (await admin.get(`${base}/pickups?date=${tomorrow()}`)).body.data;
    expect(list.pickups).toHaveLength(1);
    expect(list.pickups[0].order).toMatchObject({ orderNumber: order.orderNumber, area: expect.any(String), pincode: expect.any(String) });
    expect((await admin.get(`${base}/pickups`)).body.data.pickups).toHaveLength(0);

    // Paying at pickup was not chosen, so no receipt may be recorded there.
    expect((await action(id, { action: 'PICK_UP', payoutReference: 'DOOR-1' })).status).toBe(409);
    const picked = await action(id, { action: 'PICK_UP', performedByName: 'Ravi' });
    expect(picked.body.data).toMatchObject({ goodsStage: 'PICKED_UP', pickedUpByName: 'Ravi', pickupAttempts: 1, refundPaidAt: null, status: 'APPROVED' });
    expect(picked.body.data.events.at(-1)).toMatchObject({ action: 'PICK_UP', performedByName: 'Ravi', adminName: 'Test Admin' });

    expect((await action(id, { action: 'REJECT' })).status).toBe(409);
    expect((await action(id, { action: 'PAY_REFUND', payoutReference: 'TOO-SOON' })).status).toBe(409);
    const received = await action(id, inspect(returnItemId));
    expect(received.body.data).toMatchObject({ goodsStage: 'RECEIVED', status: 'APPROVED' });
    expect(received.body.data.events.at(-1).details).toMatchObject({ broughtToShop: false });

    const paid = await action(id, { action: 'PAY_REFUND', payoutReference: 'rcpt-9' });
    expect(paid.body.data).toMatchObject({ status: 'COMPLETED', payoutReference: 'RCPT-9', refundPaidByName: 'Test Admin' });
    expect(paid.body.data.events.map((e: { action: string }) => e.action)).toEqual(['REQUEST', 'APPROVE', 'SCHEDULE_PICKUP', 'PICK_UP', 'RECEIVE', 'PAY_REFUND', 'COMPLETE']);
    expect((await admin.get(`${base}/pickups?date=${tomorrow()}`)).body.data.pickups).toHaveLength(0);
  });

  it('accepts goods the customer brought to the shop without any pickup', async () => {
    const { id, returnItemId } = await approvedReturn({ kind: 'RETURN_ONLY' });
    const received = await action(id, inspect(returnItemId));
    expect(received.body.data).toMatchObject({ goodsStage: 'RECEIVED', status: 'COMPLETED', pickupAttempts: 0 });
    expect(received.body.data.events.find((e: { action: string }) => e.action === 'RECEIVE').details).toMatchObject({ broughtToShop: true });
  });
});

describe('refund handed back at the door', () => {
  it('counts the cash as refunded at pickup and completes after inspection', async () => {
    const { order, id, returnItemId } = await approvedReturn({ refundTiming: 'AT_PICKUP' });
    expect((await action(id, { action: 'PICK_UP' })).status).toBe(409);
    // When the rider actually handed the cash back, entered afterwards.
    const at = new Date().toISOString();
    const picked = await action(id, { action: 'PICK_UP', payoutReference: 'door-77', performedByName: 'Ravi', performedAt: at });
    expect(picked.status).toBe(200);
    expect(picked.body.data).toMatchObject({ status: 'APPROVED', goodsStage: 'PICKED_UP', payoutReference: 'DOOR-77', refundPaidByName: 'Ravi', pickedUpByName: 'Ravi' });
    expect(new Date(picked.body.data.refundPaidAt).toISOString()).toBe(at);

    const summary = (await admin.get(`${base}/order/${order.id}`)).body.data.summary;
    expect(summary).toMatchObject({ completedRefundPaise: 10000, approvedAwaitingPaise: 0 });
    expect((await admin.get(`${base}/reconciliation?from=${today()}&to=${today()}`)).body.data).toMatchObject({ refundedPaise: 10000, approvedAwaitingPaise: 0 });
    expect((await admin.get(`${base}/summary`)).body.data).toMatchObject({ refundedPaise: 10000, awaitingPayoutPaise: 0 });

    // Paid already: no second payment, and inspection cannot change the amount.
    expect((await action(id, { action: 'PAY_REFUND', payoutReference: 'AGAIN' })).status).toBe(409);
    expect((await action(id, inspect(returnItemId, 2, 2, { approvedAmountPaise: 5000 }))).status).toBe(409);
    const received = await action(id, inspect(returnItemId, 2, 1));
    expect(received.body.data).toMatchObject({ status: 'COMPLETED', approvedAmountPaise: 10000 });
  });

  it('is only offered for returns with a cash refund', async () => {
    const order = await delivered();
    const created = await admin.post(base).send({ clientRequestId: randomUUID(), orderId: order.id, kind: 'REFUND_ONLY', reason: 'Late delivery', requestedAmountPaise: 5000, items: [] });
    const id = created.body.data.id as string;
    expect((await action(id, { action: 'APPROVE', approvedAmountPaise: 5000, refundTiming: 'AT_PICKUP' })).status).toBe(422);
    expect((await action(id, { action: 'APPROVE', approvedAmountPaise: 5000 })).status).toBe(200);
    expect((await action(id, { action: 'SCHEDULE_PICKUP', pickupDate: today() })).status).toBe(409);
    expect((await action(id, { action: 'PICK_UP' })).status).toBe(409);
  });
});

describe('missed pickups and dates', () => {
  it('records a missed pickup, counts the attempt and waits to be rescheduled', async () => {
    const { id } = await approvedReturn();
    expect((await action(id, { action: 'PICKUP_FAILED' })).status).toBe(409);
    expect((await action(id, { action: 'SCHEDULE_PICKUP', pickupDate: yesterday() })).status).toBe(422);
    await action(id, { action: 'SCHEDULE_PICKUP', pickupDate: today(), pickupSlot: '10–12 am' });
    expect((await admin.get(`${base}/summary`)).body.data).toMatchObject({ waitingPickup: 1, pickupsDue: 1 });
    const missed = await action(id, { action: 'PICKUP_FAILED', note: 'Nobody was home', performedByName: 'Ravi' });
    expect(missed.body.data).toMatchObject({ goodsStage: 'WAITING', pickupAttempts: 1, pickupScheduledFor: null, pickupSlot: null });
    expect(missed.body.data.events.at(-1)).toMatchObject({ action: 'PICKUP_FAILED', performedByName: 'Ravi', details: { attempt: 1, missedPickupDate: today(), missedPickupSlot: '10–12 am' } });
    expect((await admin.get(`${base}/summary`)).body.data).toMatchObject({ waitingPickup: 1, pickupsDue: 0 });
    // Still with the customer, so the shop may still reject it.
    expect((await action(id, { action: 'REJECT' })).status).toBe(200);
  });

  it('refuses doorstep times in the future or before delivery, but accepts goods taken back before the case was recorded', async () => {
    const { order, id } = await approvedReturn();
    const { deliveredAt } = await prisma.order.findUniqueOrThrow({ where: { id: order.id }, select: { deliveredAt: true } });
    const opened = (await prisma.returnCase.findUniqueOrThrow({ where: { id } })).createdAt;
    expect((await action(id, { action: 'PICK_UP', performedAt: new Date(Date.now() + DAY_MS).toISOString() })).status).toBe(422);
    expect((await action(id, { action: 'PICK_UP', performedAt: new Date(deliveredAt!.getTime() - 60_000).toISOString() })).status).toBe(422);
    expect((await action(id, { action: 'PICK_UP', performedAt: 'yesterday' })).status).toBe(400);
    // The rider took the goods back right after delivery; the shop opened the case afterwards.
    const takenBack = new Date(deliveredAt!.getTime() + 1);
    expect(takenBack < opened).toBe(true);
    const picked = await action(id, { action: 'PICK_UP', performedAt: takenBack.toISOString() });
    expect(picked.status).toBe(200);
    expect(new Date(picked.body.data.pickedUpAt).getTime()).toBe(takenBack.getTime());
  });
});

describe('fewer units back than requested', () => {
  it('lowers the refund at inspection and lets the kept units be returned later', async () => {
    const { order, id, returnItemId } = await approvedReturn();
    await action(id, { action: 'PICK_UP' });
    expect((await action(id, inspect(returnItemId, 0, 0))).status).toBe(409);
    expect((await action(id, inspect(returnItemId, 1, 1, { approvedAmountPaise: 10001 }))).status).toBe(422);
    const received = await action(id, inspect(returnItemId, 1, 1, { approvedAmountPaise: 5000 }));
    expect(received.body.data).toMatchObject({ approvedAmountPaise: 5000, goodsStage: 'RECEIVED' });
    expect(received.body.data.items[0]).toMatchObject({ quantity: 2, receivedQuantity: 1 });
    expect(received.body.data.events.at(-1).details).toMatchObject({ previousApprovedAmountPaise: 10000, approvedAmountPaise: 5000 });
    expect((await action(id, { action: 'PAY_REFUND', payoutReference: 'HALF-1' })).body.data.status).toBe('COMPLETED');
    expect((await admin.get(`${base}/order/${order.id}`)).body.data.summary.completedRefundPaise).toBe(5000);

    const again = { clientRequestId: randomUUID(), orderId: order.id, kind: 'RETURN_ONLY', reason: 'Second unit found', requestedAmountPaise: 0 };
    expect((await admin.post(base).send({ ...again, items: [{ orderItemId: order.item.id, quantity: 2 }] })).status).toBe(422);
    expect((await admin.post(base).send({ ...again, clientRequestId: randomUUID(), items: [{ orderItemId: order.item.id, quantity: 1 }] })).status).toBe(201);
  });

  it('can drop the refund to nothing, which closes the case without a payout', async () => {
    const { id, returnItemId } = await approvedReturn();
    await action(id, { action: 'PICK_UP' });
    const received = await action(id, inspect(returnItemId, 2, 0, { approvedAmountPaise: 0, note: 'Used and damaged by the customer' }));
    expect(received.body.data).toMatchObject({ status: 'COMPLETED', approvedAmountPaise: 0, refundPaidAt: null, payoutReference: null });
  });
});

describe('notifications for pickups', () => {
  it('queues pickup events with the planned day and slot', async () => {
    const { id } = await approvedReturn({ refundTiming: 'AT_PICKUP' });
    await prisma.notificationEvent.deleteMany();
    await action(id, { action: 'SCHEDULE_PICKUP', pickupDate: tomorrow(), pickupSlot: '4–6 pm' });
    const scheduled = await prisma.notificationEvent.findFirstOrThrow({ where: { eventKey: 'RETURN_PICKUP_SCHEDULED' } });
    const payload = scheduled.payload as { return: { pickupDate: string; pickupSlot: string } };
    expect(payload.return.pickupSlot).toBe('4–6 pm');
    expect(shopDayKey(new Date(payload.return.pickupDate))).toBe(tomorrow());
    await action(id, { action: 'PICKUP_FAILED' });
    await action(id, { action: 'PICK_UP', payoutReference: 'DOOR-5' });
    const keys = (await prisma.notificationEvent.findMany({ orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })).map((e) => e.eventKey);
    expect(keys.sort()).toEqual(['REFUND_COMPLETED', 'RETURN_PICKED_UP', 'RETURN_PICKUP_FAILED', 'RETURN_PICKUP_SCHEDULED']);
  });
});

describe('lists and reminders', () => {
  it('filters cases whose goods are still with the customer and counts pickups due on the dashboard', async () => {
    const waiting = await approvedReturn();
    const planned = await approvedReturn();
    await action(planned.id, { action: 'SCHEDULE_PICKUP', pickupDate: today() });
    const inspected = await approvedReturn({ kind: 'RETURN_ONLY' });
    await action(inspected.id, inspect(inspected.returnItemId));
    const ids = async (query: string) => ((await admin.get(`${base}?${query}`)).body.data.items as { id: string }[]).map((row) => row.id).sort();
    expect(await ids('goodsStage=WITH_CUSTOMER')).toEqual([waiting.id, planned.id].sort());
    expect(await ids('goodsStage=PICKUP_SCHEDULED')).toEqual([planned.id]);
    expect(await ids('goodsStage=RECEIVED')).toEqual([inspected.id]);
    expect((await admin.get(`${base}?goodsStage=SOMEWHERE`)).status).toBe(400);
    expect((await admin.get('/api/v1/admin/dashboard')).body.data.returnPickupsDue).toBe(1);
  });

  it('calls a refund paid at the door refunded while the goods still wait for inspection', () => {
    const doorPaid = { ...SAMPLE_CONTEXT, return: { ...SAMPLE_CONTEXT.return!, status: 'APPROVED', reference: 'DOOR-1' } };
    const owed = { ...SAMPLE_CONTEXT, return: { ...SAMPLE_CONTEXT.return!, status: 'APPROVED', reference: null } };
    expect(renderText('{refund_status}', doorPaid, SAMPLE_STORE, 'inbox', 100)).toBe('Refunded');
    expect(renderText('{refund_status}', owed, SAMPLE_STORE, 'inbox', 100)).toBe('Approved');
  });
});

describe('migration backfill', () => {
  it('derives goods stage and refund-paid time for cases recorded before the tracks existed', async () => {
    const refundOnly = await approvedReturn({ kind: 'REFUND_ONLY' });
    await action(refundOnly.id, { action: 'PAY_REFUND', payoutReference: 'OLD-1' });
    const inspected = await approvedReturn({ kind: 'RETURN_ONLY' });
    await action(inspected.id, inspect(inspected.returnItemId));
    const open = await approvedReturn();
    const sql = readFileSync(new URL('../prisma/migrations/20261216120000_return_pickup_refund_tracks/migration.sql', import.meta.url), 'utf8');
    const statements = sql.replace(/--[^\n]*/g, '').split(';').map((s) => s.trim());
    const backfill = statements.filter((s) => s.startsWith('UPDATE'));
    const checks = statements.filter((s) => /ADD CONSTRAINT "ReturnCase_(state|goods)_check"/.test(s));
    expect(backfill).toHaveLength(3);
    expect(checks).toHaveLength(2);
    // Put every case back to the columns' defaults, as before the migration ran, then backfill and re-check:
    // the backfilled rows must satisfy the new constraints too.
    await prisma.$executeRawUnsafe('ALTER TABLE "ReturnCase" DROP CONSTRAINT "ReturnCase_state_check", DROP CONSTRAINT "ReturnCase_goods_check"');
    try {
      await prisma.returnCase.updateMany({ data: { goodsStage: 'WAITING', refundPaidAt: null } });
      for (const statement of backfill) await prisma.$executeRawUnsafe(statement);
    } finally {
      for (const statement of checks) await prisma.$executeRawUnsafe(statement);
    }
    const rows = await prisma.returnCase.findMany({ select: { id: true, goodsStage: true, refundPaidAt: true, completedAt: true } });
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(refundOnly.id)).toMatchObject({ goodsStage: 'NOT_NEEDED' });
    expect(byId.get(refundOnly.id)?.refundPaidAt).toEqual(byId.get(refundOnly.id)?.completedAt);
    expect(byId.get(inspected.id)).toMatchObject({ goodsStage: 'RECEIVED', refundPaidAt: null });
    expect(byId.get(open.id)).toMatchObject({ goodsStage: 'WAITING', refundPaidAt: null });
  });
});
