import { Router } from 'express';
import { z } from 'zod';

import { AppError } from '../../../lib/errors.js';
import { sendSuccess } from '../../../lib/http.js';
import { prisma } from '../../../lib/prisma.js';
import { normalizeEmail } from '../../../lib/email.js';
import { isSecretsKeyConfigured } from '../../../lib/secrets.js';
import { getAdmin, requireRole } from '../../../middleware/admin-auth.js';
import { forgetMinimumAppVersion } from '../../app-version/app-version.js';
import { recordSecurityEvent } from '../../security/audit.service.js';
import { sendMail } from '../../settings/mailer.js';
import { getSettingsView, type SettingChange, updateSettings } from '../../settings/settings.service.js';

export const adminSettingsRouter = Router();

// Settings include credentials, so only a super admin may read or change them.
adminSettingsRouter.use(requireRole('SUPER_ADMIN'));

adminSettingsRouter.get('/', async (_req, res) => {
  sendSuccess(res, await getSettingsView(isSecretsKeyConfigured()));
});

const updateBodySchema = z.strictObject({
  // key -> new value. null clears it. A key that is left out is not touched.
  changes: z.record(z.string().min(1).max(100), z.string().max(500).nullable()),
});

/**
 * The audit entry's details: which settings changed and, for on/off and number settings only, from what to
 * what. A secret is named with "(secret)" and never has a value; text settings never show theirs either.
 */
export function settingsAuditDetails(changed: SettingChange[]): Record<string, string> {
  const label = (change: SettingChange) => `${change.key}${change.secret ? ' (secret)' : ''}`;
  const set = changed.filter((change) => !change.cleared).map(label);
  const cleared = changed.filter((change) => change.cleared).map(label);
  const values = changed
    .filter((change) => change.from !== undefined && change.to !== undefined)
    .map((change) => `${change.key}: ${change.from} → ${change.to}`);
  return {
    ...(set.length ? { settings: set.join(', ') } : {}),
    ...(cleared.length ? { cleared: cleared.join(', ') } : {}),
    ...(values.length ? { values: values.join('; ') } : {}),
  };
}

adminSettingsRouter.patch('/', async (req, res) => {
  const { changes } = updateBodySchema.parse(req.body);
  const admin = getAdmin(res);
  // Delivery radii are measured from the shop, so its location cannot be cleared while an area uses one.
  const clearsLocation = ['shop.latitude', 'shop.longitude'].some((key) => key in changes && (changes[key] === null || changes[key]?.trim() === ''));
  if (clearsLocation && (await prisma.deliveryArea.count({ where: { maxDeliveryRadiusKm: { not: null } } })) > 0) {
    throw new AppError(400, 'VALIDATION_ERROR', 'A setting is not valid.', [
      { field: 'shop.latitude', message: 'Remove the maximum delivery radius from every delivery area before clearing the shop location.' },
    ]);
  }
  const changed = await updateSettings(changes, admin.id, (tx, list) =>
    recordSecurityEvent(tx, { action: 'SETTINGS_CHANGED', actor: admin, details: settingsAuditDetails(list), req })
  );
  // A new minimum app version applies at once, not after the version check's short cache.
  if (changed.some((change) => change.key === 'app.customerMinVersion')) forgetMinimumAppVersion();
  // Which settings changed, and who changed them. Never the values.
  console.log(`[settings] ${admin.id} changed: ${changed.map((change) => change.key).join(', ') || 'nothing'}`);
  sendSuccess(res, await getSettingsView(isSecretsKeyConfigured()));
});

const testEmailBodySchema = z.strictObject({
  to: z.email().max(200).optional(),
});

/** Sends a short message with the saved settings, so a wrong password shows up now, not at a customer's sign-in. */
adminSettingsRouter.post('/email/test', async (req, res) => {
  const body = testEmailBodySchema.parse(req.body ?? {});
  const admin = getAdmin(res);
  const to = normalizeEmail(body.to ?? admin.email);
  await sendMail({
    to,
    subject: 'DoorKart test email',
    text: 'This is a test email from the DoorKart admin panel. Your email settings work.',
  });
  sendSuccess(res, { sentTo: to });
});
