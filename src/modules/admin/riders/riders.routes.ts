import { Router } from 'express';

import { sendDownload, sendSuccess } from '../../../lib/http.js';
import { idParamsSchema } from '../../../lib/params.js';
import { prisma } from '../../../lib/prisma.js';
import { shopDateRange } from '../../../lib/time.js';
import { getAdmin, requireRole } from '../../../middleware/admin-auth.js';
import { cashInHand, recordCorrection, recordHandover, riderLedger } from './rider-cash.service.js';
import { XLSX_CONTENT_TYPE } from '../../../lib/xlsx.js';
import { dailyCashWorkbook, riderHistoryWorkbook } from './rider-exports.service.js';
import { dailyCash, riderDetail, riderHistory } from './rider-reports.service.js';
import { correctionBody, dayQuery, handoverBody, ledgerQuery, periodQuery } from './riders.schemas.js';
import { listRiders, riderToday } from './riders.service.js';

/** For the shop (Admin, Super Admin): riders, their cash and their history. */
export const adminRidersRouter = Router();
adminRidersRouter.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
adminRidersRouter.get('/', async (_req, res) => sendSuccess(res, await listRiders()));
adminRidersRouter.get('/:id', async (req, res) => sendSuccess(res, await riderDetail(idParamsSchema.parse(req.params).id)));
adminRidersRouter.get('/:id/ledger', async (req, res) => {
  const { id } = idParamsSchema.parse(req.params);
  const query = ledgerQuery.parse(req.query);
  sendSuccess(res, await riderLedger(id, { ...query, ...shopDateRange(query.from, query.to) }));
});
adminRidersRouter.get('/:id/history', async (req, res) => {
  const { id } = idParamsSchema.parse(req.params);
  const query = periodQuery.parse(req.query);
  sendSuccess(res, await riderHistory(id, query.from, query.to));
});
/** The same history as an Excel file. */
adminRidersRouter.get('/:id/history/export', async (req, res) => {
  const { id } = idParamsSchema.parse(req.params);
  const query = periodQuery.parse(req.query);
  sendDownload(res, { ...(await riderHistoryWorkbook(id, query.from, query.to)), contentType: XLSX_CONTENT_TYPE });
});
/** Cash the rider hands to the shop. Never more than they hold; safe to retry with the same requestId. */
adminRidersRouter.post('/:id/handovers', async (req, res) => {
  const { id } = idParamsSchema.parse(req.params);
  sendSuccess(res, await recordHandover(id, handoverBody.parse(req.body), getAdmin(res)), 201);
});
/** A signed correction with a reason. Super admin only. */
adminRidersRouter.post('/:id/corrections', requireRole('SUPER_ADMIN'), async (req, res) => {
  const { id } = idParamsSchema.parse(req.params);
  sendSuccess(res, await recordCorrection(id, correctionBody.parse(req.body), getAdmin(res)), 201);
});

/** For the shop: one day of money in and out, with every rider's balance. */
export const adminCashRouter = Router();
adminCashRouter.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
adminCashRouter.get('/daily', async (req, res) => sendSuccess(res, await dailyCash(dayQuery.parse(req.query).date)));
/** The same day as an Excel file, with the payments, rider cash and refunds behind it. */
adminCashRouter.get('/daily/export', async (req, res) => {
  sendDownload(res, { ...(await dailyCashWorkbook(dayQuery.parse(req.query).date)), contentType: XLSX_CONTENT_TYPE });
});

/**
 * For a signed-in rider, and only about themselves: every query is scoped to the session's own account, so
 * another rider's task simply does not exist from here. Step 4 adds the actions and the app's token sign-in.
 */
export const riderSelfRouter = Router();
riderSelfRouter.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
riderSelfRouter.get('/today', async (_req, res) => sendSuccess(res, await riderToday(getAdmin(res).id)));
/** The cash the signed-in rider holds right now. */
riderSelfRouter.get('/cash', async (_req, res) => sendSuccess(res, { cashInHandPaise: await cashInHand(prisma, getAdmin(res).id) }));
