import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';

import { currentPricePaise, saleStatus } from '../src/lib/pricing.js';
import {
  type AdminAgent,
  app,
  createTestAdmin,
  type Fixtures,
  placeTestOrder,
  prisma,
  resetDatabase,
  seedFixtures,
  signIn,
} from './helpers.js';

let fixtures: Fixtures;
let admin: AdminAgent;

const PRODUCTS = '/api/v1/admin/products';
const HOUR = 3_600_000;
const at = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();

beforeEach(async () => {
  await resetDatabase();
  fixtures = await seedFixtures();
  await createTestAdmin();
  admin = await signIn();
});

const newProduct = (overrides: Record<string, unknown> = {}) => ({
  name: 'Gel Pen Set',
  description: 'Ten smooth gel pens.',
  categoryId: fixtures.categories.stationery.id,
  sku: 'PEN-10',
  mrpPaise: 19900,
  sellingPricePaise: 15900,
  stockQuantity: 20,
  ...overrides,
});

describe('the sale price rule', () => {
  const product = { sellingPricePaise: 15900, salePricePaise: 12900, saleStartsAt: new Date('2026-12-01T00:00:00Z'), saleEndsAt: new Date('2026-12-02T00:00:00Z') };

  it('is scheduled, active and ended around the window', () => {
    expect(saleStatus(product, new Date('2026-11-30T23:00:00Z'))).toBe('SCHEDULED');
    expect(saleStatus(product, new Date('2026-12-01T12:00:00Z'))).toBe('ACTIVE');
    expect(saleStatus(product, new Date('2026-12-02T00:00:00Z'))).toBe('ENDED');
  });

  it('charges the sale price only while active', () => {
    expect(currentPricePaise(product, new Date('2026-12-01T12:00:00Z'))).toBe(12900);
    expect(currentPricePaise(product, new Date('2026-11-30T12:00:00Z'))).toBe(15900);
    expect(currentPricePaise(product, new Date('2026-12-03T12:00:00Z'))).toBe(15900);
  });

  it('ignores a sale that is not below the regular price', () => {
    expect(saleStatus({ ...product, salePricePaise: 15900 }, new Date('2026-12-01T12:00:00Z'))).toBe('NONE');
  });
});

describe('a timed sale on a product', () => {
  it('is saved by admins, shown to customers while it runs, and charged at checkout', async () => {
    const endsAt = at(8);
    const created = await admin.post(PRODUCTS).send(newProduct({ salePricePaise: 12900, saleStartsAt: at(-1), saleEndsAt: endsAt }));
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ sellingPricePaise: 15900, salePricePaise: 12900, saleStatus: 'ACTIVE' });

    const listed = await request(app).get('/api/v1/products?search=gel');
    const shown = listed.body.data.items.find((item: { sku: string }) => item.sku === 'PEN-10');
    expect(shown).toMatchObject({ mrpPaise: 19900, sellingPricePaise: 12900, regularPricePaise: 15900, salePricePaise: 12900 });
    expect(new Date(shown.saleEndsAt).toISOString()).toBe(endsAt);

    const order = await placeTestOrder(fixtures, [{ productId: created.body.data.id, quantity: 2 }]);
    const item = await prisma.orderItem.findFirstOrThrow({ where: { orderId: order.id } });
    expect(item.unitPricePaise).toBe(12900);
  });

  it('is not shown or charged before it starts or after it ends', async () => {
    const scheduled = await admin.post(PRODUCTS).send(newProduct({ salePricePaise: 12900, saleStartsAt: at(2), saleEndsAt: at(10) }));
    expect(scheduled.body.data.saleStatus).toBe('SCHEDULED');
    const ended = await admin.post(PRODUCTS).send(newProduct({ sku: 'PEN-11', name: 'Gel Pen Set Two', salePricePaise: 12900, saleStartsAt: at(-10), saleEndsAt: at(-2) }));
    expect(ended.body.data.saleStatus).toBe('ENDED');

    for (const id of [scheduled.body.data.id, ended.body.data.id]) {
      const response = await request(app).get(`/api/v1/products/${id}`);
      expect(response.body.data).toMatchObject({ sellingPricePaise: 15900, salePricePaise: null, saleEndsAt: null });
    }
    const order = await placeTestOrder(fixtures, [{ productId: scheduled.body.data.id, quantity: 1 }]);
    expect((await prisma.orderItem.findFirstOrThrow({ where: { orderId: order.id } })).unitPricePaise).toBe(15900);
  });

  it('can be changed and ended with an update', async () => {
    const created = await admin.post(PRODUCTS).send(newProduct());
    expect(created.body.data).toMatchObject({ salePricePaise: null, saleStatus: 'NONE' });
    const id = created.body.data.id as string;

    const started = await admin.patch(`${PRODUCTS}/${id}`).send({ salePricePaise: 9900, saleStartsAt: at(-1), saleEndsAt: at(24) });
    expect(started.status).toBe(200);
    expect(started.body.data.saleStatus).toBe('ACTIVE');

    const ended = await admin.patch(`${PRODUCTS}/${id}`).send({ salePricePaise: null, saleStartsAt: null, saleEndsAt: null });
    expect(ended.status).toBe(200);
    expect(ended.body.data).toMatchObject({ salePricePaise: null, saleStartsAt: null, saleEndsAt: null, saleStatus: 'NONE' });
  });

  it('refuses a sale that is incomplete, backwards, too long or not below the regular price', async () => {
    const bad: Record<string, unknown>[] = [
      { salePricePaise: 9900 },
      { salePricePaise: 9900, saleStartsAt: at(1), saleEndsAt: null },
      { salePricePaise: 9900, saleStartsAt: at(5), saleEndsAt: at(1) },
      { salePricePaise: 9900, saleStartsAt: at(0), saleEndsAt: at(24 * 400) },
      { salePricePaise: 15900, saleStartsAt: at(0), saleEndsAt: at(5) },
      { salePricePaise: 18000, saleStartsAt: at(0), saleEndsAt: at(5) },
    ];
    for (const [index, sale] of bad.entries()) {
      const response = await admin.post(PRODUCTS).send(newProduct({ sku: `BAD-${index}`, ...sale }));
      expect(response.status, JSON.stringify(sale)).toBe(400);
    }
    expect(await prisma.product.count()).toBe(Object.keys(fixtures.products).length);
  });

  it('stops the regular price being raised to or below an existing sale price', async () => {
    const created = await admin.post(PRODUCTS).send(newProduct({ salePricePaise: 12900, saleStartsAt: at(-1), saleEndsAt: at(5) }));
    const lowered = await admin.patch(`${PRODUCTS}/${created.body.data.id}`).send({ sellingPricePaise: 12000 });
    expect(lowered.status).toBe(409);
    expect(lowered.body.error.code).toBe('INVALID_SALE_PRICE');
  });
});
