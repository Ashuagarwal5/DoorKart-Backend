import { randomUUID } from 'node:crypto';

import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { couponDiscount } from '../src/modules/coupons/coupons.service.js';
import { shopDayKey } from '../src/lib/time.js';
import {
  advance, app, createTestAdmin, createTestBuyer, orderPayload, prisma, resetDatabase, seedFixtures, signIn,
  type AdminAgent, type Fixtures,
} from './helpers.js';

const DAY = 24 * 60 * 60 * 1000;
const day = (offset: number) => shopDayKey(new Date(Date.now() + offset * DAY));

/** ₹50 off, orders of ₹300 or more, once per customer. */
const WELCOME = { code: 'WELCOME50', type: 'AMOUNT', amountPaise: 5000, minimumOrderPaise: 30000, startsOn: day(0), endsOn: day(10), maxUses: 100 };

let fixtures: Fixtures;
let owner: AdminAgent;
type Buyer = Awaited<ReturnType<typeof createTestBuyer>>;

beforeEach(async () => {
  await resetDatabase();
  fixtures = await seedFixtures();
  await createTestAdmin({ role: 'SUPER_ADMIN' });
  owner = await signIn();
});

async function createCoupon(overrides: object = {}) {
  const response = await owner.post('/api/v1/admin/coupons').send({ ...WELCOME, ...overrides });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body.data as { id: string; code: string };
}
const adminCoupon = async (id: string) => (await owner.get('/api/v1/admin/coupons')).body.data.find((c: { id: string }) => c.id === id);

const notebooks = (quantity: number) => [{ productId: fixtures.products.notebook.id, quantity }];
const pencils = (quantity: number) => [{ productId: fixtures.products.pencil.id, quantity }];

function quote(buyer: Buyer | null, items: object[], couponCode?: string, target = app) {
  const call = request(target).post('/api/v1/checkout/quote');
  if (buyer) call.auth(buyer.token, { type: 'bearer' });
  return call.send({ deliveryAreaId: fixtures.areas.standard.id, items, ...(couponCode === undefined ? {} : { couponCode }) });
}

/** Each buyer gets their own mobile number unless one is given. */
let nextMobile = 0;
function order(buyer: Buyer, items: { productId: string; quantity: number }[], couponCode?: string, extra: { mobile?: string; clientRequestId?: string; expectedTotalPaise?: number } = {}) {
  const { expectedTotalPaise, ...rest } = extra;
  nextMobile += 1;
  return request(app).post('/api/v1/orders').auth(buyer.token, { type: 'bearer' }).send({
    ...orderPayload({ deliveryAreaId: fixtures.areas.standard.id, items, mobile: `98${String(nextMobile).padStart(8, '0')}`, ...rest }),
    ...(couponCode === undefined ? {} : { couponCode }),
    ...(expectedTotalPaise === undefined ? {} : { expectedTotalPaise }),
  });
}
const orderId = async (response: { body: { data: { orderNumber: string } } }) =>
  (await prisma.order.findUniqueOrThrow({ where: { orderNumber: response.body.data.orderNumber } })).id;

describe('what a coupon takes off', () => {
  const amount = (paise: number) => ({ type: 'AMOUNT' as const, amountPaise: paise, percent: null, maxDiscountPaise: null });
  const percent = (value: number, most: number) => ({ type: 'PERCENT' as const, amountPaise: null, percent: value, maxDiscountPaise: most });

  it('takes a fixed amount, but always leaves ₹1 of the items to pay', () => {
    expect(couponDiscount(amount(5000), 30000)).toBe(5000);
    expect(couponDiscount(amount(5000), 5000)).toBe(4900);
    expect(couponDiscount(amount(5000), 2000)).toBe(1900);
    expect(couponDiscount(amount(5000), 50)).toBe(0);
  });

  it('rounds a percentage down to a whole rupee and stops at the largest discount', () => {
    expect(couponDiscount(percent(10, 10000), 34950)).toBe(3400);
    expect(couponDiscount(percent(10, 10000), 34999)).toBe(3400);
    expect(couponDiscount(percent(10, 10000), 200000)).toBe(10000);
    expect(couponDiscount(percent(90, 100000), 14950)).toBe(13400);
  });
});

describe('the price check', () => {
  it('prices the cart with the coupon, off the items only, exactly as the order is then charged', async () => {
    await createCoupon();
    const buyer = await createTestBuyer();
    const priced = await quote(buyer, notebooks(1), ' welcome50 ');
    expect(priced.status).toBe(200);
    expect(priced.body.data).toMatchObject({
      subtotalPaise: 34900, deliveryChargePaise: 3000, discountPaise: 5000, grandTotalPaise: 32900,
      coupon: { code: 'WELCOME50', applied: true, discountPaise: 5000, problem: null },
    });
    const placed = await order(buyer, notebooks(1), 'WELCOME50', { expectedTotalPaise: priced.body.data.grandTotalPaise });
    expect(placed.status).toBe(201);
    expect(placed.body.data).toMatchObject({ discountPaise: 5000, couponCode: 'WELCOME50', grandTotalPaise: 32900 });
  });

  it('keeps free delivery that the items reached before the coupon', async () => {
    await createCoupon({ amountPaise: 25000 });
    const priced = await quote(await createTestBuyer(), notebooks(2), 'WELCOME50');
    expect(priced.body.data).toMatchObject({ subtotalPaise: 69800, deliveryChargePaise: 0, discountPaise: 25000, grandTotalPaise: 44800 });
  });

  it('works without a sign-in and answers as before when there is no coupon', async () => {
    const priced = await quote(null, notebooks(1));
    expect(priced.status).toBe(200);
    expect(priced.body.data).toMatchObject({ discountPaise: 0, grandTotalPaise: 37900, coupon: null });
  });

  it('needs a sign-in for a coupon', async () => {
    await createCoupon();
    expect((await quote(null, notebooks(1), 'WELCOME50')).status).toBe(401);
  });

  it('gives the full price and one clear reason when the coupon cannot be used', async () => {
    const buyer = await createTestBuyer();
    await createCoupon();
    await createCoupon({ code: 'SOON', startsOn: day(1) });
    await createCoupon({ code: 'OFF', isActive: false });
    const ended = await createCoupon({ code: 'ENDED' });
    await prisma.coupon.update({ where: { id: ended.id }, data: { startsAt: new Date(Date.now() - 3 * DAY), endsAt: new Date(Date.now() - 1000) } });

    const problem = async (code: string, items = notebooks(1)) => {
      const { status, body } = await quote(buyer, items, code);
      expect(status).toBe(200);
      expect(body.data).toMatchObject({ discountPaise: 0, coupon: { applied: false, discountPaise: 0 } });
      return body.data.coupon.problem;
    };
    // A wrong code, one not started and one switched off cannot be told apart.
    const unknown = { reason: 'UNKNOWN', message: 'This coupon code is not valid.' };
    for (const code of ['NOPE', 'SOON', 'OFF', 'not a code!']) expect(await problem(code)).toEqual(unknown);
    expect(await problem('ENDED')).toMatchObject({ reason: 'ENDED' });
    expect(await problem('WELCOME50', pencils(1))).toEqual({ reason: 'MINIMUM_ORDER', message: 'Add ₹150.50 more to use this coupon.', shortfallPaise: 15050 });
  });

  it('makes someone trying codes wait, while right codes never count', async () => {
    const limited = createApp({ couponGuessLimit: { limit: 2, windowMs: 60_000 } });
    await createCoupon();
    const [guesser, customer] = [await createTestBuyer(), await createTestBuyer()];
    for (let i = 0; i < 4; i += 1) expect((await quote(customer, notebooks(1), 'WELCOME50', limited)).status).toBe(200);
    for (const code of ['WRONG1', 'WRONG2']) expect((await quote(guesser, notebooks(1), code, limited)).status).toBe(200);
    expect((await quote(guesser, notebooks(1), 'WELCOME50', limited)).status).toBe(429);
    // Shopping without a code goes on, and nobody else is affected.
    expect((await quote(guesser, notebooks(1), undefined, limited)).status).toBe(200);
    expect((await quote(customer, notebooks(1), 'WELCOME50', limited)).status).toBe(200);
  });
});

describe('placing an order with a coupon', () => {
  it('refuses the order, with nothing reserved, when the coupon cannot be used', async () => {
    await createCoupon();
    const buyer = await createTestBuyer();
    const wrong = await order(buyer, notebooks(1), 'NOPE');
    expect(wrong.status).toBe(409);
    expect(wrong.body.error).toMatchObject({ code: 'COUPON_NOT_VALID', details: { reason: 'UNKNOWN' } });
    const small = await order(buyer, pencils(1), 'WELCOME50');
    expect(small.body.error).toMatchObject({ code: 'COUPON_NOT_VALID', details: { reason: 'MINIMUM_ORDER', shortfallPaise: 15050 } });
    expect(await prisma.order.count()).toBe(0);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: fixtures.products.notebook.id } })).reservedQuantity).toBe(0);
  });

  it('refuses a total the customer did not see', async () => {
    await createCoupon();
    const response = await order(await createTestBuyer(), notebooks(1), 'WELCOME50', { expectedTotalPaise: 37900 });
    expect(response.status).toBe(409);
    expect(response.body.error).toMatchObject({ code: 'PRICE_CHANGED', details: { grandTotalPaise: 32900 } });
  });

  it('works out the area minimum before the coupon', async () => {
    await createCoupon({ amountPaise: 10000, minimumOrderPaise: 0 });
    const buyer = await createTestBuyer();
    // ₹299 of items in the ₹200-minimum area: ₹199 after the coupon is still fine.
    const response = await request(app).post('/api/v1/orders').auth(buyer.token, { type: 'bearer' })
      .send({ ...orderPayload({ deliveryAreaId: fixtures.areas.withMinimum.id, items: pencils(2) }), couponCode: 'WELCOME50' });
    expect(response.status).toBe(201);
    expect(response.body.data).toMatchObject({ subtotalPaise: 29900, discountPaise: 10000, grandTotalPaise: 23900 });
  });

  it('counts a customer by account and by mobile number', async () => {
    await createCoupon();
    const [first, second] = [await createTestBuyer(), await createTestBuyer()];
    expect((await order(first, notebooks(1), 'WELCOME50', { mobile: '9811111111' })).status).toBe(201);
    expect((await quote(first, notebooks(1), 'WELCOME50')).body.data.coupon.problem).toMatchObject({ reason: 'ALREADY_USED' });
    const sameAccount = await order(first, notebooks(1), 'WELCOME50', { mobile: '9822222222' });
    expect(sameAccount.body.error.details).toEqual({ reason: 'ALREADY_USED' });
    const sameMobile = await order(second, notebooks(1), 'WELCOME50', { mobile: '9811111111' });
    expect(sameMobile.body.error.details).toEqual({ reason: 'ALREADY_USED' });
    expect((await order(second, notebooks(1), 'WELCOME50', { mobile: '9833333333' })).status).toBe(201);
  });

  it('keeps a first-order coupon for customers with no other order', async () => {
    await createCoupon({ firstOrderOnly: true });
    const buyer = await createTestBuyer();
    const earlier = await order(buyer, notebooks(1), undefined, { mobile: '9811111111' });
    expect((await quote(buyer, notebooks(1), 'WELCOME50')).body.data.coupon.problem).toMatchObject({ reason: 'FIRST_ORDER_ONLY' });
    const newAccount = await order(await createTestBuyer(), notebooks(1), 'WELCOME50', { mobile: '9811111111' });
    expect(newAccount.body.error.details).toEqual({ reason: 'FIRST_ORDER_ONLY' });
    // An order that was cancelled never happened.
    await advance(owner, await orderId(earlier), ['CANCELLED']);
    expect((await order(buyer, notebooks(1), 'WELCOME50', { mobile: '9811111111' })).status).toBe(201);
  });

  it('lets only one of two customers take the last use at the same moment', async () => {
    const coupon = await createCoupon({ maxUses: 1 });
    const buyers = await Promise.all([1, 2, 3, 4].map(createTestBuyer));
    const results = await Promise.all(buyers.map((buyer) => order(buyer, notebooks(1), 'WELCOME50')));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
    for (const lost of results.filter((r) => r.status === 409)) expect(lost.body.error.details).toEqual({ reason: 'USED_UP' });
    expect(await adminCoupon(coupon.id)).toMatchObject({ usedCount: 1, status: 'USED_UP', discountGivenPaise: 5000, salesPaise: 32900 });
  });

  it('uses the coupon once however often the same request is sent, and never for another code', async () => {
    const coupon = await createCoupon();
    const buyer = await createTestBuyer();
    const same = { clientRequestId: randomUUID(), mobile: '9811111111' };
    const [one, two] = await Promise.all([order(buyer, notebooks(1), 'WELCOME50', same), order(buyer, notebooks(1), 'WELCOME50', same)]);
    const again = await order(buyer, notebooks(1), 'welcome50', same);
    expect([one.status, two.status].sort()).toEqual([200, 201]);
    expect(again.status).toBe(200);
    expect(new Set([one, two, again].map((r) => r.body.data.orderNumber)).size).toBe(1);
    expect(await adminCoupon(coupon.id)).toMatchObject({ usedCount: 1 });
    const without = await order(buyer, notebooks(1), undefined, same);
    expect(without.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('gives the use back when the customer or the shop cancels', async () => {
    const coupon = await createCoupon({ maxUses: 1 });
    const buyer = await createTestBuyer();
    const byCustomer = await order(buyer, notebooks(1), 'WELCOME50');
    const cancel = await request(app).post(`/api/v1/orders/${byCustomer.body.data.orderNumber}/cancel`).set('X-Tracking-Token', byCustomer.body.data.trackingToken);
    expect(cancel.status).toBe(200);
    expect(await adminCoupon(coupon.id)).toMatchObject({ usedCount: 0, discountGivenPaise: 0, status: 'ACTIVE', termsLocked: true });
    const byShop = await order(buyer, notebooks(1), 'WELCOME50');
    expect(byShop.status).toBe(201);
    await advance(owner, await orderId(byShop), ['CANCELLED']);
    expect((await order(buyer, notebooks(1), 'WELCOME50')).status).toBe(201);
  });
});

describe('money after the order', () => {
  it('marks the order paid at the discounted total and refunds what the item really cost', async () => {
    const coupon = await createCoupon({ amountPaise: 9000 });
    const buyer = await createTestBuyer();
    const placed = await order(buyer, notebooks(2), 'WELCOME50');
    expect(placed.body.data).toMatchObject({ subtotalPaise: 69800, discountPaise: 9000, grandTotalPaise: 60800 });
    const id = await orderId(placed);
    await advance(owner, id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    const paid = await owner.post(`/api/v1/admin/orders/${id}/payments`).send({ requestId: randomUUID(), amountPaise: 60800, method: 'CASH' });
    expect(paid.status, JSON.stringify(paid.body)).toBeLessThan(300);
    const detail = (await owner.get(`/api/v1/admin/orders/${id}`)).body.data;
    expect(detail).toMatchObject({ paymentStatus: 'COLLECTED', amountDuePaise: 0, couponCode: 'WELCOME50', discountPaise: 9000 });

    // One of two notebooks: half of 69800 - 9000.
    const refund = await request(app).post(`/api/v1/account/orders/${placed.body.data.orderNumber}/returns/quote`).auth(buyer.token, { type: 'bearer' })
      .send({ items: [{ orderItemId: detail.items[0].id, quantity: 1 }] });
    expect(refund.status, JSON.stringify(refund.body)).toBe(200);
    expect(refund.body.data).toMatchObject({ refundPaise: 30400 });
    // Delivered means used: a return does not give the coupon back.
    expect(await adminCoupon(coupon.id)).toMatchObject({ usedCount: 1, salesPaise: 60800 });
  });
});

describe('coupons offered at checkout', () => {
  const offered = async (buyer: Buyer) =>
    (await request(app).get('/api/v1/checkout/coupons').auth(buyer.token, { type: 'bearer' })).body.data.map((c: { code: string }) => c.code);

  it('lists running public coupons this customer can still use, and nothing private', async () => {
    await createCoupon();
    await createCoupon({ code: 'SECRET', isPublic: false });
    await createCoupon({ code: 'SOON', startsOn: day(1) });
    await createCoupon({ code: 'OFF', isActive: false });
    await createCoupon({ code: 'FIRST', firstOrderOnly: true, minimumOrderPaise: 0 });
    await createCoupon({ code: 'ONLYONE', maxUses: 1, minimumOrderPaise: 40000 });
    const [buyer, other] = [await createTestBuyer(), await createTestBuyer()];
    expect(await offered(buyer)).toEqual(['FIRST', 'WELCOME50', 'ONLYONE']);
    expect((await order(buyer, notebooks(1), 'WELCOME50')).status).toBe(201);
    expect((await order(other, notebooks(2), 'ONLYONE')).status).toBe(201);
    expect(await offered(buyer)).toEqual([]);
    expect(await offered(other)).toEqual(['WELCOME50']);
    // A private code still works for whoever has it.
    expect((await quote(buyer, notebooks(1), 'SECRET')).body.data.coupon).toMatchObject({ applied: true });
  });

  it('needs a sign-in, and never shows how often a coupon was used', async () => {
    await createCoupon();
    expect((await request(app).get('/api/v1/checkout/coupons')).status).toBe(401);
    const buyer = await createTestBuyer();
    const { body } = await request(app).get('/api/v1/checkout/coupons').auth(buyer.token, { type: 'bearer' });
    expect(body.data).toEqual([{ code: 'WELCOME50', type: 'AMOUNT', amountPaise: 5000, percent: null, maxDiscountPaise: null, minimumOrderPaise: 30000, firstOrderOnly: false, endsOn: day(10) }]);
  });
});

describe('managing coupons', () => {
  it('lets shop staff look, and only the super admin change', async () => {
    const coupon = await createCoupon();
    await createTestAdmin({ email: 'staff@example.test', role: 'ADMIN' });
    await createTestAdmin({ email: 'rider@example.test', role: 'RIDER' });
    const staff = await signIn('staff@example.test');
    expect((await staff.get('/api/v1/admin/coupons')).status).toBe(200);
    expect((await staff.post('/api/v1/admin/coupons').send({ ...WELCOME, code: 'STAFF' })).status).toBe(403);
    expect((await staff.patch(`/api/v1/admin/coupons/${coupon.id}`).send({ isActive: false })).status).toBe(403);
    expect((await staff.delete(`/api/v1/admin/coupons/${coupon.id}`)).status).toBe(403);
    expect((await (await signIn('rider@example.test')).get('/api/v1/admin/coupons')).status).toBe(403);
    expect((await request(app).get('/api/v1/admin/coupons')).status).toBe(401);
  });

  it('refuses coupons that make no sense, naming the field', async () => {
    const refused = async (overrides: object) => {
      const { status, body } = await owner.post('/api/v1/admin/coupons').send({ ...WELCOME, ...overrides });
      expect(status).toBe(400);
      return body.error.details.map((detail: { field: string }) => detail.field);
    };
    expect(await refused({ code: 'A B' })).toEqual(['code']);
    expect(await refused({ amountPaise: null })).toEqual(['amountPaise']);
    expect(await refused({ type: 'PERCENT' })).toEqual(['percent', 'maxDiscountPaise']);
    expect(await refused({ type: 'PERCENT', percent: 95, maxDiscountPaise: 5000 })).toEqual(['percent']);
    expect(await refused({ startsOn: day(3), endsOn: day(2) })).toEqual(['endsOn']);
    expect(await refused({ startsOn: day(-3), endsOn: day(-1) })).toEqual(['endsOn']);
    expect(await refused({ usesPerCustomer: 101 })).toContain('usesPerCustomer');
    expect(await refused({ firstOrderOnly: true, usesPerCustomer: 2 })).toEqual(['usesPerCustomer']);
    expect(await refused({ price: 1 })).toHaveLength(1);
  });

  it('refuses a second coupon with the same code, however it is typed', async () => {
    await createCoupon();
    const again = await owner.post('/api/v1/admin/coupons').send({ ...WELCOME, code: 'welcome50' });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('DUPLICATE_CODE');
  });

  it('changes everything before the first use, including the kind of discount', async () => {
    const coupon = await createCoupon();
    const changed = await owner.patch(`/api/v1/admin/coupons/${coupon.id}`).send({ code: 'HOLI10', type: 'PERCENT', percent: 10, maxDiscountPaise: 10000 });
    expect(changed.status).toBe(200);
    expect(changed.body.data).toMatchObject({ code: 'HOLI10', type: 'PERCENT', percent: 10, maxDiscountPaise: 10000, amountPaise: null, termsLocked: false });
    expect((await owner.delete(`/api/v1/admin/coupons/${coupon.id}`)).status).toBe(200);
    expect((await owner.patch(`/api/v1/admin/coupons/${coupon.id}`).send({ isActive: false })).status).toBe(404);
  });

  it('keeps the terms once an order used it, and still lets the shop stop, extend or widen it', async () => {
    const coupon = await createCoupon();
    const path = `/api/v1/admin/coupons/${coupon.id}`;
    const buyers = [await createTestBuyer(), await createTestBuyer()];
    for (const buyer of buyers) expect((await order(buyer, notebooks(1), 'WELCOME50')).status).toBe(201);

    for (const change of [{ code: 'OTHER' }, { amountPaise: 100 }, { minimumOrderPaise: 0 }, { firstOrderOnly: true }, { usesPerCustomer: 2 }, { startsOn: day(-1) }]) {
      const response = await owner.patch(path).send(change);
      expect(response.body.error?.code, JSON.stringify(change)).toBe('COUPON_IN_USE');
    }
    expect((await owner.delete(path)).body.error.code).toBe('COUPON_IN_USE');
    expect((await owner.patch(path).send({ maxUses: 1 })).body.error.details[0].field).toBe('maxUses');
    // A form that sends everything back unchanged is fine.
    const saved = await owner.patch(path).send({ ...WELCOME, endsOn: day(20), maxUses: 2, isPublic: false });
    expect(saved.body.data).toMatchObject({ endsOn: day(20), maxUses: 2, isPublic: false, usedCount: 2, status: 'USED_UP' });
    expect((await owner.patch(path).send({ isActive: false })).body.data.status).toBe('OFF');
    expect((await quote(await createTestBuyer(), notebooks(1), 'WELCOME50')).body.data.coupon.problem.reason).toBe('UNKNOWN');
  });

  it('runs a coupon to the end of its last shop day', async () => {
    const coupon = await createCoupon({ startsOn: day(0), endsOn: day(0) });
    const row = await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } });
    expect(row.endsAt.getTime() - row.startsAt.getTime()).toBe(DAY);
    expect(await adminCoupon(coupon.id)).toMatchObject({ startsOn: day(0), endsOn: day(0), status: 'ACTIVE' });
  });
});
