import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';

import { MAX_WISHLIST_ITEMS } from '../src/modules/wishlist/wishlist.service.js';
import { advance, app, createTestAdmin, createTestBuyer, orderPayload, prisma, resetDatabase, seedFixtures, signIn, type AdminAgent, type Fixtures } from './helpers.js';

const path = '/api/v1/account/wishlist';
let fixtures: Fixtures;
let buyer: Awaited<ReturnType<typeof createTestBuyer>>;
const as = (token: string) => ({
  list: () => request(app).get(path).auth(token, { type: 'bearer' }),
  save: (id: string) => request(app).put(`${path}/${id}`).auth(token, { type: 'bearer' }),
  remove: (id: string) => request(app).delete(`${path}/${id}`).auth(token, { type: 'bearer' }),
  merge: (productIds: unknown) => request(app).post(`${path}/merge`).auth(token, { type: 'bearer' }).send({ productIds }),
});

beforeEach(async () => {
  await resetDatabase();
  fixtures = await seedFixtures();
  buyer = await createTestBuyer();
});

describe('wishlist saved to the account', () => {
  it('needs a signed-in customer for every call', async () => {
    const id = fixtures.products.notebook.id;
    for (const call of [request(app).get(path), request(app).put(`${path}/${id}`), request(app).delete(`${path}/${id}`), request(app).post(`${path}/merge`).send({ productIds: [id] })]) {
      expect((await call).status).toBe(401);
    }
    expect(await prisma.wishlistItem.count()).toBe(0);
  });

  it('saves, lists newest first and removes; repeating either is harmless', async () => {
    const { notebook, pencil } = fixtures.products;
    const me = as(buyer.token);
    await me.save(notebook.id);
    const saved = await me.save(pencil.id);
    expect(saved.status).toBe(200);
    expect(saved.headers['cache-control']).toBe('no-store');
    expect(saved.body.data).toEqual({ productIds: [pencil.id, notebook.id], limit: MAX_WISHLIST_ITEMS });
    expect((await me.save(notebook.id)).body.data.productIds).toEqual([pencil.id, notebook.id]);
    expect((await me.remove(pencil.id)).body.data.productIds).toEqual([notebook.id]);
    expect((await me.remove(pencil.id)).status).toBe(200);
  });

  it('keeps each account to itself and goes with the account', async () => {
    const other = await createTestBuyer();
    await as(buyer.token).save(fixtures.products.notebook.id);
    expect((await as(other.token).list()).body.data.productIds).toEqual([]);
    await as(other.token).remove(fixtures.products.notebook.id);
    expect((await as(buyer.token).list()).body.data.productIds).toEqual([fixtures.products.notebook.id]);
    expect((await request(app).delete('/api/v1/account/me').auth(buyer.token, { type: 'bearer' })).status).toBe(200);
    expect(await prisma.wishlistItem.count()).toBe(0);
  });

  it('refuses unknown and switched-off products, and hides a saved one while it is off', async () => {
    const { notebook } = fixtures.products;
    const me = as(buyer.token);
    expect((await me.save('nope')).body.error.code).toBe('PRODUCT_NOT_FOUND');
    await me.save(notebook.id);
    await prisma.product.update({ where: { id: notebook.id }, data: { isActive: false } });
    expect((await me.list()).body.data.productIds).toEqual([]);
    await prisma.product.update({ where: { id: notebook.id }, data: { isActive: true } });
    expect((await me.list()).body.data.productIds).toEqual([notebook.id]);
  });

  it('merges what the device saved: own order kept, repeats and unknown ids skipped, nothing lost', async () => {
    const { notebook, pencil } = fixtures.products;
    const me = as(buyer.token);
    await me.save(notebook.id);
    const merged = await me.merge([pencil.id, 'gone', notebook.id, pencil.id]);
    expect(merged.status).toBe(200);
    expect(merged.body.data.productIds).toEqual([pencil.id, notebook.id]);
    expect((await me.merge([])).body.data.productIds).toEqual([pencil.id, notebook.id]);
    expect((await me.merge('x')).status).toBe(400);
    expect((await me.merge(Array.from({ length: MAX_WISHLIST_ITEMS + 1 }, (_, i) => `p${i}`))).status).toBe(400);
  });

  it('stops at the limit, also when two devices save at the same moment', async () => {
    const { notebook } = fixtures.products;
    const extra = Array.from({ length: MAX_WISHLIST_ITEMS + 1 }, (_, i) => ({
      sku: `W-${i}`, description: '', name: `Extra ${i}`, slug: `extra-${i}`, categoryId: notebook.categoryId, mrpPaise: 1000, sellingPricePaise: 900, stockQuantity: 5,
    }));
    await prisma.product.createMany({ data: extra });
    const ids = (await prisma.product.findMany({ where: { sku: { startsWith: 'W-' } }, select: { id: true } })).map((p) => p.id);
    const me = as(buyer.token);
    await me.merge(ids.slice(0, MAX_WISHLIST_ITEMS - 1));
    const answers = await Promise.all([me.save(ids[MAX_WISHLIST_ITEMS - 1]!), me.save(ids[MAX_WISHLIST_ITEMS]!)]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(answers.find((r) => r.status === 409)!.body.error.code).toBe('WISHLIST_FULL');
    expect(await prisma.wishlistItem.count()).toBe(MAX_WISHLIST_ITEMS);
    // Already full: signing in on another device adds nothing and still works.
    expect((await me.merge([notebook.id])).body.data.productIds).toHaveLength(MAX_WISHLIST_ITEMS);
  });
});

describe('star rating on products', () => {
  let admin: AdminAgent;
  const setting = (key: string, value: string) => prisma.setting.upsert({ where: { key: `reviews.${key}` }, create: { key: `reviews.${key}`, value }, update: { value } });
  const listed = async (id: string) => (await request(app).get('/api/v1/products').query({ ids: id })).body.data.items[0].rating;
  const single = async (id: string) => (await request(app).get(`/api/v1/products/${id}`)).body.data.rating;
  const summary = async (id: string) => (await request(app).get(`/api/v1/products/${id}/reviews`)).body.data.summary;

  async function review(rating: number, approve = true) {
    const customer = await createTestBuyer();
    const productId = fixtures.products.notebook.id;
    const order = await request(app).post('/api/v1/orders').auth(customer.token, { type: 'bearer' }).send(orderPayload({ deliveryAreaId: fixtures.areas.standard.id, items: [{ productId, quantity: 1 }] }));
    expect(order.status).toBe(201);
    const { id } = await prisma.order.findUniqueOrThrow({ where: { orderNumber: order.body.data.orderNumber } });
    await advance(admin, id, ['CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    const sent = await request(app).post(`/api/v1/account/reviews/product/${productId}`).auth(customer.token, { type: 'bearer' }).send({ rating, title: 'Fine', content: 'Works.' });
    expect(sent.status).toBe(201);
    if (approve) expect((await admin.post(`/api/v1/admin/reviews/${sent.body.data.id}/moderate`).send({ action: 'approve' })).status).toBe(200);
    return sent.body.data.id as string;
  }

  beforeEach(async () => {
    await createTestAdmin({ role: 'SUPER_ADMIN' });
    admin = await signIn();
  });

  it('is null without a visible review, and matches the product page once there are some', async () => {
    const id = fixtures.products.notebook.id;
    expect(await listed(id)).toBeNull();
    await review(1, false); // waiting for approval: not public
    expect(await listed(id)).toBeNull();
    await review(5);
    await review(4);
    expect(await listed(id)).toEqual({ average: 4.5, count: 2 });
    expect(await single(id)).toEqual({ average: 4.5, count: 2 });
    expect(await summary(id)).toMatchObject({ average: 4.5, count: 2 });
    expect(await listed(fixtures.products.pencil.id)).toBeNull();
  });

  it('follows moderation, a deleted review and the review switch', async () => {
    const id = fixtures.products.notebook.id;
    const hidden = await review(2);
    const kept = await review(5);
    expect(await listed(id)).toEqual({ average: 3.5, count: 2 });
    await admin.post(`/api/v1/admin/reviews/${hidden}/moderate`).send({ action: 'hide' });
    expect(await listed(id)).toEqual({ average: 5, count: 1 });
    await setting('enabled', 'false');
    expect(await listed(id)).toBeNull();
    await setting('enabled', 'true');
    await prisma.review.update({ where: { id: kept }, data: { deletedAt: new Date() } });
    expect(await listed(id)).toBeNull();
  });

  it('leaves out unverified customer reviews exactly as the product page does', async () => {
    const id = fixtures.products.notebook.id;
    await prisma.review.create({ data: { productId: id, accountId: buyer.id, rating: 1, title: 'x', content: 'x', reviewerName: 'x', status: 'PUBLISHED' } });
    expect(await listed(id)).toBeNull();
    await setting('verifiedOnly', 'false');
    expect(await listed(id)).toEqual({ average: 1, count: 1 });
    expect(await summary(id)).toMatchObject({ average: 1, count: 1 });
  });
});
