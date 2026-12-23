import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createAccountSession } from '../src/modules/accounts/account-session.js';
import { runDispatchCycle } from '../src/modules/notifications/dispatcher.js';
import { EVENT_KEYS } from '../src/modules/notifications/events.js';
import { validateTemplateText } from '../src/modules/notifications/render.js';
import { cancelStaleOrders } from '../src/modules/orders/auto-cancel.js';
import { type MailMessage, setMailTransport } from '../src/modules/settings/mailer.js';
import { updateSettings } from '../src/modules/settings/settings.service.js';
import { MAX_EMAILS_PER_DAY, runStockAlerts, SETTLE_MINUTES } from '../src/modules/stock-alerts/stock-alert-worker.js';
import { MAX_STOCK_ALERTS, STOCK_ALERT_DAYS } from '../src/modules/stock-alerts/stock-alerts.service.js';
import { productLink, stockEmail } from '../src/modules/stock-alerts/stock-email.js';
import { app, createTestAdmin, createTestBuyer, orderPayload, prisma, resetDatabase, seedFixtures, signIn, type Fixtures } from './helpers.js';

const path = '/api/v1/account/stock-alerts';
const TITLE = '{product_name} is back in stock';
const BODY = "You asked us to tell you when {product_name} was back, and it is. We can't reserve it for you.";

let fixtures: Fixtures;
let buyer: Awaited<ReturnType<typeof createTestBuyer>>;
let mails: MailMessage[];

const as = (token: string) => ({
  list: () => request(app).get(path).auth(token, { type: 'bearer' }),
  ask: (id: string) => request(app).put(`${path}/${id}`).auth(token, { type: 'bearer' }),
  stop: (id: string) => request(app).delete(`${path}/${id}`).auth(token, { type: 'bearer' }),
});

const at = (minutes: number, from = Date.now()) => new Date(from + minutes * 60_000);
/** Two runs, the second after the product was orderable for the whole settling time. */
async function settle(start = Date.now()) {
  await runStockAlerts(new Date(start));
  return runStockAlerts(at(SETTLE_MINUTES, start));
}
const stock = (id: string, stockQuantity: number) => prisma.product.update({ where: { id }, data: { stockQuantity } });
const inbox = async (accountId: string) => {
  await runDispatchCycle();
  return prisma.notification.findMany({ where: { accountId }, orderBy: { createdAt: 'asc' } });
};

async function setUpEmail() {
  const admin = await createTestAdmin({ email: 'owner@example.test', role: 'SUPER_ADMIN' });
  await updateSettings(
    { 'smtp.host': 'smtp.example.test', 'smtp.user': 'shop@example.test', 'smtp.password': 'test-only', 'shop.websiteUrl': 'https://shop.example.test/' },
    admin.id
  );
}

beforeEach(async () => {
  await resetDatabase();
  fixtures = await seedFixtures();
  buyer = await createTestBuyer();
  mails = [];
  setMailTransport(async (_config, message) => void mails.push(message));
  await prisma.notificationTemplate.create({
    data: { key: 'product_back_in_stock', name: 'Back in stock', eventKey: EVENT_KEYS.PRODUCT_BACK_IN_STOCK, title: TITLE, body: BODY, isEnabled: true },
  });
});
afterEach(() => setMailTransport(null));

describe('asking to be told', () => {
  it('needs a signed-in customer for every call', async () => {
    const id = fixtures.products.soldOut.id;
    for (const call of [request(app).get(path), request(app).put(`${path}/${id}`), request(app).delete(`${path}/${id}`)]) expect((await call).status).toBe(401);
    expect(await prisma.stockAlert.count()).toBe(0);
  });

  it('asks, lists and stops; repeating either is harmless, and each account is on its own', async () => {
    const id = fixtures.products.soldOut.id;
    const me = as(buyer.token);
    const other = await createTestBuyer();
    const asked = await me.ask(id);
    expect(asked.status).toBe(200);
    expect(asked.headers['cache-control']).toBe('no-store');
    expect(asked.body.data).toEqual({ enabled: true, byEmail: false, days: STOCK_ALERT_DAYS, limit: MAX_STOCK_ALERTS, productIds: [id] });
    const first = await prisma.stockAlert.findFirstOrThrow();
    await me.ask(id);
    expect(await prisma.stockAlert.findMany()).toEqual([first]);
    expect((await as(other.token).list()).body.data.productIds).toEqual([]);
    await as(other.token).stop(id);
    expect((await me.list()).body.data.productIds).toEqual([id]);
    expect((await me.stop(id)).body.data.productIds).toEqual([]);
    expect((await me.stop(id)).status).toBe(200);
  });

  it('refuses products in stock, hidden or unknown', async () => {
    const { notebook, inactive, inHiddenCategory } = fixtures.products;
    const me = as(buyer.token);
    expect((await me.ask(notebook.id)).body.error.code).toBe('PRODUCT_IN_STOCK');
    for (const id of [inactive.id, inHiddenCategory.id, 'nope']) expect((await me.ask(id)).body.error.code).toBe('PRODUCT_NOT_FOUND');
    // Below the minimum order counts as sold out.
    await prisma.product.update({ where: { id: notebook.id }, data: { minOrderQuantity: 11 } });
    expect((await me.ask(notebook.id)).status).toBe(200);
  });

  it('holds at most the limit, also for two requests at once', async () => {
    const { soldOut, lastOne } = fixtures.products;
    await stock(lastOne.id, 0);
    await prisma.product.createMany({
      data: Array.from({ length: MAX_STOCK_ALERTS - 1 }, (_, i) => ({ id: `p${i}`, sku: `L-${i}`, name: `L ${i}`, slug: `l-${i}`, description: '', categoryId: fixtures.categories.toys.id, mrpPaise: 100, sellingPricePaise: 100 })),
    });
    await prisma.stockAlert.createMany({ data: Array.from({ length: MAX_STOCK_ALERTS - 1 }, (_, i) => ({ accountId: buyer.id, productId: `p${i}` })) });
    const answers = await Promise.all([as(buyer.token).ask(soldOut.id), as(buyer.token).ask(lastOne.id)]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(answers.find((r) => r.status === 409)?.body.error.code).toBe('STOCK_ALERTS_FULL');
  });

  it('is off, for the shop page too, while the event or its text is switched off', async () => {
    const id = fixtures.products.soldOut.id;
    const shop = async () => (await request(app).get('/api/v1/shop')).body.data.stockAlerts;
    expect(await shop()).toBe(true);
    await as(buyer.token).ask(id);
    await prisma.notificationEventSetting.create({ data: { eventKey: EVENT_KEYS.PRODUCT_BACK_IN_STOCK, isEnabled: false } });
    expect(await shop()).toBe(false);
    expect((await as(buyer.token).list()).body.data).toMatchObject({ enabled: false, productIds: [id] });
    const other = await createTestBuyer();
    expect((await as(other.token).ask(id)).body.error.code).toBe('STOCK_ALERTS_OFF');
    await stock(id, 5);
    expect(await settle()).toEqual({ notified: 0, emailed: 0 });
    // Switched on again: the request was only waiting.
    await prisma.notificationEventSetting.deleteMany();
    await prisma.notificationTemplate.updateMany({ data: { isEnabled: false } });
    expect(await shop()).toBe(false);
    await prisma.notificationTemplate.updateMany({ data: { isEnabled: true } });
    expect((await settle()).notified).toBe(1);
  });

  it('goes with the account', async () => {
    await as(buyer.token).ask(fixtures.products.soldOut.id);
    expect((await request(app).delete('/api/v1/account/me').auth(buyer.token, { type: 'bearer' })).status).toBe(200);
    expect(await prisma.stockAlert.count()).toBe(0);
  });
});

describe('telling the customer', () => {
  it('waits five minutes, then sends one inbox message and one email', async () => {
    await setUpEmail();
    const { soldOut } = fixtures.products;
    expect((await as(buyer.token).ask(soldOut.id)).body.data.byEmail).toBe(true);
    const start = Date.now();
    expect(await runStockAlerts(new Date(start))).toEqual({ notified: 0, emailed: 0 });
    await stock(soldOut.id, 3);
    expect((await runStockAlerts(at(1, start))).notified).toBe(0);
    expect((await runStockAlerts(at(5, start))).notified).toBe(0);
    expect(await runStockAlerts(at(6, start))).toEqual({ notified: 1, emailed: 1 });
    expect(await runStockAlerts(at(7, start))).toEqual({ notified: 0, emailed: 0 });

    const messages = await inbox(buyer.id);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ title: 'Teddy Bear is back in stock', targetScreen: 'PRODUCT', targetParams: { productId: soldOut.id } });
    expect(messages[0]!.body).toContain("We can't reserve it for you.");
    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toBe('Teddy Bear is back in stock');
    expect(mails[0]!.text).toContain(`https://shop.example.test/products/${soldOut.slug}`);
    expect((await as(buyer.token).list()).body.data.productIds).toEqual([]);
  });

  it('sends nothing when a mistyped stock number is corrected in time', async () => {
    const { soldOut } = fixtures.products;
    await as(buyer.token).ask(soldOut.id);
    const start = Date.now();
    await stock(soldOut.id, 50);
    await runStockAlerts(new Date(start));
    await stock(soldOut.id, 0);
    await runStockAlerts(at(3, start));
    await stock(soldOut.id, 2);
    // The five minutes start again.
    expect((await runStockAlerts(at(6, start))).notified).toBe(0);
    expect((await runStockAlerts(at(10, start))).notified).toBe(0);
    expect((await runStockAlerts(at(11, start))).notified).toBe(1);
  });

  it('tells everyone once, also when two servers run at the same moment', async () => {
    await setUpEmail();
    const { soldOut } = fixtures.products;
    const others = await Promise.all(Array.from({ length: 5 }, () => createTestBuyer()));
    for (const someone of [buyer, ...others]) await as(someone.token).ask(soldOut.id);
    await stock(soldOut.id, 1);
    const start = Date.now();
    await runStockAlerts(new Date(start));
    const runs = await Promise.all([runStockAlerts(at(5, start)), runStockAlerts(at(5, start))]);
    expect(runs[0]!.notified + runs[1]!.notified).toBe(6);
    await runDispatchCycle();
    expect(await prisma.notification.count()).toBe(6);
    expect(new Set(mails.map((mail) => mail.to)).size).toBe(6);
    expect(mails).toHaveLength(6);
  });

  it('tells again only when asked again', async () => {
    await setUpEmail();
    const { soldOut } = fixtures.products;
    const start = Date.now();
    await as(buyer.token).ask(soldOut.id);
    await stock(soldOut.id, 1);
    await settle(start);
    await stock(soldOut.id, 0);
    await runStockAlerts(at(10, start));
    await stock(soldOut.id, 1);
    expect((await settle(start + 20 * 60_000)).notified).toBe(0);
    await stock(soldOut.id, 0);
    expect((await as(buyer.token).ask(soldOut.id)).body.data.productIds).toEqual([soldOut.id]);
    await stock(soldOut.id, 1);
    expect((await settle(start + 40 * 60_000)).notified).toBe(1);
    expect(await inbox(buyer.id)).toHaveLength(2);
    expect(mails).toHaveLength(2);
  });

  it('leaves out a request that was cancelled, and a switched-off account', async () => {
    const { soldOut } = fixtures.products;
    const blocked = await createTestBuyer();
    await as(buyer.token).ask(soldOut.id);
    await as(blocked.token).ask(soldOut.id);
    await prisma.account.update({ where: { id: blocked.id }, data: { isActive: false } });
    await stock(soldOut.id, 1);
    await runStockAlerts();
    await as(buyer.token).stop(soldOut.id);
    expect((await runStockAlerts(at(6))).notified).toBe(0);
    expect(await prisma.notificationEvent.count()).toBe(0);
  });

  it('ends old requests and forgets answered ones', async () => {
    const { soldOut, lastOne } = fixtures.products;
    const day = 24 * 60;
    await prisma.stockAlert.createMany({
      data: [
        { accountId: buyer.id, productId: soldOut.id, createdAt: at(-(STOCK_ALERT_DAYS * day + 1)) },
        { accountId: buyer.id, productId: lastOne.id, createdAt: at(-40 * day), notifiedAt: at(-(30 * day + 1)) },
      ],
    });
    const keep = await createTestBuyer();
    await prisma.stockAlert.create({ data: { accountId: keep.id, productId: soldOut.id, createdAt: at(-(STOCK_ALERT_DAYS * day - 5)) } });
    await runStockAlerts();
    expect((await prisma.stockAlert.findMany()).map((row) => row.accountId)).toEqual([keep.id]);
  });
});

describe('every way a product can come back', () => {
  /** Waits for a product, makes it orderable, and checks the customer is told. */
  async function comesBack(productId: string, change: () => Promise<unknown>) {
    expect((await as(buyer.token).ask(productId)).status).toBe(200);
    expect((await settle()).notified).toBe(0);
    await change();
    expect((await settle(Date.now() + 60 * 60_000)).notified).toBe(1);
  }
  async function orderLast() {
    const someone = await createTestBuyer();
    const { lastOne } = fixtures.products;
    const response = await request(app).post('/api/v1/orders').auth(someone.token, { type: 'bearer' })
      .send(orderPayload({ deliveryAreaId: fixtures.areas.standard.id, items: [{ productId: lastOne.id, quantity: 1 }] }));
    expect(response.status).toBe(201);
    return prisma.order.findUniqueOrThrow({ where: { orderNumber: response.body.data.orderNumber } });
  }

  it('stock added in the admin panel, which shows how many wait', async () => {
    await createTestAdmin();
    const agent = await signIn();
    const { soldOut, notebook } = fixtures.products;
    await comesBack(soldOut.id, async () => {
      const listed = await agent.get('/api/v1/admin/products?sort=waiting_desc');
      expect(listed.body.data.items[0]).toMatchObject({ id: soldOut.id, waitingCount: 1 });
      expect(listed.body.data.items.find((p: { id: string }) => p.id === notebook.id).waitingCount).toBe(0);
      const adjusted = await agent.post(`/api/v1/admin/products/${soldOut.id}/inventory-adjustment`).send({ quantityDelta: 5, note: 'New shipment' });
      expect(adjusted.status).toBeLessThan(300);
    });
    expect((await agent.get('/api/v1/admin/products?sort=waiting_desc')).body.data.items.every((p: { waitingCount: number }) => p.waitingCount === 0)).toBe(true);
  });

  it('an order cancelled by the shop', async () => {
    await createTestAdmin();
    const agent = await signIn();
    const order = await orderLast();
    await comesBack(fixtures.products.lastOne.id, async () => {
      expect((await agent.patch(`/api/v1/admin/orders/${order.id}/status`).send({ status: 'CANCELLED', note: 'No answer' })).status).toBe(200);
    });
  });

  it('an order cancelled by its customer', async () => {
    const order = await orderLast();
    await comesBack(fixtures.products.lastOne.id, async () => {
      const { token } = await createAccountSession(order.accountId!, new Date());
      expect((await request(app).post(`/api/v1/account/orders/${order.orderNumber}/cancel`).auth(token, { type: 'bearer' }).send({})).status).toBe(200);
    });
  });

  it('an order cancelled automatically', async () => {
    const order = await orderLast();
    await comesBack(fixtures.products.lastOne.id, async () => {
      await prisma.order.update({ where: { id: order.id }, data: { createdAt: at(-30 * 24 * 60) } });
      expect(await cancelStaleOrders()).toBe(1);
    });
  });

  it('a lower minimum order, or orders taken before a restock', async () => {
    const { notebook, soldOut } = fixtures.products;
    await prisma.product.update({ where: { id: notebook.id }, data: { minOrderQuantity: 20 } });
    await comesBack(notebook.id, () => prisma.product.update({ where: { id: notebook.id }, data: { minOrderQuantity: 5 } }));
    await comesBack(soldOut.id, () => prisma.product.update({ where: { id: soldOut.id }, data: { allowBackorder: true } }));
  });

  it('a hidden product or category switched on again', async () => {
    const { soldOut } = fixtures.products;
    await comesBack(soldOut.id, async () => {
      await prisma.product.update({ where: { id: soldOut.id }, data: { stockQuantity: 4, isActive: false } });
      await prisma.category.update({ where: { id: soldOut.categoryId }, data: { isActive: false } });
      expect((await settle(Date.now() + 10 * 60_000)).notified).toBe(0);
      await prisma.product.update({ where: { id: soldOut.id }, data: { isActive: true } });
      expect((await settle(Date.now() + 20 * 60_000)).notified).toBe(0);
      await prisma.category.update({ where: { id: soldOut.categoryId }, data: { isActive: true } });
    });
  });

  it('a combo, once all of its contents are there', async () => {
    const { notebook, soldOut } = fixtures.products;
    const combo = await prisma.product.create({
      data: {
        sku: 'C-1', name: 'Gift Combo', slug: 'gift-combo', description: '', categoryId: notebook.categoryId, kind: 'COMBO', mrpPaise: 90000, sellingPricePaise: 80000,
        comboComponents: { create: [{ productId: notebook.id, quantity: 1 }, { productId: soldOut.id, quantity: 2 }] },
      },
    });
    await comesBack(combo.id, async () => {
      await stock(soldOut.id, 1);
      expect((await settle(Date.now() + 10 * 60_000)).notified).toBe(0);
      await stock(soldOut.id, 2);
    });
  });
});

describe('the email', () => {
  const waiting = async () => {
    await as(buyer.token).ask(fixtures.products.soldOut.id);
    await stock(fixtures.products.soldOut.id, 2);
  };
  const status = async () => (await prisma.stockAlert.findFirstOrThrow({ where: { accountId: buyer.id } })).emailStatus;

  it('is left out without an email server; the inbox message still comes', async () => {
    await waiting();
    expect(await settle()).toEqual({ notified: 1, emailed: 0 });
    expect(await status()).toBe('SKIPPED');
    expect(await inbox(buyer.id)).toHaveLength(1);
  });

  it('is tried three times, and one failure does not hold up the inbox message', async () => {
    await setUpEmail();
    let tries = 0;
    setMailTransport(async () => { tries += 1; throw Object.assign(new Error('down'), { code: 'ETIMEDOUT' }); });
    await waiting();
    const start = Date.now();
    await settle(start);
    expect(await inbox(buyer.id)).toHaveLength(1);
    expect([tries, await status()]).toEqual([1, 'PENDING']);
    await runStockAlerts(at(6, start));
    expect(tries).toBe(1);
    await runStockAlerts(at(7, start));
    await runStockAlerts(at(17, start));
    expect([tries, await status()]).toEqual([3, 'FAILED']);
    await runStockAlerts(at(60, start));
    expect(tries).toBe(3);
    expect(await inbox(buyer.id)).toHaveLength(1);
  });

  it('is not sent late if the product sold out again', async () => {
    await setUpEmail();
    setMailTransport(async () => { throw Object.assign(new Error('down'), { code: 'ETIMEDOUT' }); });
    await waiting();
    const start = Date.now();
    await settle(start);
    setMailTransport(async (_config, message) => void mails.push(message));
    await stock(fixtures.products.soldOut.id, 0);
    await runStockAlerts(at(8, start));
    expect([mails.length, await status()]).toEqual([0, 'SKIPPED']);
  });

  it('stops at the daily limit, which leaves room for sign-in codes', async () => {
    await setUpEmail();
    const { soldOut, lastOne } = fixtures.products;
    const people = Array.from({ length: MAX_EMAILS_PER_DAY - 1 }, (_, i) => ({ id: `a${i}`, email: `a${i}@example.test` }));
    await prisma.account.createMany({ data: people });
    await prisma.stockAlert.createMany({ data: people.map(({ id }) => ({ accountId: id, productId: lastOne.id, notifiedAt: new Date(), emailStatus: 'SENT' as const, emailTriedAt: at(-60) })) });
    const second = await createTestBuyer();
    await as(buyer.token).ask(soldOut.id);
    await as(second.token).ask(soldOut.id);
    await stock(soldOut.id, 2);
    expect(await settle()).toEqual({ notified: 2, emailed: 1 });
    expect(mails).toHaveLength(1);
    expect(await inbox(second.id)).toHaveLength(1);
    // A day later there is room again.
    await stock(soldOut.id, 0);
    await as(second.token).ask(soldOut.id);
    await stock(soldOut.id, 2);
    expect(await settle(Date.now() + 25 * 3_600_000)).toEqual({ notified: 1, emailed: 1 });
  });

  it('uses the shop’s own text safely and links only to a real website address', () => {
    expect(validateTemplateText(TITLE + BODY, EVENT_KEYS.PRODUCT_BACK_IN_STOCK)).toEqual([]);
    const mail = stockEmail({ title: '<b>Pen</b> & "Co"', body: 'One\nTwo', link: productLink('https://shop.example.test/x/', 'red pen') });
    expect(mail.subject).toBe('<b>Pen</b> & "Co"');
    expect(mail.html).toContain('&lt;b&gt;Pen&lt;/b&gt; &amp; &quot;Co&quot;');
    expect(mail.html).toContain('One<br>Two');
    expect(mail.html).toContain('href="https://shop.example.test/products/red%20pen"');
    for (const bad of ['', 'http://shop.example.test', 'javascript:alert(1)']) expect(productLink(bad, 'x')).toBeNull();
    expect(stockEmail({ title: 'T', body: 'B', link: null }).html).not.toContain('href');
  });
});
