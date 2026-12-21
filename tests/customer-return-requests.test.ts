import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { shopDayKey, startOfShopDay } from '../src/lib/time.js';
import { rateLimitKey } from '../src/lib/rate-limit-store.js';
import { DEFAULT_RETURN_REQUEST_RATE_LIMIT } from '../src/modules/returns/customer-returns.routes.js';
import {
  advance, app, createTestAdmin, createTestBuyer, getStock, orderPayload, prisma, resetDatabase, seedFixtures, signIn,
  type AdminAgent, type Fixtures,
} from './helpers.js';

let admin: AdminAgent;
let fixtures: Fixtures;
const DAY_MS = 24 * 60 * 60 * 1000;

beforeEach(async () => {
  await resetDatabase();
  fixtures = await seedFixtures();
  await createTestAdmin();
  admin = await signIn();
});

type Buyer = { id: string; token: string };
type Placed = { id: string; orderNumber: string; grandTotalPaise: number; buyer: Buyer; lines: { id: string; productId: string; quantity: number }[] };

/** An order placed by a signed-in buyer through the public API, then delivered and (by default) paid in full. */
async function deliveredOrder(options: {
  items?: { productId: string; quantity: number }[]; paid?: boolean; buyer?: Buyer; discountPaise?: number;
} = {}): Promise<Placed> {
  const buyer = options.buyer ?? await createTestBuyer();
  const items = options.items ?? [{ productId: fixtures.products.notebook.id, quantity: 2 }, { productId: fixtures.products.pencil.id, quantity: 1 }];
  const placed = await request(app).post('/api/v1/orders').auth(buyer.token, { type: 'bearer' }).send(orderPayload({ deliveryAreaId: fixtures.areas.standard.id, items }));
  expect(placed.status).toBe(201);
  const order = await prisma.order.findUniqueOrThrow({ where: { orderNumber: placed.body.data.orderNumber } });
  if (options.discountPaise) {
    // Coupons do not exist yet: a discount is written straight onto the order to test how it is shared.
    await prisma.order.update({ where: { id: order.id }, data: { discountPaise: options.discountPaise, grandTotalPaise: order.grandTotalPaise - options.discountPaise } });
  }
  await advance(admin, order.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERED']);
  if (options.paid !== false) expect((await admin.patch(`/api/v1/admin/orders/${order.id}/payment`).send({ paymentStatus: 'COLLECTED' })).status).toBe(200);
  const fresh = await prisma.order.findUniqueOrThrow({ where: { id: order.id }, include: { items: true } });
  return { id: order.id, orderNumber: order.orderNumber, grandTotalPaise: fresh.grandTotalPaise, buyer, lines: fresh.items.map((i) => ({ id: i.id, productId: i.productId, quantity: i.quantity })) };
}
const lineOf = (order: Placed, productId: string) => order.lines.find((l) => l.productId === productId)!;

const base = (order: Placed) => `/api/v1/account/orders/${order.orderNumber}/returns`;
const asBuyer = (buyer: Buyer, agent = app) => ({
  get: (url: string) => request(agent).get(url).auth(buyer.token, { type: 'bearer' }),
  post: (url: string, body: object) => request(agent).post(url).auth(buyer.token, { type: 'bearer' }).send(body),
});
const view = (order: Placed, buyer = order.buyer) => asBuyer(buyer).get(base(order));
/** By default: one notebook, damaged. `body` replaces any of it. */
const ask = (order: Placed, body: { items?: object[] } & Record<string, unknown> = {}, buyer = order.buyer) =>
  asBuyer(buyer).post(base(order), { clientRequestId: randomUUID(), reason: 'DAMAGED', ...body, items: body.items ?? [{ orderItemId: lineOf(order, fixtures.products.notebook.id).id, quantity: 1 }] });
const quote = (order: Placed, items: object[]) => asBuyer(order.buyer).post(`${base(order)}/quote`, { items });
const withdraw = (order: Placed, caseId: string, requestId = randomUUID(), buyer = order.buyer) => asBuyer(buyer).post(`${base(order)}/${caseId}/withdraw`, { requestId });
const staff = (caseId: string, body: object) => admin.post(`/api/v1/admin/returns/${caseId}/actions`).send({ requestId: randomUUID(), note: 'Checked by staff at the counter', ...body });
const staffCase = (order: Placed, extra: object = {}) => admin.post('/api/v1/admin/returns').send({
  clientRequestId: randomUUID(), orderId: order.id, kind: 'RETURN_REFUND', reason: 'Staff private note about the customer', requestedAmountPaise: 10000,
  items: [{ orderItemId: lineOf(order, fixtures.products.pencil.id).id, quantity: 1 }], ...extra,
});
const returnEvents = (caseId: string) => prisma.notificationEvent.findMany({ where: { entityType: 'RETURN', entityId: caseId }, orderBy: { createdAt: 'asc' } });

/** Staff side: approve the request as asked, bring the goods to the shop, pay the refund. Completes the case. */
async function completeAsStaff(caseId: string, received?: (itemId: string, quantity: number) => number, lowerTo?: number) {
  const row = await prisma.returnCase.findUniqueOrThrow({ where: { id: caseId }, include: { items: true } });
  expect((await staff(caseId, { action: 'APPROVE', approvedAmountPaise: row.requestedAmountPaise })).status).toBe(200);
  const items = row.items.map((item) => {
    const back = received ? received(item.id, item.quantity) : item.quantity;
    return { itemId: item.id, receivedQuantity: back, sellableQuantity: back, conditionNote: 'Looked fine at the counter' };
  });
  expect((await staff(caseId, { action: 'RECEIVE', items, ...(lowerTo === undefined ? {} : { approvedAmountPaise: lowerTo }) })).status).toBe(200);
  const paid = await staff(caseId, { action: 'PAY_REFUND', payoutReference: `RCPT-${randomUUID().slice(0, 8)}` });
  expect(paid.status).toBe(200);
  expect(paid.body.data.status).toBe('COMPLETED');
}

describe('who can ask, and when', () => {
  it('a delivered, fully paid order of the signed-in account can be returned within the window', async () => {
    const order = await deliveredOrder();
    const res = await view(order);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const delivered = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(res.body.data.eligibility).toMatchObject({
      canRequest: true, blockedReason: null, windowDays: 7, lastDay: shopDayKey(new Date(startOfShopDay(delivered.deliveredAt!).getTime() + 7 * DAY_MS)),
    });
    const notebook = res.body.data.eligibility.items.find((i: { orderItemId: string }) => i.orderItemId === lineOf(order, fixtures.products.notebook.id).id);
    expect(notebook).toMatchObject({ purchasedQuantity: 2, returnableQuantity: 2, isReturnable: true, unitPricePaise: 34900 });
    expect(res.body.data.cases).toEqual([]);
  });

  it('requires a signed-in customer and only shows the account its own orders', async () => {
    const order = await deliveredOrder();
    const stranger = await createTestBuyer();
    expect((await request(app).get(base(order))).status).toBe(401);
    expect((await request(app).post(base(order)).send({})).status).toBe(401);
    expect((await view(order, stranger)).status).toBe(404);
    expect((await ask(order, {}, stranger)).body.error.code).toBe('ORDER_NOT_FOUND');
    const own = await ask(order);
    expect(own.status).toBe(201);
    expect((await withdraw(order, own.body.data.id, randomUUID(), stranger)).status).toBe(404);
    expect(await prisma.returnCase.count()).toBe(1);
    // A guest order (no account) cannot be reached through any account.
    await prisma.order.update({ where: { id: order.id }, data: { accountId: null } });
    expect((await view(order)).status).toBe(404);
  });

  it('refuses unpaid and undelivered orders', async () => {
    const unpaid = await deliveredOrder({ paid: false });
    expect((await view(unpaid)).body.data.eligibility).toMatchObject({ canRequest: false, blockedReason: 'NOT_PAID' });
    const refused = await ask(unpaid);
    expect(refused.status).toBe(422);
    expect(refused.body.error).toMatchObject({ code: 'RETURN_NOT_ELIGIBLE', details: { reason: 'NOT_PAID' } });

    const buyer = await createTestBuyer();
    const placed = await request(app).post('/api/v1/orders').auth(buyer.token, { type: 'bearer' })
      .send(orderPayload({ deliveryAreaId: fixtures.areas.standard.id, items: [{ productId: fixtures.products.pencil.id, quantity: 1 }] }));
    const pending = { orderNumber: placed.body.data.orderNumber, buyer } as Placed;
    expect((await view(pending)).body.data.eligibility.blockedReason).toBe('NOT_DELIVERED');
    expect(await prisma.returnCase.count()).toBe(0);
  });

  it('closes at the end of the last day of the window, and the window is a setting', async () => {
    const order = await deliveredOrder();
    const today = startOfShopDay(new Date());
    // Delivered 7 shop days ago: today is the last day.
    await prisma.order.update({ where: { id: order.id }, data: { deliveredAt: new Date(today.getTime() - 7 * DAY_MS + 60_000) } });
    expect((await view(order)).body.data.eligibility).toMatchObject({ canRequest: true, lastDay: shopDayKey(new Date()) });
    // Delivered late on the day before that: the window ended at midnight.
    await prisma.order.update({ where: { id: order.id }, data: { deliveredAt: new Date(today.getTime() - 7 * DAY_MS - 60_000) } });
    expect((await view(order)).body.data.eligibility.blockedReason).toBe('WINDOW_CLOSED');
    expect((await ask(order)).body.error.details).toEqual({ reason: 'WINDOW_CLOSED' });
    // The shop gives 10 days instead. Lines keep the 7 days they were bought with (platform Phase B), so this
    // order stays closed...
    await prisma.setting.create({ data: { key: 'returns.windowDays', value: '10' } });
    expect((await view(order)).body.data.eligibility.blockedReason).toBe('WINDOW_CLOSED');
    // ...while lines from before purchase-time days were kept (null) follow the shop's current setting.
    await prisma.orderItem.updateMany({ where: { orderId: order.id }, data: { returnWindowDays: null } });
    expect((await view(order)).body.data.eligibility).toMatchObject({ canRequest: true, windowDays: 10 });
  });

  it('the shop can switch customer requests off; staff can still open cases', async () => {
    const order = await deliveredOrder();
    await prisma.setting.create({ data: { key: 'returns.customerRequestsEnabled', value: 'false' } });
    expect((await view(order)).body.data.eligibility).toMatchObject({ canRequest: false, blockedReason: 'RETURNS_OFF' });
    expect((await ask(order)).body.error.details).toEqual({ reason: 'RETURNS_OFF' });
    expect((await staffCase(order)).status).toBe(201);
  });

  it('the Returns settings are listed for the shop with their defaults', async () => {
    await prisma.adminUser.update({ where: { email: 'admin@example.test' }, data: { role: 'SUPER_ADMIN' } });
    const settings = await admin.get('/api/v1/admin/settings');
    expect(settings.status).toBe(200);
    const text = JSON.stringify(settings.body.data);
    expect(text).toContain('returns.customerRequestsEnabled');
    expect(text).toContain('returns.windowDays');
  });
});

describe('returnable products: the setting at purchase decides', () => {
  it('a product not returnable when bought stays so; one returnable when bought stays returnable', async () => {
    await prisma.product.update({ where: { id: fixtures.products.pencil.id }, data: { isReturnable: false } });
    const order = await deliveredOrder();
    // Afterwards the shop flips both products.
    await prisma.product.update({ where: { id: fixtures.products.pencil.id }, data: { isReturnable: true } });
    await prisma.product.update({ where: { id: fixtures.products.notebook.id }, data: { isReturnable: false } });

    const items = (await view(order)).body.data.eligibility.items as { orderItemId: string; isReturnable: boolean; returnableQuantity: number }[];
    expect(items.find((i) => i.orderItemId === lineOf(order, fixtures.products.pencil.id).id)).toMatchObject({ isReturnable: false, returnableQuantity: 0 });
    expect(items.find((i) => i.orderItemId === lineOf(order, fixtures.products.notebook.id).id)).toMatchObject({ isReturnable: true, returnableQuantity: 2 });

    const refused = await ask(order, { items: [{ orderItemId: lineOf(order, fixtures.products.pencil.id).id, quantity: 1 }] });
    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe('ITEM_NOT_RETURNABLE');
    expect((await ask(order)).status).toBe(201);
  });

  it('staff can still return a non-returnable item as an exception', async () => {
    await prisma.product.update({ where: { id: fixtures.products.pencil.id }, data: { isReturnable: false } });
    const order = await deliveredOrder();
    const opened = await staffCase(order);
    expect(opened.status).toBe(201);
    expect(opened.body.data).toMatchObject({ requestedBy: 'SHOP', customerReason: null });
  });

  it('the admin product API reads and writes the Returnable setting (new products default to returnable)', async () => {
    const created = await admin.post('/api/v1/admin/products').send({
      name: 'Gift Card', description: 'A gift card', categoryId: fixtures.categories.stationery.id, sku: 'GIFT-1', mrpPaise: 50000, sellingPricePaise: 50000,
    });
    expect(created.status).toBe(201);
    expect(created.body.data.isReturnable).toBe(true);
    const updated = await admin.patch(`/api/v1/admin/products/${created.body.data.id}`).send({ isReturnable: false });
    expect(updated.status).toBe(200);
    expect(updated.body.data.isReturnable).toBe(false);
    expect((await admin.patch(`/api/v1/admin/products/${created.body.data.id}`).send({ isReturnable: 'no' })).status).toBe(400);
  });
});

describe('the amount is the server\'s', () => {
  it('quotes and requests from purchase prices; the client cannot send an amount', async () => {
    const order = await deliveredOrder();
    const notebook = lineOf(order, fixtures.products.notebook.id).id;
    // The shop changes prices after the sale: the refund still uses what was paid.
    await prisma.product.update({ where: { id: fixtures.products.notebook.id }, data: { sellingPricePaise: 100, mrpPaise: 100 } });
    expect((await quote(order, [{ orderItemId: notebook, quantity: 1 }])).body.data).toEqual({ itemsPaise: 34900, deliveryPaise: 0, refundPaise: 34900, limitedByPaid: false });
    for (const forged of [{ requestedAmountPaise: 1 }, { amountPaise: 999999 }, { kind: 'REFUND_ONLY' }, { status: 'APPROVED' }]) {
      expect((await ask(order, forged)).status).toBe(400);
    }
    const sent = await ask(order, { items: [{ orderItemId: notebook, quantity: 1 }] });
    expect(sent.status).toBe(201);
    expect(sent.body.data).toMatchObject({ status: 'REQUESTED', kind: 'RETURN_REFUND', requestedBy: 'CUSTOMER', reason: 'DAMAGED', requestedAmountPaise: 34900, approvedAmountPaise: null, canWithdraw: true });
    expect(sent.body.data.reference).toMatch(/^RT-[A-Z0-9]{6}$/);
  });

  it('shares an order discount over the lines and refunds the delivery charge only with the last units, once', async () => {
    // 3 pencils = ₹448.50, below the ₹500 free-delivery threshold, so the order carries the ₹30 delivery charge.
    const order = await deliveredOrder({ items: [{ productId: fixtures.products.pencil.id, quantity: 3 }], discountPaise: 1000 });
    const row = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(row).toMatchObject({ subtotalPaise: 44850, deliveryChargePaise: 3000, discountPaise: 1000, grandTotalPaise: 46850, amountPaidPaise: 46850 });
    const pencil = lineOf(order, fixtures.products.pencil.id).id;
    // Net line 43850 over 3 units: 14616, then 14617 + 14617, plus the delivery charge with the last unit.
    const first = await ask(order, { items: [{ orderItemId: pencil, quantity: 1 }] });
    expect(first.body.data.requestedAmountPaise).toBe(14616);
    await completeAsStaff(first.body.data.id);
    expect((await quote(order, [{ orderItemId: pencil, quantity: 2 }])).body.data).toEqual({ itemsPaise: 29234, deliveryPaise: 3000, refundPaise: 32234, limitedByPaid: false });
    const last = await ask(order, { items: [{ orderItemId: pencil, quantity: 2 }] });
    expect(last.body.data.requestedAmountPaise).toBe(32234);
    expect((await prisma.returnCase.findUniqueOrThrow({ where: { id: last.body.data.id } })).deliveryRefundPaise).toBe(3000);
    // Everything together is exactly what was paid.
    expect(14616 + 32234).toBe(46850);
  });

  it('never refunds the delivery charge twice, even when kept units are returned in a later case', async () => {
    const order = await deliveredOrder({ items: [{ productId: fixtures.products.pencil.id, quantity: 2 }] });
    const pencil = lineOf(order, fixtures.products.pencil.id).id;
    const all = await ask(order, { items: [{ orderItemId: pencil, quantity: 2 }] });
    expect(all.body.data.requestedAmountPaise).toBe(29900 + 3000);
    // Only one unit actually came back: the shop refunds that unit and the delivery charge, and the case completes.
    await completeAsStaff(all.body.data.id, () => 1, 14950 + 3000);
    // The kept unit is returned later: it brings everything back again, but the delivery charge was already refunded.
    expect((await quote(order, [{ orderItemId: pencil, quantity: 1 }])).body.data).toEqual({ itemsPaise: 14950, deliveryPaise: 0, refundPaise: 14950, limitedByPaid: false });
    const later = await ask(order, { items: [{ orderItemId: pencil, quantity: 1 }] });
    expect(later.body.data.requestedAmountPaise).toBe(14950);
    expect((await prisma.returnCase.findUniqueOrThrow({ where: { id: later.body.data.id } })).deliveryRefundPaise).toBe(0);
  });

  it('nothing can be requested once everything paid was refunded', async () => {
    const order = await deliveredOrder({ items: [{ productId: fixtures.products.pencil.id, quantity: 2 }] });
    const pencil = lineOf(order, fixtures.products.pencil.id).id;
    const all = await ask(order, { items: [{ orderItemId: pencil, quantity: 2 }] });
    // One unit came back but the shop refunded the full amount anyway.
    await completeAsStaff(all.body.data.id, () => 1);
    expect((await view(order)).body.data.eligibility.blockedReason).toBe('NOTHING_RETURNABLE');
    expect((await ask(order, { items: [{ orderItemId: pencil, quantity: 1 }] })).body.error.details).toEqual({ reason: 'NOTHING_RETURNABLE' });
  });

  it('earlier refunds lower the ceiling: never more than paid', async () => {
    const order = await deliveredOrder();
    // The shop gave a goodwill refund of most of the order first.
    const goodwill = await admin.post('/api/v1/admin/returns').send({ clientRequestId: randomUUID(), orderId: order.id, kind: 'REFUND_ONLY', reason: 'Goodwill for late delivery', requestedAmountPaise: order.grandTotalPaise - 5000, items: [] });
    expect(goodwill.status).toBe(201);
    expect((await staff(goodwill.body.data.id, { action: 'APPROVE', approvedAmountPaise: order.grandTotalPaise - 5000 })).status).toBe(200);
    expect((await staff(goodwill.body.data.id, { action: 'PAY_REFUND', payoutReference: 'GOODWILL-1' })).status).toBe(200);
    const sent = await ask(order);
    expect(sent.status).toBe(201);
    expect(sent.body.data.requestedAmountPaise).toBe(5000);
  });

  it('later cases see only the units left, and a request never moves stock or money', async () => {
    const order = await deliveredOrder();
    const notebook = lineOf(order, fixtures.products.notebook.id).id;
    const stock = await getStock(fixtures.products.notebook.id);
    const before = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    const first = await ask(order, { items: [{ orderItemId: notebook, quantity: 1 }] });
    expect(await getStock(fixtures.products.notebook.id)).toEqual(stock);
    expect(await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).toEqual(before);
    expect(await prisma.inventoryTransaction.count({ where: { orderId: order.id, type: 'ADJUSTMENT' } })).toBe(0);
    expect(await prisma.returnCase.findUniqueOrThrow({ where: { id: first.body.data.id } })).toMatchObject({ refundPaidAt: null, approvedAmountPaise: null, payoutReference: null });
    await completeAsStaff(first.body.data.id);
    const left = (await view(order)).body.data.eligibility.items.find((i: { orderItemId: string }) => i.orderItemId === notebook);
    expect(left).toMatchObject({ alreadyReturnedQuantity: 1, returnableQuantity: 1 });
    expect((await ask(order, { items: [{ orderItemId: notebook, quantity: 2 }] })).body.error.code).toBe('RETURN_NOT_ALLOWED');
    expect((await ask(order, { items: [{ orderItemId: notebook, quantity: 1 }] })).status).toBe(201);
  });

  it('validates the reason and details', async () => {
    const order = await deliveredOrder();
    expect((await ask(order, { reason: 'BROKEN' })).status).toBe(400);
    expect((await ask(order, { reason: 'OTHER' })).status).toBe(400);
    expect((await ask(order, { reason: 'OTHER', details: '   ' })).status).toBe(400);
    expect((await ask(order, { details: 'see https://evil.example/x' })).status).toBe(400);
    expect((await ask(order, { details: '<b>broken</b>' })).status).toBe(400);
    expect((await ask(order, { items: [] })).status).toBe(400);
    expect((await ask(order, { items: [{ orderItemId: lineOf(order, fixtures.products.notebook.id).id, quantity: 0 }] })).status).toBe(400);
    expect(await prisma.returnCase.count()).toBe(0);
    const sent = await ask(order, { reason: 'OTHER', details: '  Bought  two\u0007 by mistake ' });
    expect(sent.status).toBe(201);
    expect(sent.body.data).toMatchObject({ reason: 'OTHER', details: 'Bought two by mistake' });
    const staffView = await admin.get(`/api/v1/admin/returns/${sent.body.data.id}`);
    expect(staffView.body.data).toMatchObject({ requestedBy: 'CUSTOMER', customerReason: 'OTHER', customerDetails: 'Bought two by mistake', reason: 'Other reason: Bought two by mistake' });
    expect(staffView.body.data.events[0]).toMatchObject({ action: 'REQUEST', actor: 'CUSTOMER', adminId: null, adminName: 'Ravi Kumar' });
  });
});

describe('one open case, retries and races', () => {
  it('one open case per order, whoever opened it', async () => {
    const order = await deliveredOrder();
    const opened = await staffCase(order);
    expect(opened.status).toBe(201);
    expect((await view(order)).body.data.eligibility.blockedReason).toBe('RETURN_OPEN');
    expect((await ask(order)).body.error.code).toBe('RETURN_ALREADY_OPEN');
    expect((await staff(opened.body.data.id, { action: 'REJECT' })).status).toBe(200);
    const mine = await ask(order);
    expect(mine.status).toBe(201);
    expect((await staffCase(order)).status).toBe(409);
  });

  it('a retry returns the same case once; a different request with the same key is refused', async () => {
    const order = await deliveredOrder();
    const body = { clientRequestId: randomUUID(), items: [{ orderItemId: lineOf(order, fixtures.products.notebook.id).id, quantity: 1 }], reason: 'WRONG_ITEM' };
    const first = await asBuyer(order.buyer).post(base(order), body);
    const again = await asBuyer(order.buyer).post(base(order), body);
    expect([first.status, again.status]).toEqual([201, 200]);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.body.data.id).toBe(first.body.data.id);
    expect((await asBuyer(order.buyer).post(base(order), { ...body, reason: 'DAMAGED' })).body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    // The same key on another of the buyer's orders is not this request either.
    const other = await deliveredOrder({ buyer: order.buyer });
    expect((await asBuyer(order.buyer).post(base(other), { ...body, items: [{ orderItemId: lineOf(other, fixtures.products.notebook.id).id, quantity: 1 }] })).body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(await prisma.returnCase.count()).toBe(1);
    expect((await returnEvents(first.body.data.id)).map((e) => e.eventKey)).toEqual(['RETURN_REQUESTED']);
  });

  it('simultaneous identical requests open one case', async () => {
    const order = await deliveredOrder();
    const body = { clientRequestId: randomUUID(), items: [{ orderItemId: lineOf(order, fixtures.products.notebook.id).id, quantity: 1 }], reason: 'DAMAGED' };
    const results = await Promise.all(Array.from({ length: 4 }, () => asBuyer(order.buyer).post(base(order), body)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 200, 201]);
    expect(new Set(results.map((r) => r.body.data.id)).size).toBe(1);
    expect(await prisma.returnCase.count()).toBe(1);
  });

  it('a customer request and a staff case racing on one order: exactly one opens', async () => {
    const order = await deliveredOrder();
    const [mine, theirs] = await Promise.all([ask(order), staffCase(order)]);
    expect([mine.status, theirs.status].sort()).toEqual([201, 409]);
    expect(await prisma.returnCase.count({ where: { orderId: order.id, status: 'REQUESTED' } })).toBe(1);
  });

  it('withdraw racing approve: exactly one wins, and the case stays consistent', async () => {
    const order = await deliveredOrder();
    const sent = await ask(order);
    const [out, yes] = await Promise.all([withdraw(order, sent.body.data.id), staff(sent.body.data.id, { action: 'APPROVE', approvedAmountPaise: sent.body.data.requestedAmountPaise })]);
    expect([out.status, yes.status].sort()).toEqual([200, 409]);
    const row = await prisma.returnCase.findUniqueOrThrow({ where: { id: sent.body.data.id } });
    if (out.status === 200) expect(row).toMatchObject({ status: 'WITHDRAWN', approvedAt: null, approvedAmountPaise: null });
    else expect(row).toMatchObject({ status: 'APPROVED', withdrawnAt: null });
  });

  it('two different requests from two devices at once: one case', async () => {
    const order = await deliveredOrder();
    const results = await Promise.all([ask(order), ask(order, { reason: 'WRONG_ITEM' })]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await prisma.returnCase.count()).toBe(1);
  });
});

describe('withdrawing', () => {
  it('the customer can withdraw their own request until the shop decides; the units come back', async () => {
    const order = await deliveredOrder();
    const sent = await ask(order);
    const requestId = randomUUID();
    const out = await withdraw(order, sent.body.data.id, requestId);
    expect(out.status).toBe(200);
    expect(out.body.data).toMatchObject({ status: 'WITHDRAWN', canWithdraw: false });
    expect(out.body.data.withdrawnAt).toBeTruthy();
    // A retry with the same key is the same answer.
    expect((await withdraw(order, sent.body.data.id, requestId)).status).toBe(200);
    expect((await withdraw(order, sent.body.data.id)).body.error.code).toBe('RETURN_CANNOT_BE_WITHDRAWN');
    const after = (await view(order)).body.data;
    expect(after.eligibility.canRequest).toBe(true);
    expect(after.eligibility.items.find((i: { orderItemId: string }) => i.orderItemId === lineOf(order, fixtures.products.notebook.id).id).returnableQuantity).toBe(2);
    // Staff cannot act on a withdrawn case.
    expect((await staff(sent.body.data.id, { action: 'APPROVE', approvedAmountPaise: 100 })).status).toBe(409);
    expect((await staff(sent.body.data.id, { action: 'REJECT' })).status).toBe(409);
    const staffView = await admin.get(`/api/v1/admin/returns/${sent.body.data.id}`);
    expect(staffView.body.data.events.map((e: { action: string; actor: string }) => `${e.action}:${e.actor}`)).toEqual(['REQUEST:CUSTOMER', 'WITHDRAW:CUSTOMER']);
    // Withdrawing sends nothing: the customer did it themselves.
    expect((await returnEvents(sent.body.data.id)).map((e) => e.eventKey)).toEqual(['RETURN_REQUESTED']);
    expect((await ask(order, { items: [{ orderItemId: lineOf(order, fixtures.products.notebook.id).id, quantity: 2 }] })).status).toBe(201);
  });

  it('not after a decision, and never a case the shop opened', async () => {
    const order = await deliveredOrder();
    const sent = await ask(order);
    expect((await staff(sent.body.data.id, { action: 'APPROVE', approvedAmountPaise: sent.body.data.requestedAmountPaise })).status).toBe(200);
    const refused = await withdraw(order, sent.body.data.id);
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('RETURN_CANNOT_BE_WITHDRAWN');

    const other = await deliveredOrder();
    const shopCase = await staffCase(other);
    expect((await withdraw(other, shopCase.body.data.id)).body.error.code).toBe('RETURN_CANNOT_BE_WITHDRAWN');
    expect((await view(other)).body.data.cases[0]).toMatchObject({ requestedBy: 'SHOP', canWithdraw: false });
  });

  it('rejected requests free their units too', async () => {
    const order = await deliveredOrder();
    const sent = await ask(order, { items: [{ orderItemId: lineOf(order, fixtures.products.notebook.id).id, quantity: 2 }] });
    expect((await staff(sent.body.data.id, { action: 'REJECT' })).status).toBe(200);
    const left = (await view(order)).body.data.eligibility;
    expect(left.canRequest).toBe(true);
    expect(left.items.find((i: { orderItemId: string }) => i.orderItemId === lineOf(order, fixtures.products.notebook.id).id).returnableQuantity).toBe(2);
  });
});

describe('what the customer is told', () => {
  it('a customer-facing rejection reason is validated, shown and notified; the staff note never is', async () => {
    const order = await deliveredOrder();
    const sent = await ask(order);
    const id = sent.body.data.id;
    for (const bad of ['no', 'See www.example.com for our policy', '<script>alert(1)</script>', 'Hello {{username}}', 'x'.repeat(301)]) {
      expect((await staff(id, { action: 'REJECT', customerReason: bad })).status, bad).toBe(400);
    }
    const rejected = await staff(id, { action: 'REJECT', note: 'PRIVATE: customer is a known abuser', customerReason: '  The seal on the box\n was opened. ' });
    expect(rejected.status).toBe(200);
    expect(rejected.body.data.customerRejectionReason).toBe('The seal on the box was opened.');
    const mine = (await view(order)).body.data.cases[0];
    expect(mine).toMatchObject({ status: 'REJECTED', rejectionReason: 'The seal on the box was opened.' });
    expect(JSON.stringify(mine)).not.toContain('PRIVATE');
    const events = await returnEvents(id);
    expect(events.map((e) => e.eventKey)).toEqual(['RETURN_REQUESTED', 'RETURN_REJECTED']);
    const payload = JSON.stringify(events[1]!.payload);
    expect(payload).toContain('The seal on the box was opened.');
    expect(payload).not.toContain('PRIVATE');
  });

  it('customer views carry no staff names, notes, receipts or rider details', async () => {
    const order = await deliveredOrder();
    const opened = await staffCase(order, { reason: 'SECRET-STAFF-REASON customer argued at the counter' });
    const id = opened.body.data.id;
    expect((await staff(id, { action: 'APPROVE', approvedAmountPaise: 10000, refundTiming: 'AT_PICKUP', note: 'SECRET-NOTE-1' })).status).toBe(200);
    expect((await staff(id, { action: 'SCHEDULE_PICKUP', pickupDate: shopDayKey(new Date()), pickupSlot: '4-6 pm', assigneeName: 'Secret Rider Name', note: 'SECRET-NOTE-2' })).status).toBe(200);
    expect((await staff(id, { action: 'PICK_UP', payoutReference: 'SECRET-RCPT-1', note: 'SECRET-NOTE-3' })).status).toBe(200);
    const mine = (await view(order)).body.data.cases[0];
    expect(mine).toMatchObject({ requestedBy: 'SHOP', reason: null, details: null, status: 'APPROVED', approvedAmountPaise: 10000, refundPaidPaise: 10000, goodsStage: 'PICKED_UP', pickupDate: shopDayKey(new Date()), pickupSlot: '4-6 pm' });
    const text = JSON.stringify(mine);
    for (const secret of ['SECRET', 'Secret Rider', 'Test Admin', 'payoutReference', 'pickupAssigneeName', 'events', 'note', 'adminName', 'requestFingerprint', 'clientRequestId', 'pickupRider']) {
      expect(text, secret).not.toContain(secret);
    }
  });

  it('each step notifies once; the request itself is the customer\'s confirmation', async () => {
    const order = await deliveredOrder();
    const sent = await ask(order);
    const events = await returnEvents(sent.body.data.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ eventKey: 'RETURN_REQUESTED', accountId: order.buyer.id });
    expect((events[0]!.payload as { return: { refundAmountPaise: number; status: string } }).return).toMatchObject({ status: 'REQUESTED', refundAmountPaise: sent.body.data.requestedAmountPaise });
    await completeAsStaff(sent.body.data.id);
    // Paying the refund also completes the case: two events in one transaction, so compare without order.
    expect((await returnEvents(sent.body.data.id)).map((e) => e.eventKey).sort()).toEqual(['REFUND_COMPLETED', 'RETURN_APPROVED', 'RETURN_COMPLETED', 'RETURN_ITEMS_RECEIVED', 'RETURN_REQUESTED']);
  });
});

describe('daily limit', () => {
  it('is 10 new requests per account per day by default', () => {
    expect(DEFAULT_RETURN_REQUEST_RATE_LIMIT).toEqual({ limit: 10, windowMs: 24 * 60 * 60 * 1000 });
  });

  it('counts only requests that open a case', async () => {
    const limited = createApp({ loginRateLimit: { limit: 10_000, windowMs: 60_000, perEmailLimit: 10_000 }, returnRequestRateLimit: { limit: 2, windowMs: DAY_MS } });
    const order = await deliveredOrder();
    const send = (body: object = {}) => request(limited).post(base(order)).auth(order.buyer.token, { type: 'bearer' })
      .send({ clientRequestId: randomUUID(), items: [{ orderItemId: lineOf(order, fixtures.products.notebook.id).id, quantity: 1 }], reason: 'DAMAGED', ...body });
    const hits = async (expected: number) => {
      // Refused and replayed requests are taken off the count just after their response.
      for (let i = 0; i < 50; i += 1) {
        const bucket = await prisma.rateLimitBucket.findUnique({ where: { key: rateLimitKey('returns:account', order.buyer.id) } });
        if ((bucket?.hits ?? 0) === expected) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error(`rate-limit count never reached ${expected}`);
    };
    expect((await send({ reason: 'NOPE' })).status).toBe(400);
    await hits(0);
    const first = await send({ clientRequestId: randomUUID() });
    expect(first.status).toBe(201);
    await hits(1);
    expect((await send()).status).toBe(409); // already open: refused, not counted
    await hits(1);
    expect((await withdraw(order, first.body.data.id)).status).toBe(200);
    expect((await send()).status).toBe(201);
    await hits(2);
    const open = await prisma.returnCase.findFirstOrThrow({ where: { status: 'REQUESTED' } });
    expect((await withdraw(order, open.id)).status).toBe(200);
    const blocked = await send();
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('TOO_MANY_REQUESTS');
    expect(await prisma.returnCase.count({ where: { status: 'REQUESTED' } })).toBe(0);
    // Another account has its own count.
    const other = await deliveredOrder();
    expect((await request(limited).post(base(other)).auth(other.buyer.token, { type: 'bearer' })
      .send({ clientRequestId: randomUUID(), items: [{ orderItemId: lineOf(other, fixtures.products.notebook.id).id, quantity: 1 }], reason: 'DAMAGED' })).status).toBe(201);
  });
});

describe('admin views of customer requests', () => {
  it('filters, labels, counts and the dashboard number', async () => {
    const order = await deliveredOrder();
    const other = await deliveredOrder();
    const sent = await ask(order);
    await staffCase(other);
    const customerOnly = await admin.get('/api/v1/admin/returns?requestedBy=CUSTOMER');
    expect(customerOnly.body.data.items.map((c: { id: string }) => c.id)).toEqual([sent.body.data.id]);
    expect((await admin.get('/api/v1/admin/returns?requestedBy=SHOP')).body.data.items).toHaveLength(1);
    expect((await admin.get('/api/v1/admin/returns/summary')).body.data).toMatchObject({ requested: 2, customerRequests: 1, withdrawn: 0 });
    expect((await admin.get('/api/v1/admin/dashboard')).body.data).toMatchObject({ openReturns: 2, customerReturnRequests: 1 });
    await withdraw(order, sent.body.data.id);
    expect((await admin.get('/api/v1/admin/returns?status=WITHDRAWN')).body.data.items.map((c: { id: string }) => c.id)).toEqual([sent.body.data.id]);
    expect((await admin.get('/api/v1/admin/returns/summary')).body.data).toMatchObject({ requested: 1, customerRequests: 0, withdrawn: 1 });
    expect((await admin.get('/api/v1/admin/dashboard')).body.data).toMatchObject({ openReturns: 1, customerReturnRequests: 0 });
    const orders = await admin.get('/api/v1/admin/orders?returnStatus=WITHDRAWN');
    expect(orders.status).toBe(200);
    expect(orders.body.data.items.map((o: { id: string }) => o.id)).toEqual([order.id]);
    expect(orders.body.data.items[0].returns).toMatchObject({ state: 'WITHDRAWN', total: 1 });
  });

  it('deleting the account keeps the case for the shop but forgets who asked', async () => {
    const order = await deliveredOrder();
    const sent = await ask(order);
    expect((await asBuyer(order.buyer).get('/api/v1/account/me')).status).toBe(200);
    expect((await request(app).delete('/api/v1/account/me').auth(order.buyer.token, { type: 'bearer' })).status).toBe(200);
    const row = await prisma.returnCase.findUniqueOrThrow({ where: { id: sent.body.data.id } });
    expect(row).toMatchObject({ requestedBy: 'CUSTOMER', requestedByAccountId: null, status: 'REQUESTED' });
    expect((await staff(sent.body.data.id, { action: 'APPROVE', approvedAmountPaise: row.requestedAmountPaise })).status).toBe(200);
  });
});
