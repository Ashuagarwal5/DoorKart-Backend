import { Router } from 'express';

import { sendSuccess } from '../../../lib/http.js';
import { getAdmin } from '../../../middleware/admin-auth.js';
import { listRiders, riderToday } from './riders.service.js';

/** For the shop (Admin, Super Admin): the riders that work can be given to. */
export const adminRidersRouter = Router();
adminRidersRouter.get('/', async (_req, res) => sendSuccess(res, await listRiders()));

/**
 * For a signed-in rider, and only about themselves: every query is scoped to the session's own account, so
 * another rider's task simply does not exist from here. Step 4 adds the actions and the app's token sign-in.
 */
export const riderSelfRouter = Router();
riderSelfRouter.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
riderSelfRouter.get('/today', async (_req, res) => sendSuccess(res, await riderToday(getAdmin(res).id)));
