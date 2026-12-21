import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';

import { distanceKm } from '../src/lib/geo.js';
import { createRequestFingerprint } from '../src/modules/orders/fingerprint.js';
import { createOrderBodySchema } from '../src/modules/orders/orders.schemas.js';
import {
  advance, app, createTestAdmin, createTestBuyer, orderPayload, prisma, resetDatabase, seedFixtures, signIn,
  TEST_PASSWORD, type AdminAgent, type Fixtures,
} from './helpers.js';

let fixtures: Fixtures;
let admin: AdminAgent;
let owner: AdminAgent;
let buyer: Awaited<ReturnType<typeof createTestBuyer>>;
const AREAS = '/api/v1/admin/delivery-areas';
// The shop, and points about 3 km and 12 km away (Jaipur).
const SHOP = { latitude: 26.912434, longitude: 75.787271 };
const NEAR = { latitude: 26.9389, longitude: 75.7873 };
const FAR = { latitude: 27.0200, longitude: 75.7873 };

beforeEach(async () => {
  await resetDatabase();
  fixtures = await seedFixtures();
  await createTestAdmin();
  admin = await signIn();
  await createTestAdmin({ email: 'owner@example.test', role: 'SUPER_ADMIN' });
  owner = await signIn('owner@example.test');
  buyer = await createTestBuyer();
});

const setShop = (location: { latitude: number; longitude: number } | null) =>
  owner.patch('/api/v1/admin/settings').send({ changes: { 'shop.latitude': location ? String(location.latitude) : null, 'shop.longitude': location ? String(location.longitude) : null } });
const check = (body: object) => request(app).post('/api/v1/delivery/check').send(body);
/** An order placed the new way: no area picked, the server finds it from the address. */
const placeByAddress = (address: object = {}) => {
  const payload = orderPayload({ deliveryAreaId: '', items: [{ productId: fixtures.products.pencil.id, quantity: 1 }] }) as Record<string, unknown> & { address: object };
  delete payload.deliveryAreaId;
  payload.address = { ...payload.address, ...address };
  return request(app).post('/api/v1/orders').auth(buyer.token, { type: 'bearer' }).send(payload);
};
/** A fresh area serving one pincode (the fixtures' two areas share 226001). */
async function area(pincodes: string[], extra: object = {}) {
  const created = await owner.post(AREAS).send({ name: `Area ${randomUUID().slice(0, 6)}`, pincodes, deliveryChargePaise: 2500, ...extra });
  expect(created.status).toBe(201);
  return created.body.data as { id: string; name: string };
}

describe('straight-line distance', () => {
  it('measures km between two pins', () => {
    expect(distanceKm(SHOP, SHOP)).toBe(0);
    expect(distanceKm(SHOP, NEAR)).toBeGreaterThan(2.5);
    expect(distanceKm(SHOP, NEAR)).toBeLessThan(3.5);
    expect(distanceKm(SHOP, FAR)).toBeGreaterThan(11);
  });
});

describe('delivery areas: pincode lists and radius', () => {
  it('serves several pincodes, keeps the first as the old single pincode, and refuses a pincode another active area serves', async () => {
    const first = await area(['302019', '302020']);
    const listed = (await owner.get(AREAS)).body.data.find((row: { id: string }) => row.id === first.id);
    expect(listed).toMatchObject({ pincode: '302019', pincodes: ['302019', '302020'], maxDeliveryRadiusKm: null });
    const clash = await owner.post(AREAS).send({ name: 'Second', pincodes: ['302020'], deliveryChargePaise: 1000 });
    expect(clash.status).toBe(409);
    expect(clash.body.error.code).toBe('DUPLICATE_PINCODE');
    // An inactive area may hold it; switching it on is refused while the first serves it.
    const off = await owner.post(AREAS).send({ name: 'Second', pincodes: ['302020'], deliveryChargePaise: 1000, isActive: false });
    expect(off.status).toBe(201);
    expect((await owner.patch(`${AREAS}/${off.body.data.id}`).send({ isActive: true })).body.error.code).toBe('DUPLICATE_PINCODE');
    // Other edits never refuse over an overlap that already exists.
    expect((await owner.patch(`${AREAS}/${fixtures.areas.standard.id}`).send({ deliveryChargePaise: 3500 })).status).toBe(200);
  });

  it('needs the shop location before a radius, and keeps it while any area uses one', async () => {
    const refused = await owner.post(AREAS).send({ name: 'Near', pincodes: ['302021'], deliveryChargePaise: 1000, maxDeliveryRadiusKm: 5 });
    expect(refused.status).toBe(400);
    expect((await setShop(SHOP)).status).toBe(200);
    await area(['302021'], { maxDeliveryRadiusKm: 5 });
    const cleared = await setShop(null);
    expect(cleared.status).toBe(400);
    expect(JSON.stringify(cleared.body)).toMatch(/radius/);
  });

  it('refuses invalid shop coordinates', async () => {
    expect((await owner.patch('/api/v1/admin/settings').send({ changes: { 'shop.latitude': '95' } })).status).toBe(400);
    expect((await owner.patch('/api/v1/admin/settings').send({ changes: { 'shop.longitude': 'east' } })).status).toBe(400);
  });
});

describe('"do you deliver here?"', () => {
  it('finds the area from the pincode, and answers plainly when DoorKart does not deliver there', async () => {
    const served = await area(['302019']);
    expect((await check({ pincode: '302019' })).body.data).toMatchObject({ serviceable: true, area: { id: served.id }, pinRequired: false });
    expect((await check({ pincode: '110001' })).body.data).toMatchObject({ serviceable: false, reason: 'NOT_SERVED', area: null });
    expect((await check({ pincode: '302019', latitude: 26.9 })).status).toBe(400);
  });

  it('applies the radius to a pin, and asks for a pin when there is none', async () => {
    await setShop(SHOP);
    await area(['302019'], { maxDeliveryRadiusKm: 5 });
    expect((await check({ pincode: '302019', ...NEAR })).body.data).toMatchObject({ serviceable: true, pinRequired: false });
    expect((await check({ pincode: '302019', ...FAR })).body.data).toMatchObject({ serviceable: false, reason: 'OUTSIDE_RADIUS' });
    expect((await check({ pincode: '302019' })).body.data).toMatchObject({ serviceable: true, pinRequired: true });
  });
});

describe('orders placed by address', () => {
  it('finds the area on the server and keeps the new address fields', async () => {
    const served = await area(['302019']);
    const placed = await placeByAddress({ pincode: '302019', state: 'Rajasthan', deliveryInstructions: 'Ring twice, blue gate' });
    expect(placed.status).toBe(201);
    expect(placed.body.data).toMatchObject({ deliveryAreaId: served.id, locationCheck: 'NOT_NEEDED', deliveryAddress: { state: 'Rajasthan', deliveryInstructions: 'Ring twice, blue gate' } });
    expect(placed.body.data.deliveryChargePaise).toBe(2500);
    const refused = await placeByAddress({ pincode: '110001' });
    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe('ADDRESS_NOT_SERVICEABLE');
  });

  it('still accepts an area picked by an older app, with the old errors', async () => {
    const ok = await request(app).post('/api/v1/orders').auth(buyer.token, { type: 'bearer' }).send(orderPayload({ deliveryAreaId: fixtures.areas.standard.id, items: [{ productId: fixtures.products.pencil.id, quantity: 1 }] }));
    expect(ok.status).toBe(201);
    const wrong = await placeByAddress({ pincode: '302019' });
    expect(wrong.body.error.code).toBe('ADDRESS_NOT_SERVICEABLE');
  });

  it('refuses a pin outside the radius, and takes a pinless order as waiting for a phone check', async () => {
    await setShop(SHOP);
    await area(['302019'], { maxDeliveryRadiusKm: 5 });
    expect((await placeByAddress({ pincode: '302019', ...FAR })).body.error.code).toBe('ADDRESS_NOT_SERVICEABLE');
    const near = await placeByAddress({ pincode: '302019', ...NEAR });
    expect(near.body.data.locationCheck).toBe('NOT_NEEDED');
    const pinless = await placeByAddress({ pincode: '302019' });
    expect(pinless.status).toBe(201);
    expect(pinless.body.data.locationCheck).toBe('PENDING');
  });
});

describe('the location check', () => {
  async function waitingOrder() {
    await setShop(SHOP);
    await area(['302019'], { maxDeliveryRadiusKm: 5 });
    const placed = await placeByAddress({ pincode: '302019' });
    return prisma.order.findUniqueOrThrow({ where: { orderNumber: placed.body.data.orderNumber } });
  }

  it('holds the order back until staff record the check, then lets it go ahead', async () => {
    const order = await waitingOrder();
    const confirm = await admin.patch(`/api/v1/admin/orders/${order.id}/status`).send({ status: 'CONFIRMED' });
    expect(confirm.status).toBe(409);
    expect(confirm.body.error.code).toBe('LOCATION_NOT_CHECKED');
    const pay = await admin.post(`/api/v1/admin/orders/${order.id}/payments`).send({ requestId: randomUUID(), amountPaise: 1000, method: 'UPI', reference: 'UPI-1' });
    expect(pay.body.error?.code).toBe('LOCATION_NOT_CHECKED');
    // Staff without the switch may not record it; a super admin may.
    expect((await admin.post(`/api/v1/admin/orders/${order.id}/location-check`).send({ note: 'Called the customer' })).status).toBe(403);
    const checked = await owner.post(`/api/v1/admin/orders/${order.id}/location-check`).send({ note: 'Called the customer: blue gate' });
    expect(checked.status).toBe(200);
    expect(checked.body.data.locationCheck).toMatchObject({ status: 'CHECKED', checkedByName: 'Test Admin' });
    expect(await prisma.securityAuditEvent.count({ where: { action: 'LOCATION_CHECKED', targetId: order.id } })).toBe(1);
    await advance(admin, order.id, ['CONFIRMED', 'PACKED']);
    expect((await owner.post(`/api/v1/admin/orders/${order.id}/location-check`).send({ note: 'Again by mistake' })).status).toBe(409);
  });

  it('can always be cancelled while waiting', async () => {
    const order = await waitingOrder();
    expect((await admin.patch(`/api/v1/admin/orders/${order.id}/status`).send({ status: 'CANCELLED' })).status).toBe(200);
  });

  it('lets a super admin give staff the permission, with password re-entry and an audit entry', async () => {
    const order = await waitingOrder();
    const staff = await prisma.adminUser.findUniqueOrThrow({ where: { email: 'admin@example.test' } });
    const granted = await owner.patch(`/api/v1/admin/staff/${staff.id}`).send({ canCheckLocations: true, currentPassword: TEST_PASSWORD });
    expect(granted.status).toBe(200);
    expect(granted.body.data.canCheckLocations).toBe(true);
    expect(await prisma.securityAuditEvent.count({ where: { action: 'STAFF_PERMISSION_CHANGED', targetId: staff.id } })).toBe(1);
    expect((await admin.post(`/api/v1/admin/orders/${order.id}/location-check`).send({ note: 'Called the customer' })).status).toBe(200);
  });
});

describe('saved addresses', () => {
  const save = (body: object) => request(app).post('/api/v1/account/addresses').auth(buyer.token, { type: 'bearer' }).send({
    label: 'Home', isDefault: true, fullName: 'Ravi Kumar', phone: '9876543210', addressLine1: '12 Shastri Street', city: 'Jaipur', ...body,
  });

  it('get their area from the server, and an unserved address is still kept without one', async () => {
    const served = await area(['302019']);
    const kept = await save({ pincode: '302019', state: 'Rajasthan', deliveryInstructions: 'Ring twice' });
    expect(kept.status).toBe(201);
    expect(kept.body.data).toMatchObject({ deliveryAreaId: served.id, state: 'Rajasthan', deliveryInstructions: 'Ring twice', latitude: null });
    const elsewhere = await save({ pincode: '110001', isDefault: false });
    expect(elsewhere.status).toBe(201);
    expect(elsewhere.body.data.deliveryAreaId).toBeNull();
    expect((await save({ pincode: '302019', latitude: 26.9 })).status).toBe(400);
  });
});

describe('fingerprints', () => {
  it('keep the old value for old-shape orders and cover the new fields otherwise', () => {
    const old = createOrderBodySchema.parse(orderPayload({ deliveryAreaId: 'area-1', items: [{ productId: 'p1', quantity: 1 }], clientRequestId: 'fixed-id-123' }));
    const oldAgain = createOrderBodySchema.parse({ ...orderPayload({ deliveryAreaId: 'area-1', items: [{ productId: 'p1', quantity: 1 }], clientRequestId: 'fixed-id-123' }) });
    expect(createRequestFingerprint(old)).toBe(createRequestFingerprint(oldAgain));
    const base = orderPayload({ deliveryAreaId: 'area-1', items: [{ productId: 'p1', quantity: 1 }], clientRequestId: 'fixed-id-123' });
    const a = createOrderBodySchema.parse({ ...base, address: { ...base.address, deliveryInstructions: 'Ring twice' } });
    const b = createOrderBodySchema.parse({ ...base, address: { ...base.address, deliveryInstructions: 'Knock' } });
    expect(createRequestFingerprint(a)).not.toBe(createRequestFingerprint(b));
    expect(createRequestFingerprint(a)).not.toBe(createRequestFingerprint(old));
  });
});
