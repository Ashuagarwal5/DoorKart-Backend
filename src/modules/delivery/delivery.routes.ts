import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';

import { env } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';
import { sendSuccess } from '../../lib/http.js';
import { prisma } from '../../lib/prisma.js';
import { PostgresRateLimitStore } from '../../lib/rate-limit-store.js';
import { deliveryCheckBodySchema } from '../orders/orders.schemas.js';
import { readSettings } from '../settings/settings.service.js';
import { pinOf, resolveDeliveryArea, shopLocation } from './serviceability.js';

export const deliveryRouter = Router();

/** Per address: the app asks when the customer finishes a pincode or moves the pin. */
const checkLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  store: new PostgresRateLimitStore('delivery-check:address'),
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => env.isTest,
  handler: (_req, _res, next) => {
    next(new AppError(429, 'TOO_MANY_REQUESTS', 'Too many checks in a short time. Please wait a moment.'));
  },
});

/**
 * "Do you deliver here?" for a pincode and, when there is one, the map pin. Never refuses with an error for an
 * address DoorKart does not serve: it answers `serviceable: false` with the reason, so the app can say so plainly.
 * Saving an address or placing an order runs the same check again.
 */
deliveryRouter.post('/delivery/check', checkLimiter, async (req, res) => {
  const body = deliveryCheckBodySchema.parse(req.body);
  const shop = shopLocation(await readSettings());
  try {
    const { area, locationCheck } = await resolveDeliveryArea(prisma, { pincode: body.pincode, pin: pinOf(body) }, shop);
    sendSuccess(res, {
      serviceable: true,
      reason: null,
      area: {
        id: area.id,
        name: area.name,
        deliveryChargePaise: area.deliveryChargePaise,
        minimumOrderPaise: area.minimumOrderPaise,
        freeDeliveryThresholdPaise: area.freeDeliveryThresholdPaise,
      },
      // The area delivers only within a distance of the shop: an order without a pin waits for a phone check.
      pinRequired: locationCheck === 'PENDING',
    });
  } catch (error) {
    if (error instanceof AppError && error.code === 'ADDRESS_NOT_SERVICEABLE') {
      const reason = (error.details as { reason?: string } | undefined)?.reason ?? 'NOT_SERVED';
      sendSuccess(res, { serviceable: false, reason, message: error.message, area: null, pinRequired: false });
      return;
    }
    throw error;
  }
});
