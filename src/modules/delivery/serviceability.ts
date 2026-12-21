import type { DeliveryArea, LocationCheck } from '../../generated/prisma/client.js';
import { conflict, notFound, unprocessable } from '../../lib/errors.js';
import { distanceKm, type GeoPoint, validPoint } from '../../lib/geo.js';
import type { TransactionClient } from '../../lib/prisma.js';
import type { SettingsReader } from '../settings/settings.service.js';

/**
 * Whether DoorKart delivers to an address, decided here and nowhere else (orders, quotes, saved addresses and the
 * "do you deliver here?" check all use it). The customer types their own address; the server finds the area:
 *
 * 1. The pincode picks the active area that serves it: its pincode list, or (for areas saved before lists existed)
 *    its single pincode. None: ADDRESS_NOT_SERVICEABLE.
 * 2. An area with a maximum delivery radius also needs the map pin within that straight-line distance of the shop.
 *    A pin outside it: ADDRESS_NOT_SERVICEABLE. No pin: the order is taken but waits for a phone check
 *    (locationCheck PENDING). A pin is customer-given information, never proof that it lies in the pincode.
 */

export type ServiceArea = Pick<DeliveryArea, 'id' | 'name' | 'deliveryChargePaise' | 'minimumOrderPaise' | 'freeDeliveryThresholdPaise' | 'maxDeliveryRadiusKm' | 'isActive'>;

/** The shop's own location (Settings, shop.latitude / shop.longitude), or null while not set. */
export function shopLocation(settings: SettingsReader): GeoPoint | null {
  const latitude = settings.text('shop.latitude').trim();
  const longitude = settings.text('shop.longitude').trim();
  if (latitude === '' || longitude === '') return null;
  return validPoint(Number(latitude), Number(longitude));
}

/** The active areas serving a pincode, in a stable order (normally one: saving an area refuses a second). */
export async function areasServing(client: TransactionClient, pincode: string): Promise<ServiceArea[]> {
  return client.deliveryArea.findMany({
    where: { isActive: true, OR: [{ pincode }, { pincodes: { some: { pincode } } }] },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  });
}

export type Serviceability = {
  area: ServiceArea;
  /** PENDING when the area needs a pin and none was given (or the shop location is missing). */
  locationCheck: LocationCheck;
  /** Straight-line km from the shop, when both are known. */
  distanceKm: number | null;
};

const NOT_SERVED = 'We do not deliver to this pincode yet. Check the pincode, or call the shop.';
const OUTSIDE_RADIUS = 'This address is outside our delivery distance. Check the map pin, or call the shop.';

/**
 * The area for an address, refused when DoorKart does not deliver there. `deliveryAreaId` comes from app versions
 * that still pick an area: it must then serve the pincode, with the same errors as before.
 */
export async function resolveDeliveryArea(
  client: TransactionClient,
  input: { pincode: string; pin: GeoPoint | null; deliveryAreaId?: string | null },
  shop: GeoPoint | null
): Promise<Serviceability> {
  const serving = await areasServing(client, input.pincode);
  let area: ServiceArea | undefined;
  if (input.deliveryAreaId) {
    area = serving.find((candidate) => candidate.id === input.deliveryAreaId);
    if (!area) {
      const chosen = await client.deliveryArea.findUnique({ where: { id: input.deliveryAreaId } });
      if (!chosen) throw notFound('DELIVERY_AREA_NOT_FOUND', 'This delivery area does not exist.');
      if (!chosen.isActive) throw conflict('DELIVERY_AREA_UNAVAILABLE', `We no longer deliver to ${chosen.name}.`);
      throw unprocessable(
        'DELIVERY_PINCODE_UNSUPPORTED',
        'Delivery is unavailable for this pincode in the selected area. Check your address or choose another delivery area.'
      );
    }
  } else {
    area = serving[0];
    if (!area) throw unprocessable('ADDRESS_NOT_SERVICEABLE', NOT_SERVED, { reason: 'NOT_SERVED' });
  }
  const distance = shop && input.pin ? distanceKm(shop, input.pin) : null;
  if (area.maxDeliveryRadiusKm === null) return { area, locationCheck: 'NOT_NEEDED', distanceKm: distance };
  if (distance === null) return { area, locationCheck: 'PENDING', distanceKm: null };
  if (distance > area.maxDeliveryRadiusKm) {
    throw unprocessable('ADDRESS_NOT_SERVICEABLE', OUTSIDE_RADIUS, { reason: 'OUTSIDE_RADIUS', maxDeliveryRadiusKm: area.maxDeliveryRadiusKm });
  }
  return { area, locationCheck: 'NOT_NEEDED', distanceKm: distance };
}

/** A pin from request fields: both numbers or neither (the request schemas already require that). */
export function pinOf(input: { latitude?: number | null; longitude?: number | null }): GeoPoint | null {
  return input.latitude != null && input.longitude != null ? validPoint(input.latitude, input.longitude) : null;
}
