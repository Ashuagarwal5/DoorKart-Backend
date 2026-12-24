import { Router } from 'express';

import { sendSuccess } from '../../lib/http.js';
import { listProductsQuerySchema, mostBoughtQuerySchema, productIdentifierParamsSchema } from './catalog.schemas.js';
import { readSettings, shopInfo } from '../settings/settings.service.js';
import { stockAlertTemplate } from '../stock-alerts/stock-alerts.service.js';
import { getProduct, listBrands, listCategories, listDeliveryAreas, listProducts } from './catalog.service.js';
import { listMostBought } from './most-bought.js';

export const catalogRouter = Router();

catalogRouter.get('/categories', async (_req, res) => {
  sendSuccess(res, await listCategories());
});

catalogRouter.get('/brands', async (_req, res) => {
  sendSuccess(res, await listBrands());
});

catalogRouter.get('/products', async (req, res) => {
  const query = listProductsQuerySchema.parse(req.query);
  sendSuccess(res, await listProducts(query));
});

catalogRouter.get('/products/:identifier', async (req, res) => {
  const { identifier } = productIdentifierParamsSchema.parse(req.params);
  sendSuccess(res, await getProduct(identifier));
});

/**
 * Its own address, not an option of /products: an older server ignores options it does not know and would answer
 * with the newest products, which would then be called "most bought".
 */
catalogRouter.get('/most-bought', async (req, res) => {
  sendSuccess(res, await listMostBought(mostBoughtQuerySchema.parse(req.query)));
});

/** The shop's public contact details, edited in the admin panel under Settings, and whether customers can ask for back-in-stock messages. */
catalogRouter.get('/shop', async (_req, res) => {
  sendSuccess(res, { ...shopInfo(await readSettings()), stockAlerts: (await stockAlertTemplate()) !== null });
});

catalogRouter.get('/delivery-areas', async (_req, res) => {
  sendSuccess(res, await listDeliveryAreas());
});
