import { randomUUID } from 'node:crypto';

import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';

import type { OrderStatus } from '../src/generated/prisma/enums.js';
import { forgetRanking, listMostBought, RANKING_MINUTES } from '../src/modules/catalog/most-bought.js';
import { app, prisma, resetDatabase, seedFixtures, type Fixtures } from './helpers.js';

const path = '/api/v1/most-bought';
const DAY_MS = 86_400_000;

let fixtures: Fixtures;
/** Four products everybody can order. */
let shelf: { id: string; name: string }[];

type Buyer = { mobile: string; accountId?: string };
type Sale = { status?: OrderStatus; daysAgo?: number; quantity?: number };

const newBuyer = (): Buyer => ({ mobile: `9${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}` });
const newAccount = async () => (await prisma.account.create({ data: { email: `${randomUUID()}@example.test`, emailVerifiedAt: new Date() } })).id;

async function sell(productId: string, buyer: Buyer, { status = 'DELIVERED', daysAgo = 1, quantity = 1 }: Sale = {}) {
  const customer = await prisma.customer.upsert({ where: { mobile: buyer.mobile }, update: {}, create: { mobile: buyer.mobile, fullName: 'Test' } });
  return prisma.order.create({
    data: {
      orderNumber: randomUUID(), clientRequestId: randomUUID(), trackingTokenHash: randomUUID(),
      customerId: customer.id, accountId: buyer.accountId ?? null, customerName: 'Test', customerPhone: buyer.mobile,
      addressLine1: '1 Test Street', area: 'Station Road', city: 'Testpur', pincode: '226001', deliveryAreaId: fixtures.areas.standard.id,
      subtotalPaise: 10000, deliveryChargePaise: 0, grandTotalPaise: 10000, paymentMethod: 'COD', orderStatus: status,
      deliveredAt: status === 'DELIVERED' ? new Date(Date.now() - daysAgo * DAY_MS) : null,
      items: { create: [{ productId, productName: 'Test', sku: 'T', unitPricePaise: 10000, quantity, lineTotalPaise: 10000 }] },
    },
    include: { items: true },
  });
}
/** So many different customers, one order each. */
async function sellTo(customers: number, productId: string, sale?: Sale) {
  for (let i = 0; i < customers; i += 1) await sell(productId, newBuyer(), sale);
}
const get = async (query = '') => {
  forgetRanking();
  const response = await request(app).get(`${path}${query}`);
  expect(response.status).toBe(200);
  return response.body.data as { days: number; items: { id: string; name: string }[] };
};
const names = async (query?: string) => (await get(query)).items.map((item) => item.name);

beforeEach(async () => {
  await resetDatabase();
  fixtures = await seedFixtures();
  const category = fixtures.categories.stationery.id;
  shelf = [];
  for (const name of ['Apple Pen', 'Blue Pen', 'Clip Pen', 'Dot Pen']) {
    shelf.push(await prisma.product.create({
      data: { name, sku: name, slug: name.toLowerCase().replace(' ', '-'), description: name, categoryId: category, mrpPaise: 12000, sellingPricePaise: 10000, stockQuantity: 50 },
    }));
  }
});

describe('the list', () => {
  it('puts the product with the most customers first, then units, then name, and tells no sales numbers', async () => {
    const [apple, blue, clip, dot] = shelf;
    await sellTo(3, dot!.id);
    await sellTo(3, apple!.id);
    await sellTo(3, clip!.id, { quantity: 2 });
    await sellTo(5, blue!.id);
    const answer = await get();
    expect(answer.days).toBe(90);
    expect(answer.items.map((item) => item.name)).toEqual(['Blue Pen', 'Clip Pen', 'Apple Pen', 'Dot Pen']);
    const [normal] = (await request(app).get(`/api/v1/products?ids=${blue!.id}`)).body.data.items;
    expect(answer.items[0]).toEqual(normal);
  });

  it('is empty in a new shop, and until four products have three customers each', async () => {
    expect(await get()).toEqual({ days: 90, items: [] });
    for (const product of shelf.slice(0, 3)) await sellTo(4, product.id);
    await sellTo(2, shelf[3]!.id);
    expect(await names()).toEqual([]);
    await sellTo(1, shelf[3]!.id);
    expect(await names()).toHaveLength(4);
  });

  it('shows ten at most', async () => {
    for (let i = 0; i < 8; i += 1) {
      const extra = await prisma.product.create({
        data: { name: `Extra ${i}`, sku: `E${i}`, slug: `extra-${i}`, description: '', categoryId: fixtures.categories.toys.id, mrpPaise: 100, sellingPricePaise: 100, stockQuantity: 5 },
      });
      await sellTo(3, extra.id);
    }
    for (const product of shelf) await sellTo(4, product.id);
    const list = await names();
    expect(list).toHaveLength(10);
    expect(list.slice(0, 4)).toEqual(['Apple Pen', 'Blue Pen', 'Clip Pen', 'Dot Pen']);
  });
});

describe('what counts as bought', () => {
  // Three products always qualify; whether the fourth does decides if there is a list at all.
  const fourth = () => shelf[3]!.id;
  const hasFourth = async () => (await names()).includes('Dot Pen');
  beforeEach(async () => {
    for (const product of shelf.slice(0, 3)) await sellTo(3, product.id);
  });

  it.each(['PLACED', 'CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'CANCELLED', 'DELIVERY_FAILED'] as const)('an order that is %s does not', async (status) => {
    await sellTo(6, fourth(), { status });
    expect(await hasFourth()).toBe(false);
  });

  it('a delivery within 90 days does, an older one does not', async () => {
    await sellTo(2, fourth(), { daysAgo: 89 });
    await sellTo(3, fourth(), { daysAgo: 91 });
    expect(await hasFourth()).toBe(false);
    await sellTo(1, fourth(), { daysAgo: 89 });
    expect(await hasFourth()).toBe(true);
  });

  it('one person counts once: many orders, or many phones on one account', async () => {
    const same = newBuyer();
    for (let i = 0; i < 5; i += 1) await sell(fourth(), same, { quantity: 9 });
    expect(await hasFourth()).toBe(false);

    const accountId = await newAccount();
    for (let i = 0; i < 4; i += 1) await sell(fourth(), { ...newBuyer(), accountId });
    expect(await hasFourth()).toBe(false);
  });

  it('two accounts on one phone are one customer', async () => {
    const { mobile } = newBuyer();
    for (let i = 0; i < 4; i += 1) await sell(fourth(), { mobile, accountId: await newAccount() });
    expect(await hasFourth()).toBe(false);
  });

  it('an item that came back does not, a part that was kept does', async () => {
    await sellTo(2, fourth());
    const order = await sell(fourth(), newBuyer(), { quantity: 2 });
    const back = await prisma.returnCase.create({
      data: {
        orderId: order.id, clientRequestId: randomUUID(), requestFingerprint: 'x', kind: 'RETURN_REFUND', reason: 'Test', requestedAmountPaise: 1000,
        items: { create: [{ orderItemId: order.items[0]!.id, quantity: 2, receivedQuantity: 1 }] },
      },
      include: { items: true },
    });
    expect(await hasFourth()).toBe(true);
    await prisma.returnCaseItem.update({ where: { id: back.items[0]!.id }, data: { receivedQuantity: 2 } });
    expect(await hasFourth()).toBe(false);
  });
});

describe('the shared ranking', () => {
  it('is kept for ten minutes, while stock is always current', async () => {
    const now = new Date();
    const later = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
    const read = async (at: Date) => (await listMostBought({}, at)).items.map((item) => item.name);
    for (const product of shelf) await sellTo(3, product.id);
    await sellTo(3, fixtures.products.pencil.id);
    forgetRanking();
    expect((await read(now))[0]).toBe('Apple Pen');

    await sellTo(2, shelf[3]!.id);
    expect((await read(later(RANKING_MINUTES - 1)))[0]).toBe('Apple Pen');
    await prisma.product.update({ where: { id: shelf[0]!.id }, data: { stockQuantity: 0 } });
    expect(await read(later(RANKING_MINUTES - 1))).not.toContain('Apple Pen');
    expect((await read(later(RANKING_MINUTES)))[0]).toBe('Dot Pen');
  });
});

describe('only what can be ordered now', () => {
  beforeEach(async () => {
    for (const product of shelf) await sellTo(3, product.id);
    await sellTo(9, fixtures.products.soldOut.id);
    await sellTo(9, fixtures.products.inactive.id);
    await sellTo(9, fixtures.products.inHiddenCategory.id);
  });

  it('leaves out sold-out products, switched-off products and switched-off categories', async () => {
    expect(await names()).toEqual(['Apple Pen', 'Blue Pen', 'Clip Pen', 'Dot Pen']);
    // One more sells out: three are left, so there is no list.
    await prisma.product.update({ where: { id: shelf[0]!.id }, data: { stockQuantity: 0 } });
    expect(await names()).toEqual([]);
  });

  it('filters by category, subcategories included', async () => {
    const pens = await prisma.category.create({ data: { name: 'Pens', slug: 'pens', parentId: fixtures.categories.stationery.id } });
    await prisma.product.update({ where: { id: shelf[1]!.id }, data: { categoryId: pens.id } });
    await sellTo(3, fixtures.products.lastOne.id);
    expect(await names('?category=toys')).toEqual(['Remote Car']);
    expect(await names('?category=pens')).toEqual(['Blue Pen']);
    expect(await names('?category=stationery')).toHaveLength(4);
    expect(await names('?category=unknown')).toEqual([]);
    expect((await request(app).get(`${path}?category=`)).status).toBe(400);
  });
});
