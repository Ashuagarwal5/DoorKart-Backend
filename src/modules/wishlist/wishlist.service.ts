import { z } from 'zod';

import type { Prisma } from '../../generated/prisma/client.js';
import { conflict, notFound } from '../../lib/errors.js';
import { prisma, type TransactionClient } from '../../lib/prisma.js';

/** The same limit as the app and the website keep on a device. */
export const MAX_WISHLIST_ITEMS = 100;

const productId = z.string().trim().min(1).max(100);
export const wishlistParams = z.strictObject({ productId });
export const mergeBody = z.strictObject({ productIds: z.array(productId).max(MAX_WISHLIST_ITEMS) });

const visible = { isActive: true, category: { isActive: true } } satisfies Prisma.ProductWhereInput;

/** Saved product ids, newest first. Products the shop has switched off are left out and come back with the product. */
async function list(tx: TransactionClient | typeof prisma, accountId: string) {
  const rows = await tx.wishlistItem.findMany({
    where: { accountId, product: visible },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { productId: true },
  });
  return { productIds: rows.map((row) => row.productId), limit: MAX_WISHLIST_ITEMS };
}

export const getWishlist = (accountId: string) => list(prisma, accountId);

/** Changes to one account's wishlist run one at a time, so two devices cannot pass the limit together. */
const lockAccount = (tx: TransactionClient, accountId: string) => tx.$queryRaw`SELECT "id" FROM "Account" WHERE "id" = ${accountId} FOR UPDATE`;

/** Saving a product twice is not an error: it stays where it was. */
export async function saveToWishlist(accountId: string, id: string) {
  return prisma.$transaction(async (tx) => {
    await lockAccount(tx, accountId);
    const saved = await tx.wishlistItem.findUnique({ where: { accountId_productId: { accountId, productId: id } }, select: { id: true } });
    if (!saved) {
      if (!(await tx.product.findFirst({ where: { id, ...visible }, select: { id: true } }))) {
        throw notFound('PRODUCT_NOT_FOUND', 'This product is not available.');
      }
      if ((await tx.wishlistItem.count({ where: { accountId } })) >= MAX_WISHLIST_ITEMS) {
        throw conflict('WISHLIST_FULL', `Your wishlist can hold ${MAX_WISHLIST_ITEMS} products. Remove one to save another.`);
      }
      await tx.wishlistItem.create({ data: { accountId, productId: id } });
    }
    return list(tx, accountId);
  });
}

export async function removeFromWishlist(accountId: string, id: string) {
  await prisma.wishlistItem.deleteMany({ where: { accountId, productId: id } });
  return getWishlist(accountId);
}

/**
 * After signing in: adds what was saved on the device (newest first) to the account and returns the whole list.
 * Unknown products and anything over the limit are skipped, never an error: signing in must not fail over them.
 */
export async function mergeWishlist(accountId: string, productIds: string[]) {
  return prisma.$transaction(async (tx) => {
    await lockAccount(tx, accountId);
    const unique = [...new Set(productIds)];
    const have = await tx.wishlistItem.findMany({ where: { accountId }, select: { productId: true } });
    const known = await tx.product.findMany({ where: { id: { in: unique }, ...visible }, select: { id: true } });
    const existing = new Set(have.map((row) => row.productId));
    const allowed = new Set(known.map((row) => row.id));
    const added = unique.filter((id) => allowed.has(id) && !existing.has(id)).slice(0, Math.max(0, MAX_WISHLIST_ITEMS - existing.size));
    const now = Date.now();
    // A millisecond apart, so the device's own order (newest first) is kept.
    await tx.wishlistItem.createMany({ data: added.map((id, i) => ({ accountId, productId: id, createdAt: new Date(now - i) })) });
    return list(tx, accountId);
  });
}
