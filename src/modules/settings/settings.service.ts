import { AppError } from '../../lib/errors.js';
import { validPoint, type GeoPoint } from '../../lib/geo.js';
import { prisma, type TransactionClient } from '../../lib/prisma.js';
import { decryptSecret, encryptSecret } from '../../lib/secrets.js';
import {
  getDefinition,
  type SettingDefinition,
  SETTING_DEFINITIONS,
  SETTING_GROUPS,
  type SettingGroup,
} from './settings.registry.js';

/** What a screen may see of one setting. A secret's value is never included, only whether it is set. */
export type SettingView = {
  key: string;
  label: string;
  description: string | null;
  placeholder: string | null;
  type: SettingDefinition['type'];
  secret: boolean;
  /** The saved text, or the default. Always null for a secret. */
  value: string | null;
  isSet: boolean;
  min: number | null;
  max: number | null;
};

export type SettingsView = {
  secretsKeyConfigured: boolean;
  smtpConfigured: boolean;
  groups: { id: SettingGroup; title: string; description: string; settings: SettingView[] }[];
};

type Stored = { value: string; isSecret: boolean };

async function loadAll(): Promise<Map<string, Stored>> {
  const rows = await prisma.setting.findMany();
  return new Map(rows.map((row) => [row.key, { value: row.value, isSecret: row.isSecret }]));
}

export async function getSettingsView(secretsKeyConfigured: boolean): Promise<SettingsView> {
  const stored = await loadAll();
  const reader = settingsFrom(stored);

  return {
    secretsKeyConfigured,
    smtpConfigured: secretsKeyConfigured && smtpConfig(reader) !== null,
    groups: SETTING_GROUPS.map((group) => ({
      ...group,
      settings: SETTING_DEFINITIONS.filter((definition) => definition.group === group.id).map((definition) => {
        const row = stored.get(definition.key);
        return {
          key: definition.key,
          label: definition.label,
          description: definition.description ?? null,
          placeholder: definition.placeholder ?? null,
          type: definition.type,
          secret: definition.secret === true,
          value: definition.secret ? null : (row?.value ?? definition.defaultValue ?? ''),
          isSet: row !== undefined,
          min: definition.min ?? null,
          max: definition.max ?? null,
        };
      }),
    })),
  };
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Returns the cleaned text to store, or throws a validation error naming the setting. */
function validate(definition: SettingDefinition, raw: string): string {
  const value = raw.trim();
  const fail = (message: string): never => {
    throw new AppError(400, 'VALIDATION_ERROR', 'A setting is not valid.', [{ field: definition.key, message }]);
  };

  if (value.length > 500) {
    fail('Too long.');
  }
  if (definition.type === 'boolean' && value !== 'true' && value !== 'false') {
    fail('Must be on or off.');
  }
  if (definition.type === 'number') {
    const number = Number(value);
    const min = definition.min ?? 0;
    const max = definition.max ?? Number.MAX_SAFE_INTEGER;
    if (!/^\d+$/.test(value) || number < min || number > max) {
      fail(`Enter a whole number from ${min} to ${max}.`);
    }
  }
  if (definition.type === 'email' && !EMAIL_PATTERN.test(value)) {
    fail('Enter a valid email address.');
  }
  if (definition.key === 'shop.latitude' && !(/^-?\d{1,2}(\.\d{1,8})?$/.test(value) && Math.abs(Number(value)) <= 90)) {
    fail('Enter a latitude from -90 to 90, like 26.912434.');
  }
  if (definition.key === 'shop.longitude' && !(/^-?\d{1,3}(\.\d{1,8})?$/.test(value) && Math.abs(Number(value)) <= 180)) {
    fail('Enter a longitude from -180 to 180, like 75.787271.');
  }
  if (definition.key === 'app.customerMinVersion' && parseAppVersion(value) === null) {
    fail('Enter a version like 1.2.0 (numbers and dots), or leave it empty for no minimum.');
  }
  if (definition.key === 'smtp.host' && !/^[A-Za-z0-9.-]+$/.test(value)) {
    fail('Enter only the server name, like smtp.gmail.com, without http:// or spaces.');
  }
  if (
    (definition.key === 'shop.phone' || definition.key === 'shop.whatsapp') &&
    !/^\+?[\d\s-]{8,16}$/.test(value)
  ) {
    fail('Enter a phone number with 8 to 15 digits.');
  }
  if (definition.key.endsWith('Url') && !/^https:\/\/\S+$/i.test(value)) {
    fail('Enter a full web address starting with https://.');
  }
  if (definition.key.endsWith('ClientId') && !/^[A-Za-z0-9._-]+$/.test(value)) {
    fail('A client ID has letters, digits, dots and dashes only.');
  }
  return value;
}

/** Internal row: when automatic cancellation last started counting (see autoCancelConfig). Not in the registry. */
export const AUTO_CANCEL_SINCE_KEY = 'orders.autoCancelSince';

/**
 * One setting that really changed, for the audit log and the server log. Values are included only for
 * on/off and number settings; text could be personal (an email address) and secrets are never read back.
 */
export type SettingChange = {
  key: string;
  secret: boolean;
  cleared: boolean;
  from?: string;
  to?: string;
};

/**
 * Saves changes from the admin panel. A key left out is unchanged. A string saves that value
 * (a secret is encrypted first), and null removes the saved value so the default applies.
 * What actually changed is returned (see SettingChange): never a secret, never a text value.
 */
export async function updateSettings(
  changes: Record<string, string | null>,
  adminId: string,
  /** Runs inside the same transaction when anything changed, so an audit entry commits with the change. */
  onChanged?: (tx: TransactionClient, changed: SettingChange[]) => Promise<void>
): Promise<SettingChange[]> {
  const operations: { key: string; definition: SettingDefinition; value: string | null }[] = [];

  for (const [key, value] of Object.entries(changes)) {
    const definition = getDefinition(key);
    if (!definition) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Unknown setting.', [{ field: key, message: 'Unknown setting.' }]);
    }
    // An empty box on a plain setting means "back to the default"; on a secret the panel sends
    // nothing instead, so an empty string is never mistaken for "keep".
    if (value === null || value.trim() === '') {
      operations.push({ key, definition, value: null });
    } else {
      operations.push({ key, definition, value: validate(definition, value) });
    }
  }

  return prisma.$transaction(async (tx) => {
    const before = new Map(
      (await tx.setting.findMany({ where: { key: { in: operations.map((operation) => operation.key) } } })).map((row) => [row.key, row.value])
    );
    const changed: SettingChange[] = [];
    for (const operation of operations) {
      const isSecret = operation.definition.secret === true;
      const previous = before.get(operation.key);
      if (operation.value === null) {
        await tx.setting.deleteMany({ where: { key: operation.key } });
      } else {
        const stored = isSecret ? encryptSecret(operation.value) : operation.value;
        await tx.setting.upsert({
          where: { key: operation.key },
          create: { key: operation.key, value: stored, isSecret, updatedByAdminId: adminId },
          update: { value: stored, isSecret, updatedByAdminId: adminId },
        });
      }
      // A secret cannot be compared (it is stored encrypted), so saving one always counts as a change.
      const effectiveBefore = previous ?? operation.definition.defaultValue ?? '';
      const effectiveAfter = operation.value ?? operation.definition.defaultValue ?? '';
      const isChange = isSecret ? operation.value !== null || previous !== undefined : effectiveBefore !== effectiveAfter;
      if (!isChange) continue;
      const showValues = !isSecret && (operation.definition.type === 'boolean' || operation.definition.type === 'number');
      changed.push({
        key: operation.key,
        secret: isSecret,
        cleared: operation.value === null,
        ...(showValues ? { from: effectiveBefore, to: effectiveAfter } : {}),
      });
    }
    // Switching automatic cancellation on, or changing its time, restarts its clock: nothing that is
    // already waiting is cancelled before it has had the full time under the new setting.
    if (changed.some((change) => change.key.startsWith('orders.autoCancel'))) {
      const now = new Date().toISOString();
      await tx.setting.upsert({
        where: { key: AUTO_CANCEL_SINCE_KEY },
        create: { key: AUTO_CANCEL_SINCE_KEY, value: now, isSecret: false, updatedByAdminId: adminId },
        update: { value: now, updatedByAdminId: adminId },
      });
    }
    if (changed.length > 0 && onChanged) await onChanged(tx, changed);
    return changed;
  });
}

// ---- Typed readers used by the rest of the server -----------------------------------------

export type SettingsReader = {
  text(key: string): string;
  secret(key: string): string | null;
};

/** One database read, then plain lookups: stored value, else the registry default, else "". */
export async function readSettings(): Promise<SettingsReader> {
  const stored = await loadAll();
  return settingsFrom(stored);
}

function settingsFrom(stored: Map<string, Stored>): SettingsReader {
  return {
    text: (key) => stored.get(key)?.value ?? getDefinition(key)?.defaultValue ?? '',
    secret: (key) => {
      const row = stored.get(key);
      return row ? decryptSecret(row.value) : null;
    },
  };
}

export type SmtpConfig = {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
  fromEmail: string;
  fromName: string;
};

/** The email server details, or null when anything required is missing or unreadable. */
export function smtpConfig(settings: SettingsReader): SmtpConfig | null {
  const host = settings.text('smtp.host');
  const user = settings.text('smtp.user');
  const password = settings.secret('smtp.password');
  const fromEmail = settings.text('smtp.fromEmail') || user;
  if (!host || !user || !password || !EMAIL_PATTERN.test(fromEmail)) {
    return null;
  }
  return {
    host,
    port: Number(settings.text('smtp.port')) || 587,
    secure: settings.text('smtp.secure') === 'true',
    user,
    password,
    fromEmail,
    fromName: settings.text('smtp.fromName') || 'DoorKart',
  };
}

export type GoogleConfig = { enabled: boolean; clientIds: string[]; webClientId: string };

export function googleConfig(settings: SettingsReader): GoogleConfig {
  const webClientId = settings.text('google.webClientId');
  const clientIds = [webClientId, settings.text('google.androidClientId'), settings.text('google.iosClientId')].filter(
    (id) => id !== ''
  );
  return { enabled: settings.text('auth.googleEnabled') === 'true' && webClientId !== '', clientIds, webClientId };
}

export type ShopInfo = {
  name: string;
  phone: string | null;
  whatsapp: string | null;
  email: string | null;
  address: string | null;
  hours: string | null;
  privacyPolicyUrl: string | null;
  termsUrl: string | null;
  /** Where the shop is, when the admin set it: the app opens its map pin picker there. */
  location: GeoPoint | null;
};

/** The shop details customers may see. Empty boxes become null so the app can hide them. */
export function shopInfo(settings: SettingsReader): ShopInfo {
  const text = (key: string) => settings.text(key) || null;
  return {
    name: 'DoorKart',
    phone: text('shop.phone'),
    whatsapp: text('shop.whatsapp'),
    email: text('shop.email'),
    address: text('shop.address'),
    hours: text('shop.hours'),
    privacyPolicyUrl: text('shop.privacyPolicyUrl'),
    termsUrl: text('shop.termsUrl'),
    location: shopPoint(settings),
  };
}

/** The shop location setting, or null when either half is missing or not a valid point. */
export function shopPoint(settings: SettingsReader): GeoPoint | null {
  const latitude = settings.text('shop.latitude').trim();
  const longitude = settings.text('shop.longitude').trim();
  return latitude === '' || longitude === '' ? null : validPoint(Number(latitude), Number(longitude));
}

export type AutoCancelConfig = {
  enabled: boolean;
  hours: number;
  /** Orders become eligible only once this much time has also passed since this moment (null: no such limit). */
  since: Date | null;
};

/** Automatic cancellation of unconfirmed orders: on, after 48 hours, unless the shop changed it. */
export function autoCancelConfig(settings: SettingsReader): AutoCancelConfig {
  const hours = Number(settings.text('orders.autoCancelHours'));
  const since = new Date(settings.text(AUTO_CANCEL_SINCE_KEY));
  return {
    enabled: settings.text('orders.autoCancelEnabled') !== 'false',
    hours: Number.isInteger(hours) && hours >= 6 && hours <= 720 ? hours : 48,
    since: Number.isNaN(since.getTime()) ? null : since,
  };
}

export type ReturnPolicy = { customerRequestsEnabled: boolean; windowDays: number };

/** Customer return requests: on, for 7 days after delivery, unless the shop changed it. */
export function returnPolicy(settings: SettingsReader): ReturnPolicy {
  const days = Number(settings.text('returns.windowDays'));
  return {
    customerRequestsEnabled: settings.text('returns.customerRequestsEnabled') !== 'false',
    windowDays: Number.isInteger(days) && days >= 1 && days <= 60 ? days : 7,
  };
}

/** "1.2.0" as [1, 2, 0]; null for anything else. At most three parts, each at most 5 digits. */
export function parseAppVersion(value: string): number[] | null {
  const text = value.trim();
  if (!/^\d{1,5}(\.\d{1,5}){0,2}$/.test(text)) return null;
  const parts = text.split('.').map(Number);
  while (parts.length < 3) parts.push(0);
  return parts;
}

/** -1, 0 or 1, comparing two parsed versions part by part. */
export function compareAppVersions(a: number[], b: number[]): number {
  for (let index = 0; index < 3; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  return 0;
}

/** The oldest customer app version the server still serves, or null when the shop has set none (the default). */
export function customerMinAppVersion(settings: SettingsReader): number[] | null {
  return parseAppVersion(settings.text('app.customerMinVersion'));
}

/**
 * Whether order lines may promise open-box delivery. Off until the doorstep check exists (Phase D): the switch is
 * not in the settings list yet, so nothing can turn it on, and products' open-box settings are only stored.
 */
export function openBoxEnabled(settings: SettingsReader): boolean {
  return settings.text('delivery.openBoxEnabled') === 'true';
}

export function otpExpiryMinutes(settings: SettingsReader): number {
  return Number(settings.text('auth.otpExpiryMinutes')) || 10;
}

export function otpResendCooldownSeconds(settings: SettingsReader): number {
  return Number(settings.text('auth.otpResendCooldownSeconds')) || 60;
}

export function otpMaxAttempts(settings: SettingsReader): number {
  return Number(settings.text('auth.otpMaxAttempts')) || 5;
}

export function registrationVerificationRequired(settings: SettingsReader): boolean {
  return settings.text('auth.registrationOtpEnabled') !== 'false' || settings.text('auth.requireEmailVerification') !== 'false';
}

export function emailSignInEnabled(settings: SettingsReader): boolean {
  return settings.text('auth.emailEnabled') !== 'false' && smtpConfig(settings) !== null;
}
