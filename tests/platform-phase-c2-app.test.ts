import { describe, expect, it } from 'vitest';

import {
  emptyCheckoutDetails, parseMapPin, pinFields, pinPincodeMismatch, roundCoordinate,
} from '../../App/BuyNest/src/features/checkout/checkout-details.js';
import {
  describePlace, geocodedPincode, landmarkFor, mergePinFields, metresBetween, shopName, suggestedFields,
} from '../../App/BuyNest/src/features/addresses/pin-address.js';
import { formatAddressLines, landmarkLine } from '../../App/BuyNest/src/features/addresses/address-types.js';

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
    // The phone's area name is never used: in small towns it can be another place (the tehsil).
    expect(suggestedFields(place)).toEqual({ addressLine1: '12 Ajmer Road', city: 'Jaipur', state: 'Rajasthan', pincode: '302019' });
    expect(suggestedFields(null)).toEqual({});
    const typed = { ...emptyCheckoutDetails, addressLine1: 'Flat 4, Green View', pincode: '302020' };
    expect(mergePinFields(typed, suggestedFields(place), {}).changes).toEqual({ city: 'Jaipur', state: 'Rajasthan' });
  });

  it('describes a spot honestly: street or building when known, else only the town', () => {
    const townOnly = { name: 'V5Q4+6H', district: 'Phulera', city: 'Sambhar', region: 'Rajasthan', country: 'India', postalCode: '303604', formattedAddress: 'V5Q4+6H, Phulera, Sambhar, Rajasthan 303604, India' };
    expect(describePlace(townOnly)).toEqual({ title: 'Sambhar', detail: 'Rajasthan, 303604', approximate: true });
    expect(suggestedFields(townOnly)).toEqual({ city: 'Sambhar', state: 'Rajasthan', pincode: '303604' });
    // A road the street fields leave out, from the full address line.
    const roadInLine = { ...townOnly, formattedAddress: 'V5Q4+6H Main Market Rd, Phulera, Sambhar, Rajasthan 303604, India' };
    expect(describePlace(roadInLine)).toEqual({ title: 'Main Market Rd', detail: 'Sambhar, Rajasthan, 303604', approximate: false });
    // An area given as the spot's name (the phone does this for spots it knows little about) is not a place name.
    const areaAsName = { ...townOnly, name: 'Phulera', formattedAddress: 'Phulera, Sambhar, Rajasthan 303604, India' };
    expect(describePlace(areaAsName)).toEqual({ title: 'Sambhar', detail: 'Rajasthan, 303604', approximate: true });
    expect(suggestedFields(areaAsName)).toEqual({ city: 'Sambhar', state: 'Rajasthan', pincode: '303604' });
    expect(describePlace({ postalCode: null })).toBeNull();
  });

  it('moves pin-filled fields with the pin and asks before replacing typed ones', () => {
    const building = { name: 'Kamal Gaur Bhavan', city: 'Sambhar', region: 'Rajasthan', postalCode: '303604' };
    const jaipur = { streetNumber: '22', street: 'New Sanganer Road', city: 'Jaipur', region: 'Rajasthan', postalCode: '302019' };
    const first = mergePinFields(emptyCheckoutDetails, suggestedFields(building), {});
    expect(first.conflicts).toEqual({});
    const pinned = { ...emptyCheckoutDetails, ...first.changes };
    expect(mergePinFields(pinned, suggestedFields(jaipur), first.filled)).toMatchObject({
      changes: { addressLine1: '22 New Sanganer Road', city: 'Jaipur', pincode: '302019' },
      conflicts: {},
    });
    const typed = { ...pinned, addressLine1: 'Flat 4, Green View' };
    expect(mergePinFields(typed, suggestedFields(jaipur), first.filled)).toMatchObject({
      changes: { city: 'Jaipur', pincode: '302019' },
      conflicts: { addressLine1: '22 New Sanganer Road' },
    });
  });

  it('turns a shop tapped on the map into the landmark, and lets it follow the pin', () => {
    // Google names map places with a Hindi second line.
    expect(shopName('THE PIZZERIA\nथे पिज़्ज़ेरिया')).toBe('THE PIZZERIA');
    expect(landmarkFor('THE PIZZERIA\nथे पिज़्ज़ेरिया')).toBe('Near THE PIZZERIA');
    expect(landmarkFor('Near Shiv Mandir')).toBe('Near Shiv Mandir');
    expect(landmarkFor('  ')).toBe('');
    // About 111 m per 0.001 degree of latitude: inside and outside the 150 m the landmark is kept for.
    const shop = { latitude: 26.9126, longitude: 75.1897 };
    expect(metresBetween(shop, { latitude: 26.9136, longitude: 75.1897 })).toBeGreaterThan(105);
    expect(metresBetween(shop, { latitude: 26.9136, longitude: 75.1897 })).toBeLessThan(118);
    expect(metresBetween(shop, shop)).toBe(0);

    const town = { city: 'Sambhar', region: 'Rajasthan', postalCode: '303604' };
    const atShop = mergePinFields(emptyCheckoutDetails, { ...suggestedFields(town), landmark: 'Near THE PIZZERIA' }, {});
    expect(atShop.changes).toMatchObject({ landmark: 'Near THE PIZZERIA', city: 'Sambhar', pincode: '303604' });
    // The pin moved on without a shop: the landmark the pin gave is cleared, not left behind.
    const moved = mergePinFields({ ...emptyCheckoutDetails, ...atShop.changes }, suggestedFields(town), atShop.filled);
    expect(moved.changes).toEqual({ landmark: '' });
    // A landmark the customer typed is theirs: a tapped shop only asks.
    const typed = { ...emptyCheckoutDetails, landmark: 'Opposite the post office' };
    expect(mergePinFields(typed, { landmark: 'Near THE PIZZERIA' }, {}).conflicts).toEqual({ landmark: 'Near THE PIZZERIA' });
  });

  it('shows a landmark with "Near" once, whether the shop was tapped on the map or the name was typed', () => {
    expect(landmarkLine(landmarkFor('THE PIZZERIA'))).toBe('Near THE PIZZERIA');
    expect(landmarkLine('City Hospital')).toBe('Near City Hospital');
    expect(landmarkLine('Opposite the post office')).toBe('Opposite the post office');
    expect(landmarkLine('  ')).toBe('');
    const address = { ...emptyCheckoutDetails, addressLine1: '12, Gandhi Nagar', landmark: 'Near THE PIZZERIA', city: 'Sambhar', state: 'Rajasthan', pincode: '303604' };
    expect(formatAddressLines(address)).toEqual(['12, Gandhi Nagar', 'Near THE PIZZERIA', 'Sambhar - 303604', 'Rajasthan']);
    expect(formatAddressLines({ ...address, landmark: '' })).toEqual(['12, Gandhi Nagar', 'Sambhar - 303604', 'Rajasthan']);
  });
});
