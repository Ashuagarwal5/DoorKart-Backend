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

const pencil = (quantity = 1) => [{ productId: fixtures.products.pencil.id, quantity }];
const insights = async (query = '') => (await admin.get(`/api/v1/admin/insights${query}`)).body.data;

describe('admin insights', () => {
  it('needs a signed-in admin', async () => {
    expect((await request(app).get('/api/v1/admin/insights')).status).toBe(401);
  });

  it('ranks products, places and customers for the period', async () => {
    const mobile = '9876500061';
    for (let index = 0; index < 2; index += 1) {
      const order = await placeTestOrder(fixtures, pencil(2), { mobile });
      await advance(admin, order.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    }
    const rejected = await placeTestOrder(fixtures, pencil(), { mobile: '9876500062' });
    await advance(admin, rejected.id, ['CANCELLED']);

    const data = await insights();
    expect(data.range.days).toBe(30);
    expect(data.products).toHaveLength(1);
    expect(data.products[0]).toMatchObject({ quantity: 4, previousQuantity: 0, returnedQuantity: 0 });
    expect(data.areas[0]).toMatchObject({ orders: 3, delivered: 2, cancelled: 1 });
    expect(data.pincodes).toHaveLength(1);
    expect(data.customers[0]).toMatchObject({ orders: 2, delivered: 2, reliable: true, returns: 0, cancelled: 0 });
    expect(data.customers[1]).toMatchObject({ orders: 1, spendPaise: 0, reliable: false });
    expect(data.unsold.map((product: { id: string }) => product.id)).not.toContain(fixtures.products.pencil.id);
    expect(data.unsoldCount).toBe(data.unsold.length);
  });

  it('shows nothing sold for a period before any order, and rejects a bad date', async () => {
    await placeTestOrder(fixtures, pencil(), { mobile: '9876500063' });
    const data = await insights('?from=2020-01-01&to=2020-01-07');
    expect(data.range).toEqual({ from: '2020-01-01', to: '2020-01-07', days: 7 });
    expect(data.products).toEqual([]);
    expect(data.areas).toEqual([]);
    expect(data.customers[0]).toMatchObject({ orders: 0, totalOrders: 1 });
    expect((await admin.get('/api/v1/admin/insights?from=yesterday')).status).toBe(400);
  });

  it('narrows everything to a pincode or a category, and names what sells in each place', async () => {
    const order = await placeTestOrder(fixtures, pencil(3), { mobile: '9876500064' });
    await advance(admin, order.id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERED']);

    const all = await insights();
    expect(all.areas[0].topProducts).toEqual([all.products[0].name]);
    expect(all.options.areas).toHaveLength(1);

    const here = await insights(`?pincode=${all.options.pincodes[0]}&area=${encodeURIComponent(all.options.areas[0].toUpperCase())}`);
    expect(here.products).toHaveLength(1);
    expect(here.customers).toHaveLength(1);

    for (const query of ['?pincode=000000', '?categoryId=no-such-category']) {
      const none = await insights(query);
      expect(none.products).toEqual([]);
      expect(none.areas).toEqual([]);
      expect(none.customers).toEqual([]);
    }

    const { categoryId } = await prisma.product.findUniqueOrThrow({ where: { id: fixtures.products.pencil.id } });
    const inCategory = await insights(`?categoryId=${categoryId}`);
    // Only the category's own lines count as money, not the delivery charge.
    expect(inCategory.customers[0].spendPaise).toBe(inCategory.products[0].salesPaise);
  });
});
