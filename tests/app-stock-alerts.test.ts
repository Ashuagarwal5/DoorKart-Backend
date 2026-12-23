import { describe, expect, it } from 'vitest';

import { productNext } from '../../App/BuyNest/src/features/auth/registration-form.js';
import { routeForNotification } from '../../App/BuyNest/src/features/notifications/notification-target.js';
import { describeStockAlert, isPendingAsk } from '../../App/BuyNest/src/features/stock-alerts/stock-alerts-state.js';
import { ApiError, toApiErrorCode } from '../../App/BuyNest/src/services/api/api-error.js';

const MINUTE = 60_000;

describe('customer app: "Notify me when it\'s back"', () => {
  it('finishes a request after signing in, but not an old one', () => {
    const ask = { productId: 'p1', at: 1_000_000 };
    expect(isPendingAsk(null, ask.at)).toBe(false);
    expect(isPendingAsk(ask, ask.at + 5 * MINUTE)).toBe(true);
    expect(isPendingAsk(ask, ask.at + 15 * MINUTE)).toBe(false);
    // The phone's clock was turned back.
    expect(isPendingAsk(ask, ask.at - MINUTE)).toBe(false);
  });

  it('promises an email only when the shop can send one', () => {
    expect(describeStockAlert(true, true)).toContain('one email');
    expect(describeStockAlert(true, false)).not.toContain('email');
    expect(describeStockAlert(true, false)).toContain('can’t reserve');
  });

  it('returns to a product after signing in, and never to anything else', () => {
    expect(productNext('product', 'cmabc123')).toBe('cmabc123');
    for (const [next, id] of [['product', '../orders'], ['product', 'https://x.test'], ['product', ['a']], ['product', undefined], ['checkout', 'cmabc123'], [undefined, 'cmabc123']]) {
      expect(productNext(next, id)).toBeNull();
    }
  });

  it('opens the product from the message', () => {
    expect(routeForNotification('PRODUCT', { productId: 'cmabc123' })).toEqual({ pathname: '/product/[id]', params: { id: 'cmabc123' } });
  });

  it.each(['STOCK_ALERTS_FULL', 'STOCK_ALERTS_OFF', 'PRODUCT_IN_STOCK', 'WISHLIST_FULL', 'COUPON_NOT_VALID'])('shows the shop\'s own words for %s', (code) => {
    expect(new ApiError(toApiErrorCode(code), { status: 409, serverMessage: 'In the shop\'s words.' }).message).toBe('In the shop\'s words.');
  });
});
