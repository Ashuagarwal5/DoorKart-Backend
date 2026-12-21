import { describe, expect, it } from 'vitest';

import {
  emptyCheckoutDetails, parseMapPin, pinFields, pinPincodeMismatch, roundCoordinate,
} from '../../App/BuyNest/src/features/checkout/checkout-details.js';
import { fillEmptyFields, geocodedPincode, suggestedFields } from '../../App/BuyNest/src/features/addresses/pin-address.js';

const PIN = { latitude: 26.938912, longitude: 75.787301, pincode: '302019' };

describe('the app map pin', () => {
  it('loads a saved pin only when it is a real point, and drops a bad pincode', () => {
    expect(parseMapPin(PIN)).toEqual(PIN);
    expect(parseMapPin({ ...PIN, pincode: '12' })).toEqual({ ...PIN, pincode: null });
    expect(parseMapPin(undefined)).toBeNull();
    expect(parseMapPin({ latitude: 95, longitude: 75 })).toBeNull();
    expect(parseMapPin({ latitude: '26.9', longitude: 75 })).toBeNull();
  });

  it('warns only when the pin pincode is known and differs from a complete typed one', () => {
    expect(pinPincodeMismatch({ pincode: '302020', pin: PIN })).toBe('302019');
    expect(pinPincodeMismatch({ pincode: '302019', pin: PIN })).toBeNull();
    expect(pinPincodeMismatch({ pincode: '3020', pin: PIN })).toBeNull();
    expect(pinPincodeMismatch({ pincode: '302020', pin: { ...PIN, pincode: null } })).toBeNull();
    expect(pinPincodeMismatch({ pincode: '302020', pin: null })).toBeNull();
  });

  it('sends the pin to the server as the order fields, or nothing', () => {
    expect(pinFields(PIN)).toEqual({ latitude: PIN.latitude, longitude: PIN.longitude, pinPincode: '302019' });
    expect(pinFields({ ...PIN, pincode: null })).toEqual({ latitude: PIN.latitude, longitude: PIN.longitude });
    expect(pinFields(null)).toEqual({});
    expect(roundCoordinate(26.93891234)).toBe(26.938912);
  });

  it('suggests address fields from the phone lookup and fills only empty ones', () => {
    const place = { streetNumber: '12', street: 'Ajmer Road', district: 'Sodala', city: 'Jaipur', region: 'Rajasthan', postalCode: '302 019' };
    expect(geocodedPincode(place)).toBe('302019');
    expect(geocodedPincode({ postalCode: 'SW1A' })).toBeNull();
    expect(suggestedFields(place)).toEqual({ addressLine1: '12 Ajmer Road', addressLine2: 'Sodala', city: 'Jaipur', state: 'Rajasthan', pincode: '302019' });
    expect(suggestedFields(null)).toEqual({});
    const typed = { ...emptyCheckoutDetails, addressLine1: 'Flat 4, Green View', pincode: '302020' };
    expect(fillEmptyFields(typed, suggestedFields(place))).toEqual({ addressLine2: 'Sodala', city: 'Jaipur', state: 'Rajasthan' });
  });
});
