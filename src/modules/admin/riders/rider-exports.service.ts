import type { PaymentEntryKind, PaymentEntryMethod, RiderCashEntryType } from '../../../generated/prisma/client.js';
import { prisma } from '../../../lib/prisma.js';
import { slugify } from '../../../lib/slug.js';
import { buildXlsx, type XlsxCell, type XlsxSheet } from '../../../lib/xlsx.js';
import { dailyCash, dayRange, riderHistory, within } from './rider-reports.service.js';

/**
 * The Excel downloads for cash and riders. Each workbook is built from the same report functions the screens
 * use, plus the itemised rows behind them, so the figures always match what the panel shows.
 */

const METHOD: Record<PaymentEntryMethod, string> = { CASH: 'Cash', UPI: 'UPI', BANK_TRANSFER: 'Bank transfer', CARD: 'Card', OTHER: 'Other' };
const KIND: Record<PaymentEntryKind, string> = { RECEIVED: 'Received', REFUNDED: 'Advance refunded', REVERSED: 'Reversed (mistake)' };
const ENTRY: Record<RiderCashEntryType, string> = { COD_COLLECTED: 'Cash collected', REFUND_PAID: 'Refund handed out', HANDOVER: 'Handed to shop', CORRECTION: 'Correction' };
const caseRef = (id: string) => `RT-${id.slice(-6).toUpperCase()}`;
/** OUT_FOR_DELIVERY → "Out for delivery". */
const label = (value: string) => value.charAt(0) + value.slice(1).toLowerCase().replace(/_/g, ' ');
const money = (value: number, bold = false): XlsxCell => ({ value, type: 'money', bold });

export type Workbook = { filename: string; body: Buffer };

/** One shop day: summary, every rider's balance, and the payments, rider cash and refunds behind them. */
export async function dailyCashWorkbook(day?: string): Promise<Workbook> {
  const report = await dailyCash(day);
  const range = dayRange(report.day, report.day);
  const [payments, entries, refunds] = await Promise.all([
    prisma.orderPayment.findMany({
      where: { happenedAt: within(range) },
      orderBy: [{ happenedAt: 'asc' }, { id: 'asc' }],
      select: {
        happenedAt: true, kind: true, method: true, amountPaise: true, reference: true, note: true, recordedByName: true,
        order: { select: { orderNumber: true, customerName: true } }, collectedByRider: { select: { name: true } },
      },
    }),
    prisma.riderCashEntry.findMany({
      where: { happenedAt: within(range) },
      orderBy: [{ happenedAt: 'asc' }, { id: 'asc' }],
      select: { happenedAt: true, type: true, amountPaise: true, note: true, recordedByName: true, returnCaseId: true, rider: { select: { name: true } }, order: { select: { orderNumber: true } } },
    }),
    prisma.returnCase.findMany({
      where: { refundPaidAt: within(range) },
      orderBy: [{ refundPaidAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true, refundPaidAt: true, refundMethod: true, approvedAmountPaise: true, refundPaidByName: true, payoutReference: true,
        order: { select: { orderNumber: true, customerName: true } },
        riderCashEntries: { where: { type: 'REFUND_PAID' }, select: { rider: { select: { name: true } } } },
      },
    }),
  ]);

  const { cash } = report;
  const summary: XlsxCell[][] = [
    ['Day', { value: report.day, type: 'day' }],
    [],
    [{ value: 'Money received (after advance refunds and reversals)', bold: true }],
    ...Object.entries(report.received).map(([method, amount]): XlsxCell[] => [`  ${METHOD[method as PaymentEntryMethod] ?? method}`, money(amount)]),
    ...(Object.keys(report.received).length ? [] : [['  Nothing received']]),
    [],
    [{ value: 'Cash', bold: true }],
    ['  Taken at the counter', money(cash.atCounterPaise)],
    ['  Collected by riders', money(cash.byRidersPaise)],
    ['  Handed to the shop by riders', money(cash.handedOverByRidersPaise)],
    ['  Cash refunds paid by the shop', money(cash.refundsPaidByShopPaise)],
    ['  Cash refunds handed out by riders', money(cash.refundsPaidByRidersPaise)],
    [{ value: 'Cash into the shop drawer (counter + handed over − shop refunds)', bold: true }, money(cash.intoShopPaise, true)],
    [{ value: 'Cash still with riders at close', bold: true }, money(cash.withRidersAtClosePaise, true)],
    [],
    [{ value: 'Refunds paid', bold: true }],
    ...Object.entries(report.refunds).map(([method, amount]): XlsxCell[] => [`  ${METHOD[method as PaymentEntryMethod] ?? method}`, money(amount)]),
    ...(Object.keys(report.refunds).length ? [] : [['  No refunds paid']]),
  ];
  const riderTotals = report.riders.reduce(
    (total, line) => ({
      openingPaise: total.openingPaise + line.openingPaise, collectedPaise: total.collectedPaise + line.collectedPaise,
      refundsPaidPaise: total.refundsPaidPaise + line.refundsPaidPaise, handedOverPaise: total.handedOverPaise + line.handedOverPaise,
      correctionsPaise: total.correctionsPaise + line.correctionsPaise, closingPaise: total.closingPaise + line.closingPaise,
    }),
    { openingPaise: 0, collectedPaise: 0, refundsPaidPaise: 0, handedOverPaise: 0, correctionsPaise: 0, closingPaise: 0 }
  );

  const sheets: XlsxSheet[] = [
    { name: 'Summary', columns: [{ header: 'Item', width: 64 }, { header: 'Amount', type: 'money' }], rows: summary },
    {
      name: 'Riders',
      columns: [
        { header: 'Rider', width: 24 }, { header: 'Active' }, { header: 'Opening', type: 'money' }, { header: 'Collected', type: 'money' },
        { header: 'Refunds handed out', type: 'money', width: 20 }, { header: 'Handed to shop', type: 'money', width: 16 },
        { header: 'Corrections', type: 'money' }, { header: 'Closing', type: 'money' },
      ],
      rows: [
        ...report.riders.map((line): XlsxCell[] => [line.name, line.isActive, line.openingPaise, line.collectedPaise, line.refundsPaidPaise, line.handedOverPaise, line.correctionsPaise, line.closingPaise]),
        ...(report.riders.length
          ? [[{ value: 'Total', bold: true }, null, money(riderTotals.openingPaise, true), money(riderTotals.collectedPaise, true), money(riderTotals.refundsPaidPaise, true), money(riderTotals.handedOverPaise, true), money(riderTotals.correctionsPaise, true), money(riderTotals.closingPaise, true)]]
          : [['No rider cash this day']]),
      ],
    },
    {
      name: 'Payments',
      columns: [
        { header: 'Time', type: 'datetime' }, { header: 'Order', width: 20 }, { header: 'Customer', width: 22 }, { header: 'Entry', width: 18 },
        { header: 'Method' }, { header: 'Amount', type: 'money' }, { header: 'Collected by rider', width: 18 }, { header: 'Recorded by', width: 18 },
        { header: 'Reference', width: 18 }, { header: 'Note', width: 40 },
      ],
      rows: payments.map((row): XlsxCell[] => [
        row.happenedAt, row.order.orderNumber, row.order.customerName, KIND[row.kind], METHOD[row.method],
        row.kind === 'RECEIVED' ? row.amountPaise : -row.amountPaise, row.collectedByRider?.name, row.recordedByName, row.reference, row.note,
      ]),
    },
    {
      name: 'Rider cash',
      columns: [
        { header: 'Time', type: 'datetime' }, { header: 'Rider', width: 20 }, { header: 'Entry', width: 18 }, { header: 'Amount', type: 'money' },
        { header: 'Order', width: 20 }, { header: 'Return' }, { header: 'Note', width: 40 }, { header: 'Recorded by', width: 18 },
      ],
      rows: entries.map((row): XlsxCell[] => [
        row.happenedAt, row.rider.name, ENTRY[row.type], row.amountPaise, row.order?.orderNumber, row.returnCaseId ? caseRef(row.returnCaseId) : null, row.note, row.recordedByName,
      ]),
    },
    {
      name: 'Refunds',
      columns: [
        { header: 'Time', type: 'datetime' }, { header: 'Return' }, { header: 'Order', width: 20 }, { header: 'Customer', width: 22 }, { header: 'Method' },
        { header: 'Amount', type: 'money' }, { header: 'Paid by', width: 18 }, { header: 'From rider cash', width: 16 }, { header: 'Receipt', width: 18 },
      ],
      rows: refunds.map((row): XlsxCell[] => [
        row.refundPaidAt, caseRef(row.id), row.order.orderNumber, row.order.customerName, METHOD[row.refundMethod], row.approvedAmountPaise,
        row.refundPaidByName, row.riderCashEntries[0]?.rider.name, row.payoutReference,
      ]),
    },
  ];
  return { filename: `doorkart-cash-${report.day}.xlsx`, body: buildXlsx(sheets) };
}

/** A rider's period: cash summary, deliveries (with failure reasons), pickups, moves and every cash entry. */
export async function riderHistoryWorkbook(riderId: string, from?: string, to?: string): Promise<Workbook> {
  const history = await riderHistory(riderId, from, to);
  const delivered = history.deliveries.filter((row) => row.orderStatus === 'DELIVERED').length;
  const failed = history.deliveries.filter((row) => row.orderStatus === 'DELIVERY_FAILED').length;
  const sheets: XlsxSheet[] = [
    {
      name: 'Summary',
      columns: [{ header: 'Item', width: 70 }, { header: 'Value', width: 22 }],
      rows: [
        ['Rider', history.rider.name],
        ['From', { value: history.from, type: 'day' }],
        ['To', { value: history.to, type: 'day' }],
        [],
        ['Cash held at the start', money(history.cash.openingPaise)],
        ['Cash collected', money(history.cash.collectedPaise)],
        ['Refunds handed out', money(history.cash.refundsPaidPaise)],
        ['Handed to the shop', money(history.cash.handedOverPaise)],
        ['Corrections (+ or −)', money(history.cash.correctionsPaise)],
        [{ value: 'Cash held at the end (start + collected − refunds − handed over + corrections)', bold: true }, money(history.cash.closingPaise, true)],
        [],
        ['Deliveries', { value: history.deliveries.length, type: 'int' }],
        ['  Delivered', { value: delivered, type: 'int' }],
        ['  Failed', { value: failed, type: 'int' }],
        ['Pickups', { value: history.pickups.length, type: 'int' }],
        ['Moves to or from this rider', { value: history.moves.length, type: 'int' }],
      ],
    },
    {
      name: 'Deliveries',
      columns: [
        { header: 'Order', width: 20 }, { header: 'Status', width: 18 }, { header: 'Customer', width: 22 }, { header: 'Area', width: 18 },
        { header: 'Total', type: 'money' }, { header: 'Paid', type: 'money' }, { header: 'Due', type: 'money' }, { header: 'Assigned', type: 'datetime' },
        { header: 'Delivered', type: 'datetime' }, { header: 'Failed', type: 'datetime' }, { header: 'Why it failed', width: 40 },
      ],
      rows: history.deliveries.map((row): XlsxCell[] => [
        row.orderNumber, label(row.orderStatus), row.customerName, row.area, row.grandTotalPaise, row.amountPaidPaise, row.amountDuePaise,
        row.riderAssignedAt, row.deliveredAt, row.failedAt, row.failedReason,
      ]),
    },
    {
      name: 'Pickups',
      columns: [
        { header: 'Return' }, { header: 'Order', width: 20 }, { header: 'Customer', width: 22 }, { header: 'Area', width: 18 }, { header: 'Stage', width: 18 },
        { header: 'Scheduled', type: 'datetime' }, { header: 'Picked up', type: 'datetime' }, { header: 'Attempts', type: 'int' }, { header: 'Refund', type: 'money' },
        { header: 'Refund paid', type: 'datetime' },
      ],
      rows: history.pickups.map((row): XlsxCell[] => [
        row.reference, row.order.orderNumber, row.order.customerName, row.order.area, label(row.goodsStage), row.pickupScheduledFor, row.pickedUpAt,
        row.pickupAttempts, row.approvedAmountPaise, row.refundPaidAt,
      ]),
    },
    {
      name: 'Moves',
      columns: [{ header: 'Time', type: 'datetime' }, { header: 'Task', width: 26 }, { header: 'From', width: 18 }, { header: 'To', width: 18 }, { header: 'Reason', width: 40 }, { header: 'By', width: 18 }],
      rows: history.moves.map((row): XlsxCell[] => [row.createdAt, row.task, row.from ?? '(nobody)', row.to ?? '(nobody)', row.reason, row.assignedByName]),
    },
    {
      name: 'Cash',
      columns: [
        { header: 'Time', type: 'datetime' }, { header: 'Entry', width: 18 }, { header: 'Amount', type: 'money' }, { header: 'Order', width: 20 },
        { header: 'Return' }, { header: 'Note', width: 40 }, { header: 'Recorded by', width: 18 },
      ],
      rows: history.entries.map((row): XlsxCell[] => [row.happenedAt, ENTRY[row.type], row.amountPaise, row.orderNumber, row.returnReference, row.note, row.recordedByName]),
    },
  ];
  const span = history.from === history.to ? history.from : `${history.from}-to-${history.to}`;
  return { filename: `doorkart-rider-${slugify(history.rider.name) || 'rider'}-${span}.xlsx`, body: buildXlsx(sheets) };
}
