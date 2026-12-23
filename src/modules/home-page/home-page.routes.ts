import { Router } from 'express';

import { sendSuccess } from '../../lib/http.js';
import { getAdmin } from '../../middleware/admin-auth.js';
import { saveHomePageBodySchema } from './home-page.schemas.js';
import { getHomePageForAdmin, getPublicHomePage, saveHomePage } from './home-page.service.js';

/** Under /api/v1: what the website's home page shows. */
export const publicHomePageRouter = Router();

publicHomePageRouter.get('/home-page', async (_req, res) => {
  sendSuccess(res, await getPublicHomePage());
});

/** Under /api/v1/admin/home-page: shop staff only (see admin.routes.ts). */
export const adminHomePageRouter = Router();

adminHomePageRouter.get('/', async (_req, res) => {
  sendSuccess(res, await getHomePageForAdmin());
});

adminHomePageRouter.put('/', async (req, res) => {
  sendSuccess(res, await saveHomePage(saveHomePageBodySchema.parse(req.body), getAdmin(res)));
});
