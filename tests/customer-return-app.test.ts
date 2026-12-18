import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { ApiError, toApiErrorCode } from '../../App/BuyNest/src/services/api/api-error.js';
import type { CustomerReturn, ReturnableItem } from '../../App/BuyNest/src/types/returns.js';
import {
  changeQuantity, checkDraft, chosenItems, describeReturn, fieldMessage, formatShopDay, itemsFromKey, newRequestId,
  REASON_OPTIONS, selectAll, selectionKey,
} from '../../App/BuyNest/src/features/returns/return-request-model.js';
import { CUSTOMER_RETURN_REASONS } from '../src/modules/returns/customer-returns.schemas.js';

const item = (orderItemId: string, returnableQuantity: number, extra: Partial<ReturnableItem> = {}): ReturnableItem => ({
  orderItemId, productName: `Item ${orderItemId}`, packLabel: null, productImage: null, unitPrice: 14950,
  purchasedQuantity: returnableQuantity, alreadyReturnedQuantity: 0, isReturnable: returnableQuantity > 0, returnableQuantity, ...extra,
});
const items = [item('a', 2), item('b', 1), item('c', 0, { isReturnable: false, purchasedQuantity: 3 })];

const row = (extra: Partial<CustomerReturn> = {}): CustomerReturn => ({
  id: 'case-1', reference: 'RT-CASE01', status: 'REQUESTED', kind: 'RETURN_REFUND', requestedBy: 'CUSTOMER', reason: 'DAMAGED', details: null,
  requestedAmount: 14950, approvedAmount: null, refundTiming: null, refundPaid: null, refundPaidAt: null, goodsStage: 'WAITING',
  pickupDate: null, pickupSlot: null, pickedUpAt: null, receivedAt: null, rejectionReason: null, createdAt: '2026-12-18T10:00:00.000Z',
  withdrawnAt: null, completedAt: null, items: [{ orderItemId: 'a', productName: 'Pencil Pack', packLabel: null, quantity: 1, receivedQuantity: null }],
  canWithdraw: true, ...extra,
});

describe('choosing what to return (app)', () => {
  it('keeps every choice within what can still be returned, in the order\'s own order', () => {
    expect(chosenItems({ b: 1, a: 5, c: 2, zzz: 3 }, items)).toEqual([{ orderItemId: 'a', quantity: 2 }, { orderItemId: 'b', quantity: 1 }]);
    expect(chosenItems({ a: -1, b: 0.6 }, items)).toEqual([]);
    expect(selectAll(items)).toEqual({ a: 2, b: 1, c: 0 });
  });

  it('steps a quantity up and down without leaving its bounds', () => {
    let selection = changeQuantity({}, items[0]!, 1);
    selection = changeQuantity(selection, items[0]!, 1);
    selection = changeQuantity(selection, items[0]!, 1);
    expect(selection).toEqual({ a: 2 });
    expect(changeQuantity({ a: 0 }, items[0]!, -1)).toEqual({ a: 0 });
    expect(changeQuantity({}, items[2]!, 1)).toEqual({ c: 0 });
  });

  it('turns a choice into a short key and back, ignoring anything malformed', () => {
    const chosen = [{ orderItemId: 'cmabc123', quantity: 2 }, { orderItemId: 'cmdef456', quantity: 1 }];
    expect(itemsFromKey(selectionKey(chosen))).toEqual(chosen);
    expect(itemsFromKey('')).toEqual([]);
    expect(itemsFromKey('x:0,y:abc,:2,z:3')).toEqual([{ orderItemId: 'z', quantity: 3 }]);
  });
});

describe('checking a request before it is sent (app)', () => {
  const draft = (extra: Partial<Parameters<typeof checkDraft>[0]> = {}) => checkDraft({ selection: { a: 1 }, items, reason: 'DAMAGED', details: '', ...extra });

  it('needs an item and a reason; "something else" needs details', () => {
    expect(draft({ selection: {} })).toEqual({ ok: false, message: 'Choose at least one item to return.' });
    expect(draft({ reason: null })).toEqual({ ok: false, message: 'Choose why you are returning it.' });
    expect(draft({ reason: 'OTHER' })).toMatchObject({ ok: false });
    expect(draft({ reason: 'OTHER', details: '   ab  ' })).toMatchObject({ ok: false });
    expect(draft({ details: 'abc' })).toMatchObject({ ok: false });
    expect(draft({ details: 'x'.repeat(501) })).toMatchObject({ ok: false });
  });

  it('sends items, the reason and tidied details, and never an amount', () => {
    expect(draft()).toEqual({ ok: true, body: { items: [{ orderItemId: 'a', quantity: 1 }], reason: 'DAMAGED' } });
    const sent = draft({ reason: 'OTHER', details: '  Bought  two\n by mistake ' });
    expect(sent).toEqual({ ok: true, body: { items: [{ orderItemId: 'a', quantity: 1 }], reason: 'OTHER', details: 'Bought two by mistake' } });
    expect(JSON.stringify(sent)).not.toMatch(/paise|amount/i);
  });

  it('offers exactly the reasons the server accepts', () => {
    expect(REASON_OPTIONS.map((option) => option.value).sort()).toEqual([...CUSTOMER_RETURN_REASONS].sort());
  });

  it('makes retry keys the server accepts as UUIDs, with or without the phone\'s crypto', () => {
    const uuid = z.uuid();
    let seed = 7;
    const seeded = () => { seed = (seed * 9301 + 49297) % 233280; return seed / 233280; };
    for (let i = 0; i < 50; i += 1) expect(uuid.safeParse(newRequestId(seeded)).success).toBe(true);
    expect(uuid.safeParse(newRequestId()).success).toBe(true);
    expect(new Set(Array.from({ length: 100 }, () => newRequestId())).size).toBe(100);
  });

  it('reads the server\'s message about one field', () => {
    expect(fieldMessage([{ field: 'items', message: 'Choose at least one item' }, { field: 'details', message: 'Leave out web links' }], 'details')).toBe('Leave out web links');
    expect(fieldMessage('nope', 'details')).toBeNull();
    expect(fieldMessage([{ field: 'details' }], 'details')).toBeNull();
  });
});

describe('how a return is described to the customer (app)', () => {
  it('formats shop days the same on every phone', () => {
    expect(formatShopDay('2026-12-25')).toBe('25 Dec 2026');
    expect(formatShopDay('2026-01-05')).toBe('5 Jan 2026');
    expect(formatShopDay('not a day')).toBe('not a day');
  });

  it('describes every status, and the rejection reason the shop wrote', () => {
    expect(describeReturn(row())).toMatchObject({ label: 'Waiting for the shop', tone: 'accent' });
    expect(describeReturn(row()).detail).toContain('withdraw');
    expect(describeReturn(row({ requestedBy: 'SHOP', canWithdraw: false })).detail).toBe('The shop is reviewing this return.');
    expect(describeReturn(row({ status: 'WITHDRAWN', canWithdraw: false }))).toMatchObject({ label: 'Withdrawn', tone: 'textSecondary' });
    expect(describeReturn(row({ status: 'REJECTED', rejectionReason: 'The item has been used.' }))).toEqual({
      label: 'Not accepted', tone: 'danger', detail: 'The shop could not accept this return: The item has been used.',
    });
    expect(describeReturn(row({ status: 'REJECTED' })).detail).toContain('call the shop');
    expect(describeReturn(row({ status: 'COMPLETED', refundPaid: 14950 })).detail).toBe('Your refund of ₹149.50 was paid.');
    expect(describeReturn(row({ status: 'COMPLETED', approvedAmount: 0 })).detail).toContain('No refund was due');
  });

  it('follows an approved return through pickup, inspection and refund', () => {
    const approved = { status: 'APPROVED' as const, approvedAmount: 14950, canWithdraw: false };
    expect(describeReturn(row({ ...approved, goodsStage: 'WAITING' }))).toMatchObject({ label: 'Approved' });
    const planned = describeReturn(row({ ...approved, goodsStage: 'PICKUP_SCHEDULED', pickupDate: '2026-12-20', pickupSlot: '4–6 pm', refundTiming: 'AT_PICKUP' }));
    expect(planned.label).toBe('Pickup planned');
    expect(planned.detail).toBe('The items will be picked up from your delivery address on 20 Dec 2026, 4–6 pm. You get ₹149.50 in cash when the items are picked up.');
    expect(describeReturn(row({ ...approved, goodsStage: 'PICKED_UP' })).label).toBe('Picked up');
    expect(describeReturn(row({ ...approved, goodsStage: 'RECEIVED' })).detail).toBe('Your refund of ₹149.50 will be handed to you soon.');
    expect(describeReturn(row({ ...approved, goodsStage: 'PICKED_UP', refundPaid: 14950 })).detail).toContain('The shop is checking the items');
  });
});

describe('return errors in the app', () => {
  it('knows the new codes and shows the server\'s customer-facing words for them', () => {
    for (const code of ['RETURN_NOT_ELIGIBLE', 'RETURN_ALREADY_OPEN', 'RETURN_CANNOT_BE_WITHDRAWN', 'ITEM_NOT_RETURNABLE', 'NOTHING_TO_REFUND', 'RETURN_NOT_ALLOWED', 'RETURN_NOT_FOUND', 'RETURN_CONFLICT']) {
      expect(toApiErrorCode(code)).toBe(code);
    }
    const closed = new ApiError(toApiErrorCode('RETURN_NOT_ELIGIBLE'), { status: 422, serverMessage: 'The time to ask for a return for this order has passed.' });
    expect(closed.message).toBe('The time to ask for a return for this order has passed.');
    expect(closed.isOutcomeUnknown).toBe(false);
    // Codes whose server text is written for staff get the app's own words.
    expect(new ApiError(toApiErrorCode('RETURN_NOT_ALLOWED'), { status: 422, serverMessage: 'Return quantities exceed the purchased quantity remaining after previous returns.' }).message)
      .toBe('Some of these items can no longer be returned. Open the order again.');
  });
});
