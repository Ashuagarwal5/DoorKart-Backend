import type { NextFunction, Request, Response } from 'express';

import { AppError } from '../../lib/errors.js';
import { prisma } from '../../lib/prisma.js';
import { compareAppVersions, parseAppVersion } from '../settings/settings.service.js';

/**
 * The customer app's version, sent on every request by app builds from Phase B on ("1.2.0"). Builds from before
 * it send nothing and cannot be told to update; none of those are in customers' hands. The website sends none.
 */
export const APP_VERSION_HEADER = 'x-doorkart-app-version';

const MIN_VERSION_KEY = 'app.customerMinVersion';
const CACHE_MS = 15_000;
let cached: { at: number; minimum: number[] | null } | null = null;

/** The shop's minimum app version (Settings, "Customer app"), read at most every 15 seconds. */
async function minimumVersion(now: number): Promise<number[] | null> {
  if (cached && now - cached.at < CACHE_MS) return cached.minimum;
  const row = await prisma.setting.findUnique({ where: { key: MIN_VERSION_KEY }, select: { value: true } });
  cached = { at: now, minimum: row ? parseAppVersion(row.value) : null };
  return cached.minimum;
}

/** Forgets the cached minimum (tests, and right after the setting is saved). */
export function forgetMinimumAppVersion(): void {
  cached = null;
}

/**
 * Refuses requests from a customer app older than the shop's minimum with 426 APP_UPDATE_REQUIRED, so the app can
 * show "Please update DoorKart" instead of failing in confusing ways. Requests without the header pass, as do all
 * requests while no minimum is set (the default).
 */
export async function requireSupportedAppVersion(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const reported = req.get(APP_VERSION_HEADER);
  if (reported === undefined) return next();
  const minimum = await minimumVersion(Date.now());
  if (minimum === null) return next();
  const version = parseAppVersion(reported);
  if (version !== null && compareAppVersions(version, minimum) >= 0) return next();
  throw new AppError(426, 'APP_UPDATE_REQUIRED', 'This version of DoorKart is out of date. Please update the app to continue.', {
    minimumVersion: minimum.join('.'),
  });
}
