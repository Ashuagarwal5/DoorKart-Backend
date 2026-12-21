import type { Prisma, ReturnCustomerReason } from '../../generated/prisma/client.js';
import { conflict, notFound, unprocessable } from '../../lib/errors.js';
import { prisma, type TransactionClient } from '../../lib/prisma.js';
import { shopDayKey, startOfShopDay } from '../../lib/time.js';
import { readSettings, returnPolicy, type ReturnPolicy } from '../settings/settings.service.js';
import type { CreateCustomerReturnInput, ReturnItemsInput } from './customer-returns.schemas.js';
import { quoteRefund, type RefundQuote } from './refund-amounts.js';
import {
  checkReturnItems, CLOSED_WITHOUT_RETURN, fingerprint, hasOpenCase, insertReturnCase, lockOrderRow, moneySummary, orderSelect,
  purchasedLines, recordReturnEvent, type OrderRow, type PurchasedLine,
} from './return-cases.js';

/**
 * Return requests a signed-in customer sends from the app, for their own delivered and fully paid orders.
 *
 * A request only opens a case (REQUESTED). It never moves stock or money: the shop decides, collects the goods
 * and refunds through the same staff steps as every other case. The amount asked for is always worked out
 * here (refund-amounts.ts); the app never sends one.
 *
 * Everything that changes a case locks the order row first, the same lock staff steps take, so a request, a
 * staff-opened case, a withdrawal and an approval on one order happen one after another, never at once.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export const REASON_LABELS: Record<ReturnCustomerReason, string> = {
  DAMAGED: 'Damaged or broken',
  WRONG_ITEM: 'Wrong item sent',
  NOT_AS_DESCRIBED: 'Not as described',
  NO_LONGER_NEEDED: 'No longer needed',
  OTHER: 'Other reason',
};

export type BlockedReason = 'RETURNS_OFF' | 'NOT_DELIVERED' | 'NOT_PAID' | 'WINDOW_CLOSED' | 'RETURN_OPEN' | 'NOTHING_RETURNABLE';

const BLOCKED_MESSAGES: Record<BlockedReason, string> = {
  RETURNS_OFF: 'Returns cannot be requested in the app right now. Please call the shop.',
  NOT_DELIVERED: 'You can ask for a return once this order has been delivered.',
  NOT_PAID: 'You can ask for a return once this order is fully paid.',
  WINDOW_CLOSED: 'The time to ask for a return for this order has passed. Please call the shop if something is wrong.',
  RETURN_OPEN: 'A return for this order is already in progress.',
  NOTHING_RETURNABLE: 'Nothing more in this order can be returned from the app. Please call the shop if something is wrong.',
};

// Only what the customer needs to follow their return: no staff names, notes, payout references or riders.
const customerCaseInclude = {
  items: { include: { orderItem: { select: { productName: true, packLabel: true, productImage: true } } }, orderBy: { id: 'asc' } },
} satisfies Prisma.ReturnCaseInclude;
type CustomerCaseRow = Prisma.ReturnCaseGetPayload<{ include: typeof customerCaseInclude }>;

/** The customer's view of one case. */
export function toCustomerCase(row: CustomerCaseRow, accountId: string) {
  const decided = row.status === 'APPROVED' || row.status === 'COMPLETED';
  return {
    id: row.id,
    reference: `RT-${row.id.slice(-6).toUpperCase()}`,
    status: row.status,
    kind: row.kind,
    // SHOP: opened by the shop for the customer. Its free-text reason is a staff note, so it is never shown.
    requestedBy: row.requestedBy,
    reason: row.customerReason,
    details: row.requestedBy === 'CUSTOMER' ? row.customerDetails : null,
    requestedAmountPaise: row.requestedAmountPaise,
    approvedAmountPaise: decided ? row.approvedAmountPaise : null,
    refundTiming: decided ? row.refundTiming : null,
    refundPaidPaise: row.refundPaidAt ? row.approvedAmountPaise : null,
    refundPaidAt: row.refundPaidAt,
    goodsStage: row.goodsStage,
    pickupDate: row.pickupScheduledFor ? shopDayKey(row.pickupScheduledFor) : null,
    pickupSlot: row.pickupScheduledFor ? row.pickupSlot : null,
    pickedUpAt: row.pickedUpAt,
    receivedAt: row.receivedAt,
    rejectionReason: row.status === 'REJECTED' ? row.customerRejectionReason : null,
    createdAt: row.createdAt,
    approvedAt: row.approvedAt,
    rejectedAt: row.rejectedAt,
    withdrawnAt: row.withdrawnAt,
    completedAt: row.completedAt,
    items: row.items.map((item) => ({
      orderItemId: item.orderItemId,
      productName: item.orderItem.productName,
      packLabel: item.orderItem.packLabel,
      productImage: item.orderItem.productImage,
      quantity: item.quantity,
      // After inspection: how many units actually came back.
      receivedQuantity: row.receivedAt ? item.receivedQuantity : null,
    })),
    canWithdraw: row.status === 'REQUESTED' && row.requestedBy === 'CUSTOMER' && row.requestedByAccountId === accountId,
  };
}
export type CustomerReturnCase = ReturnType<typeof toCustomerCase>;

/** Returns are open until the end of the shop day `windowDays` days after the day of delivery. */
export function returnWindow(deliveredAt: Date, windowDays: number) {
  const closesAt = new Date(startOfShopDay(deliveredAt).getTime() + (windowDays + 1) * DAY_MS);
  return { closesAt, lastDay: shopDayKey(new Date(closesAt.getTime() - 1)) };
}

async function findAccountOrder(client: TransactionClient, accountId: string, orderNumber: string) {
  // Only the account that placed the order sees it; anyone else gets the same answer as for no order at all.
  const order = await client.order.findFirst({ where: { accountId, orderNumber }, select: orderSelect });
  if (!order) throw notFound('ORDER_NOT_FOUND', 'This order could not be found.');
  return order;
}

/** What the order allows right now, line by line. Reads only. */
async function evaluate(tx: TransactionClient, order: OrderRow, policy: ReturnPolicy, now: Date) {
  // One after another: a transaction runs its queries on one connection anyway.
  const lines = await purchasedLines(tx, order.id);
  const open = await hasOpenCase(tx, order.id);
  const summary = await moneySummary(tx, order);
  const deliveryAlreadyRefunded = (await tx.returnCase.count({ where: { orderId: order.id, status: { notIn: [...CLOSED_WITHOUT_RETURN] }, deliveryRefundPaise: { gt: 0 } } })) > 0;
  // Windows count from the earlier of the first delivery (kept through a status-only correction) and this delivery.
  // A genuine redelivery cleared the first, so both are then the new delivery.
  const windowStart = order.returnWindowStartsAt && order.deliveredAt
    ? new Date(Math.min(order.returnWindowStartsAt.getTime(), order.deliveredAt.getTime()))
    : (order.returnWindowStartsAt ?? order.deliveredAt);
  const alreadyRefundedPaise = summary.completedRefundPaise + summary.approvedAwaitingPaise;
  const items = lines.map((line) => {
    const left = Math.max(0, line.quantity - line.alreadyReturned);
    // Each line keeps the return days it was bought with; lines from before that use the shop-wide window.
    const windowDays = line.returnWindowDays ?? policy.windowDays;
    const lineWindow = windowStart ? returnWindow(windowStart, windowDays) : null;
    const windowOpen = lineWindow !== null && now < lineWindow.closesAt;
    return {
      orderItemId: line.id,
      productName: line.productName,
      packLabel: line.packLabel,
      productImage: line.productImage,
      unitPricePaise: line.unitPricePaise,
      purchasedQuantity: line.quantity,
      alreadyReturnedQuantity: Math.min(line.alreadyReturned, line.quantity),
      // The product's setting when it was bought, not today's.
      isReturnable: line.isReturnable,
      windowDays: line.isReturnable ? windowDays : null,
      lastDay: line.isReturnable && lineWindow ? lineWindow.lastDay : null,
      closesAt: line.isReturnable && lineWindow ? lineWindow.closesAt : null,
      returnableQuantity: line.isReturnable && windowOpen ? left : 0,
    };
  });
  // The order-level window is the latest one among the lines that can be returned (all lines when none can):
  // the order counts as closed only once every such line is closed.
  const candidates = items.some((item) => item.isReturnable) ? lines.filter((line) => line.isReturnable) : lines;
  const window = windowStart
    ? candidates
        .map((line) => returnWindow(windowStart, line.returnWindowDays ?? policy.windowDays))
        .reduce<ReturnType<typeof returnWindow> | null>((latest, next) => (latest === null || next.closesAt > latest.closesAt ? next : latest), null)
    : null;
  let blocked: BlockedReason | null = null;
  if (!policy.customerRequestsEnabled) blocked = 'RETURNS_OFF';
  else if (order.orderStatus !== 'DELIVERED' || !order.deliveredAt || order.paymentMethod !== 'COD') blocked = 'NOT_DELIVERED';
  else if (order.paymentStatus !== 'COLLECTED' || order.amountPaidPaise < order.grandTotalPaise) blocked = 'NOT_PAID';
  else if (!window || now >= window.closesAt) blocked = 'WINDOW_CLOSED';
  else if (open) blocked = 'RETURN_OPEN';
  else if (!items.some((item) => item.returnableQuantity > 0) || order.amountPaidPaise - alreadyRefundedPaise <= 0) blocked = 'NOTHING_RETURNABLE';
  return { lines, items, blocked, window, alreadyRefundedPaise, deliveryAlreadyRefunded };
}
type Evaluation = Awaited<ReturnType<typeof evaluate>>;

function blockedError(reason: BlockedReason) {
  if (reason === 'RETURN_OPEN') return conflict('RETURN_ALREADY_OPEN', BLOCKED_MESSAGES.RETURN_OPEN);
  return unprocessable('RETURN_NOT_ELIGIBLE', BLOCKED_MESSAGES[reason], { reason });
}

/** Checks the chosen items against what the customer may return, then prices them. */
function priceItems(order: OrderRow, evaluation: Evaluation, items: ReturnItemsInput): RefundQuote {
  checkReturnItems(evaluation.lines, items);
  for (const item of items) {
    const line = evaluation.lines.find((candidate) => candidate.id === item.orderItemId) as PurchasedLine;
    if (!line.isReturnable) throw unprocessable('ITEM_NOT_RETURNABLE', `${line.productName} cannot be returned from the app. Please call the shop.`, { orderItemId: line.id });
    const view = evaluation.items.find((candidate) => candidate.orderItemId === line.id);
    if (!view || view.returnableQuantity === 0) {
      throw unprocessable('ITEM_NOT_RETURNABLE', `The time to return ${line.productName} has passed. Please call the shop if something is wrong.`, { orderItemId: line.id, lastDay: view?.lastDay ?? null });
    }
  }
  return quoteRefund({
    order,
    lines: evaluation.lines.map((line) => ({
      id: line.id, quantity: line.quantity, lineTotalPaise: line.lineTotalPaise, alreadyReturned: line.alreadyReturned,
      returning: items.find((item) => item.orderItemId === line.id)?.quantity ?? 0,
    })),
    alreadyRefundedPaise: evaluation.alreadyRefundedPaise,
    deliveryAlreadyRefunded: evaluation.deliveryAlreadyRefunded,
  });
}

function eligibilityView(evaluation: Evaluation, policy: ReturnPolicy) {
  return {
    canRequest: evaluation.blocked === null,
    blockedReason: evaluation.blocked,
    message: evaluation.blocked ? BLOCKED_MESSAGES[evaluation.blocked] : null,
    windowDays: policy.windowDays,
    // The last shop day (YYYY-MM-DD) a request can be sent, and the moment that ends.
    lastDay: evaluation.window?.lastDay ?? null,
    closesAt: evaluation.window?.closesAt ?? null,
    items: evaluation.items,
  };
}

/** The order's return options and every case on it, as the customer may see them. */
export async function getCustomerReturns(accountId: string, orderNumber: string, now = new Date()) {
  const policy = returnPolicy(await readSettings());
  return prisma.$transaction(async (tx) => {
    const order = await findAccountOrder(tx, accountId, orderNumber);
    const evaluation = await evaluate(tx, order, policy, now);
    const cases = await tx.returnCase.findMany({ where: { orderId: order.id }, include: customerCaseInclude, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }] });
    return { orderNumber: order.orderNumber, eligibility: eligibilityView(evaluation, policy), cases: cases.map((row) => toCustomerCase(row, accountId)) };
  }, { isolationLevel: 'RepeatableRead' });
}

/** What a request for these items would ask for. Changes nothing. */
export async function quoteCustomerReturn(accountId: string, orderNumber: string, items: ReturnItemsInput, now = new Date()) {
  const policy = returnPolicy(await readSettings());
  return prisma.$transaction(async (tx) => {
    const order = await findAccountOrder(tx, accountId, orderNumber);
    const evaluation = await evaluate(tx, order, policy, now);
    if (evaluation.blocked) throw blockedError(evaluation.blocked);
    const quote = priceItems(order, evaluation, items);
    return { itemsPaise: quote.itemsPaise, deliveryPaise: quote.deliveryPaise, refundPaise: quote.refundPaise, limitedByPaid: quote.limitedByPaid };
  }, { isolationLevel: 'RepeatableRead' });
}

function customerConflict(error: unknown): never {
  // A second case on the order (the partial unique index) or a reused retry key, caught by the database.
  if (error && typeof error === 'object' && 'code' in error && error.code === 'P2002') {
    throw conflict('RETURN_ALREADY_OPEN', 'A return for this order is already in progress. Pull down to refresh.');
  }
  throw error;
}

/**
 * Opens a case for the customer. `created` is false when this retry key already opened one: the same request
 * gets the same case back (even after the window has closed), a different request with the same key is refused.
 */
export async function createCustomerReturn(account: { id: string }, orderNumber: string, input: CreateCustomerReturnInput, now = new Date()) {
  const policy = returnPolicy(await readSettings());
  const items = [...input.items].sort((a, b) => a.orderItemId.localeCompare(b.orderItemId));
  const details = input.details ?? null;
  try {
    return await prisma.$transaction(async (tx) => {
      const found = await findAccountOrder(tx, account.id, orderNumber);
      const order = await lockOrderRow(tx, found.id);
      const hash = fingerprint({ accountId: account.id, orderId: order.id, items, reason: input.reason, details });
      const prior = await tx.returnCase.findUnique({ where: { clientRequestId: input.clientRequestId }, include: customerCaseInclude });
      if (prior) {
        if (prior.requestFingerprint !== hash) throw conflict('IDEMPOTENCY_CONFLICT', 'This request id was already used for a different return. Start again to send a new request.');
        return { returnCase: toCustomerCase(prior, account.id), created: false };
      }
      const evaluation = await evaluate(tx, order, policy, now);
      if (evaluation.blocked) throw blockedError(evaluation.blocked);
      const quote = priceItems(order, evaluation, items);
      if (quote.refundPaise <= 0) throw unprocessable('NOTHING_TO_REFUND', 'There is nothing left to refund for these items. Please call the shop.');
      // Staff read the customer's own words; the structured reason and details stay in their own columns too.
      const reason = (details ? `${REASON_LABELS[input.reason]}: ${details}` : REASON_LABELS[input.reason]).slice(0, 1000);
      const caseId = await insertReturnCase(tx, order, evaluation.lines, {
        clientRequestId: input.clientRequestId, hash, kind: 'RETURN_REFUND', reason, requestedAmountPaise: quote.refundPaise,
        deliveryRefundPaise: quote.deliveryPaise, items, actor: { kind: 'CUSTOMER', name: order.customerName },
        customer: { accountId: account.id, reason: input.reason, details },
      });
      const row = await tx.returnCase.findUniqueOrThrow({ where: { id: caseId }, include: customerCaseInclude });
      return { returnCase: toCustomerCase(row, account.id), created: true };
    });
  } catch (error) {
    return customerConflict(error);
  }
}

/** Takes back the customer's own request while the shop has not decided. Frees its units at once. */
export async function withdrawCustomerReturn(account: { id: string }, orderNumber: string, caseId: string, requestId: string) {
  const hash = fingerprint({ action: 'WITHDRAW', caseId });
  try {
    return await prisma.$transaction(async (tx) => {
      const found = await findAccountOrder(tx, account.id, orderNumber);
      const order = await lockOrderRow(tx, found.id);
      const row = await tx.returnCase.findFirst({ where: { id: caseId, orderId: order.id }, include: customerCaseInclude });
      if (!row) throw notFound('RETURN_NOT_FOUND', 'This return could not be found.');
      const prior = await tx.returnCaseEvent.findUnique({ where: { caseId_requestId: { caseId, requestId } } });
      if (prior) {
        if (prior.requestFingerprint !== hash || prior.action !== 'WITHDRAW') throw conflict('IDEMPOTENCY_CONFLICT', 'This request id was already used for something else.');
        return toCustomerCase(row, account.id);
      }
      if (row.requestedBy !== 'CUSTOMER' || row.requestedByAccountId !== account.id) {
        throw conflict('RETURN_CANNOT_BE_WITHDRAWN', 'This return was opened by the shop. Please call the shop to change it.');
      }
      if (row.status !== 'REQUESTED') {
        throw conflict('RETURN_CANNOT_BE_WITHDRAWN', row.status === 'WITHDRAWN'
          ? 'You have already withdrawn this request.'
          : 'The shop has already decided on this request, so it can no longer be withdrawn. Please call the shop.');
      }
      await tx.returnCase.update({ where: { id: caseId }, data: { status: 'WITHDRAWN', withdrawnAt: new Date() } });
      await recordReturnEvent(tx, {
        caseId, requestId, hash, action: 'WITHDRAW', note: 'Withdrawn by the customer in the app.',
        actor: { kind: 'CUSTOMER', name: order.customerName }, details: {},
      });
      return toCustomerCase(await tx.returnCase.findUniqueOrThrow({ where: { id: caseId }, include: customerCaseInclude }), account.id);
    });
  } catch (error) {
    return customerConflict(error);
  }
}
