import { AppError } from '../../lib/errors.js';
import { currentPricePaise } from '../../lib/pricing.js';
import { prisma } from '../../lib/prisma.js';
import { describeError } from '../../lib/safe-log.js';
import type { NotificationContext } from '../notifications/context.js';
import { EVENT_KEYS } from '../notifications/events.js';
import { enqueueNotificationEvent } from '../notifications/outbox.js';
import { renderNotification } from '../notifications/render.js';
import { sendMail } from '../settings/mailer.js';
import { readSettings, shopInfo } from '../settings/settings.service.js';
import { orderableProductIds, STOCK_ALERT_DAYS, stockAlertTemplate } from './stock-alerts.service.js';
import { productLink, stockEmail } from './stock-email.js';

/**
 * Tells customers that a sold-out product they asked about can be ordered again.
 *
 * Stock comes back in many ways (a delivery to the shop, a cancelled order, a return, a product switched on again),
 * so instead of a hook in each of them this job looks at the result: once a minute it checks which waiting products
 * can be ordered. A product must stay orderable for SETTLE_MINUTES first, so a mistyped stock number can be corrected.
 *
 * Safe on several servers at once: rows are taken with FOR UPDATE SKIP LOCKED, and marking a request as answered
 * commits together with its queued notification, whose key names that one request.
 */

const TICK_MS = 60_000;
export const SETTLE_MINUTES = 5;
const BATCH_SIZE = 50;
const MAX_BATCHES = 20;

/** Sign-in codes leave from the same mailbox, and mail providers limit a day's sending: those come first. */
export const MAX_EMAILS_PER_DAY = 100;
const EMAILS_PER_RUN = 20;
/** Minutes before each new try; after the last one the inbox message is all the customer gets. */
const EMAIL_RETRY_MINUTES = [2, 10];
/** Any constant works, as long as nothing else uses it: servers count the day's emails one at a time. */
const EMAIL_LOCK_KEY = 7_202_612;

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const before = (now: Date, ms: number) => new Date(now.getTime() - ms);

/** Notes since when each waiting product can be ordered, and forgets it as soon as it cannot. */
async function markReady(now: Date): Promise<void> {
  await prisma.$executeRaw`
    UPDATE "StockAlert" SET "readySince" = NULL
    WHERE "notifiedAt" IS NULL AND "readySince" IS NOT NULL AND "productId" NOT IN (${orderableProductIds})`;
  await prisma.$executeRaw`
    UPDATE "StockAlert" SET "readySince" = ${now}::timestamp
    WHERE "notifiedAt" IS NULL AND "readySince" IS NULL AND "productId" IN (${orderableProductIds})`;
}

type Due = { id: string; accountId: string; productId: string; createdAt: Date };

function snapshot(
  account: { fullName: string | null; email: string; mobile: string | null },
  product: { id: string; name: string } & Parameters<typeof currentPricePaise>[0]
): NotificationContext {
  return {
    customer: { name: account.fullName, email: account.email, mobile: account.mobile },
    items: [{ name: product.name, quantity: 1, unitPricePaise: currentPricePaise(product), packLabel: null }],
    productId: product.id,
  };
}

const accountSelect = { id: true, fullName: true, email: true, mobile: true } as const;
const productSelect = {
  id: true, name: true, slug: true, sellingPricePaise: true, salePricePaise: true, saleStartsAt: true, saleEndsAt: true,
} as const;

/** Answers one batch of requests, oldest first. Returns how many. */
async function notifyBatch(now: Date): Promise<number> {
  return prisma.$transaction(async (tx) => {
    const due = await tx.$queryRaw<Due[]>`
      SELECT a."id", a."accountId", a."productId", a."createdAt"
      FROM "StockAlert" a JOIN "Account" ac ON ac."id" = a."accountId"
      WHERE a."notifiedAt" IS NULL AND a."readySince" <= ${before(now, SETTLE_MINUTES * MINUTE_MS)}::timestamp
        AND ac."isActive" AND a."productId" IN (${orderableProductIds})
      ORDER BY a."createdAt", a."id"
      LIMIT ${BATCH_SIZE}
      FOR UPDATE OF a SKIP LOCKED`;
    if (due.length === 0) return 0;

    const accounts = new Map((await tx.account.findMany({ where: { id: { in: due.map((row) => row.accountId) } }, select: accountSelect })).map((row) => [row.id, row]));
    const products = new Map((await tx.product.findMany({ where: { id: { in: due.map((row) => row.productId) } }, select: productSelect })).map((row) => [row.id, row]));
    // Only a confirmed address can sign in and ask, so every request may get an email.
    await tx.stockAlert.updateMany({ where: { id: { in: due.map((row) => row.id) } }, data: { notifiedAt: now, emailStatus: 'PENDING', emailNextAt: now } });

    for (const row of due) {
      await enqueueNotificationEvent(tx, {
        eventKey: EVENT_KEYS.PRODUCT_BACK_IN_STOCK,
        // createdAt changes when the customer asks again, so each request is answered once.
        dedupKey: `stock-alert:${row.id}:${row.createdAt.getTime()}`,
        accountId: row.accountId,
        entityType: 'PRODUCT',
        entityId: row.productId,
        context: snapshot(accounts.get(row.accountId)!, products.get(row.productId)!),
      });
    }
    return due.length;
  });
}

/** Takes one email to send and counts it towards the day's limit. Null when none is due or the limit is reached. */
async function claimEmail(now: Date) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${EMAIL_LOCK_KEY}::bigint)`;
    // Sold out again before the email left, or the limit is used up: the inbox message has to be enough.
    await tx.$executeRaw`
      UPDATE "StockAlert" SET "emailStatus" = 'SKIPPED', "emailNextAt" = NULL
      WHERE "emailStatus" = 'PENDING' AND "emailNextAt" <= ${now}::timestamp AND "productId" NOT IN (${orderableProductIds})`;
    const used = await tx.stockAlert.count({ where: { emailTriedAt: { gt: before(now, DAY_MS) } } });
    if (used >= MAX_EMAILS_PER_DAY) {
      await tx.stockAlert.updateMany({ where: { emailStatus: 'PENDING', emailAttempts: 0 }, data: { emailStatus: 'SKIPPED', emailNextAt: null } });
    }
    const next = await tx.stockAlert.findFirst({
      where: { emailStatus: 'PENDING', emailNextAt: { lte: now } },
      orderBy: [{ notifiedAt: 'asc' }, { createdAt: 'asc' }],
      select: { id: true, notifiedAt: true, emailAttempts: true, account: { select: accountSelect }, product: { select: productSelect } },
    });
    if (!next) return null;
    // The next try also frees an email whose server stopped halfway.
    const wait = EMAIL_RETRY_MINUTES[next.emailAttempts] ?? EMAIL_RETRY_MINUTES.at(-1)!;
    await tx.stockAlert.update({
      where: { id: next.id },
      data: { emailAttempts: next.emailAttempts + 1, emailTriedAt: now, emailNextAt: new Date(now.getTime() + wait * MINUTE_MS) },
    });
    return next;
  });
}

async function sendEmails(template: { title: string; body: string }, now: Date): Promise<number> {
  let sent = 0;
  for (let i = 0; i < EMAILS_PER_RUN; i += 1) {
    const claimed = await claimEmail(now);
    if (!claimed) break;
    // Only this request: the customer may have asked again meanwhile.
    const finish = (emailStatus: 'SENT' | 'FAILED') =>
      prisma.stockAlert.updateMany({ where: { id: claimed.id, notifiedAt: claimed.notifiedAt }, data: { emailStatus, emailNextAt: null } });
    const settings = await readSettings();
    const shop = shopInfo(settings);
    const { title, body } = renderNotification(template, snapshot(claimed.account, claimed.product), {
      name: shop.name, supportEmail: shop.email, supportPhone: shop.phone, address: shop.address, hours: shop.hours, whatsapp: shop.whatsapp,
    });
    try {
      await sendMail({ to: claimed.account.email, ...stockEmail({ title, body, link: productLink(settings.text('shop.websiteUrl'), claimed.product.slug) }) });
      await finish('SENT');
      sent += 1;
    } catch (error) {
      if (error instanceof AppError && error.code === 'EMAIL_NOT_CONFIGURED') {
        await prisma.stockAlert.updateMany({ where: { emailStatus: 'PENDING' }, data: { emailStatus: 'SKIPPED', emailNextAt: null } });
      }
      else if (claimed.emailAttempts >= EMAIL_RETRY_MINUTES.length) await finish('FAILED');
      // The mail server may be down: the others wait for the next run instead of failing one by one.
      break;
    }
  }
  return sent;
}

/** One run. While the shop has the event or its text switched off, requests keep waiting. */
export async function runStockAlerts(now: Date = new Date()): Promise<{ notified: number; emailed: number }> {
  await prisma.stockAlert.deleteMany({
    where: { OR: [{ notifiedAt: null, createdAt: { lt: before(now, STOCK_ALERT_DAYS * DAY_MS) } }, { notifiedAt: { lt: before(now, 30 * DAY_MS) } }] },
  });
  await markReady(now);
  const template = await stockAlertTemplate();
  if (!template) return { notified: 0, emailed: 0 };

  let notified = 0;
  for (let i = 0; i < MAX_BATCHES; i += 1) {
    const count = await notifyBatch(now);
    notified += count;
    if (count < BATCH_SIZE) break;
  }
  return { notified, emailed: await sendEmails(template, now) };
}

let timer: NodeJS.Timeout | null = null;
let running = false;

async function run(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const { notified } = await runStockAlerts();
    if (notified > 0) console.log(`[stock-alerts] told ${notified} customer(s) that a product is back`);
  } catch (error) {
    console.error(`[stock-alerts] run failed: ${describeError(error, { stack: false })}`);
  } finally {
    running = false;
  }
}

export function startStockAlerts(): void {
  if (timer) return;
  timer = setInterval(() => void run(), TICK_MS).unref();
}

export function stopStockAlerts(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
