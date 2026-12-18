import type { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../lib/prisma.js';
import { describeError } from '../../lib/safe-log.js';
import { emitOrderStatusEvent } from '../notifications/emitters.js';
import { autoCancelConfig, readSettings } from '../settings/settings.service.js';
import { releaseReservations } from './order-lifecycle.js';

/**
 * Automatic cancellation of unconfirmed orders. An order waiting for the shop's confirmation holds its
 * stock; one the shop never gets to (or a fake one) would hold it for ever. After the time set in Settings
 * (48 hours unless changed) such an order is cancelled exactly as the shop would cancel it: its stock is
 * released, the history says why, and the customer is notified.
 *
 * Never cancelled automatically: an order with any money recorded against it (now or ever, even if it was
 * later refunded or reversed). Those need a person.
 *
 * Safe to run on several servers at once and to repeat:
 *  - each order is cancelled in its own transaction, after taking the order's row lock with SKIP LOCKED.
 *    That is the lock payment recording and return cases take, so an order someone is working on right now
 *    (confirming it, recording a payment, another server's sweep) is left for the next run;
 *  - the status change re-checks every condition in the UPDATE itself, so of any two attempts exactly one
 *    changes the order, and only that one releases stock, writes history and queues the notification
 *    (whose de-duplication key is that history entry);
 *  - a payment recorded first stops the cancellation; a payment tried after it is refused, as for any
 *    cancelled order, so money can never be attached to an order this cancelled.
 */

const SWEEP_MS = 10 * 60 * 1000;
/** Orders handled per run. A run every 10 minutes handles 300 an hour, far beyond a local shop's needs. */
const BATCH_SIZE = 50;

export function autoCancelNote(hours: number): string {
  return `Cancelled automatically: the shop did not confirm it within ${hours} hours.`;
}

/** Still waiting for confirmation, placed before the cutoff, and no money ever recorded. */
function eligibleWhere(cutoff: Date) {
  return {
    orderStatus: 'PLACED',
    paymentStatus: 'PENDING',
    amountPaidPaise: 0,
    createdAt: { lt: cutoff },
    payments: { none: {} },
  } satisfies Prisma.OrderWhereInput;
}

async function cancelOne(orderId: string, cutoff: Date, hours: number, now: Date): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Order" WHERE "id" = ${orderId} FOR UPDATE SKIP LOCKED`;
    if (locked.length === 0) return false;
    const { count } = await tx.order.updateMany({
      where: { id: orderId, ...eligibleWhere(cutoff) },
      data: { orderStatus: 'CANCELLED', cancelledAt: now },
    });
    if (count === 0) return false;

    const note = autoCancelNote(hours);
    const items = await tx.orderItem.findMany({
      where: { orderId },
      select: { productId: true, quantity: true, components: { select: { productId: true, unitsPerPack: true } } },
    });
    await releaseReservations(tx, orderId, items, undefined, note);
    const history = await tx.orderStatusHistory.create({
      data: { orderId, status: 'CANCELLED', note, isAutomatic: true },
    });
    await emitOrderStatusEvent(tx, orderId, 'CANCELLED', history.id);
    return true;
  });
}

/**
 * One run: cancels up to BATCH_SIZE eligible orders, oldest first, and returns how many it cancelled.
 * Nothing happens while the setting is off, or until the full time has passed since the feature was
 * deployed or its setting last changed (so neither cancels orders that were already waiting).
 */
export async function cancelStaleOrders(now: Date = new Date()): Promise<number> {
  const config = autoCancelConfig(await readSettings());
  if (!config.enabled) return 0;
  const cutoff = new Date(now.getTime() - config.hours * 60 * 60 * 1000);
  if (config.since && config.since > cutoff) return 0;

  const candidates = await prisma.order.findMany({
    where: eligibleWhere(cutoff),
    select: { id: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: BATCH_SIZE,
  });
  let cancelled = 0;
  for (const { id } of candidates) {
    try {
      if (await cancelOne(id, cutoff, config.hours, now)) cancelled += 1;
    } catch (error) {
      // One order that cannot be cancelled (its stock records disagree, say) must not stop the others.
      console.error(`[orders] could not cancel unconfirmed order ${id} automatically: ${describeError(error, { stack: false })}`);
    }
  }
  return cancelled;
}

let timer: NodeJS.Timeout | null = null;
let running = false;

async function run(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const cancelled = await cancelStaleOrders();
    if (cancelled > 0) console.log(`[orders] cancelled ${cancelled} unconfirmed order(s) automatically`);
  } catch (error) {
    console.error(`[orders] automatic cancellation failed: ${describeError(error, { stack: false })}`);
  } finally {
    running = false;
  }
}

export function startAutoCancel(): void {
  if (timer) return;
  void run();
  timer = setInterval(() => void run(), SWEEP_MS).unref();
}

export function stopAutoCancel(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
