import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';

import { calculateDeliveryBreakdown, calculateOrderTotals } from '../src/lib/pricing.js';
import { forgetMinimumAppVersion } from '../src/modules/app-version/app-version.js';
import { startOfShopDay } from '../src/lib/time.js';
import {
  advance, app, createTestAdmin, createTestBuyer, getStock, orderPayload, prisma, resetDatabase, seedFixtures, signIn,
  type AdminAgent, type Fixtures,
} from './helpers.js';

let fixtures: Fixtures;
let admin: AdminAgent;
/** Reopening a delivery and changing settings are for super admins. */
let owner: AdminAgent;
let buyer: Awaited<ReturnType<typeof createTestBuyer>>;
const products = '/api/v1/admin/products';
const DAY_MS = 24 * 60 * 60 * 1000;

beforeEach(async () => {
  await resetDatabase();
  forgetMinimumAppVersion();
  fixtures = await seedFixtures();
  await createTestAdmin();
  admin = await signIn();
  await createTestAdmin({ email: 'owner@example.test', role: 'SUPER_ADMIN' });
  owner = await signIn('owner@example.test');
  buyer = await createTestBuyer();
});

type Item = { productId: string; variantId?: string; quantity: number };
const place = (items: Item[], deliveryAreaId = fixtures.areas.standard.id) =>
  request(app).post('/api/v1/orders').auth(buyer.token, { type: 'bearer' }).send(orderPayload({ deliveryAreaId, items }));
const quote = (items: Item[], deliveryAreaId = fixtures.areas.standard.id, extra: object = {}) =>
  request(app).post('/api/v1/checkout/quote').send({ deliveryAreaId, items, ...extra });
const setProduct = (id: string, body: object) => admin.patch(`${products}/${id}`).send(body);

describe('delivery charge: one per order, the highest that applies', () => {
  const area = { deliveryChargePaise: 3000, freeDeliveryThresholdPaise: 50000 };
  const line = (unitPricePaise: number, deliveryChargeMode?: 'DEFAULT' | 'FREE' | 'CUSTOM', deliveryChargePaise?: number) =>
    ({ unitPricePaise, quantity: 1, deliveryChargeMode, deliveryChargePaise });

  it.each([
    ['all free', [line(20000, 'FREE')], 0],
    ['default, below the threshold', [line(20000)], 3000],
    ['free with default', [line(20000, 'FREE'), line(10000)], 3000],
    ['custom above the area charge', [line(20000, 'CUSTOM', 6000), line(10000)], 6000],
    ['custom below the area charge', [line(20000, 'CUSTOM', 2000), line(10000)], 3000],
    ['two customs: the higher once', [line(20000, 'CUSTOM', 6000), line(10000, 'CUSTOM', 8000)], 8000],
    ['threshold reached: area waived', [line(60000)], 0],
    ['threshold reached: custom stays', [line(60000), line(10000, 'CUSTOM', 6000)], 6000],
    ['free items count toward the threshold', [line(45000, 'FREE'), line(10000)], 0],
    ['lines without a mode keep the old rule', [{ unitPricePaise: 20000, quantity: 1 }], 3000],
  ] as const)('%s', (_name, lines, expected) => {
    expect(calculateOrderTotals([...lines], area).deliveryChargePaise).toBe(expected);
  });

  it('never charges by quantity, and says how much more waives the area charge', () => {
    const many = calculateDeliveryBreakdown(10000 * 5, area, [{ unitPricePaise: 10000, quantity: 5, deliveryChargeMode: 'CUSTOM', deliveryChargePaise: 6000 }]);
    expect(many.chargePaise).toBe(6000);
    const near = calculateDeliveryBreakdown(45000, area, [{ unitPricePaise: 45000, quantity: 1 }]);
    expect(near).toMatchObject({ chargePaise: 3000, amountToFreeDeliveryPaise: 5000, freeByThreshold: false });
    const over = calculateDeliveryBreakdown(60000, area, [{ unitPricePaise: 60000, quantity: 1 }]);
    expect(over).toMatchObject({ chargePaise: 0, freeByThreshold: true, amountToFreeDeliveryPaise: null });
  });
});

describe('product settings in the admin API', () => {
  it('stores delivery mode, return days and open-box with safe defaults, and refuses mismatched charges', async () => {
    const created = await admin.post(products).send({ name: 'Eraser', description: 'Soft eraser', sku: 'ERASER-1', categoryId: fixtures.categories.stationery.id, mrpPaise: 1000, sellingPricePaise: 800 });
    expect(created.body.data).toMatchObject({ deliveryChargeMode: 'DEFAULT', deliveryChargePaise: null, returnWindowDays: null, openBoxDelivery: false });
    const id = fixtures.products.notebook.id;
    expect((await setProduct(id, { deliveryChargeMode: 'CUSTOM' })).status).toBe(400);
    expect((await setProduct(id, { deliveryChargeMode: 'CUSTOM', deliveryChargePaise: 99 })).status).toBe(400);
    expect((await setProduct(id, { deliveryChargeMode: 'CUSTOM', deliveryChargePaise: 6000 })).body.data).toMatchObject({ deliveryChargeMode: 'CUSTOM', deliveryChargePaise: 6000 });
    // Changing the mode clears the amount.
    expect((await setProduct(id, { deliveryChargeMode: 'FREE' })).body.data).toMatchObject({ deliveryChargeMode: 'FREE', deliveryChargePaise: null });
    for (const bad of [0, 61, 2.5]) expect((await setProduct(id, { returnWindowDays: bad })).status).toBe(400);
    expect((await setProduct(id, { returnWindowDays: 3, openBoxDelivery: true })).body.data).toMatchObject({ returnWindowDays: 3, openBoxDelivery: true });
    expect((await setProduct(id, { returnWindowDays: null })).body.data.returnWindowDays).toBeNull();
  });

  it('shows customers the delivery and return terms, but not open-box yet', async () => {
    const id = fixtures.products.notebook.id;
    await setProduct(id, { deliveryChargeMode: 'CUSTOM', deliveryChargePaise: 6000, returnWindowDays: 3, openBoxDelivery: true });
    const view = (await request(app).get(`/api/v1/products/${id}`)).body.data;
    expect(view.policy).toEqual({ delivery: { mode: 'CUSTOM', chargePaise: 6000 }, returnable: true, returnDays: 3 });
    expect(JSON.stringify(view)).not.toMatch(/openBox/i);
    await setProduct(id, { isReturnable: false });
    expect((await request(app).get(`/api/v1/products/${id}`)).body.data.policy.returnDays).toBeNull();
    // Without its own days, the shop's default (7) shows.
    expect((await request(app).get(`/api/v1/products/${fixtures.products.pencil.id}`)).body.data.policy.returnDays).toBe(7);
  });
});

describe('the checkout quote', () => {
  it('equals what placing the order charges, in every delivery case, and writes nothing', async () => {
    const { notebook, pencil } = fixtures.products;
    const carts: Item[][] = [
      [{ productId: pencil.id, quantity: 1 }],
      [{ productId: notebook.id, quantity: 2 }],
      [{ productId: notebook.id, quantity: 1 }, { productId: pencil.id, quantity: 2 }],
    ];
    const settings = [
      () => Promise.resolve(),
      () => setProduct(notebook.id, { deliveryChargeMode: 'FREE' }),
      () => setProduct(pencil.id, { deliveryChargeMode: 'CUSTOM', deliveryChargePaise: 6000 }),
    ];
    for (const apply of settings) {
      await apply();
      for (const items of carts) {
        const before = await getStock(notebook.id);
        const priced = await quote(items, fixtures.areas.standard.id, { pincode: '226001' });
        expect(priced.status).toBe(200);
        expect(await getStock(notebook.id)).toEqual(before);
        const placed = await place(items);
        expect(placed.status).toBe(201);
        expect(placed.body.data.grandTotalPaise).toBe(priced.body.data.grandTotalPaise);
        expect(placed.body.data.deliveryChargePaise).toBe(priced.body.data.deliveryChargePaise);
        // Keep the shop's open-order limit out of the way.
        await prisma.order.updateMany({ where: { orderStatus: 'PLACED' }, data: { orderStatus: 'CONFIRMED' } });
      }
    }
  });

  it('lists the items whose own charge stays, and reports the area minimum instead of refusing', async () => {
    await setProduct(fixtures.products.notebook.id, { deliveryChargeMode: 'CUSTOM', deliveryChargePaise: 6000 });
    // Rs 698 + Rs 149.50 reaches the Rs 500 threshold: the pencil's area charge is waived, the notebook's own stays.
    const priced = (await quote([{ productId: fixtures.products.notebook.id, quantity: 2 }, { productId: fixtures.products.pencil.id, quantity: 1 }])).body.data;
    expect(priced.delivery).toMatchObject({ chargePaise: 6000, freeByThreshold: true, customItems: [{ productId: fixtures.products.notebook.id, chargePaise: 6000 }] });
    const short = (await quote([{ productId: fixtures.products.pencil.id, quantity: 1 }], fixtures.areas.withMinimum.id)).body.data;
    expect(short.minimumOrderShortfallPaise).toBe(20000 - 14950);
  });

  it('refuses what placing the order would refuse, with the same error', async () => {
    await admin.patch(`${products}/${fixtures.products.pencil.id}`).send({ minOrderQuantity: 3 });
    const below = await quote([{ productId: fixtures.products.pencil.id, quantity: 2 }]);
    expect(below.status).toBe(422);
    expect(below.body.error.code).toBe('BELOW_MINIMUM_QUANTITY');
    expect((await quote([{ productId: fixtures.products.lastOne.id, quantity: 2 }])).body.error.code).toBe('OUT_OF_STOCK');
    expect((await quote([{ productId: fixtures.products.pencil.id, quantity: 3 }], fixtures.areas.standard.id, { pincode: '110001' })).body.error.code).toBe('DELIVERY_PINCODE_UNSUPPORTED');
    expect(await prisma.order.count()).toBe(0);
  });
});

describe('purchase-time terms on order lines', () => {
  it('keep what was bought, whatever the product says later', async () => {
    const id = fixtures.products.notebook.id;
    await setProduct(id, { deliveryChargeMode: 'CUSTOM', deliveryChargePaise: 6000, returnWindowDays: 3, openBoxDelivery: true });
    const placed = await place([{ productId: id, quantity: 1 }, { productId: fixtures.products.pencil.id, quantity: 1 }]);
    expect(placed.status).toBe(201);
    await setProduct(id, { deliveryChargeMode: 'FREE', returnWindowDays: 30 });
    const lines = await prisma.orderItem.findMany({ where: { order: { orderNumber: placed.body.data.orderNumber } } });
    const notebook = lines.find((line) => line.productId === id)!;
    const pencil = lines.find((line) => line.productId === fixtures.products.pencil.id)!;
    expect(notebook).toMatchObject({ deliveryChargeMode: 'CUSTOM', deliveryChargePaise: 6000, returnWindowDays: 3, openBoxPromised: false });
    // The shop default, resolved into a number at purchase.
    expect(pencil).toMatchObject({ deliveryChargeMode: 'DEFAULT', deliveryChargePaise: null, returnWindowDays: 7, openBoxPromised: false });
    expect(placed.body.data.deliveryChargePaise).toBe(6000);
  });
});

describe('return windows per item', () => {
  async function deliveredOrder(items: Item[]) {
    const placed = await place(items);
    expect(placed.status).toBe(201);
    const order = await prisma.order.findUniqueOrThrow({ where: { orderNumber: placed.body.data.orderNumber }, include: { items: true } });
    await advance(admin, order.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    expect((await admin.patch(`/api/v1/admin/orders/${order.id}/payment`).send({ paymentStatus: 'COLLECTED' })).status).toBe(200);
    return order;
  }
  const returns = (orderNumber: string) => request(app).get(`/api/v1/account/orders/${orderNumber}/returns`).auth(buyer.token, { type: 'bearer' });
  const ask = (orderNumber: string, orderItemId: string) =>
    request(app).post(`/api/v1/account/orders/${orderNumber}/returns`).auth(buyer.token, { type: 'bearer' })
      .send({ clientRequestId: randomUUID(), reason: 'DAMAGED', items: [{ orderItemId, quantity: 1 }] });

  it('closes each line on its own day, and the order only when every line is closed', async () => {
    await setProduct(fixtures.products.notebook.id, { returnWindowDays: 2 });
    const order = await deliveredOrder([{ productId: fixtures.products.notebook.id, quantity: 1 }, { productId: fixtures.products.pencil.id, quantity: 1 }]);
    const notebook = order.items.find((line) => line.productId === fixtures.products.notebook.id)!;
    const pencil = order.items.find((line) => line.productId === fixtures.products.pencil.id)!;
    // Delivered at the start of the shop day 3 days ago: the 2-day line closed, the 7-day one is open.
    const threeDaysAgo = new Date(startOfShopDay(new Date()).getTime() - 3 * DAY_MS + 60_000);
    await prisma.order.update({ where: { id: order.id }, data: { deliveredAt: threeDaysAgo, returnWindowStartsAt: threeDaysAgo } });
    const view = (await returns(order.orderNumber)).body.data.eligibility;
    expect(view.canRequest).toBe(true);
    expect(view.items.find((item: { orderItemId: string }) => item.orderItemId === notebook.id)).toMatchObject({ windowDays: 2, returnableQuantity: 0 });
    expect(view.items.find((item: { orderItemId: string }) => item.orderItemId === pencil.id)).toMatchObject({ windowDays: 7, returnableQuantity: 1 });
    const late = await ask(order.orderNumber, notebook.id);
    expect(late.status).toBe(422);
    expect(late.body.error.code).toBe('ITEM_NOT_RETURNABLE');
    expect((await ask(order.orderNumber, pencil.id)).status).toBe(201);
  });

  it('keeps the first delivery after a status-only correction, and starts again after a genuine redelivery', async () => {
    const placed = await place([{ productId: fixtures.products.pencil.id, quantity: 1 }]);
    const order = await prisma.order.findUniqueOrThrow({ where: { orderNumber: placed.body.data.orderNumber } });
    await advance(admin, order.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    const first = new Date(Date.now() - 5 * DAY_MS);
    await prisma.order.update({ where: { id: order.id }, data: { returnWindowStartsAt: first, deliveredAt: first } });
    // Status-only correction: the start stays.
    expect((await owner.post(`/api/v1/admin/orders/${order.id}/reopen-delivery`).send({ reason: 'Marked delivered too early', goodsReturned: false })).status).toBe(200);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).returnWindowStartsAt?.getTime()).toBe(first.getTime());
    await advance(admin, order.id, ['DELIVERED']);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).returnWindowStartsAt?.getTime()).toBe(first.getTime());
    // The goods came back: the next delivery starts the windows again.
    expect((await owner.post(`/api/v1/admin/orders/${order.id}/reopen-delivery`).send({ reason: 'Customer refused, goods back at the shop', goodsReturned: true })).status).toBe(200);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).returnWindowStartsAt).toBeNull();
    await advance(admin, order.id, ['DELIVERED']);
    const restarted = (await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).returnWindowStartsAt!;
    expect(Date.now() - restarted.getTime()).toBeLessThan(60_000);
  });
});

describe('minimum app version', () => {
  const setMinimum = (value: string | null) => owner.patch('/api/v1/admin/settings').send({ changes: { 'app.customerMinVersion': value } });

  it('is off by default, refuses older apps with 426 once set, and never blocks clients without the header', async () => {
    const asApp = (version: string) => request(app).get('/api/v1/products').set('X-DoorKart-App-Version', version);
    expect((await asApp('0.1.0')).status).toBe(200);
    expect((await setMinimum('not a version')).status).toBe(400);
    expect((await setMinimum('1.2.0')).status).toBe(200);
    const old = await asApp('1.1.9');
    expect(old.status).toBe(426);
    expect(old.body.error).toMatchObject({ code: 'APP_UPDATE_REQUIRED', details: { minimumVersion: '1.2.0' } });
    expect((await asApp('1.2')).status).toBe(200);
    expect((await asApp('2.0.0')).status).toBe(200);
    expect((await asApp('garbage')).status).toBe(426);
    expect((await request(app).get('/api/v1/products')).status).toBe(200);
    // Staff routes are never checked.
    expect((await admin.get('/api/v1/admin/products').set('X-DoorKart-App-Version', '0.0.1')).status).toBe(200);
    expect((await setMinimum(null)).status).toBe(200);
    expect((await asApp('0.1.0')).status).toBe(200);
  });
});
