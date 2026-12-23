import { z } from 'zod';

import { Prisma } from '../../generated/prisma/client.js';
import { conflict, notFound } from '../../lib/errors.js';
import { prisma, type TransactionClient } from '../../lib/prisma.js';
import { orderableSql } from '../catalog/orderable.js';
import { EVENT_KEYS } from '../notifications/events.js';
import { readSettings, smtpConfig } from '../settings/settings.service.js';

/** Products one customer can wait for at a time. */
export const MAX_STOCK_ALERTS = 50;
/** A request nobody could be told about ends after this many days. */
export const STOCK_ALERT_DAYS = 90;

export const stockAlertParams = z.strictObject({ productId: z.string().trim().min(1).max(100) });

const visible = { isActive: true, category: { isActive: true } } satisfies Prisma.ProductWhereInput;

type Db = TransactionClient | typeof prisma;

/** Ids of products customers can see and order right now. */
export const orderableProductIds = Prisma.sql`
  SELECT p."id" FROM "Product" p JOIN "Category" pc ON pc."id" = p."categoryId"
  WHERE p."isActive" AND pc."isActive" AND ${orderableSql}`;

/** The message to send, or null while the shop has the event or its text switched off: then nobody can ask, and nobody is told. */
export async function stockAlertTemplate(db: Db = prisma) {
  const setting = await db.notificationEventSetting.findUnique({ where: { eventKey: EVENT_KEYS.PRODUCT_BACK_IN_STOCK } });
  if (setting && !setting.isEnabled) return null;
  return db.notificationTemplate.findFirst({
    where: { eventKey: EVENT_KEYS.PRODUCT_BACK_IN_STOCK, isEnabled: true },
    select: { title: true, body: true },
  });
}

async function list(db: Db, accountId: string) {
  const rows = await db.stockAlert.findMany({
    where: { accountId, notifiedAt: null, product: visible },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { productId: true },
  });
  return {
    enabled: (await stockAlertTemplate(db)) !== null,
    // Whether an email comes too, so no screen promises one that cannot be sent.
    byEmail: smtpConfig(await readSettings()) !== null,
    days: STOCK_ALERT_DAYS,
    limit: MAX_STOCK_ALERTS,
    productIds: rows.map((row) => row.productId),
  };
}

export const getStockAlerts = (accountId: string) => list(prisma, accountId);

/** Asking twice is not an error. After a message was sent, asking again starts a new wait. */
export async function askForStockAlert(accountId: string, productId: string) {
  return prisma.$transaction(async (tx) => {
    // One account's requests run one at a time, so two devices cannot pass the limit together.
    await tx.$queryRaw`SELECT "id" FROM "Account" WHERE "id" = ${accountId} FOR UPDATE`;
    if (!(await stockAlertTemplate(tx))) throw conflict('STOCK_ALERTS_OFF', 'Back-in-stock messages are switched off right now.');
    if (!(await tx.product.findFirst({ where: { id: productId, ...visible }, select: { id: true } }))) {
      throw notFound('PRODUCT_NOT_FOUND', 'This product is not available.');
    }
    const key = { accountId_productId: { accountId, productId } };
    const existing = await tx.stockAlert.findUnique({ where: key, select: { notifiedAt: true } });
    if (!existing || existing.notifiedAt) {
      const orderable = await tx.$queryRaw<unknown[]>`SELECT 1 FROM "Product" x WHERE x."id" = ${productId} AND x."id" IN (${orderableProductIds})`;
      if (orderable.length > 0) throw conflict('PRODUCT_IN_STOCK', 'Good news: this product is in stock now, so you can order it.');
      if ((await tx.stockAlert.count({ where: { accountId, notifiedAt: null } })) >= MAX_STOCK_ALERTS) {
        throw conflict('STOCK_ALERTS_FULL', `You can wait for ${MAX_STOCK_ALERTS} products at a time. Remove one to add another.`);
      }
      // emailTriedAt stays: it counts towards the day's email limit.
      const fresh = { createdAt: new Date(), readySince: null, notifiedAt: null, emailStatus: null, emailAttempts: 0, emailNextAt: null };
      await tx.stockAlert.upsert({ where: key, create: { accountId, productId }, update: fresh });
    }
    return list(tx, accountId);
  });
}

export async function removeStockAlert(accountId: string, productId: string) {
  await prisma.stockAlert.deleteMany({ where: { accountId, productId, notifiedAt: null } });
  return getStockAlerts(accountId);
}
