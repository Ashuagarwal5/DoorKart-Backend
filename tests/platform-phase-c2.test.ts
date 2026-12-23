import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';

import { riderToday } from '../src/modules/admin/riders/riders.service.js';
import {
  advance, app, createTestAdmin, createTestBuyer, orderPayload, prisma, resetDatabase, seedFixtures, signIn,
  type AdminAgent, type Fixtures,
} from './helpers.js';

let fixtures: Fixtures;
let admin: AdminAgent;
let buyer: Awaited<ReturnType<typeof createTestBuyer>>;
const PIN = { latitude: 26.9389, longitude: 75.7873 };

beforeEach(async () => {
  await resetDatabase();
  fixtures = await seedFixtures();
  await createTestAdmin();
  admin = await signIn();
  buyer = await createTestBuyer();
});

/** An order placed by address (no area picked) for the fixtures' 226001: two pencils, above the first area's Rs 200 minimum. */
const place = (address: object) => {
  const payload = orderPayload({ deliveryAreaId: '', items: [{ productId: fixtures.products.pencil.id, quantity: 2 }] }) as Record<string, unknown> & { address: object };
  delete payload.deliveryAreaId;
  payload.address = { ...payload.address, ...address };
  return request(app).post('/api/v1/orders').auth(buyer.token, { type: 'bearer' }).send(payload);
};
const detail = async (orderNumber: string) => {
  const order = await prisma.order.findUniqueOrThrow({ where: { orderNumber } });
  return (await admin.get(`/api/v1/admin/orders/${order.id}`)).body.data;
};

describe('the map pin on orders', () => {
  it('flags a pin whose pincode differs from the typed one, for staff to double-check', async () => {
    const differs = await place({ ...PIN, pinPincode: '302019' });
    expect(differs.status).toBe(201);
    expect(await detail(differs.body.data.orderNumber)).toMatchObject({ pinPincodeMismatch: true, deliveryAddress: { latitude: PIN.latitude, longitude: PIN.longitude } });
    const matches = await place({ ...PIN, pinPincode: '226001' });
    expect((await detail(matches.body.data.orderNumber)).pinPincodeMismatch).toBe(false);
    // The phone could not read a pincode: nothing to compare.
    const unknown = await place({ ...PIN });
    expect((await detail(unknown.body.data.orderNumber)).pinPincodeMismatch).toBe(false);
  });

  it('refuses a pin pincode without a pin, and half a pin', async () => {
    expect((await place({ pinPincode: '226001' })).status).toBe(400);
    expect((await place({ latitude: PIN.latitude })).status).toBe(400);
  });
});

describe('the rider task', () => {
  it('carries the delivery note and the pin for navigation', async () => {
    const placed = await place({ ...PIN, deliveryInstructions: 'Ring twice, blue gate' });
    const order = await prisma.order.findUniqueOrThrow({ where: { orderNumber: placed.body.data.orderNumber } });
    const rider = await createTestAdmin({ email: 'rider@example.test', name: 'Ravi', role: 'RIDER' });
    await advance(admin, order.id, ['CONFIRMED', 'PACKED']);
    const assigned = await admin.post(`/api/v1/admin/orders/${order.id}/rider`).send({ riderId: rider.id, requestId: randomUUID() });
    expect(assigned.status).toBe(200);
    const today = await riderToday(rider.id);
    expect(today.deliveries[0]).toMatchObject({ deliveryInstructions: 'Ring twice, blue gate', latitude: PIN.latitude, longitude: PIN.longitude, pinPincodeMismatch: false });
  });
});
