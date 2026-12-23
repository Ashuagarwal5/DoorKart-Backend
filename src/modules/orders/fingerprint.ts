import { createHash } from 'node:crypto';

import type { CreateOrderInput } from './orders.schemas.js';

/** Bump when the canonical form changes; old fingerprints then stop matching on purpose. */
const FINGERPRINT_VERSION = 'v1';

function byProductId(a: [string, number], b: [string, number]): number {
  // Plain code-unit comparison: the same order on every machine and locale.
  return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
}

/**
 * A SHA-256 of what the customer asked to buy: who, where, from which area, which
 * products and how many, and how they pay. Two requests with the same fingerprint are
 * the same purchase intent.
 *
 * It runs on the validated input, so formatting differences that validation already
 * erases (a "+91 98765 43210" and a "9876543210", a blank and a missing address line 2)
 * produce the same value, and the order of the items is irrelevant. It leaves out
 * everything the server decides (prices, totals, order number, token, timestamps) and the
 * clientRequestId itself, which is what the fingerprint is checked against.
 */
export function createRequestFingerprint(input: CreateOrderInput): string {
  const purchase = purchaseFingerprint(input);
  // The coupon is part of what was asked for. Without one the fingerprint is exactly what it always was.
  return input.couponCode === undefined ? purchase : createHash('sha256').update(JSON.stringify(['v4-coupon', purchase, input.couponCode])).digest('hex');
}

function purchaseFingerprint(input: CreateOrderInput): string {
  const { customer, address } = input;

  // Requests using the Phase C address (no area picked, a state, instructions or a pin) hash all of it. Requests in
  // the older shape keep exactly their old fingerprint, so retries of orders placed before still match.
  const usesNewAddress = input.deliveryAreaId === undefined || address.state != null || address.deliveryInstructions != null || address.latitude !== undefined;
  if (usesNewAddress) {
    return createHash('sha256').update(JSON.stringify([
      'v3-address',
      [customer.fullName, customer.mobile],
      [address.addressLine1, address.addressLine2, address.landmark, address.city, address.pincode, address.state ?? null, address.deliveryInstructions ?? null, address.latitude ?? null, address.longitude ?? null, ...(address.pinPincode ? [address.pinPincode] : [])],
      input.deliveryAreaId ?? null,
      input.items.map((item) => [item.productId, item.variantId ?? null, item.quantity]).sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y))),
      input.paymentMethod,
    ])).digest('hex');
  }

  // Arrays in a fixed order, not objects: no key-order ambiguity, and JSON escaping keeps
  // the fields from running into each other.
  const canonical = JSON.stringify([
    input.items.some(item => item.variantId) ? 'v2-packs' : FINGERPRINT_VERSION,
    [customer.fullName, customer.mobile],
    [address.addressLine1, address.addressLine2, address.landmark, address.city, address.pincode],
    input.deliveryAreaId,
    input.items.some(item => item.variantId)
      ? input.items.map(item => [item.productId, item.variantId ?? null, item.quantity]).sort((a,b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
      : input.items.map((item): [string, number] => [item.productId, item.quantity]).sort(byProductId),
    input.paymentMethod,
  ]);

  return createHash('sha256').update(canonical).digest('hex');
}
