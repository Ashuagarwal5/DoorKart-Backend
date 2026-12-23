import { type Response, Router } from 'express';

import { sendDownload, sendSuccess } from '../../../lib/http.js';
import { idParamsSchema } from '../../../lib/params.js';
import { prisma } from '../../../lib/prisma.js';
import { shopDateRange } from '../../../lib/time.js';
import { forbidden } from '../../../lib/errors.js';
import { getAdmin, requireRole } from '../../../middleware/admin-auth.js';
import { confirmActorPassword } from '../auth/confirm-password.js';
import { passwordCheckLimiter } from '../auth/password-limits.js';
import { cashInHand, recordCorrection, recordHandover, riderLedger } from './rider-cash.service.js';
import { XLSX_CONTENT_TYPE } from '../../../lib/xlsx.js';
import { dailyCashWorkbook, riderHistoryWorkbook } from './rider-exports.service.js';
import { dailyCash, riderDetail, riderHistory, riderOwnHistory } from './rider-reports.service.js';
import {
  appDeliveredBody, appFailedBody, appMissedBody, appPickedUpBody, appStartBody, correctionBody, dayQuery, handoverBody, ledgerQuery,
  operationParams, periodQuery, riderDeliveredBody, riderFailedBody, riderHistoryQuery, riderMissedBody, riderPickedUpBody, riderStartBody,
  reportBody, reportParams, settleBody, settlementsQuery,
} from './riders.schemas.js';
import { listRiders, riderToday } from './riders.service.js';
import { markDelivered, markDeliveryFailed, markPickedUp, markPickupMissed, startDelivery } from './rider-actions.service.js';
import { lookupOperation, reportOperation } from './rider-operations.service.js';
import { listSettlements, settlementMatches, settleReport } from './rider-settlements.service.js';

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
/** Money updates from this rider's phone that the server refused: waiting for the shop, and closed. */
adminRidersRouter.get('/:id/settlements', async (req, res) => {
  const { id } = idParamsSchema.parse(req.params);
  sendSuccess(res, await listSettlements(id, settlementsQuery.parse(req.query)));
});
/** One waiting update, with the records that could close it. */
adminRidersRouter.get('/:id/settlements/:reportId', async (req, res) => {
  const { id, reportId } = reportParams.parse(req.params);
  sendSuccess(res, await settlementMatches(id, reportId));
});
/** Closes one. Never moves money. "No money moved" is for a super admin, confirmed with their password. */
adminRidersRouter.post(
  '/:id/settlements',
  (req, res, next) => ((req.body as { resolution?: unknown } | undefined)?.resolution === 'NO_MONEY_MOVED' ? passwordCheckLimiter(req, res, next) : next()),
  async (req, res) => {
    const { id } = idParamsSchema.parse(req.params);
    const body = settleBody.parse(req.body);
    const admin = getAdmin(res);
    if (body.resolution === 'NO_MONEY_MOVED') {
      if (admin.role !== 'SUPER_ADMIN') throw forbidden('Only a super admin can close an update as "no money moved".');
      const { currentPassword, ...input } = body;
      await confirmActorPassword(admin, currentPassword, req);
      sendSuccess(res, await settleReport(id, input, admin), 201);
      return;
    }
    sendSuccess(res, await settleReport(id, body, admin), 201);
  },
);

/** For the shop: one day of money in and out, with every rider's balance. */
export const adminCashRouter = Router();
adminCashRouter.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
adminCashRouter.get('/daily', async (req, res) => sendSuccess(res, await dailyCash(dayQuery.parse(req.query).date)));
/** The same day as an Excel file, with the payments, rider cash and refunds behind it. */
adminCashRouter.get('/daily/export', async (req, res) => {
  sendDownload(res, { ...(await dailyCashWorkbook(dayQuery.parse(req.query).date)), contentType: XLSX_CONTENT_TYPE });
});

/** An action's answer; a repeat of an earlier request also says so in a header, like the order API. */
function sendAction(res: Response, answer: { result: 'APPLIED' | 'REPLAYED' }) {
  if (answer.result === 'REPLAYED') res.set('Idempotent-Replayed', 'true');
  sendSuccess(res, answer);
}

const MY_DAY_BODIES = { start: riderStartBody, delivered: riderDeliveredBody, failed: riderFailedBody, pickedUp: riderPickedUpBody, missed: riderMissedBody };
const APP_BODIES = { start: appStartBody, delivered: appDeliveredBody, failed: appFailedBody, pickedUp: appPickedUpBody, missed: appMissedBody };

/**
 * For a signed-in rider, and only about themselves: every query and action is scoped to the session's own
 * account, so another rider's task simply does not exist from here. Built twice with the same handlers:
 * under /admin/rider for the panel's My day (cookie sign-in; request and attempt keys optional, so pages opened
 * before they existed keep working) and under /rider for the rider app (token sign-in; both keys required).
 */
export function createRiderSelfRouter({ requireKeys }: { requireKeys: boolean }) {
  const bodies = requireKeys ? APP_BODIES : MY_DAY_BODIES;
  const router = Router();
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  router.get('/today', async (_req, res) => sendSuccess(res, await riderToday(getAdmin(res).id)));
  /** The cash the signed-in rider holds right now. */
  router.get('/cash', async (_req, res) => sendSuccess(res, { cashInHandPaise: await cashInHand(prisma, getAdmin(res).id) }));
  /** The rider's own cash entries, newest first. */
  router.get('/ledger', async (req, res) => {
    const query = ledgerQuery.parse(req.query);
    sendSuccess(res, await riderLedger(getAdmin(res).id, { ...query, ...shopDateRange(query.from, query.to) }));
  });
  /** The rider's own finished work and cash over at most 31 shop days. */
  router.get('/history', async (req, res) => sendSuccess(res, await riderOwnHistory(getAdmin(res).id, riderHistoryQuery.parse(req.query))));
  /** Whether one of the rider's own requests went through, by its request key. */
  router.get('/operations/:requestId', async (req, res) => {
    sendSuccess(res, await lookupOperation(getAdmin(res).id, operationParams.parse(req.params).requestId));
  });
  // Only the app keeps updates of its own, so only its door can send one to the shop.
  if (requireKeys) {
    router.post('/reports', async (req, res) => sendSuccess(res, await reportOperation(reportBody.parse(req.body), getAdmin(res))));
  }
  router.post('/orders/:id/start', async (req, res) => {
    const { id } = idParamsSchema.parse(req.params);
    sendAction(res, await startDelivery(id, bodies.start.parse(req.body ?? {}), getAdmin(res)));
  });
  router.post('/orders/:id/delivered', async (req, res) => {
    const { id } = idParamsSchema.parse(req.params);
    sendAction(res, await markDelivered(id, bodies.delivered.parse(req.body), getAdmin(res)));
  });
  router.post('/orders/:id/failed', async (req, res) => {
    const { id } = idParamsSchema.parse(req.params);
    sendAction(res, await markDeliveryFailed(id, bodies.failed.parse(req.body), getAdmin(res)));
  });
  router.post('/pickups/:id/picked-up', async (req, res) => {
    const { id } = idParamsSchema.parse(req.params);
    sendAction(res, await markPickedUp(id, bodies.pickedUp.parse(req.body), getAdmin(res)));
  });
  router.post('/pickups/:id/missed', async (req, res) => {
    const { id } = idParamsSchema.parse(req.params);
    sendAction(res, await markPickupMissed(id, bodies.missed.parse(req.body), getAdmin(res)));
  });
  return router;
}
