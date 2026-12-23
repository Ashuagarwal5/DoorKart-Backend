import { beforeEach, describe, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => ({ getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn(), multiRemove: vi.fn() }));
vi.mock('../../App/BuyNest/node_modules/@react-native-async-storage/async-storage/lib/module/index.js', () => ({ default: storage }));
vi.mock('../../App/BuyNest/node_modules/@react-native-async-storage/async-storage/lib/commonjs/index.js', () => ({ default: storage }));

import {
  cleanCouponCode, couponTerms, couponTitle, judgeCoupon, type OfferedCoupon, recallCoupon, rememberCoupon, sortCoupons,
} from '../../App/BuyNest/src/features/checkout/coupons.js';
import { keepPendingOrder } from '../../App/BuyNest/src/features/orders/pending-order-access.js';
import { createAttempt, fingerprintSubmission, type OrderSubmission } from '../../App/BuyNest/src/features/orders/pending-order.js';
import { ApiError, toApiErrorCode } from '../../App/BuyNest/src/services/api/api-error.js';

const order: OrderSubmission = {
  customer: { fullName: 'Asha Rao', mobile: '9876543210' },
  address: { addressLine1: '12 Park Road', addressLine2: '', landmark: '', city: 'Jaipur', pincode: '302006' },
  items: [{ productId: 'p1', quantity: 2 }],
  paymentMethod: 'COD',
  expectedTotalPaise: 40000,
};
const offer: OfferedCoupon = {
  code: 'WELCOME50', type: 'AMOUNT', amount: 5000, percent: null, maxDiscount: null, minimumOrder: 49900, firstOrderOnly: true, endsOn: '2027-01-31',
};

describe('customer app: a coupon the shop refuses', () => {
  it.each([false, true])('ends the attempt, because no order was made (retry: %s)', (isReplay) => {
    const refused = new ApiError(toApiErrorCode('COUPON_NOT_VALID'), { status: 409, serverMessage: 'This coupon has ended.' });
    expect(refused.code).toBe('COUPON_NOT_VALID');
    expect(refused.isOutcomeUnknown).toBe(false);
    expect(keepPendingOrder(refused, isReplay, 'account-a')).toBe(false);
    expect(refused.message).toBe('This coupon has ended.');
  });
});

describe('customer app: the coupon is part of the order', () => {
  beforeEach(() => vi.resetModules());

  it('sees another coupon, or none, as another order', () => {
    const plain = fingerprintSubmission(order);
    const welcome = fingerprintSubmission({ ...order, couponCode: 'WELCOME50' });
    expect(new Set([plain, welcome, fingerprintSubmission({ ...order, couponCode: 'DIWALI10' })]).size).toBe(3);
    expect(fingerprintSubmission({ ...order, couponCode: 'WELCOME50' })).toBe(welcome);
  });

  it('describes an order without a coupon as before, so an attempt saved by an older version still matches', () => {
    expect(fingerprintSubmission(order)).not.toContain('coupon');
  });

  it('sends the coupon again when a lost order is retried after a restart', async () => {
    const attempt = createAttempt({ ...order, couponCode: 'WELCOME50' }, new Date('2026-12-23T10:00:00Z'), 'account-a');
    storage.removeItem.mockResolvedValue(undefined);
    storage.setItem.mockResolvedValue(undefined);
    storage.getItem.mockResolvedValue(JSON.stringify({ version: 3, attempt }));
    const { loadPendingAttempt } = await import('../../App/BuyNest/src/features/orders/pending-order.js');
    const loaded = await loadPendingAttempt();
    expect(loaded?.request).toEqual(attempt.request);
    expect(loaded?.request.couponCode).toBe('WELCOME50');
    expect(loaded?.status).toBe('UNKNOWN');
  });
});

describe('customer app: judging the chosen coupon', () => {
  const answer = { code: 'WELCOME50', applied: true, discount: 5000, problem: null };

  it('waits until the shop has answered about this very code', () => {
    expect(judgeCoupon('', answer)).toEqual({ status: 'none' });
    expect(judgeCoupon('WELCOME50', null)).toEqual({ status: 'unconfirmed' });
    expect(judgeCoupon('DIWALI10', answer)).toEqual({ status: 'unconfirmed' });
    expect(judgeCoupon('WELCOME50', answer)).toEqual({ status: 'applied', discount: 5000 });
  });

  it('passes on the reason', () => {
    const problem = { message: 'Add ₹120 more to use this coupon.' };
    expect(judgeCoupon('WELCOME50', { ...answer, applied: false, discount: 0, problem })).toEqual({ status: 'problem', message: problem.message });
  });

  it('remembers a code only for the sign-in it was typed in', () => {
    rememberCoupon('token-a', 'WELCOME50');
    expect(recallCoupon('token-a')).toBe('WELCOME50');
    expect(recallCoupon('token-b')).toBe('');
    rememberCoupon('token-a', '');
    expect(recallCoupon('token-a')).toBe('');
  });
});

describe('customer app: showing the offers', () => {
  it('cleans what is typed', () => {
    expect(cleanCouponCode('  welcome50 ')).toBe('WELCOME50');
    expect(cleanCouponCode('x'.repeat(60))).toHaveLength(40);
  });

  it('says what it gives and its real conditions', () => {
    expect(couponTitle(offer)).toBe('₹50 off');
    expect(couponTerms(offer)).toBe('On items worth ₹499 or more · First order only · Until 31 Jan 2027');
    const percent: OfferedCoupon = { ...offer, type: 'PERCENT', amount: null, percent: 10, maxDiscount: 10000, minimumOrder: 0, firstOrderOnly: false };
    expect(couponTitle(percent)).toBe('10% off, up to ₹100');
    expect(couponTitle({ ...percent, maxDiscount: null })).toBe('10% off');
    expect(couponTerms(percent)).toBe('Until 31 Jan 2027');
  });

  it('puts the ones the cart qualifies for first', () => {
    const small: OfferedCoupon = { ...offer, code: 'SMALL', minimumOrder: 10000 };
    expect(sortCoupons([offer, small], 20000).map((c) => c.code)).toEqual(['SMALL', 'WELCOME50']);
    expect(sortCoupons([offer, small], 60000).map((c) => c.code)).toEqual(['WELCOME50', 'SMALL']);
  });
});
