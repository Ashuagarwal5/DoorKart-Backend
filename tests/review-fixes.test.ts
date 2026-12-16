import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { advance, app, createTestAdmin, placeTestOrder, prisma, resetDatabase, seedFixtures, signIn, type AdminAgent, type Fixtures } from './helpers.js';

let admin: AdminAgent;
let fixtures: Fixtures;
beforeEach(async () => {
  await resetDatabase();
  fixtures = await seedFixtures();
  await createTestAdmin();
  admin = await signIn();
});

const HOUR = 3_600_000;
const pencil = () => [{ productId: fixtures.products.pencil.id, quantity: 1 }];
const priceOf = (id: string) => prisma.product.findUniqueOrThrow({ where: { id } });
const setSale = (id: string, salePricePaise: number, startHours: number, endHours: number) =>
  prisma.product.update({
    where: { id },
    data: { salePricePaise, saleStartsAt: new Date(Date.now() + startHours * HOUR), saleEndsAt: new Date(Date.now() + endHours * HOUR) },
  });

describe('failed deliveries', () => {
  it('are not money the customer spent', async () => {
    const bought = await placeTestOrder(fixtures, pencil(), { mobile: '9876500071' });
    await advance(admin, bought.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    const failed = await placeTestOrder(fixtures, pencil(), { mobile: '9876500071' });
    await advance(admin, failed.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERY_FAILED']);
    const { customerId } = await prisma.order.findUniqueOrThrow({ where: { id: bought.id } });

    const customer = (await admin.get(`/api/v1/admin/customers/${customerId}`)).body.data;
    expect(customer).toMatchObject({ orderCount: 2, totalOrderValuePaise: bought.grandTotalPaise, averageOrderPaise: bought.grandTotalPaise });
    expect(customer.topProducts[0].quantity).toBe(1);

    const order = (await admin.get(`/api/v1/admin/orders/${bought.id}`)).body.data;
    expect(order.customer.totalSpendPaise).toBe(bought.grandTotalPaise);
  });
});

describe('cutting a price after a sale', () => {
  it('is allowed once the sale has ended, and drops the old sale', async () => {
    const { id, sellingPricePaise } = await priceOf(fixtures.products.pencil.id);
    await setSale(id, sellingPricePaise - 200, -48, -24);

    const response = await admin.patch(`/api/v1/admin/products/${id}`).send({ sellingPricePaise: sellingPricePaise - 300 });
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ salePricePaise: null, saleStartsAt: null, saleEndsAt: null, saleStatus: 'NONE' });
  });

  it('keeps the old sale on record when the new price is still above it', async () => {
    const { id, sellingPricePaise } = await priceOf(fixtures.products.pencil.id);
    await setSale(id, sellingPricePaise - 300, -48, -24);

    const response = await admin.patch(`/api/v1/admin/products/${id}`).send({ sellingPricePaise: sellingPricePaise - 100 });
    expect(response.body.data).toMatchObject({ salePricePaise: sellingPricePaise - 300, saleStatus: 'ENDED' });
  });

  it('is still refused while the sale is running or planned', async () => {
    const { id, sellingPricePaise } = await priceOf(fixtures.products.pencil.id);
    for (const [start, end] of [[-1, 1], [24, 48]] as const) {
      await setSale(id, sellingPricePaise - 200, start, end);
      const response = await admin.patch(`/api/v1/admin/products/${id}`).send({ sellingPricePaise: sellingPricePaise - 300 });
      expect(response.status).toBe(409);
    }
  });
});

describe('prices in the app during a sale', () => {
  const list = async (query: string) => (await request(app).get(`/api/v1/products?${query}`)).body.data;
  const ids = (data: { items: { id: string }[] }) => data.items.map((item) => item.id);

  it('sorts and filters by what the customer pays now', async () => {
    const all = await list('sort=price_asc&limit=50');
    const dearest = all.items[all.items.length - 1] as { id: string; sellingPricePaise: number };
    const cheapest = all.items[0] as { id: string; sellingPricePaise: number };
    const salePrice = cheapest.sellingPricePaise - 1;
    await setSale(dearest.id, salePrice, -1, 1);

    expect(ids(await list('sort=price_asc&limit=50'))[0]).toBe(dearest.id);
    const descending = ids(await list('sort=price_desc&limit=50'));
    expect(descending[descending.length - 1]).toBe(dearest.id);
    // Paging follows the same order.
    expect(ids(await list('sort=price_asc&limit=1&page=2'))).toEqual([cheapest.id]);

    expect(ids(await list(`maxPrice=${salePrice}`))).toEqual([dearest.id]);
    expect(ids(await list(`minPrice=${dearest.sellingPricePaise}&limit=50`))).not.toContain(dearest.id);
  });

  it('goes back to the regular price for a sale that has ended or not started', async () => {
    const before = ids(await list('sort=price_asc&limit=50'));
    const last = await priceOf(before[before.length - 1]!);
    for (const [start, end] of [[-48, -24], [24, 48]] as const) {
      await setSale(last.id, 1, start, end);
      expect(ids(await list('sort=price_asc&limit=50'))).toEqual(before);
      expect(ids(await list('maxPrice=1'))).toEqual([]);
      expect(ids(await list(`minPrice=${last.sellingPricePaise}&limit=50`))).toContain(last.id);
    }
  });

  it('lists the admin products without a running sale', async () => {
    const { id, sellingPricePaise } = await priceOf(fixtures.products.pencil.id);
    const total = await prisma.product.count();
    await setSale(id, sellingPricePaise - 100, -1, 1);
    const offSale = (await admin.get('/api/v1/admin/products?onSale=false&limit=100')).body.data;
    expect(offSale.pagination.total).toBe(total - 1);
  });
});
