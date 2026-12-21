import { describe, expect, it } from 'vitest';

import { cartReducer, initialCartState, type CartState } from '../../App/BuyNest/src/features/cart/cart-reducer.js';
import {
  canMeetMinimum, decreaseRemovesLine, describeMinimum, minimumIssue, startingQuantity,
} from '../../App/BuyNest/src/features/cart/minimum-quantity.js';
import { selectProductPack } from '../../App/BuyNest/src/features/cart/product-pack.js';
import { extractOtp, NO_CODE_FOUND, nextOtpValue, UNCLEAR_CODE } from '../../App/BuyNest/src/features/auth/otp-code.js';
import type { Product } from '../../App/BuyNest/src/types/catalog.js';

const pen = (overrides: Partial<Product> = {}): Product => ({
  id: 'pen', name: 'Gel pen', slug: 'gel-pen', description: 'Blue', categoryId: 'c', categorySlug: 'stationery', categoryName: 'Stationery',
  images: [], mrp: 1200, sellingPrice: 1000, stockQuantity: 50, isFeatured: false, isNew: false, kind: 'STANDARD',
  variants: [{ id: 'p5', label: 'Pack of 5', unitsPerPack: 5, mrp: 6000, sellingPrice: 4500, availableQuantity: 10 }],
  minOrderQuantity: 3, ...overrides,
});
const add = (state: CartState, product: Product, quantity = 1) => cartReducer(state, { type: 'add', product, quantity });

describe('customer app: minimum order quantity in the cart', () => {
  it('starts a new line at the minimum, and adds one at a time after that', () => {
    let state = add(initialCartState, pen());
    expect(state.entries[0]?.quantity).toBe(3);
    state = add(state, pen());
    expect(state.entries[0]?.quantity).toBe(4);
  });

  it('counts packs by their pieces: one pack of 5 meets a minimum of 3', () => {
    const pack = selectProductPack(pen(), 'p5');
    expect(startingQuantity(pack, [])).toBe(1);
    expect(startingQuantity(selectProductPack(pen({ minOrderQuantity: 12 }), 'p5'), [])).toBe(3);
    // A new pack line starts at 3 packs (15 pieces) for a minimum of 12, so single pieces then start at 1.
    const packFirst = add(initialCartState, selectProductPack(pen({ minOrderQuantity: 12 }), 'p5'));
    expect(packFirst.entries[0]?.quantity).toBe(3);
    expect(startingQuantity(pen({ minOrderQuantity: 12 }), packFirst.entries)).toBe(1);
    // With only 1 pack (5 pieces) in the cart, single pieces start at 7.
    const onePack = cartReducer(initialCartState, { type: 'hydrate', entries: [{ product: selectProductPack(pen({ minOrderQuantity: 12 }), 'p5'), quantity: 1 }] });
    expect(startingQuantity(pen({ minOrderQuantity: 12 }), onePack.entries)).toBe(7);
  });

  it('adds nothing when fewer than the minimum are available', () => {
    expect(add(initialCartState, pen({ stockQuantity: 2 })).entries).toEqual([]);
    expect(canMeetMinimum(pen({ stockQuantity: 2 }))).toBe(false);
    expect(canMeetMinimum(pen({ stockQuantity: 3 }))).toBe(true);
  });

  it('turns "−" into remove at the minimum, and never leaves a line below it', () => {
    const state = add(initialCartState, pen(), 4);
    expect(decreaseRemovesLine(pen(), state.entries)).toBe(false);
    const atMinimum = cartReducer(state, { type: 'setQuantity', productId: 'pen', quantity: 3 });
    expect(decreaseRemovesLine(pen(), atMinimum.entries)).toBe(true);
  });

  it('never raises a cart by itself when the minimum goes up, but reports it', () => {
    const state = add(initialCartState, pen({ minOrderQuantity: 1 }), 2);
    const synced = cartReducer(state, { type: 'sync', products: [pen({ minOrderQuantity: 5 })], unavailableIds: [] });
    expect(synced.entries[0]?.quantity).toBe(2);
    expect(minimumIssue(synced.entries[0]!.product, synced.entries)).toBe('Minimum order is 5 pieces. Add 3 more.');
    expect(minimumIssue(pen(), add(initialCartState, pen()).entries)).toBeNull();
  });

  it('treats carts and servers from before minimums as having none', () => {
    const old = pen({ minOrderQuantity: undefined });
    expect(add(initialCartState, old).entries[0]?.quantity).toBe(1);
    expect(describeMinimum(old)).toBeNull();
    expect(describeMinimum(pen())).toBe('Minimum order: 3 pieces');
    expect(describeMinimum(pen({ kind: 'COMBO', minOrderQuantity: 2 }))).toBe('Minimum order: 2 combos');
  });
});

describe('customer app: pasting the sign-in code', () => {
  it('accepts one clear code, written in any usual way', () => {
    for (const text of ['482913', '482 913', '482-913', 'Your code is 482913.', ' 482913\n', 'Your DoorKart sign-in code:\n\n482913\n\nIt works for 10 minutes', '482913 and again 482913']) {
      expect(extractOtp(text)).toEqual({ code: '482913' });
    }
  });

  it('refuses text with no code, two codes, or a longer number', () => {
    expect(extractOtp('hello')).toEqual({ error: NO_CODE_FOUND });
    expect(extractOtp('12345')).toEqual({ error: NO_CODE_FOUND });
    expect(extractOtp('482913 or 111222')).toEqual({ error: UNCLEAR_CODE });
    expect(extractOtp('Call 9876543210')).toEqual({ error: UNCLEAR_CODE });
    expect(extractOtp('4829131')).toEqual({ error: UNCLEAR_CODE });
  });

  it('keeps typing as it was, and reads a paste or autofill from what was added', () => {
    expect(nextOtpValue('48', '482')).toEqual({ digits: '482' });
    expect(nextOtpValue('482913', '4829137')).toEqual({ digits: '482913' });
    expect(nextOtpValue('', '482 913')).toEqual({ digits: '482913' });
    expect(nextOtpValue('12', '12Your code is 482913')).toEqual({ digits: '482913' });
    expect(nextOtpValue('', '9876543210')).toEqual({ error: UNCLEAR_CODE });
  });
});
