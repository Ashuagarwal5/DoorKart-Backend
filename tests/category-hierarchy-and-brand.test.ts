import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  type AdminAgent,
  app,
  createTestAdmin,
  type Fixtures,
  resetDatabase,
  seedFixtures,
  signIn,
} from './helpers.js';

let fixtures: Fixtures;
let admin: AdminAgent;

const CATEGORIES = '/api/v1/admin/categories';
const PRODUCTS = '/api/v1/admin/products';

beforeEach(async () => {
  await resetDatabase();
  fixtures = await seedFixtures();
  await createTestAdmin();
  admin = await signIn();
});

async function createChild(name: string, parentId: string, extra: Record<string, unknown> = {}) {
  return admin.post(CATEGORIES).send({ name, parentId, ...extra });
}

const newProduct = (categoryId: string, overrides: Record<string, unknown> = {}) => ({
  name: 'Soft Bear',
  description: 'A soft toy.',
  categoryId,
  sku: 'SB-1',
  mrpPaise: 30000,
  sellingPricePaise: 25000,
  stockQuantity: 5,
  ...overrides,
});

describe('nested categories', () => {
  it('creates a subcategory and reports its parent and the parent’s child count', async () => {
    const toys = fixtures.categories.toys;
    const child = await createChild('Soft Toys', toys.id);
    expect(child.status).toBe(201);
    expect(child.body.data).toMatchObject({ parentId: toys.id, parentName: 'Toys', childCount: 0 });

    const list = await admin.get(CATEGORIES);
    const parent = list.body.data.find((c: { id: string }) => c.id === toys.id);
    expect(parent).toMatchObject({ parentId: null, childCount: 1 });
  });

  it('nests several levels deep and reports the depth and path of each category', async () => {
    const stationery = fixtures.categories.stationery;
    const colors = (await createChild('Colors', stationery.id)).body.data;
    const wax = await createChild('Wax Color', colors.id);
    expect(wax.status).toBe(201);
    const crayon = (await createChild('Wax Crayons', wax.body.data.id)).body.data;

    const list = (await admin.get(CATEGORIES)).body.data;
    const found = list.find((c: { id: string }) => c.id === crayon.id);
    expect(found).toMatchObject({ depth: 4, path: ['Stationery', 'Colors', 'Wax Color', 'Wax Crayons'] });
    expect(list.find((c: { id: string }) => c.id === stationery.id)).toMatchObject({ depth: 1, path: ['Stationery'] });
  });

  it('refuses a loop, a self-parent and nesting beyond ten levels', async () => {
    const toys = fixtures.categories.toys;
    const soft = (await createChild('Soft Toys', toys.id)).body.data;

    const self = await admin.patch(`${CATEGORIES}/${toys.id}`).send({ parentId: toys.id });
    expect(self.status).toBe(400);
    expect(self.body.error.code).toBe('INVALID_PARENT');

    const loop = await admin.patch(`${CATEGORIES}/${toys.id}`).send({ parentId: soft.id });
    expect(loop.status).toBe(400);
    expect(loop.body.error.code).toBe('INVALID_PARENT');

    let parentId = soft.id as string;
    for (let level = 3; level <= 10; level += 1) {
      parentId = (await createChild(`Level ${level}`, parentId)).body.data.id;
    }
    const tooDeep = await createChild('Level 11', parentId);
    expect(tooDeep.status).toBe(409);
    expect(tooDeep.body.error.code).toBe('CATEGORY_TOO_DEEP');
  });

  it('moves a category with its subcategories under another parent', async () => {
    const { toys, stationery } = fixtures.categories;
    const soft = (await createChild('Soft Toys', toys.id)).body.data;
    await createChild('Plush', soft.id).then((r) => expect(r.status).toBe(201));

    const moved = await admin.patch(`${CATEGORIES}/${toys.id}`).send({ parentId: stationery.id });
    expect(moved.status).toBe(200);
    const list = (await admin.get(CATEGORIES)).body.data;
    expect(list.find((c: { name: string }) => c.name === 'Plush').path).toEqual(['Stationery', 'Toys', 'Soft Toys', 'Plush']);
  });

  it('deactivating a parent hides every level below it, and a child cannot be activated under it', async () => {
    const toys = fixtures.categories.toys;
    const soft = (await createChild('Soft Toys', toys.id)).body.data;
    const plush = (await createChild('Plush', soft.id)).body.data;

    await admin.patch(`${CATEGORIES}/${toys.id}`).send({ isActive: false }).expect(200);
    const child = (await admin.get(CATEGORIES)).body.data.find((c: { id: string }) => c.id === soft.id);
    expect(child.isActive).toBe(false);
    expect((await admin.get(CATEGORIES)).body.data.find((c: { id: string }) => c.id === plush.id).isActive).toBe(false);

    const blocked = await admin.patch(`${CATEGORIES}/${soft.id}`).send({ isActive: true });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('PARENT_INACTIVE');
  });

  it('lists a parent’s products together with its subcategories’ products in the shop', async () => {
    const toys = fixtures.categories.toys;
    const soft = (await createChild('Soft Toys', toys.id)).body.data;
    const created = await admin.post(PRODUCTS).send(newProduct(soft.id));
    expect(created.status).toBe(201);
    expect(created.body.data.category).toMatchObject({ slug: 'soft-toys', parent: { name: 'Toys' } });

    const parentListing = await request(app).get('/api/v1/products?category=toys&limit=50');
    const names = parentListing.body.data.items.map((p: { name: string }) => p.name);
    expect(names).toContain('Soft Bear');
    expect(names).toContain('Remote Car');

    const deep = (await createChild('Plush', soft.id)).body.data;
    await admin.post(PRODUCTS).send(newProduct(deep.id, { name: 'Plush Rabbit', sku: 'PR-1' })).expect(201);
    const topListing = await request(app).get('/api/v1/products?category=toys&limit=50');
    expect(topListing.body.data.items.map((p: { name: string }) => p.name)).toContain('Plush Rabbit');
    const adminListing = await admin.get(`${PRODUCTS}?categoryId=${toys.id}&limit=50`);
    expect(adminListing.body.data.items.map((p: { name: string }) => p.name)).toContain('Plush Rabbit');

    const childListing = await request(app).get('/api/v1/products?category=soft-toys');
    expect(childListing.body.data.items.map((p: { name: string }) => p.name).sort()).toEqual(['Plush Rabbit', 'Soft Bear']);

    const categories = await request(app).get('/api/v1/categories');
    expect(categories.body.data.find((c: { slug: string }) => c.slug === 'soft-toys').parentId).toBe(toys.id);
  });
});

describe('product brand', () => {
  it('stores a brand, clears it with a blank value, and filters by it', async () => {
    const toys = fixtures.categories.toys.id;
    const created = await admin.post(PRODUCTS).send(newProduct(toys, { brand: '  Funskool ' }));
    expect(created.body.data.brand).toBe('Funskool');
    await admin.post(PRODUCTS).send(newProduct(toys, { name: 'No Brand Toy', sku: 'NB-1' })).expect(201);

    const byBrand = await admin.get(`${PRODUCTS}?brand=funskool`);
    expect(byBrand.body.data.items.map((p: { name: string }) => p.name)).toEqual(['Soft Bear']);

    const shop = await request(app).get('/api/v1/products?brand=FUNSKOOL');
    expect(shop.body.data.items.map((p: { name: string }) => p.name)).toEqual(['Soft Bear']);
    expect((await request(app).get('/api/v1/brands')).body.data).toEqual(['Funskool']);

    const cleared = await admin.patch(`${PRODUCTS}/${created.body.data.id}`).send({ brand: '' });
    expect(cleared.body.data.brand).toBeNull();
  });
});
