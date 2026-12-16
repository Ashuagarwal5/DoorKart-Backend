import { describe, expect, it } from 'vitest';
import { keepPendingOrder } from '../../App/BuyNest/src/features/orders/pending-order-access.js';
import { ApiError, toApiErrorCode } from '../../App/BuyNest/src/services/api/api-error.js';

describe('a blocked customer in the app', () => {
  it('is told the order was refused, so it is not kept as maybe placed', () => {
    const code = toApiErrorCode('CUSTOMER_BLOCKED');
    const error = new ApiError(code, { status: 403 });
    expect(code).toBe('CUSTOMER_BLOCKED');
    expect(error.isOutcomeUnknown).toBe(false);
    expect(keepPendingOrder(error, false)).toBe(false);
    expect(error.message).toContain('contact the shop');
  });
});
