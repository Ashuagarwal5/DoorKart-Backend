import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { cancelledBy, returnSummary } from '../src/lib/order-cancel.js';
import { advance, app, createTestAdmin, placeTestOrder, prisma, resetDatabase, seedFixtures, signIn, type AdminAgent, type Fixtures } from './helpers.js';

let admin: AdminAgent;
let fixtures: Fixtures;
beforeEach(async () => {
  await resetDatabase();
  fixtures = await seedFixtures();
  await createTestAdmin();
  admin = await signIn();
});

const pencil = () => [{ productId: fixtures.products.pencil.id, quantity: 1 }];

describe('cancelledBy and returnSummary (pure)', () => {
  it('tells customer, shop, rejected and expired apart', () => {
    const entry = (status: string, adminUserId: string | null, isAutomatic = false) => ({ status, adminUserId, isAutomatic });
    expect(cancelledBy('PLACED', [])).toBeNull();
    expect(cancelledBy('CANCELLED', [entry('PLACED', null), entry('CANCELLED', null)])).toBe('CUSTOMER');
    expect(cancelledBy('CANCELLED', [entry('PLACED', null), entry('CANCELLED', 'a')])).toBe('REJECTED');
    expect(cancelledBy('CANCELLED', [entry('PLACED', null), entry('CONFIRMED', 'a'), entry('CANCELLED', 'a')])).toBe('SHOP');
    // An automatic entry has no admin either, but it is never the customer's doing.
    expect(cancelledBy('CANCELLED', [entry('PLACED', null), entry('CANCELLED', null, true)])).toBe('EXPIRED');
  });

  it('summarises cases with what needs the shop first', () => {
    expect(returnSummary([]).state).toBeNull();
    const summary = returnSummary([
      { status: 'COMPLETED', kind: 'REFUND_ONLY', approvedAmountPaise: 5000, refundPaidAt: new Date() },
      { status: 'APPROVED', kind: 'REFUND_ONLY', approvedAmountPaise: 2000, refundPaidAt: null },
      // Paid at the door, goods not inspected yet: already refunded, no longer owed.
      { status: 'APPROVED', kind: 'RETURN_REFUND', approvedAmountPaise: 700, refundPaidAt: new Date() },
    ]);
    expect(summary).toMatchObject({ total: 3, state: 'APPROVED', refundedPaise: 5700, awaitingPayoutPaise: 2000 });
  });
});

describe('who cancelled an order', () => {
  it('shows the customer, the shop and a rejection in the admin list, detail and customer view', async () => {
    const byCustomer = await placeTestOrder(fixtures, pencil(), { mobile: '9876500011' });
    const cancel = await request(app).post(`/api/v1/orders/${byCustomer.orderNumber}/cancel`).set('x-tracking-token', byCustomer.trackingToken);
    expect(cancel.status).toBe(200);
    const byShop = await placeTestOrder(fixtures, pencil(), { mobile: '9876500012' });
    await advance(admin, byShop.id, ['CONFIRMED', 'CANCELLED']);
    const rejected = await placeTestOrder(fixtures, pencil(), { mobile: '9876500013' });
    await advance(admin, rejected.id, ['CANCELLED']);

    const list = (await admin.get('/api/v1/admin/orders?limit=50')).body.data.items as { id: string; cancelledBy: string | null }[];
    const who = (id: string) => list.find((order) => order.id === id)?.cancelledBy;
    expect(who(byCustomer.id)).toBe('CUSTOMER');
    expect(who(byShop.id)).toBe('SHOP');
    expect(who(rejected.id)).toBe('REJECTED');

    expect((await admin.get(`/api/v1/admin/orders/${byShop.id}`)).body.data.cancelledBy).toBe('SHOP');

    // The customer sees the same, with rejection counted as the shop's doing.
    const asCustomer = async (order: { orderNumber: string; trackingToken: string }) =>
      (await request(app).get(`/api/v1/orders/${order.orderNumber}`).set('x-tracking-token', order.trackingToken)).body.data.cancelledBy;
    expect(await asCustomer(byCustomer)).toBe('CUSTOMER');
    expect(await asCustomer(byShop)).toBe('SHOP');
    expect(await asCustomer(rejected)).toBe('SHOP');
  });
});

describe('returns and refunds in the order, customer and dashboard views', () => {
  it('carries the return summary, filters orders by it and counts open cases', async () => {
    const order = await placeTestOrder(fixtures, [{ productId: fixtures.products.notebook.id, quantity: 2 }], { mobile: '9876500021' });
    await advance(admin, order.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    await admin.patch(`/api/v1/admin/orders/${order.id}/payment`).send({ paymentStatus: 'COLLECTED' }).expect(200);
    const other = await placeTestOrder(fixtures, pencil(), { mobile: '9876500022' });

    const created = await admin
      .post('/api/v1/admin/returns')
      .send({ clientRequestId: randomUUID(), orderId: order.id, kind: 'REFUND_ONLY', reason: 'Damaged packaging', requestedAmountPaise: 10000, items: [] });
    expect(created.status).toBe(201);

    const listed = (await admin.get('/api/v1/admin/orders?limit=50')).body.data.items as { id: string; returns: { state: string | null; total: number } }[];
    expect(listed.find((row) => row.id === order.id)?.returns).toMatchObject({ total: 1, state: 'REQUESTED' });
    expect(listed.find((row) => row.id === other.id)?.returns).toMatchObject({ total: 0, state: null });

    const withReturns = (await admin.get('/api/v1/admin/orders?returnStatus=any')).body.data.items as { id: string }[];
    expect(withReturns.map((row) => row.id)).toEqual([order.id]);
    expect((await admin.get('/api/v1/admin/orders?returnStatus=COMPLETED')).body.data.items).toHaveLength(0);
    expect((await admin.get(`/api/v1/admin/orders/${order.id}`)).body.data.returns.requested).toBe(1);

    const dashboard = (await admin.get('/api/v1/admin/dashboard')).body.data;
    expect(dashboard.openReturns).toBe(1);
    expect((await admin.get('/api/v1/admin/returns/summary')).body.data).toMatchObject({ total: 1, requested: 1, approved: 0, completed: 0, awaitingPayoutPaise: 0 });
    expect((await admin.get('/api/v1/admin/returns')).body.data.items[0].order).toMatchObject({ orderNumber: order.orderNumber, customerId: expect.any(String) });

    const customerId = (await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).customerId;
    const customers = (await admin.get('/api/v1/admin/customers?segment=refund_due')).body.data.items as { id: string }[];
    expect(customers.map((row) => row.id)).toEqual([customerId]);
    expect((await admin.get('/api/v1/admin/customers?segment=returns')).body.data.items).toHaveLength(1);
    const detail = (await admin.get(`/api/v1/admin/customers/${customerId}`)).body.data;
    expect(detail).toMatchObject({ returnCount: 1, openReturnCount: 1 });
    expect(detail.returns[0]).toMatchObject({ orderNumber: order.orderNumber, status: 'REQUESTED', requestedAmountPaise: 10000 });
    const customerOrders = (await admin.get(`/api/v1/admin/customers/${customerId}/orders`)).body.data.items;
    expect(customerOrders[0].returns.total).toBe(1);
    expect((await admin.get('/api/v1/admin/customers/summary')).body.data).toMatchObject({ withReturns: 1, openReturns: 1 });
  });
});

describe('customer order history by who cancelled', () => {
  it('filters one customer\'s orders by customer, admin or rejection', async () => {
    const mobile = '9876500031';
    const byCustomer = await placeTestOrder(fixtures, pencil(), { mobile });
    await request(app).post(`/api/v1/orders/${byCustomer.orderNumber}/cancel`).set('x-tracking-token', byCustomer.trackingToken).expect(200);
    const byShop = await placeTestOrder(fixtures, pencil(), { mobile });
    await advance(admin, byShop.id, ['CONFIRMED', 'CANCELLED']);
    const rejected = await placeTestOrder(fixtures, pencil(), { mobile });
    await advance(admin, rejected.id, ['CANCELLED']);
    const customerId = (await prisma.order.findUniqueOrThrow({ where: { id: byShop.id } })).customerId;

    const ids = async (closedBy: string) =>
      ((await admin.get(`/api/v1/admin/customers/${customerId}/orders?closedBy=${closedBy}`)).body.data.items as { id: string }[]).map((row) => row.id);
    expect(await ids('customer')).toEqual([byCustomer.id]);
    expect(await ids('shop')).toEqual([byShop.id]);
    expect(await ids('rejected')).toEqual([rejected.id]);
  });
});

describe('customer insight on the order page', () => {
  it('shows history, spend, flag and the customer\'s other orders', async () => {
    const mobile = '9876500041';
    const first = await placeTestOrder(fixtures, pencil(), { mobile });
    await advance(admin, first.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    const second = await placeTestOrder(fixtures, pencil(), { mobile });
    const customerId = (await prisma.order.findUniqueOrThrow({ where: { id: first.id } })).customerId;
    await admin.patch(`/api/v1/admin/customers/${customerId}/flag`).send({ flag: 'RISKY_COD', note: 'Refused once' }).expect(200);

    const detail = (await admin.get(`/api/v1/admin/orders/${second.id}`)).body.data;
    expect(detail.customer).toMatchObject({ orderCount: 2, cancelledCount: 0, flag: 'RISKY_COD', flagNote: 'Refused once' });
    expect(detail.customer.cashPendingPaise).toBe(first.grandTotalPaise);
    expect(detail.customer.totalSpendPaise).toBe(first.grandTotalPaise + second.grandTotalPaise);
    expect(detail.customer.otherOrders.map((order: { id: string }) => order.id)).toEqual([first.id]);
  });
});

describe('dashboard insights', () => {
  it('splits cancellations and ranks areas, categories and customers for the last 30 days', async () => {
    const kept = await placeTestOrder(fixtures, pencil(), { mobile: '9876500051' });
    const dropped = await placeTestOrder(fixtures, pencil(), { mobile: '9876500052' });
    await advance(admin, dropped.id, ['CANCELLED']);

    const { insights } = (await admin.get('/api/v1/admin/dashboard')).body.data;
    expect(insights).toMatchObject({ placed: 2, riskyOpenOrders: 0, cancellations: { total: 1, rejected: 1, byCustomer: 0, byShop: 0 } });
    expect(insights.areas[0]).toMatchObject({ orders: 1, salesPaise: kept.grandTotalPaise });
    expect(insights.categories).toHaveLength(1);
    expect(insights.customers).toHaveLength(1);
  });
});
