import { Router } from 'express';

import { sendSuccess } from '../../lib/http.js';
import { getAccount } from '../../middleware/account-auth.js';
import { askForStockAlert, getStockAlerts, removeStockAlert, stockAlertParams } from './stock-alerts.service.js';

/** Mounted under /api/v1/account, behind requireAccount: the account is always the caller. */
export const accountStockAlertsRouter = Router();

accountStockAlertsRouter.get('/', async (_req, res) => {
  sendSuccess(res, await getStockAlerts(getAccount(res).id));
});

accountStockAlertsRouter.put('/:productId', async (req, res) => {
  sendSuccess(res, await askForStockAlert(getAccount(res).id, stockAlertParams.parse(req.params).productId));
});

accountStockAlertsRouter.delete('/:productId', async (req, res) => {
  sendSuccess(res, await removeStockAlert(getAccount(res).id, stockAlertParams.parse(req.params).productId));
});
