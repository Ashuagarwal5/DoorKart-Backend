import { Router } from 'express';
import { z } from 'zod';

import type { DeliveryArea } from '../../../generated/prisma/client.js';
import { AppError, conflict, notFound } from '../../../lib/errors.js';
import { sendSuccess } from '../../../lib/http.js';
import { idParamsSchema } from '../../../lib/params.js';
import { isUniqueViolation } from '../../../lib/prisma-errors.js';
import { prisma, type TransactionClient } from '../../../lib/prisma.js';
import { shopLocation } from '../../delivery/serviceability.js';
import { readSettings } from '../../settings/settings.service.js';

/** ₹10,00,000 in paise: a sanity ceiling that catches a stray extra zero, not a business limit. */
const MAX_PAISE = 100_000_000;

/** Integer paise, never a float and never negative. */
const paise = z.number().int().min(0).max(MAX_PAISE);

const pincodeSchema = z
  .string()
  .trim()
  .regex(/^[1-9]\d{5}$/, 'Pincode must be 6 digits');

const areaFields = {
  name: z.string().trim().min(1).max(100),
  /** Older panels send one pincode; it becomes the whole list. */
  pincode: pincodeSchema.nullish().transform((value) => value ?? null),
  /** Every pincode the area serves. One pincode belongs to at most one active area. */
  pincodes: z
    .array(pincodeSchema)
    .max(50, 'At most 50 pincodes per area')
    .refine((list) => new Set(list).size === list.length, 'Each pincode only once'),
  /** Optional straight-line limit from the shop in km; addresses then need a map pin. Needs the shop location. */
  maxDeliveryRadiusKm: z.number().int().min(1, 'From 1 to 100 km').max(100, 'From 1 to 100 km').nullable(),
  deliveryChargePaise: paise,
  // null means "no minimum" / "no free delivery".
  minimumOrderPaise: paise.nullish().transform((value) => value ?? null),
  freeDeliveryThresholdPaise: paise.nullish().transform((value) => value ?? null),
  isActive: z.boolean(),
};

export const createBodySchema = z.strictObject({
  name: areaFields.name,
  pincode: areaFields.pincode.optional(),
  pincodes: areaFields.pincodes.optional(),
  maxDeliveryRadiusKm: areaFields.maxDeliveryRadiusKm.default(null),
  deliveryChargePaise: areaFields.deliveryChargePaise,
  minimumOrderPaise: areaFields.minimumOrderPaise,
  freeDeliveryThresholdPaise: areaFields.freeDeliveryThresholdPaise,
  isActive: areaFields.isActive.default(true),
});

export const updateBodySchema = z
  .strictObject(areaFields)
  .partial()
  .refine((body) => Object.keys(body).length > 0, { message: 'Send at least one field to change' });

type AreaWithPincodes = DeliveryArea & { pincodes: { pincode: string }[] };

/** The area's pincodes: its list, or (an area saved before lists existed) its single pincode. */
function pincodesOf(area: AreaWithPincodes): string[] {
  if (area.pincodes.length > 0) return area.pincodes.map((row) => row.pincode);
  return area.pincode ? [area.pincode] : [];
}

function toAdminArea(area: AreaWithPincodes) {
  const pincodes = pincodesOf(area);
  return {
    id: area.id,
    name: area.name,
    // The first pincode, for older panels and apps.
    pincode: pincodes[0] ?? null,
    pincodes,
    maxDeliveryRadiusKm: area.maxDeliveryRadiusKm,
    deliveryChargePaise: area.deliveryChargePaise,
    minimumOrderPaise: area.minimumOrderPaise,
    freeDeliveryThresholdPaise: area.freeDeliveryThresholdPaise,
    isActive: area.isActive,
    createdAt: area.createdAt,
    updatedAt: area.updatedAt,
  };
}

const withPincodes = { pincodes: { orderBy: { createdAt: 'asc' as const } } };

async function assertNameFree(name: string, exceptId?: string) {
  const taken = await prisma.deliveryArea.findFirst({
    where: { name, ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: { id: true },
  });
  if (taken) {
    throw conflict('DUPLICATE_NAME', `There is already a delivery area called "${name}".`);
  }
}

function translateUniqueViolation(error: unknown): never {
  if (isUniqueViolation(error, 'name')) {
    throw conflict('DUPLICATE_NAME', 'There is already a delivery area with that name.');
  }
  throw error;
}

/**
 * Saves an area's pincodes and checks the rules that span areas, one save at a time (an advisory lock):
 * a pincode belongs to at most one active area, and a delivery radius needs the shop location.
 */
async function saveRules(
  tx: TransactionClient,
  areaId: string,
  state: { isActive: boolean; maxDeliveryRadiusKm: number | null },
  pincodes: string[] | undefined,
  /** Only a change of pincodes, or switching the area on, can create an overlap: other edits never refuse over one. */
  checkOverlap: boolean
) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext('delivery-area-pincodes'))::text`;
  if (state.maxDeliveryRadiusKm !== null && shopLocation(await readSettings()) === null) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Set the shop location first.', [
      { field: 'maxDeliveryRadiusKm', message: 'A radius is measured from the shop: set the shop location in Settings first.' },
    ]);
  }
  if (pincodes !== undefined) {
    await tx.deliveryAreaPincode.deleteMany({ where: { areaId } });
    if (pincodes.length > 0) await tx.deliveryAreaPincode.createMany({ data: pincodes.map((pincode) => ({ areaId, pincode })) });
    await tx.deliveryArea.update({ where: { id: areaId }, data: { pincode: pincodes[0] ?? null } });
  }
  if (!state.isActive || !checkOverlap) return;
  const mine = pincodesOf(await tx.deliveryArea.findUniqueOrThrow({ where: { id: areaId }, include: withPincodes }));
  if (mine.length === 0) return;
  const clash = await tx.deliveryArea.findFirst({
    where: { id: { not: areaId }, isActive: true, OR: [{ pincode: { in: mine } }, { pincodes: { some: { pincode: { in: mine } } } }] },
    include: withPincodes,
  });
  if (clash) {
    const taken = pincodesOf(clash).filter((pincode) => mine.includes(pincode));
    throw conflict('DUPLICATE_PINCODE', `${taken.join(', ')} is already served by "${clash.name}". Remove it there first, or switch that area off.`, { areaId: clash.id, pincodes: taken });
  }
}

export const adminDeliveryAreasRouter = Router();

/** All areas, inactive ones included. */
adminDeliveryAreasRouter.get('/', async (_req, res) => {
  const areas = await prisma.deliveryArea.findMany({ orderBy: [{ isActive: 'desc' }, { name: 'asc' }], include: withPincodes });
  sendSuccess(res, areas.map(toAdminArea));
});

adminDeliveryAreasRouter.post('/', async (req, res) => {
  const { pincode, pincodes, ...body } = createBodySchema.parse(req.body);
  await assertNameFree(body.name);
  const list = pincodes ?? (pincode ? [pincode] : []);
  try {
    const id = await prisma.$transaction(async (tx) => {
      const created = await tx.deliveryArea.create({ data: { ...body, pincode: list[0] ?? null } });
      await saveRules(tx, created.id, body, list, true);
      return created.id;
    });
    sendSuccess(res, toAdminArea(await prisma.deliveryArea.findUniqueOrThrow({ where: { id }, include: withPincodes })), 201);
  } catch (error) {
    translateUniqueViolation(error);
  }
});

/**
 * Areas are never deleted (past orders refer to them): set `isActive` to false and the
 * shop stops accepting new orders for it. Changed charges apply to new orders only; an
 * order already placed keeps the charge it was given.
 */
adminDeliveryAreasRouter.patch('/:id', async (req, res) => {
  const { id } = idParamsSchema.parse(req.params);
  const { pincode, pincodes, ...body } = updateBodySchema.parse(req.body);

  const existing = await prisma.deliveryArea.findUnique({ where: { id }, select: { name: true } });
  if (!existing) {
    throw notFound('DELIVERY_AREA_NOT_FOUND', 'This delivery area does not exist.');
  }
  if (body.name !== undefined && body.name !== existing.name) {
    await assertNameFree(body.name, id);
  }
  const list = pincodes ?? (pincode !== undefined ? (pincode ? [pincode] : []) : undefined);

  try {
    await prisma.$transaction(async (tx) => {
      const updated = await tx.deliveryArea.update({ where: { id }, data: body });
      await saveRules(tx, id, updated, list, list !== undefined || body.isActive === true);
    });
    sendSuccess(res, toAdminArea(await prisma.deliveryArea.findUniqueOrThrow({ where: { id }, include: withPincodes })));
  } catch (error) {
    translateUniqueViolation(error);
  }
});
