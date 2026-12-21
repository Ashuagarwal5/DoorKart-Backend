import type { PaymentEntryKind, RiderCashEntryType } from '../../../generated/prisma/client.js';
import { notFound } from '../../../lib/errors.js';
import { pageResult } from '../../../lib/pagination.js';
import { prisma } from '../../../lib/prisma.js';
import { shopDateRange, shopDayKey } from '../../../lib/time.js';
import { cashInHand } from './rider-cash.service.js';
import { openWorkOf } from './riders.service.js';

/**
 * Read-only reports over riders and cash, by shop day (IST). Nothing here changes data; the exports use the
 * same functions, so the screen and the spreadsheet always agree.
 */

type Range = { start?: Date | undefined; end?: Date | undefined };
export const within = (range: Range) => ({ ...(range.start ? { gte: range.start } : {}), ...(range.end ? { lt: range.end } : {}) });
const caseRef = (id: string) => `RT-${id.slice(-6).toUpperCase()}`;
const ENTRY_TYPES: RiderCashEntryType[] = ['COD_COLLECTED', 'REFUND_PAID', 'HANDOVER', 'CORRECTION'];

export function dayRange(from?: string, to?: string) {
  const first = from ?? shopDayKey(new Date());
  const last = to ?? first;
  return { from: first, to: last, ...shopDateRange(first, last) };
}

async function rider(riderId: string) {
  const row = await prisma.adminUser.findUnique({ where: { id: riderId }, select: { id: true, name: true, email: true, role: true, isActive: true, lastLoginAt: true, createdAt: true } });
  if (!row || row.role !== 'RIDER') throw notFound('RIDER_NOT_AVAILABLE', 'This rider does not exist.');
  return row;
}

/** A rider's profile with what they hold and what is open right now. */
export async function riderDetail(riderId: string) {
  const profile = await rider(riderId);
  const [held, open, lastHandover] = await Promise.all([
    cashInHand(prisma, riderId),
    openWorkOf(prisma, riderId),
    prisma.riderCashEntry.findFirst({ where: { riderId, type: 'HANDOVER' }, orderBy: [{ happenedAt: 'desc' }, { id: 'desc' }], select: { amountPaise: true, happenedAt: true, recordedByName: true } }),
  ]);
  return { ...profile, cashInHandPaise: held, openDeliveries: open.deliveries, openPickups: open.pickups, lastHandover: lastHandover ? { ...lastHandover, amountPaise: -lastHandover.amountPaise } : null };
}

/** Sums of a rider's entries by type in a period (handovers and refunds as positive amounts). */
async function movements(riderId: string | undefined, range: Range) {
  const rows = await prisma.riderCashEntry.groupBy({
    by: ['riderId', 'type'],
    where: { ...(riderId ? { riderId } : {}), happenedAt: within(range) },
    _sum: { amountPaise: true },
  });
  return rows;
}

/** Everything a rider did in a period: deliveries, pickups, moves between riders, and their cash. */
export async function riderHistory(riderId: string, from?: string, to?: string) {
  const profile = await rider(riderId);
  const range = dayRange(from, to);
  const [orders, pickups, moves, entries, opening] = await Promise.all([
    prisma.order.findMany({
      where: { riderId, OR: [{ riderAssignedAt: within(range) }, { deliveredAt: within(range) }, { statusHistory: { some: { status: 'DELIVERY_FAILED', createdAt: within(range) } } }] },
      orderBy: [{ riderAssignedAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true, orderNumber: true, orderStatus: true, customerName: true, area: true, grandTotalPaise: true, amountPaidPaise: true,
        riderAssignedAt: true, deliveredAt: true,
        statusHistory: { where: { status: 'DELIVERY_FAILED' }, orderBy: { createdAt: 'desc' }, take: 1, select: { note: true, createdAt: true } },
      },
    }),
    prisma.returnCase.findMany({
      where: { pickupRiderId: riderId, OR: [{ pickupScheduledFor: within(range) }, { pickedUpAt: within(range) }, { createdAt: within(range) }] },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, goodsStage: true, status: true, pickupScheduledFor: true, pickedUpAt: true, pickupAttempts: true, refundTiming: true, refundPaidAt: true, approvedAmountPaise: true, order: { select: { orderNumber: true, customerName: true, area: true } } },
    }),
    prisma.riderAssignment.findMany({
      where: { OR: [{ fromRiderId: riderId }, { toRiderId: riderId }], createdAt: within(range) },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, reason: true, assignedByName: true, createdAt: true, orderId: true, returnCaseId: true, fromRider: { select: { name: true } }, toRider: { select: { name: true } }, order: { select: { orderNumber: true } } },
    }),
    prisma.riderCashEntry.findMany({
      where: { riderId, happenedAt: within(range) },
      orderBy: [{ happenedAt: 'asc' }, { id: 'asc' }],
      select: { id: true, type: true, amountPaise: true, note: true, recordedByName: true, happenedAt: true, order: { select: { orderNumber: true } }, returnCaseId: true },
    }),
    range.start ? prisma.riderCashEntry.aggregate({ where: { riderId, happenedAt: { lt: range.start } }, _sum: { amountPaise: true } }) : Promise.resolve({ _sum: { amountPaise: 0 } }),
  ]);
  const openingPaise = opening._sum.amountPaise ?? 0;
  const sum = (type: RiderCashEntryType) => entries.filter((entry) => entry.type === type).reduce((total, entry) => total + entry.amountPaise, 0);
  return {
    rider: { id: profile.id, name: profile.name },
    from: range.from,
    to: range.to,
    cash: {
      openingPaise,
      collectedPaise: sum('COD_COLLECTED'),
      refundsPaidPaise: -sum('REFUND_PAID'),
      handedOverPaise: -sum('HANDOVER'),
      correctionsPaise: sum('CORRECTION'),
      closingPaise: openingPaise + entries.reduce((total, entry) => total + entry.amountPaise, 0),
    },
    deliveries: orders.map(({ statusHistory, ...order }) => ({
      ...order,
      amountDuePaise: order.grandTotalPaise - order.amountPaidPaise,
      failedReason: order.orderStatus === 'DELIVERY_FAILED' ? (statusHistory[0]?.note ?? null) : null,
      failedAt: order.orderStatus === 'DELIVERY_FAILED' ? (statusHistory[0]?.createdAt ?? null) : null,
    })),
    pickups: pickups.map((row) => ({ ...row, reference: caseRef(row.id) })),
    moves: moves.map((move) => ({
      id: move.id, createdAt: move.createdAt, reason: move.reason, assignedByName: move.assignedByName,
      from: move.fromRider?.name ?? null, to: move.toRider?.name ?? null,
      task: move.orderId ? `Order ${move.order?.orderNumber ?? ''}`.trim() : `Pickup ${caseRef(move.returnCaseId ?? '')}`,
    })),
    entries: entries.map(({ order, returnCaseId, ...entry }) => ({ ...entry, orderNumber: order?.orderNumber ?? null, returnReference: returnCaseId ? caseRef(returnCaseId) : null })),
  };
}

export type RiderHistoryEvent = {
  type: 'DELIVERED' | 'DELIVERY_FAILED' | 'PICKED_UP' | 'PICKUP_MISSED' | 'MOVED_AWAY';
  at: Date;
  orderNumber: string;
  returnReference: string | null;
  customerName: string;
  area: string;
  /** Cash this rider took (delivered) or handed back (picked up) for this task in the period; null when none. */
  cashPaise: number | null;
  /** The rider's own words for a failed delivery or a missed pickup; never a staff note. */
  reason: string | null;
  recordedBy: 'YOU' | 'SHOP';
};

/**
 * The signed-in rider's own work in a period of shop days (IST), for the rider app and My day: what was delivered,
 * failed, picked up or missed, what was moved away from them, and their cash for the period. Only what the rider
 * needs: order number, customer name and area, never phone numbers, addresses, other riders' or staff names, why a
 * task was moved, staff notes or customer flags. Display only: the app never uses it to decide whether an action
 * happened (it asks by request key instead).
 */
export async function riderOwnHistory(riderId: string, query: { from?: string | undefined; to?: string | undefined; page: number; limit: number }) {
  const from = query.from ?? query.to ?? shopDayKey(new Date());
  const range = dayRange(from, query.to ?? from);
  const when = within(range);
  const orderFields = { select: { id: true, orderNumber: true, customerName: true, area: true } } as const;
  const [delivered, failed, pickupSteps, moves, entries, opening] = await Promise.all([
    prisma.orderStatusHistory.findMany({
      where: { status: 'DELIVERED', createdAt: when, order: { riderId } },
      select: { createdAt: true, adminUserId: true, order: orderFields },
    }),
    prisma.orderStatusHistory.findMany({
      where: { status: 'DELIVERY_FAILED', createdAt: when, OR: [{ adminUserId: riderId }, { order: { riderId } }] },
      select: { createdAt: true, adminUserId: true, note: true, order: orderFields },
    }),
    prisma.returnCaseEvent.findMany({
      where: { action: { in: ['PICK_UP', 'PICKUP_FAILED'] }, createdAt: when, OR: [{ adminId: riderId }, { case: { pickupRiderId: riderId } }] },
      select: { action: true, createdAt: true, adminId: true, note: true, caseId: true, case: { select: { order: orderFields } } },
    }),
    prisma.riderAssignment.findMany({
      where: { fromRiderId: riderId, createdAt: when },
      select: { createdAt: true, returnCaseId: true, order: orderFields, returnCase: { select: { order: orderFields } } },
    }),
    prisma.riderCashEntry.findMany({ where: { riderId, happenedAt: when }, select: { type: true, amountPaise: true, orderId: true, returnCaseId: true } }),
    range.start ? prisma.riderCashEntry.aggregate({ where: { riderId, happenedAt: { lt: range.start } }, _sum: { amountPaise: true } }) : Promise.resolve({ _sum: { amountPaise: 0 } }),
  ]);
  const cashFor = (type: RiderCashEntryType, match: (entry: (typeof entries)[number]) => boolean) => {
    const total = entries.filter((entry) => entry.type === type && match(entry)).reduce((sum, entry) => sum + entry.amountPaise, 0);
    return total === 0 ? null : Math.abs(total);
  };
  const who = (adminId: string | null): 'YOU' | 'SHOP' => (adminId === riderId ? 'YOU' : 'SHOP');
  type OrderRef = { id: string; orderNumber: string; customerName: string; area: string };
  const base = (order: OrderRef) => ({ orderNumber: order.orderNumber, customerName: order.customerName, area: order.area });

  const events: RiderHistoryEvent[] = [
    ...delivered.map((row) => ({
      type: 'DELIVERED' as const, at: row.createdAt, ...base(row.order), returnReference: null,
      cashPaise: cashFor('COD_COLLECTED', (entry) => entry.orderId === row.order.id), reason: null, recordedBy: who(row.adminUserId),
    })),
    ...failed.map((row) => ({
      type: 'DELIVERY_FAILED' as const, at: row.createdAt, ...base(row.order), returnReference: null,
      cashPaise: null, reason: row.adminUserId === riderId ? row.note : null, recordedBy: who(row.adminUserId),
    })),
    ...pickupSteps.map((row) => ({
      type: row.action === 'PICK_UP' ? 'PICKED_UP' as const : 'PICKUP_MISSED' as const, at: row.createdAt, ...base(row.case.order),
      returnReference: caseRef(row.caseId),
      cashPaise: row.action === 'PICK_UP' ? cashFor('REFUND_PAID', (entry) => entry.returnCaseId === row.caseId) : null,
      reason: row.action === 'PICKUP_FAILED' && row.adminId === riderId ? row.note : null, recordedBy: who(row.adminId),
    })),
    ...moves.flatMap((row) => {
      const order = row.order ?? row.returnCase?.order;
      return order ? [{
        type: 'MOVED_AWAY' as const, at: row.createdAt, ...base(order),
        returnReference: row.returnCaseId ? caseRef(row.returnCaseId) : null, cashPaise: null, reason: null, recordedBy: 'SHOP' as const,
      }] : [];
    }),
  ].sort((a, b) => b.at.getTime() - a.at.getTime() || a.orderNumber.localeCompare(b.orderNumber));

  const openingPaise = opening._sum.amountPaise ?? 0;
  const sum = (type: RiderCashEntryType) => entries.filter((entry) => entry.type === type).reduce((total, entry) => total + entry.amountPaise, 0);
  const start = (query.page - 1) * query.limit;
  return {
    from: range.from,
    to: range.to,
    cash: {
      openingPaise,
      collectedPaise: sum('COD_COLLECTED'),
      refundsPaidPaise: -sum('REFUND_PAID'),
      handedOverPaise: -sum('HANDOVER'),
      correctionsPaise: sum('CORRECTION'),
      closingPaise: openingPaise + entries.reduce((total, entry) => total + entry.amountPaise, 0),
    },
    events: pageResult(events.slice(start, start + query.limit), events.length, query),
  };
}

/**
 * One shop day of money: what came in by each method (counter cash and rider cash apart), what went back, and
 * each rider's opening balance, movements and closing balance. Days in IST.
 */
export async function dailyCash(day?: string) {
  const range = dayRange(day, day);
  const [payments, refunds, riderRows, riders, opening] = await Promise.all([
    prisma.orderPayment.groupBy({ by: ['method', 'kind', 'collectedByRiderId'], where: { happenedAt: within(range) }, _sum: { amountPaise: true } }),
    prisma.returnCase.findMany({
      where: { refundPaidAt: within(range) },
      select: { id: true, approvedAmountPaise: true, refundMethod: true, riderCashEntries: { where: { type: 'REFUND_PAID' }, select: { riderId: true } } },
    }),
    movements(undefined, range),
    prisma.adminUser.findMany({ where: { role: 'RIDER' }, select: { id: true, name: true, isActive: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }] }),
    prisma.riderCashEntry.groupBy({ by: ['riderId'], where: { happenedAt: { lt: range.start! } }, _sum: { amountPaise: true } }),
  ]);
  const sign = (kind: PaymentEntryKind) => (kind === 'RECEIVED' ? 1 : -1);
  const byMethod = new Map<string, number>();
  let counterCash = 0;
  let riderCash = 0;
  for (const row of payments) {
    const amount = sign(row.kind) * (row._sum.amountPaise ?? 0);
    byMethod.set(row.method, (byMethod.get(row.method) ?? 0) + amount);
    if (row.method === 'CASH') {
      if (row.collectedByRiderId) riderCash += amount;
      else counterCash += amount;
    }
  }
  const refundsByMethod = new Map<string, number>();
  let cashRefundsByShop = 0;
  let cashRefundsByRiders = 0;
  for (const row of refunds) {
    const amount = row.approvedAmountPaise ?? 0;
    refundsByMethod.set(row.refundMethod, (refundsByMethod.get(row.refundMethod) ?? 0) + amount);
    if (row.refundMethod === 'CASH') {
      if (row.riderCashEntries.length) cashRefundsByRiders += amount;
      else cashRefundsByShop += amount;
    }
  }
  const riderSum = (riderId: string, type: RiderCashEntryType) => riderRows.find((row) => row.riderId === riderId && row.type === type)?._sum.amountPaise ?? 0;
  const riderLines = riders
    .map((entry) => {
      const openingPaise = opening.find((row) => row.riderId === entry.id)?._sum.amountPaise ?? 0;
      const moved = ENTRY_TYPES.reduce((total, type) => total + riderSum(entry.id, type), 0);
      return {
        riderId: entry.id, name: entry.name, isActive: entry.isActive,
        openingPaise,
        collectedPaise: riderSum(entry.id, 'COD_COLLECTED'),
        refundsPaidPaise: -riderSum(entry.id, 'REFUND_PAID'),
        handedOverPaise: -riderSum(entry.id, 'HANDOVER'),
        correctionsPaise: riderSum(entry.id, 'CORRECTION'),
        closingPaise: openingPaise + moved,
      };
    })
    // Riders with nothing to report that day are left out.
    .filter((line) => line.openingPaise !== 0 || line.closingPaise !== 0 || line.collectedPaise || line.refundsPaidPaise || line.handedOverPaise || line.correctionsPaise);
  const handedOver = riderLines.reduce((total, line) => total + line.handedOverPaise, 0);
  return {
    day: range.from,
    received: Object.fromEntries([...byMethod.entries()].sort()),
    cash: {
      atCounterPaise: counterCash,
      byRidersPaise: riderCash,
      handedOverByRidersPaise: handedOver,
      refundsPaidByShopPaise: cashRefundsByShop,
      refundsPaidByRidersPaise: cashRefundsByRiders,
      // The shop's own drawer for the day: cash taken at the counter, plus what riders handed in, minus cash refunds the shop paid out.
      intoShopPaise: counterCash + handedOver - cashRefundsByShop,
      // Still with riders at the end of the day.
      withRidersAtClosePaise: riderLines.reduce((total, line) => total + line.closingPaise, 0),
    },
    refunds: Object.fromEntries([...refundsByMethod.entries()].sort()),
    riders: riderLines,
  };
}
