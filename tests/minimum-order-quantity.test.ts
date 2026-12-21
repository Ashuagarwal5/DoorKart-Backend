import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';

import { minimumQuantityShortfalls } from '../src/modules/catalog/minimum-quantity.js';
import { otpEmail } from '../src/modules/accounts/otp-email.js';
import { app, createTestAdmin, createTestBuyer, getStock, orderPayload, prisma, resetDatabase, seedFixtures, signIn, type AdminAgent, type Fixtures } from './helpers.js';

let fixtures: Fixtures;
let admin: AdminAgent;
let buyer: Awaited<ReturnType<typeof createTestBuyer>>;
const products = '/api/v1/admin/products';

beforeEach(async () => {
  await resetDatabase();
  fixtures = await seedFixtures();
  await createTestAdmin();
  admin = await signIn();
  buyer = await createTestBuyer();
});

const submit = (items: { productId: string; variantId?: string; quantity: number }[], extra: object = {}) =>
  request(app).post('/api/v1/orders').auth(buyer.token, { type: 'bearer' }).send({ ...orderPayload({ deliveryAreaId: fixtures.areas.standard.id, items }), ...extra });
const setMinimum = (id: string, minOrderQuantity: number) => admin.patch(`${products}/${id}`).send({ minOrderQuantity });
async function pack(units: number) {
  const r = await admin.post(`${products}/${fixtures.products.notebook.id}/packs`).send({ label: `Pack of ${units}`, sku: `PACK-${units}`, unitsPerPack: units, mrpPaise: 15000, sellingPricePaise: 12000 });
  expect(r.status).toBe(201);
  return r.body.data as { id: string };
}
async function combo() {
  const r = await admin.post(products).send({ kind: 'COMBO', name: 'School combo', description: 'Notebook and pencil combo', sku: 'SCHOOL-COMBO', categoryId: fixtures.categories.stationery.id, mrpPaise: 40000, sellingPricePaise: 25000, comboComponents: [{ productId: fixtures.products.notebook.id, quantity: 2 }, { productId: fixtures.products.pencil.id, quantity: 1 }] });
  expect(r.status).toBe(201);
  return r.body.data as { id: string };
}

describe('minimum order quantity: the shared rule', () => {
  it('adds up pieces per product across plain and pack lines, and reports only shortfalls', () => {
    const minimum = (id: string) => ({ a: 12, b: 3, c: 1 })[id] ?? 1;
    // 1 pack of 5 + 7 singles = 12 pieces of "a": met. 2 singles of "b": short by 1.
    expect(minimumQuantityShortfalls([
      { productId: 'a', quantity: 1, unitsPerPack: 5 },
      { productId: 'a', quantity: 7, unitsPerPack: 1 },
      { productId: 'b', quantity: 2, unitsPerPack: 1 },
      { productId: 'c', quantity: 1, unitsPerPack: 1 },
    ], minimum)).toEqual([{ productId: 'b', minimumQuantity: 3, orderedPieces: 2 }]);
    // Packs alone: MOQ 12 needs 3 packs of 5 (15 pieces); 2 packs (10) fall short.
    expect(minimumQuantityShortfalls([{ productId: 'a', quantity: 2, unitsPerPack: 5 }], minimum)).toEqual([{ productId: 'a', minimumQuantity: 12, orderedPieces: 10 }]);
    expect(minimumQuantityShortfalls([{ productId: 'a', quantity: 3, unitsPerPack: 5 }], minimum)).toEqual([]);
  });
});

describe('minimum order quantity: admin settings', () => {
  it('defaults to 1, accepts 1 to 100 and refuses anything that could never be ordered', async () => {
    const created = await admin.post(products).send({ name: 'Eraser', description: 'Soft eraser', sku: 'ERASER-1', categoryId: fixtures.categories.stationery.id, mrpPaise: 1000, sellingPricePaise: 800 });
    expect(created.status).toBe(201);
    expect(created.body.data.minOrderQuantity).toBe(1);
    const id = fixtures.products.notebook.id;
    for (const bad of [0, -1, 101, 2.5]) {
      const r = await setMinimum(id, bad);
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect((await setMinimum(id, 100)).body.data.minOrderQuantity).toBe(100);
    expect((await setMinimum(id, 3)).body.data.minOrderQuantity).toBe(3);
    expect((await prisma.product.findUniqueOrThrow({ where: { id } })).minOrderQuantity).toBe(3);
  });

  it('is enforced by the database as well', async () => {
    await expect(prisma.product.update({ where: { id: fixtures.products.notebook.id }, data: { minOrderQuantity: 0 } })).rejects.toThrow();
    await expect(prisma.product.update({ where: { id: fixtures.products.notebook.id }, data: { minOrderQuantity: 101 } })).rejects.toThrow();
  });
});

describe('minimum order quantity: what customers see', () => {
  it('shows the minimum, and counts a product as out of stock when fewer than the minimum are left', async () => {
    const id = fixtures.products.notebook.id;
    await prisma.product.update({ where: { id }, data: { stockQuantity: 2, reservedQuantity: 0 } });
    let view = (await request(app).get(`/api/v1/products/${id}`)).body.data;
    expect(view).toMatchObject({ minOrderQuantity: 1, inStock: true });
    await setMinimum(id, 3);
    view = (await request(app).get(`/api/v1/products/${id}`)).body.data;
    expect(view).toMatchObject({ minOrderQuantity: 3, availableQuantity: 2, inStock: false });
    const listed = (await request(app).get('/api/v1/products').query({ inStock: 'true' })).body.data.items as { id: string }[];
    expect(listed.some((product) => product.id === id)).toBe(false);
    await prisma.product.update({ where: { id }, data: { stockQuantity: 3 } });
    const relisted = (await request(app).get('/api/v1/products').query({ inStock: 'true' })).body.data.items as { id: string }[];
    expect(relisted.some((product) => product.id === id)).toBe(true);
  });
});

describe('minimum order quantity: placing orders', () => {
  it('refuses an order below the minimum before reserving or writing anything', async () => {
    const id = fixtures.products.notebook.id;
    await setMinimum(id, 3);
    const before = await getStock(id);
    const r = await submit([{ productId: id, quantity: 2 }]);
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('BELOW_MINIMUM_QUANTITY');
    expect(r.body.error.details).toMatchObject({ productId: id, minimumQuantity: 3, orderedPieces: 2 });
    expect(await prisma.order.count()).toBe(0);
    expect(await prisma.inventoryTransaction.count({ where: { type: 'RESERVE' } })).toBe(0);
    expect(await getStock(id)).toEqual(before);
    expect((await submit([{ productId: id, quantity: 3 }])).status).toBe(201);
    expect((await submit([{ productId: id, quantity: 4 }])).status).toBe(201);
  });

  it('counts packs and single pieces of the same product together', async () => {
    const id = fixtures.products.notebook.id;
    const p = await pack(5);
    // Enough stock for the three orders below (12 + 15 pieces), so only the minimum decides.
    await prisma.product.update({ where: { id }, data: { stockQuantity: 50 } });
    await setMinimum(id, 12);
    expect((await submit([{ productId: id, variantId: p.id, quantity: 2 }])).body.error.code).toBe('BELOW_MINIMUM_QUANTITY');
    const mixed = await submit([{ productId: id, variantId: p.id, quantity: 1 }, { productId: id, quantity: 7 }]);
    expect(mixed.status).toBe(201);
    expect((await submit([{ productId: id, variantId: p.id, quantity: 3 }])).status).toBe(201);
  });

  it('applies a combo its own minimum and ignores the minimums of its contents', async () => {
    const c = await combo();
    await setMinimum(fixtures.products.notebook.id, 5);
    expect((await submit([{ productId: c.id, quantity: 1 }])).status).toBe(201);
    await setMinimum(c.id, 2);
    expect((await submit([{ productId: c.id, quantity: 1 }])).body.error.code).toBe('BELOW_MINIMUM_QUANTITY');
    expect((await submit([{ productId: c.id, quantity: 2 }])).status).toBe(201);
  });

  it('never touches orders placed before a minimum was raised, including their retries', async () => {
    const id = fixtures.products.notebook.id;
    const clientRequestId = randomUUID();
    const items = [{ productId: id, quantity: 1 }];
    const first = await submit(items, { clientRequestId });
    expect(first.status).toBe(201);
    await setMinimum(id, 3);
    const retry = await submit(items, { clientRequestId });
    expect(retry.status).toBe(200);
    expect(retry.body.data.orderNumber).toBe(first.body.data.orderNumber);
    const stored = await prisma.order.findUniqueOrThrow({ where: { orderNumber: first.body.data.orderNumber }, include: { items: true } });
    expect(stored.items[0]?.quantity).toBe(1);
  });
});

describe('sign-in code email', () => {
  it('keeps the code out of the subject and shows it alone, as plain digits', () => {
    const mail = otpEmail({ action: 'sign-in', code: '482913', expiryMinutes: 10 });
    expect(mail.subject).toBe('Your DoorKart sign-in code');
    expect(mail.subject).not.toMatch(/\d/);
    expect(mail.text).toContain('\n482913\n');
    expect(mail.text).toContain('10 minutes');
    expect(mail.text).toMatch(/Never share this code/);
    expect(mail.html).toContain('>482913</div>');
    expect(() => otpEmail({ action: 'sign-in', code: '<b>1</b>', expiryMinutes: 10 })).toThrow();
  });
});
