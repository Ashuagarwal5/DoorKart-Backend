import { describe, expect, it } from 'vitest';

import { emptyCheckoutDetails, validateCheckoutDetails } from '../../App/BuyNest/src/features/checkout/checkout-details.js';
import { ApiError, toApiErrorCode } from '../../App/BuyNest/src/services/api/api-error.js';

const details = { ...emptyCheckoutDetails, pincode: '226001', deliveryAreaId: 'test-area' };

describe('checkout pincode feedback', () => {
  // Whether DoorKart delivers to a pincode is the server's answer (POST /delivery/check, and again when the order is
  // placed): the app only checks the format, and no longer needs an area to be picked.
  it('accepts a well-formed trimmed pincode, with no area picked', () => {
    const errors = validateCheckoutDetails({ ...details, pincode: ' 226001 ', deliveryAreaId: null });
    expect(errors.pincode).toBeUndefined();
    expect(errors).not.toHaveProperty('deliveryAreaId');
  });

  it.each(['', '012345', '12345', 'ABCDEF'])('keeps format validation for %s', (pincode) => {
    expect(validateCheckoutDetails({ ...details, pincode }).pincode).toBeTruthy();
  });

  it('shows the server\'s own words when DoorKart does not deliver to the address', () => {
    const error = new ApiError(toApiErrorCode('ADDRESS_NOT_SERVICEABLE'), { status: 422, serverMessage: 'We do not deliver to this pincode yet. Check the pincode, or call the shop.' });
    expect(error.code).toBe('ADDRESS_NOT_SERVICEABLE');
    expect(error.message).toContain('We do not deliver to this pincode yet');
    expect(error.isOutcomeUnknown).toBe(false);
  });

  it('recognizes a server refusal as definite and provides actionable feedback', () => {
    const code = toApiErrorCode('DELIVERY_PINCODE_UNSUPPORTED');
    expect(code).toBe('DELIVERY_PINCODE_UNSUPPORTED');
    const error = new ApiError(code, { status: 422 });
    expect(error.message).toContain('choose another delivery area');
    expect(error.isOutcomeUnknown).toBe(false);
  });
});
