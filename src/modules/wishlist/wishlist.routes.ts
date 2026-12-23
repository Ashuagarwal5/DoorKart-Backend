import { Router } from 'express';

import { sendSuccess } from '../../lib/http.js';
import { getAccount } from '../../middleware/account-auth.js';
import { getWishlist, mergeBody, mergeWishlist, removeFromWishlist, saveToWishlist, wishlistParams } from './wishlist.service.js';

/** Mounted under /api/v1/account, behind requireAccount: the account is always the caller. */
export const accountWishlistRouter = Router();

accountWishlistRouter.get('/', async (_req, res) => {
  sendSuccess(res, await getWishlist(getAccount(res).id));
});

accountWishlistRouter.post('/merge', async (req, res) => {
  sendSuccess(res, await mergeWishlist(getAccount(res).id, mergeBody.parse(req.body).productIds));
});

accountWishlistRouter.put('/:productId', async (req, res) => {
  sendSuccess(res, await saveToWishlist(getAccount(res).id, wishlistParams.parse(req.params).productId));
});

accountWishlistRouter.delete('/:productId', async (req, res) => {
  sendSuccess(res, await removeFromWishlist(getAccount(res).id, wishlistParams.parse(req.params).productId));
});
