import { prisma } from '../../lib/prisma.js';
import type { MostBoughtQuery } from './catalog.schemas.js';
import { listProducts } from './catalog.service.js';

const DAY_MS = 86_400_000;

/** Sales older than this no longer count, so the list follows the season. */
export const MOST_BOUGHT_DAYS = 90;
/** Fewer customers than this is not "most bought", and could hint at who bought something. */
export const MIN_CUSTOMERS = 3;
/** With fewer products than this there is no list at all. */
export const MIN_PRODUCTS = 4;
const MAX_ITEMS = 10;
/** Ranked products looked at, so sold-out ones near the top leave no gaps. Also the most listProducts returns at once. */
const MAX_RANKED = 50;
/** The ranking changes slowly, so visitors share one. Prices and stock are read fresh every time. */
export const RANKING_MINUTES = 10;

/**
 * Product ids, the one bought by the most different customers first.
 *
 * Only delivered orders count: paying on delivery makes placing an order free, so placed orders prove nothing.
 * Units that came back to the shop are taken off. A customer is the smaller of two counts, accounts and phone numbers,
 * so one person with two phones, or two accounts on one phone, is still one.
 */
async function rankedProductIds(now: Date): Promise<string[]> {
  const from = new Date(now.getTime() - MOST_BOUGHT_DAYS * DAY_MS);
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    WITH sold AS (
      SELECT i."productId", o."customerId", COALESCE(o."accountId", o."customerId") AS "buyerId",
        i."quantity" - COALESCE((SELECT sum(r."receivedQuantity") FROM "ReturnCaseItem" r WHERE r."orderItemId" = i."id"), 0) AS units
      FROM "OrderItem" i JOIN "Order" o ON o."id" = i."orderId"
      WHERE o."orderStatus" = 'DELIVERED' AND o."deliveredAt" >= ${from}
    )
    SELECT s."productId" AS id
    FROM sold s JOIN "Product" p ON p."id" = s."productId"
    WHERE s.units > 0
    GROUP BY s."productId", p."name"
    HAVING LEAST(count(DISTINCT s."customerId"), count(DISTINCT s."buyerId")) >= ${MIN_CUSTOMERS}
    ORDER BY LEAST(count(DISTINCT s."customerId"), count(DISTINCT s."buyerId")) DESC, sum(s.units) DESC, p."name" ASC, s."productId" ASC
    LIMIT ${MAX_RANKED}
  `;
  return rows.map((row) => row.id);
}

let ranking: { ids: Promise<string[]>; until: number } | null = null;

/** For tests: the next request ranks again. */
export function forgetRanking() {
  ranking = null;
}

function currentRanking(now: Date): Promise<string[]> {
  if (ranking && now.getTime() < ranking.until) return ranking.ids;
  const mine = { ids: rankedProductIds(now), until: now.getTime() + RANKING_MINUTES * 60_000 };
  ranking = mine;
  // A failure is not kept.
  mine.ids.catch(() => {
    if (ranking === mine) ranking = null;
  });
  return mine.ids;
}

/**
 * What customers bought most, in products they can order now. Empty until enough has really been sold.
 * The answer holds no sales numbers: those are the shop's own business.
 */
export async function listMostBought({ category }: MostBoughtQuery, now = new Date()) {
  const ids = await currentRanking(now);
  if (ids.length < MIN_PRODUCTS) return { days: MOST_BOUGHT_DAYS, items: [] };

  const list = { ids, inStock: true, page: 1, limit: MAX_RANKED, sort: 'newest' } as const;
  const all = await listProducts(list);
  if (all.items.length < MIN_PRODUCTS) return { days: MOST_BOUGHT_DAYS, items: [] };

  const { items } = category ? await listProducts({ ...list, category }) : all;
  const rank = new Map(ids.map((id, index) => [id, index]));
  return {
    days: MOST_BOUGHT_DAYS,
    items: [...items].sort((a, b) => rank.get(a.id)! - rank.get(b.id)!).slice(0, MAX_ITEMS),
  };
}
