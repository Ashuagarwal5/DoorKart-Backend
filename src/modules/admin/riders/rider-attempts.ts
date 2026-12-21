import { createHash } from 'node:crypto';

import type { prisma, TransactionClient } from '../../../lib/prisma.js';

/**
 * Attempt keys: an opaque fingerprint of the state of a delivery or pickup that a rider's action was made against.
 * The rider app gets it with the task (`/today`) and sends it back with the action; the server refuses an action
 * whose key no longer matches (TASK_CHANGED), so a late or repeated request can never land on a newer attempt.
 *
 * A key is built from the task's rider and from how many rows the task has in tables that are only ever added to:
 *   - delivery: status history, payments, rider assignments of the order;
 *   - pickup:   return-case events and rider assignments of the case, and payments of its order (the refund at the
 *               door depends on what the customer paid).
 * Every change that matters adds at least one of those rows (a status change, a reopened delivery, a payment, a
 * reversed or undone collection, an assignment, a reschedule, a missed pickup...), and payments and assignments
 * are protected against edits and deletes by database triggers, so a count only grows and an earlier key can never
 * come back. Counts are used rather than "the latest row" because row timestamps are taken at the start of their
 * transaction and can be out of order when two changes wait for the same order lock. Every writer of these rows
 * locks the order first, so a key read inside an action, under that lock, is exact.
 */

type Client = TransactionClient | typeof prisma;
const VERSION = 'a1';

function attemptKey(parts: Array<string | number | null>): string {
  const material = parts.map((part) => (part === null ? '-' : String(part))).join('|');
  return `${VERSION}.${createHash('sha256').update(material).digest('hex').slice(0, 32)}`;
}

function countMap<K extends string>(rows: Array<{ [key in K]: string | null } & { _count: { _all: number } }>, field: K) {
  const map = new Map<string, number>();
  for (const row of rows) {
    const id = row[field];
    if (id) map.set(id, row._count._all);
  }
  return map;
}

/** Attempt keys of several deliveries at once (by order id). */
export async function deliveryAttemptKeys(client: Client, orders: Array<{ id: string; riderId: string | null }>) {
  const ids = orders.map((order) => order.id);
  if (ids.length === 0) return new Map<string, string>();
  const statuses = await client.orderStatusHistory.groupBy({ by: ['orderId'], where: { orderId: { in: ids } }, _count: { _all: true } });
  const payments = await client.orderPayment.groupBy({ by: ['orderId'], where: { orderId: { in: ids } }, _count: { _all: true } });
  const assignments = await client.riderAssignment.groupBy({ by: ['orderId'], where: { orderId: { in: ids } }, _count: { _all: true } });
  const [statusCount, paymentCount, assignmentCount] = [countMap(statuses, 'orderId'), countMap(payments, 'orderId'), countMap(assignments, 'orderId')];
  return new Map(orders.map((order) => [
    order.id,
    attemptKey(['delivery', order.id, order.riderId, statusCount.get(order.id) ?? 0, paymentCount.get(order.id) ?? 0, assignmentCount.get(order.id) ?? 0]),
  ]));
}

/** Attempt keys of several pickups at once (by return case id). */
export async function pickupAttemptKeys(client: Client, cases: Array<{ id: string; orderId: string; pickupRiderId: string | null }>) {
  const ids = cases.map((row) => row.id);
  if (ids.length === 0) return new Map<string, string>();
  const orderIds = [...new Set(cases.map((row) => row.orderId))];
  const events = await client.returnCaseEvent.groupBy({ by: ['caseId'], where: { caseId: { in: ids } }, _count: { _all: true } });
  const assignments = await client.riderAssignment.groupBy({ by: ['returnCaseId'], where: { returnCaseId: { in: ids } }, _count: { _all: true } });
  const payments = await client.orderPayment.groupBy({ by: ['orderId'], where: { orderId: { in: orderIds } }, _count: { _all: true } });
  const [eventCount, assignmentCount, paymentCount] = [countMap(events, 'caseId'), countMap(assignments, 'returnCaseId'), countMap(payments, 'orderId')];
  return new Map(cases.map((row) => [
    row.id,
    attemptKey(['pickup', row.id, row.pickupRiderId, eventCount.get(row.id) ?? 0, assignmentCount.get(row.id) ?? 0, paymentCount.get(row.orderId) ?? 0]),
  ]));
}

export async function deliveryAttemptKey(client: Client, order: { id: string; riderId: string | null }) {
  return (await deliveryAttemptKeys(client, [order])).get(order.id)!;
}

export async function pickupAttemptKey(client: Client, row: { id: string; orderId: string; pickupRiderId: string | null }) {
  return (await pickupAttemptKeys(client, [row])).get(row.id)!;
}
