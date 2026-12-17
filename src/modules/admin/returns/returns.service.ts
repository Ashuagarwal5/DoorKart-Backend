import { createHash } from 'node:crypto';
import type { Prisma } from '../../../generated/prisma/client.js';
import { conflict, notFound, unprocessable } from '../../../lib/errors.js';
import { prisma, type TransactionClient } from '../../../lib/prisma.js';
import { pageArgs, pageResult } from '../../../lib/pagination.js';
import { shopDateRange, shopDayKey, shopDayRange } from '../../../lib/time.js';
import type { AdminContext } from '../auth/session.js';
import { emitReturnEvents } from '../../notifications/emitters.js';
import { EVENT_KEYS, type EventKey } from '../../notifications/events.js';
import { netCashBetween } from '../payments/payments.service.js';
import { activeRider, assignPickupInTx } from '../riders/riders.service.js';
import { recordRefundPaidInTx } from '../riders/rider-cash.service.js';
import type { CreateReturnInput, PickupsQuery, ReturnActionInput, ReturnListQuery } from './returns.schemas.js';

// The delivery address snapshot is included so a pickup can be planned from the case alone.
const orderSelect = { id: true, orderNumber: true, customerId: true, customerName: true, customerPhone: true, grandTotalPaise: true, orderStatus: true, paymentStatus: true, paymentMethod: true, deliveredAt: true, paymentCollectedAt: true, amountPaidPaise: true, addressLine1: true, addressLine2: true, area: true, landmark: true, city: true, pincode: true } satisfies Prisma.OrderSelect;
const include = { order: { select: orderSelect }, pickupRider: { select: { id: true, name: true } }, items: { include: { components: true, orderItem: { select: { productId: true, productName: true, sku: true, packLabel: true, quantity: true, unitPricePaise: true } } }, orderBy: { id: 'asc' } }, events: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } } satisfies Prisma.ReturnCaseInclude;
type Case = Prisma.ReturnCaseGetPayload<{ include: typeof include }>;
type OrderRow = Prisma.OrderGetPayload<{ select: typeof orderSelect }>;
const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (message: string) => conflict('RETURN_CONFLICT', message);
/** Goods stages in which the product is still with the customer. */
const GOODS_WITH_CUSTOMER = ['WAITING', 'PICKUP_SCHEDULED'] as const;
const FUTURE_GRACE_MS = 5 * 60_000;

function dto(row: Case) {
  // Request fingerprints and retry keys are internal; audit identity is a durable snapshot.
  return {
    id: row.id, orderId: row.orderId, kind: row.kind, status: row.status, reason: row.reason,
    requestedAmountPaise: row.requestedAmountPaise, approvedAmountPaise: row.approvedAmountPaise,
    payoutReference: row.payoutReference, createdAt: row.createdAt, updatedAt: row.updatedAt,
    approvedAt: row.approvedAt, rejectedAt: row.rejectedAt, receivedAt: row.receivedAt, completedAt: row.completedAt,
    goodsStage: row.goodsStage, refundTiming: row.refundTiming,
    pickupScheduledFor: row.pickupScheduledFor, pickupSlot: row.pickupSlot, pickupAssigneeName: row.pickupAssigneeName,
    pickupAttempts: row.pickupAttempts, pickedUpAt: row.pickedUpAt, pickedUpByName: row.pickedUpByName,
    refundPaidAt: row.refundPaidAt, refundPaidByName: row.refundPaidByName, refundMethod: row.refundMethod,
    pickupRider: row.pickupRider,
    order: row.order, items: row.items,
    events: row.events.map(event => ({ id: event.id, caseId: event.caseId, action: event.action,
      adminId: event.adminId, adminName: event.adminName, performedByName: event.performedByName, performedAt: event.performedAt,
      note: event.note, details: event.details, createdAt: event.createdAt })),
  };
}
async function lockOrder(tx: TransactionClient, id: string) {
  await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${id} FOR UPDATE`;
  const order = await tx.order.findUnique({ where: { id }, select: orderSelect });
  if (!order) throw notFound('ORDER_NOT_FOUND', 'This order does not exist.');
  if (order.orderStatus !== 'DELIVERED' || !order.deliveredAt || order.paymentMethod !== 'COD') throw unprocessable('RETURN_NOT_ALLOWED', 'Only delivered COD orders are eligible.');
  return order;
}
/**
 * Cash position of one order. A refund counts as paid from `refundPaidAt` (at the door or at the shop),
 * not from case completion, so a doorstep refund is never shown as still owed.
 */
async function moneySummary(tx: TransactionClient, order: OrderRow) {
  const paid = await tx.returnCase.aggregate({ where: { orderId: order.id, refundPaidAt: { not: null } }, _sum: { approvedAmountPaise: true } });
  const owed = await tx.returnCase.aggregate({ where: { orderId: order.id, status: 'APPROVED', refundPaidAt: null }, _sum: { approvedAmountPaise: true } });
  const completedRefundPaise = paid._sum.approvedAmountPaise ?? 0;
  const approvedAwaitingPaise = owed._sum.approvedAmountPaise ?? 0;
  // What the customer actually paid, by any method (cash at the door, an advance by UPI, ...).
  const collectedPaise = order.amountPaidPaise;
  return { collectedPaise, completedRefundPaise, approvedAwaitingPaise, remainingRefundablePaise: Math.max(0, collectedPaise - completedRefundPaise - approvedAwaitingPaise), netCashRetainedPaise: collectedPaise - completedRefundPaise };
}
/** Paying `amount` (already counted as owed on this order) must stay within the cash actually collected. */
async function assertPayable(tx: TransactionClient, order: OrderRow, amount: number) {
  const summary = await moneySummary(tx, order);
  if (amount > 0 && (summary.collectedPaise === 0 || summary.completedRefundPaise + summary.approvedAwaitingPaise > summary.collectedPaise)) throw unprocessable('REFUND_LIMIT_EXCEEDED', 'Refund exceeds eligible collected cash.');
}
type Performed = { name: string; at: Date };
/**
 * Who physically did a doorstep step, and when. Defaults to the recording admin, now. The time may be earlier
 * than the case itself (goods taken back first, recorded later) but never before the order was delivered.
 */
const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
function performed(input: { performedByName?: string; performedAt?: Date }, admin: AdminContext, row: Case, now: Date): Performed {
  const at = input.performedAt ?? now;
  if (at.getTime() > now.getTime() + FUTURE_GRACE_MS) throw unprocessable('RETURN_INVALID_TIME', 'This cannot be recorded as happening in the future.');
  if (row.order.deliveredAt && at < row.order.deliveredAt) throw unprocessable('RETURN_INVALID_TIME', 'This cannot have happened before the order was delivered.');
  return { name: input.performedByName ?? admin.name, at };
}
async function audit(tx: TransactionClient, caseId: string, requestId: string, hash: string, action: string, note: string, admin: AdminContext, details: Prisma.InputJsonObject, by?: Performed) {
  const event = await tx.returnCaseEvent.create({ data: { caseId, requestId, requestFingerprint: hash, action, note, adminId: admin.id, adminName: admin.name, performedByName: by?.name ?? null, performedAt: by?.at ?? null, details } });
  return event.id;
}
function translateConflict(error: unknown): never {
  if (error && typeof error === 'object' && 'code' in error && error.code === 'P2002') throw fail('This request, open case or payout reference already exists. Refresh before retrying.');
  throw error;
}
/**
 * Units of an order line already in a return. A case whose goods were inspected counts what actually came
 * back, so units the customer kept can still be returned in a later case.
 */
async function unitsAlreadyReturned(tx: TransactionClient, orderItemId: string) {
  const rows = await tx.returnCaseItem.findMany({ where: { orderItemId, case: { status: { not: 'REJECTED' } } }, select: { quantity: true, receivedQuantity: true, case: { select: { receivedAt: true } } } });
  return rows.reduce((sum, row) => sum + (row.case.receivedAt ? row.receivedQuantity : row.quantity), 0);
}
function requireGoodsWithCustomer(row: Case) {
  if (row.status !== 'APPROVED' || row.kind === 'REFUND_ONLY' || !(GOODS_WITH_CUSTOMER as readonly string[]).includes(row.goodsStage)) throw fail('Only an approved return whose goods are still with the customer can be picked up.');
}

export async function createReturn(input: CreateReturnInput, admin: AdminContext) {
  const items = [...input.items].sort((a,b) => a.orderItemId.localeCompare(b.orderItemId));
  const hash = fingerprint({ ...input, items });
  try {
    return await prisma.$transaction(async tx => {
      const order = await lockOrder(tx, input.orderId);
      const prior = await tx.returnCase.findUnique({ where: { clientRequestId: input.clientRequestId }, include });
      if (prior) {
        if (prior.requestFingerprint !== hash) throw conflict('IDEMPOTENCY_CONFLICT', 'This retry key was already used for a different return request.');
        return dto(prior);
      }
      if (await tx.returnCase.findFirst({ where: { orderId: order.id, status: { in: ['REQUESTED','APPROVED'] } }, select: { id: true } })) throw fail('Finish or reject the existing open case before recording another.');
      const summary = await moneySummary(tx, order);
      // An unpaid delivered order may have a request, but approval/payment require collection.
      if (input.requestedAmountPaise > order.grandTotalPaise - summary.completedRefundPaise) throw unprocessable('REFUND_LIMIT_EXCEEDED', 'The requested refund exceeds the remaining order value.');
      const purchased = await tx.orderItem.findMany({ where: { orderId: order.id }, include: { components: true } });
      for (const item of items) {
        const line = purchased.find(p => p.id === item.orderItemId);
        if (!line) throw unprocessable('RETURN_NOT_ALLOWED', 'Return items must belong to this order.');
        if (item.quantity + await unitsAlreadyReturned(tx, line.id) > line.quantity) throw unprocessable('RETURN_NOT_ALLOWED', 'Return quantities exceed the purchased quantity remaining after previous returns.');
      }
      const row = await tx.returnCase.create({ data: { orderId: order.id, clientRequestId: input.clientRequestId, requestFingerprint: hash, kind: input.kind, goodsStage: input.kind === 'REFUND_ONLY' ? 'NOT_NEEDED' : 'WAITING', reason: input.reason, requestedAmountPaise: input.requestedAmountPaise, items: { create: items.map(item => {
        const line=purchased.find(p => p.id===item.orderItemId)!;
        const components=line.components.length ? line.components : [{productId:line.productId,productName:line.productName,unitsPerPack:1}];
        return {...item,components:{create:components.map(c => ({productId:c.productId,productName:c.productName,quantity:c.unitsPerPack*item.quantity}))}};
      }) } } });
      const auditId = await audit(tx, row.id, input.clientRequestId, hash, 'REQUEST', input.reason, admin, { requestedAmountPaise: input.requestedAmountPaise, kind: input.kind });
      await emitReturnEvents(tx, order.id, auditId, [EVENT_KEYS.RETURN_REQUESTED], {
        caseId: row.id, status: 'REQUESTED', amountPaise: input.requestedAmountPaise, reference: null, kind: input.kind,
      });
      return dto(await tx.returnCase.findUniqueOrThrow({ where: { id: row.id }, include }));
    });
  } catch (error) { return translateConflict(error); }
}

/**
 * One step of a case. Three tracks move independently: the decision (status), where the goods are
 * (goodsStage) and the cash refund (refundPaidAt). The case completes by itself once every track that
 * applies is finished.
 */
/** `onlyForRiderId`: the rider app's door, which may only act on that rider's own pickups. */
export async function actOnReturn(id: string, input: ReturnActionInput, admin: AdminContext, options: { onlyForRiderId?: string } = {}) {
  const normalized = input.action === 'RECEIVE' ? { ...input, items: [...input.items].sort((a,b) => a.itemId.localeCompare(b.itemId)) } : input;
  const hash = fingerprint(normalized);
  try {
    return await prisma.$transaction(async tx => {
      const ref = await tx.returnCase.findUnique({ where: { id }, select: { orderId: true } });
      if (!ref) throw notFound('RETURN_NOT_FOUND', 'This return/refund case does not exist.');
      // All case mutations serialize on the order, then touch case/items/products in that order.
      const order = await lockOrder(tx, ref.orderId);
      const row = await tx.returnCase.findUniqueOrThrow({ where: { id }, include });
      // Checked under the order lock, so a pickup moved to another rider meanwhile is refused.
      if (options.onlyForRiderId && row.pickupRiderId !== options.onlyForRiderId) throw notFound('RETURN_NOT_FOUND', 'This pickup is not on your list.');
      const prior = await tx.returnCaseEvent.findUnique({ where: { caseId_requestId: { caseId: id, requestId: input.requestId } } });
      if (prior) {
        if (prior.requestFingerprint !== hash) throw conflict('IDEMPOTENCY_CONFLICT', 'This action key was used for different details.');
        return dto(row);
      }
      const now = new Date();
      const amount = row.approvedAmountPaise ?? 0;
      let details: Prisma.InputJsonObject = {};
      let by: Performed | undefined;
      let keys: EventKey[] = [];
      let eventAmount: number | null = row.approvedAmountPaise;
      let reference: string | null = null;
      switch (input.action) {
        case 'APPROVE': {
          if (row.status !== 'REQUESTED') throw fail('Only a requested case can be approved.');
          if (input.approvedAmountPaise > row.requestedAmountPaise || ((row.kind === 'RETURN_ONLY') !== (input.approvedAmountPaise === 0))) throw unprocessable('REFUND_LIMIT_EXCEEDED', 'Approved amount must match the case type and cannot exceed the request.');
          if (input.refundTiming === 'AT_PICKUP' && row.kind !== 'RETURN_REFUND') throw unprocessable('RETURN_NOT_ALLOWED', 'Only a return with a cash refund can be paid at the door.');
          const summary = await moneySummary(tx, order);
          if (input.approvedAmountPaise > summary.remainingRefundablePaise) throw unprocessable('REFUND_LIMIT_EXCEEDED', 'Refunds cannot exceed what the customer has paid for this order. Record the payment first.');
          await tx.returnCase.update({ where: { id }, data: { status: 'APPROVED', approvedAmountPaise: input.approvedAmountPaise, approvedAt: now, refundTiming: input.refundTiming } });
          details = { approvedAmountPaise: input.approvedAmountPaise, refundTiming: input.refundTiming };
          keys = [EVENT_KEYS.RETURN_APPROVED]; eventAmount = input.approvedAmountPaise; break;
        }
        case 'REJECT':
          // Once the goods have left the customer, the shop lowers the refund at inspection instead.
          if (!['REQUESTED','APPROVED'].includes(row.status) || !(['NOT_NEEDED', ...GOODS_WITH_CUSTOMER] as string[]).includes(row.goodsStage) || row.refundPaidAt) throw fail('Only an open case whose goods have not been picked up can be rejected. After pickup, lower the refund at inspection instead.');
          await tx.returnCase.update({ where: { id }, data: { status: 'REJECTED', rejectedAt: now } });
          keys = [EVENT_KEYS.RETURN_REJECTED]; eventAmount = row.requestedAmountPaise; break;
        case 'SCHEDULE_PICKUP': {
          requireGoodsWithCustomer(row);
          if (input.pickupDate < shopDayKey(now)) throw unprocessable('RETURN_INVALID_TIME', 'Pick a pickup day from today onwards.');
          const pickupScheduledFor = shopDateRange(input.pickupDate, undefined).start!;
          // A rider account takes the pickup (with history; the step's note is the reason if it moves from
          // another rider). Otherwise a free-text name is kept, as before riders existed.
          // riderId null takes it off its rider (someone else, or nobody yet, goes instead).
          if (input.riderId !== undefined) await assignPickupInTx(tx, id, { requestId: input.requestId, riderId: input.riderId, reason: input.note }, admin);
          const rider = input.riderId ? await tx.adminUser.findUniqueOrThrow({ where: { id: input.riderId }, select: { name: true } }) : null;
          const assigneeName = rider?.name ?? input.assigneeName ?? null;
          await tx.returnCase.update({ where: { id }, data: { goodsStage: 'PICKUP_SCHEDULED', pickupScheduledFor, pickupSlot: input.pickupSlot ?? null, pickupAssigneeName: assigneeName } });
          details = { pickupDate: input.pickupDate, pickupSlot: input.pickupSlot ?? null, assigneeName, riderId: input.riderId ?? null, rescheduled: row.goodsStage === 'PICKUP_SCHEDULED' };
          keys = [EVENT_KEYS.RETURN_PICKUP_SCHEDULED]; break;
        }
        case 'PICKUP_FAILED': {
          if (row.status !== 'APPROVED' || row.goodsStage !== 'PICKUP_SCHEDULED') throw fail('Only a scheduled pickup can be marked as missed.');
          by = performed(input, admin, row, now);
          await tx.returnCase.update({ where: { id }, data: { goodsStage: 'WAITING', pickupAttempts: { increment: 1 }, pickupScheduledFor: null, pickupSlot: null, pickupAssigneeName: null } });
          details = { attempt: row.pickupAttempts + 1, missedPickupDate: row.pickupScheduledFor ? shopDayKey(row.pickupScheduledFor) : null, missedPickupSlot: row.pickupSlot };
          keys = [EVENT_KEYS.RETURN_PICKUP_FAILED]; break;
        }
        case 'PICK_UP': {
          requireGoodsWithCustomer(row);
          by = performed(input, admin, row, now);
          // The assigned rider went, unless the step names someone else.
          const riderWent = row.pickupRider && (!input.performedByName || sameName(input.performedByName, row.pickupRider.name)) ? row.pickupRider : null;
          if (riderWent) by = { ...by, name: riderWent.name };
          const paysNow = row.refundTiming === 'AT_PICKUP' && amount > 0;
          if (paysNow !== Boolean(input.payoutReference)) throw fail(paysNow ? 'This refund is paid at the door: record the receipt number of the cash handed back.' : 'This refund is paid after inspection at the shop. Do not record a payout at pickup.');
          if (paysNow) await assertPayable(tx, order, amount);
          await tx.returnCase.update({ where: { id }, data: { goodsStage: 'PICKED_UP', pickedUpAt: by.at, pickedUpByName: by.name, pickupAttempts: { increment: 1 },
            ...(paysNow ? { refundPaidAt: by.at, refundPaidByName: by.name, payoutReference: input.payoutReference } : {}) } });
          reference = paysNow ? input.payoutReference! : null;
          // Cash handed back at the door by the rider who went comes out of the cash that rider holds.
          if (paysNow && riderWent) {
            await recordRefundPaidInTx(tx, { riderId: riderWent.id, orderId: order.id, returnCaseId: id, amountPaise: amount, admin, happenedAt: by.at });
          }
          details = { refundPaidPaise: paysNow ? amount : 0, payoutReference: reference, paidByRiderId: paysNow && riderWent ? riderWent.id : null };
          keys = paysNow ? [EVENT_KEYS.RETURN_PICKED_UP, EVENT_KEYS.REFUND_COMPLETED] : [EVENT_KEYS.RETURN_PICKED_UP]; break;
        }
        case 'RECEIVE': {
          if (row.status !== 'APPROVED' || row.kind === 'REFUND_ONLY' || !['WAITING', 'PICKUP_SCHEDULED', 'PICKED_UP'].includes(row.goodsStage)) throw fail('Only an approved return awaiting its goods can be inspected.');
          if (input.items.length !== row.items.length || new Set(input.items.map(i=>i.itemId)).size !== input.items.length) throw fail('Inspect every listed return item exactly once.');
          let receivedUnits = 0;
          for (const item of input.items) {
            const line = row.items.find(i => i.id === item.itemId);
            if (!line || item.receivedQuantity > line.quantity || item.sellableQuantity > item.receivedQuantity) throw fail('Received units cannot exceed the units on the case; sellable units cannot exceed received units.');
            receivedUnits += item.receivedQuantity;
            let sellablePacks=item.sellableQuantity;
            if (line.components.length) {
              const single = line.components.length === 1 && line.components[0]!.quantity === line.quantity;
              if (!item.components && !single) throw fail('Inspect each physical component of the complete returned packs.');
              const inspection = item.components ?? [{componentId:line.components[0]!.id,sellableQuantity:item.sellableQuantity,conditionNote:item.conditionNote}];
              if (inspection.length !== line.components.length || new Set(inspection.map(c=>c.componentId)).size !== inspection.length) throw fail('Inspect every component exactly once.');
              sellablePacks=item.receivedQuantity;
              for (const component of inspection) {
                const stored=line.components.find(c=>c.id===component.componentId);
                const perPack = stored ? stored.quantity / line.quantity : 0;
                if (!stored || component.sellableQuantity > perPack * item.receivedQuantity) throw fail('Sellable units cannot exceed physically returned units.');
                sellablePacks=Math.min(sellablePacks,Math.floor(component.sellableQuantity/perPack));
                await tx.returnCaseItemComponent.update({where:{id:stored.id},data:{sellableQuantity:component.sellableQuantity,conditionNote:component.conditionNote}});
              }
            }
            await tx.returnCaseItem.update({ where: { id: line.id }, data: { receivedQuantity: item.receivedQuantity, sellableQuantity: sellablePacks, componentInspection: line.components.length > 0, conditionNote: item.conditionNote } });
          }
          if (receivedUnits === 0) throw fail('Nothing came back. If the pickup did not happen, mark it as missed instead.');
          const changesAmount = input.approvedAmountPaise !== undefined && input.approvedAmountPaise !== amount;
          if (changesAmount) {
            if (row.refundPaidAt) throw fail('The refund was already paid at the door, so its amount cannot change.');
            if (row.kind !== 'RETURN_REFUND') throw unprocessable('REFUND_LIMIT_EXCEEDED', 'Only a return with a refund has an amount to change.');
            if (input.approvedAmountPaise! > amount) throw unprocessable('REFUND_LIMIT_EXCEEDED', 'At inspection the refund can only be lowered.');
          }
          await tx.returnCase.update({ where: { id }, data: { receivedAt: now, goodsStage: 'RECEIVED', ...(changesAmount ? { approvedAmountPaise: input.approvedAmountPaise } : {}) } });
          details = { items: input.items, broughtToShop: row.goodsStage !== 'PICKED_UP', ...(changesAmount ? { previousApprovedAmountPaise: amount, approvedAmountPaise: input.approvedAmountPaise! } : {}) };
          if (changesAmount) eventAmount = input.approvedAmountPaise!;
          keys = [EVENT_KEYS.RETURN_ITEMS_RECEIVED]; break;
        }
        case 'RESTOCK': {
          if (!['APPROVED','COMPLETED'].includes(row.status) || !row.receivedAt) throw fail('Inspect received goods before restocking.');
          const item = row.items.find(i => i.id === input.itemId);
          if (!item || item.restockedAt) throw fail('This item has already been restocked or is not eligible.');
          const lines = item.components.length ? item.components.filter(c=>c.sellableQuantity>0).map(c=>({productId:c.productId,quantity:c.sellableQuantity})) : [{productId:item.orderItem.productId,quantity:item.sellableQuantity}].filter(c=>c.quantity>0);
          if (!lines.length) throw fail('No inspected sellable units are eligible for restocking.');
          const movements: string[] = [];
          for (const line of lines.sort((a,b)=>a.productId.localeCompare(b.productId))) {
            const changed=await tx.$executeRaw`UPDATE "Product" SET "stockQuantity" = "stockQuantity" + ${line.quantity}::int, "updatedAt" = NOW() WHERE "id" = ${line.productId} AND "kind" = 'STANDARD' AND "stockQuantity"::bigint + ${line.quantity}::bigint <= 2147483647`;
            if(changed !== 1) throw fail('Stock could not be safely increased.');
            const movement=await tx.inventoryTransaction.create({data:{productId:line.productId,orderId:order.id,type:'ADJUSTMENT',quantity:line.quantity,adminUserId:admin.id,note:`Return ${id}, item ${item.id}: ${input.note}`}});
            movements.push(movement.id);
          }
          await tx.returnCaseItem.update({where:{id:item.id},data:{restockedAt:now}});
          details={itemId:item.id,components:lines,inventoryTransactionIds:movements}; break;
        }
        case 'PAY_REFUND': {
          if (row.status !== 'APPROVED' || row.refundPaidAt || amount === 0) throw fail('Only an approved refund that is still owed can be paid. Never pay twice.');
          const goodsReady = row.kind === 'REFUND_ONLY' || row.goodsStage === 'RECEIVED' || (row.refundTiming === 'AT_PICKUP' && row.goodsStage === 'PICKED_UP');
          if (!goodsReady) throw fail('Record receipt and inspection of the goods before paying the refund.');
          by = performed(input, admin, row, now);
          await assertPayable(tx, order, amount);
          // A rider handing the refund over pays it from the cash they hold; only cash can come from a rider.
          const payingRider = input.paidByRiderId ? await activeRider(tx, input.paidByRiderId) : null;
          if (payingRider && input.method !== 'CASH') throw unprocessable('PAYMENT_NOT_ALLOWED', 'A rider can only hand back cash.');
          if (payingRider && !input.performedByName) by = { ...by, name: payingRider.name };
          await tx.returnCase.update({ where: { id }, data: { refundPaidAt: by.at, refundPaidByName: by.name, payoutReference: input.payoutReference, refundMethod: input.method } });
          if (payingRider) {
            await recordRefundPaidInTx(tx, { riderId: payingRider.id, orderId: order.id, returnCaseId: id, amountPaise: amount, admin, happenedAt: by.at });
          }
          reference = input.payoutReference;
          details = { paidAmountPaise: amount, payoutReference: input.payoutReference, method: input.method, paidByRiderId: payingRider?.id ?? null };
          keys = [EVENT_KEYS.REFUND_COMPLETED]; break;
        }
      }
      const auditId = await audit(tx, id, input.requestId, hash, input.action, input.note, admin, details, by);
      const after = await tx.returnCase.findUniqueOrThrow({ where: { id }, select: { status: true, kind: true, goodsStage: true, approvedAmountPaise: true, refundPaidAt: true, payoutReference: true, pickupScheduledFor: true, pickupSlot: true } });
      if (keys.length) {
        await emitReturnEvents(tx, order.id, auditId, keys, {
          caseId: id, status: after.status, amountPaise: eventAmount, reference, kind: row.kind,
          pickupDate: after.pickupScheduledFor, pickupSlot: after.pickupSlot,
        });
      }
      const goodsDone = after.kind === 'REFUND_ONLY' || after.goodsStage === 'RECEIVED';
      const moneyDone = (after.approvedAmountPaise ?? 0) === 0 || Boolean(after.refundPaidAt);
      if (after.status === 'APPROVED' && goodsDone && moneyDone) {
        await tx.returnCase.update({ where: { id }, data: { status: 'COMPLETED', completedAt: now } });
        // A second history entry under a derived key: replaying the step finds the step's own entry first.
        const completionId = await audit(tx, id, `${input.requestId}:complete`, hash, 'COMPLETE', 'Closed automatically: every step is done.', admin, { paidAmountPaise: after.approvedAmountPaise ?? 0, payoutReference: after.payoutReference });
        await emitReturnEvents(tx, order.id, completionId, [EVENT_KEYS.RETURN_COMPLETED], {
          caseId: id, status: 'COMPLETED', amountPaise: after.approvedAmountPaise ?? 0, reference: after.payoutReference, kind: row.kind,
        });
      }
      return dto(await tx.returnCase.findUniqueOrThrow({ where: { id }, include }));
    });
  } catch (error) { return translateConflict(error); }
}

export async function getReturn(id: string) {
  const row = await prisma.returnCase.findUnique({ where: { id }, include });
  if (!row) throw notFound('RETURN_NOT_FOUND', 'This return/refund case does not exist.');
  return dto(row);
}
export async function listReturns(query: ReturnListQuery) {
  const where: Prisma.ReturnCaseWhereInput = { ...(query.status ? { status: query.status } : {}), ...(query.kind ? { kind: query.kind } : {}), ...(query.goodsStage === 'WITH_CUSTOMER' ? { goodsStage: { in: [...GOODS_WITH_CUSTOMER] } } : query.goodsStage ? { goodsStage: query.goodsStage } : {}), ...(query.search ? { OR: [{ reason: { contains: query.search, mode: 'insensitive' } }, { order: { orderNumber: { contains: query.search, mode: 'insensitive' } } }, { order: { customerName: { contains: query.search, mode: 'insensitive' } } }, { payoutReference: { contains: query.search, mode: 'insensitive' } }] } : {}) };
  const [total, rows] = await prisma.$transaction([prisma.returnCase.count({ where }), prisma.returnCase.findMany({ where, include, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], ...pageArgs(query) })]);
  return pageResult(rows.map(dto), total, query);
}
/** Counts and money for the returns page headline tiles: what needs the shop, and what has been paid back. */
export async function returnsSummary() {
  const today = shopDayRange(new Date());
  const [counts, owed, paid, waitingPickup, pickupsDue, inspected] = await Promise.all([
    prisma.returnCase.groupBy({ by: ['status'], _count: { _all: true } }),
    prisma.returnCase.aggregate({ where: { status: 'APPROVED', refundPaidAt: null }, _sum: { approvedAmountPaise: true } }),
    prisma.returnCase.aggregate({ where: { refundPaidAt: { not: null } }, _sum: { approvedAmountPaise: true } }),
    prisma.returnCase.count({ where: { status: 'APPROVED', goodsStage: { in: [...GOODS_WITH_CUSTOMER] } } }),
    // Due today, plus earlier pickups nobody marked as done or missed.
    prisma.returnCase.count({ where: { status: 'APPROVED', goodsStage: 'PICKUP_SCHEDULED', pickupScheduledFor: { lt: today.end } } }),
    prisma.returnCaseItem.aggregate({ where: { case: { receivedAt: { not: null } } }, _sum: { receivedQuantity: true, sellableQuantity: true } }),
  ]);
  const count = (status: string) => counts.find((row) => row.status === status)?._count._all ?? 0;
  return {
    total: counts.reduce((all, row) => all + row._count._all, 0),
    requested: count('REQUESTED'),
    approved: count('APPROVED'),
    completed: count('COMPLETED'),
    rejected: count('REJECTED'),
    awaitingPayoutPaise: owed._sum.approvedAmountPaise ?? 0,
    refundedPaise: paid._sum.approvedAmountPaise ?? 0,
    waitingPickup,
    pickupsDue,
    notSellableUnits: (inspected._sum.receivedQuantity ?? 0) - (inspected._sum.sellableQuantity ?? 0),
  };
}
/** Pickups planned for one shop day (today by default), with the address to go to: the rider's list. */
export async function returnPickups(query: PickupsQuery) {
  const day = query.date ?? shopDayKey(new Date());
  const { start, end } = shopDateRange(day, day);
  const [pickups, overdue, unscheduled] = await Promise.all([
    prisma.returnCase.findMany({ where: { status: 'APPROVED', goodsStage: 'PICKUP_SCHEDULED', pickupScheduledFor: { gte: start, lt: end } }, include, orderBy: [{ pickupSlot: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }] }),
    prisma.returnCase.count({ where: { status: 'APPROVED', goodsStage: 'PICKUP_SCHEDULED', pickupScheduledFor: { lt: start } } }),
    prisma.returnCase.count({ where: { status: 'APPROVED', goodsStage: 'WAITING', kind: { not: 'REFUND_ONLY' } } }),
  ]);
  return { date: day, pickups: pickups.map(dto), overdue, unscheduled };
}
export async function orderReturns(orderId: string) {
  return prisma.$transaction(async tx => {
    const order = await tx.order.findUnique({ where: { id: orderId }, select: { ...orderSelect, items: { select: { id: true, productName: true, packLabel: true, quantity: true, unitPricePaise: true, components: true } } } });
    if (!order) throw notFound('ORDER_NOT_FOUND', 'This order does not exist.');
    const cases = await tx.returnCase.findMany({ where: { orderId }, include, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }] });
    return { order, summary: await moneySummary(tx, order), cases: cases.map(dto) };
  }, { isolationLevel: 'RepeatableRead' });
}
/** Cash in (COD collected) and out (refunds handed back) by the shop day the money actually moved. */
export async function reconciliation(from?: string, to?: string) {
  const { start, end } = shopDateRange(from, to);
  const range = { ...(start ? { gte: start } : {}), ...(end ? { lt: end } : {}) };
  return prisma.$transaction(async tx => {
    // Cash only: payments by UPI or bank, and refunds sent that way, never pass through the shop's cash.
    const cashIn = await netCashBetween(start, end, tx);
    const refunds = await tx.returnCase.aggregate({ where: { refundPaidAt: { not: null, ...range }, refundMethod: 'CASH' }, _sum: { approvedAmountPaise: true }, _count: true });
    const pending = await tx.returnCase.aggregate({ where: { status: 'APPROVED', refundPaidAt: null }, _sum: { approvedAmountPaise: true } });
    const collectedPaise = cashIn;
    const refundedPaise = refunds._sum.approvedAmountPaise ?? 0;
    return { from: from ?? null, to: to ?? null, collectedPaise, refundedPaise, netCashMovementPaise: collectedPaise - refundedPaise, approvedAwaitingPaise: pending._sum.approvedAmountPaise ?? 0, completedCases: refunds._count };
  }, { isolationLevel: 'RepeatableRead' });
}
