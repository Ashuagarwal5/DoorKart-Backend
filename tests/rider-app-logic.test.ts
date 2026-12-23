import { describe, expect, it } from 'vitest';

import { apiVersionOf, supportsActions } from '../../App/DoorKartRider/src/features/session/api-version.js';
import { EXPIRY_WARNING_MS, expiryState } from '../../App/DoorKartRider/src/features/session/expiry.js';
import {
  cashTotals, groupToday, isOverdue, pickupDay, showsCashWarning, showsPinWarning,
} from '../../App/DoorKartRider/src/features/today/today-model.js';
import { parseToday } from '../../App/DoorKartRider/src/services/api/rider-parse.js';
import { addDays, formatDateTime, formatDay, formatTime, shopDayKey } from '../../App/DoorKartRider/src/utils/date.js';
import { addressLines, landmarkText, mapsLink, phoneLink, whatsAppLink } from '../../App/DoorKartRider/src/utils/links.js';
import { formatCurrency, formatSigned } from '../../App/DoorKartRider/src/utils/money.js';

/** The rider app's plain logic (App/DoorKartRider), tested here like the customer app's. No database. */

const PLACE = {
  customerName: 'Asha Verma', customerPhone: '9876543210', addressLine1: '12 Shastri Street', addressLine2: '', landmark: 'Temple',
  area: 'Gandhi Nagar', city: 'Jaipur', pincode: '302015',
};
const delivery = (id: string, orderStatus: string, extra: object = {}) => ({
  ...PLACE, id, orderNumber: `DK-${id}`, orderStatus, items: [{ productName: 'Notebook', packLabel: null, quantity: 2 }],
  totalPaise: 23000, amountDuePaise: 23000, attemptKey: 'a1.x', ...extra,
});
const pickup = (id: string, scheduledFor: string | null, extra: object = {}) => ({
  id, reference: `RT-${id}`, kind: 'RETURN_REFUND', goodsStage: scheduledFor ? 'PICKUP_SCHEDULED' : 'WAITING', pickupScheduledFor: scheduledFor,
  pickupSlot: null, items: [], order: { ...PLACE, orderNumber: `DK-${id}` }, refundAtDoorPaise: 5000, attemptKey: 'a1.y', ...extra,
});
const today = (deliveries: object[], pickups: object[] = []) => parseToday({ cashInHandPaise: 0, deliveries, pickups });
const only = <T>(items: T[]): T => {
  expect(items).toHaveLength(1);
  return items[0]!;
};
/** 23 Dec 2026, 9:10 pm in India. */
const NOW = Date.parse('2026-12-23T15:40:00Z');

describe('today\'s groups', () => {
  it('puts each delivery where the rider needs it, in the server\'s order', () => {
    const groups = groupToday(today([
      delivery('1', 'PACKED'), delivery('2', 'OUT_FOR_DELIVERY'), delivery('3', 'PLACED'), delivery('4', 'CONFIRMED'), delivery('5', 'OUT_FOR_DELIVERY'),
    ]), NOW);
    expect(groups.onTheWay.map((row) => row.id)).toEqual(['2', '5']);
    expect(groups.ready.map((row) => row.id)).toEqual(['1']);
    expect(groups.preparing.map((row) => row.id)).toEqual(['3', '4']);
  });

  it('splits pickups by IST shop day: due and overdue, later, waiting for a day', () => {
    const groups = groupToday(today([], [
      pickup('late', '2026-12-21T18:30:00Z'), pickup('today', '2026-12-22T18:30:00Z'), pickup('tomorrow', '2026-12-23T18:30:00Z'), pickup('none', null),
      // Missed: back to waiting, whatever day is still on it.
      pickup('missed', '2026-12-22T18:30:00Z', { goodsStage: 'WAITING' }),
    ]), NOW);
    expect(groups.pickupsDue.map((row) => row.id)).toEqual(['late', 'today']);
    expect(groups.pickupsLater.map((row) => row.id)).toEqual(['tomorrow']);
    expect(groups.pickupsWaiting.map((row) => row.id)).toEqual(['none', 'missed']);
    expect(groups.pickupsDue.map((row) => isOverdue(row, NOW))).toEqual([true, false]);
    expect(groups.pickupsDue.map(pickupDay)).toEqual(['2026-12-22', '2026-12-23']);
    // Just after midnight in India the same pickup is overdue, although the UTC date has not changed.
    expect(isOverdue(groups.pickupsDue[1]!, Date.parse('2026-12-23T18:31:00Z'))).toBe(true);
  });

  it('adds up the cash to collect and to hand back', () => {
    const list = today([delivery('1', 'PACKED'), delivery('2', 'PLACED', { amountDuePaise: 0 })], [pickup('a', null), pickup('b', null, { refundAtDoorPaise: 0 })]);
    expect(cashTotals(list)).toEqual({ toCollectPaise: 23000, toHandBackPaise: 5000 });
  });
});

describe('the warnings', () => {
  it('shows the cash warning only for a flagged customer with money due', () => {
    expect(showsCashWarning({ cashRisk: true, amountDuePaise: 100 })).toBe(true);
    expect(showsCashWarning({ cashRisk: true, amountDuePaise: 0 })).toBe(false);
    expect(showsCashWarning({ cashRisk: false, amountDuePaise: 100 })).toBe(false);
  });

  it('shows the pin warning only when there is a pin that differs', () => {
    expect(showsPinWarning({ latitude: 26.9, pinPincodeMismatch: true })).toBe(true);
    expect(showsPinWarning({ latitude: 26.9, pinPincodeMismatch: false })).toBe(false);
    expect(showsPinWarning({ latitude: null, pinPincodeMismatch: true })).toBe(false);
  });
});

describe('reading the server\'s answer', () => {
  it('counts missing newer fields as none or no', () => {
    const { deliveries, pickups } = today([delivery('1', 'PACKED', { attemptKey: undefined })], [pickup('a', null)]);
    const missing = { deliveryInstructions: null, latitude: null, longitude: null, pinPincodeMismatch: false };
    expect(only(deliveries)).toMatchObject({ ...missing, cashRisk: false, attemptKey: null });
    expect(only(pickups).order).toMatchObject(missing);
  });

  it('never keeps half a pin or an impossible one', () => {
    for (const pin of [{ latitude: 26.9 }, { latitude: 26.9, longitude: null }, { latitude: '26.9', longitude: 75.7 }, { latitude: 95, longitude: 75.7 }]) {
      expect(only(today([delivery('1', 'PACKED', pin)]).deliveries)).toMatchObject({ latitude: null, longitude: null });
    }
  });

  it('refuses an answer it cannot trust instead of showing wrong money', () => {
    for (const broken of [{ amountDuePaise: '23000' }, { amountDuePaise: 230.5 }, { orderStatus: 'DELIVERED' }, { items: null }]) {
      expect(() => today([delivery('1', 'PACKED', broken)])).toThrow(expect.objectContaining({ code: 'MALFORMED_RESPONSE' }));
    }
  });
});

describe('the version check', () => {
  it('is read-only below version 3, and for a server that sends no version', () => {
    expect(supportsActions(apiVersionOf({ version: 3 }))).toBe(true);
    // Later versions add things; they never take away what this app uses.
    expect(supportsActions(apiVersionOf({ version: 4 }))).toBe(true);
    for (const api of [{ version: 1 }, { version: 2 }, { version: '3' }, {}, null, undefined]) expect(supportsActions(apiVersionOf(api))).toBe(false);
  });
});

describe('the sign-in expiry warning', () => {
  it('starts exactly 30 minutes before the end', () => {
    const ends = new Date(NOW).toISOString();
    expect(expiryState(ends, NOW - EXPIRY_WARNING_MS - 1)).toBe('ok');
    expect(expiryState(ends, NOW - EXPIRY_WARNING_MS)).toBe('soon');
    expect(expiryState(ends, NOW - 1)).toBe('soon');
    expect(expiryState(ends, NOW)).toBe('ended');
    expect(expiryState('not a time', NOW)).toBe('ok');
  });
});

describe('dates in shop time', () => {
  it('uses the Indian day and clock whatever the phone\'s time zone is', () => {
    expect(shopDayKey(Date.parse('2026-12-23T18:29:59Z'))).toBe('2026-12-23');
    expect(shopDayKey(Date.parse('2026-12-23T18:30:00Z'))).toBe('2026-12-24');
    expect(formatTime(NOW)).toBe('9:10 pm');
    expect(formatTime('2026-12-22T18:35:00Z')).toBe('12:05 am');
    expect(formatTime('2026-12-23T06:30:00Z')).toBe('12:00 pm');
    expect(formatDateTime('2026-12-23T15:40:00Z')).toBe('23 Dec 2026, 9:10 pm');
    expect(formatDateTime('nonsense')).toBe('');
  });

  it('steps over month and year ends', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2027-03-01', -1)).toBe('2027-02-28');
    expect(formatDay('2027-01-05')).toBe('5 Jan 2027');
  });
});

describe('money', () => {
  it('writes paise as rupees, with the minus in front', () => {
    expect(formatCurrency(14900)).toBe('₹149');
    expect(formatCurrency(10050)).toBe('₹100.50');
    expect(formatCurrency(12345600)).toBe('₹1,23,456');
    expect(formatCurrency(-5000)).toBe('-₹50');
    expect(formatSigned(5000)).toBe('+₹50');
    expect(formatSigned(-5000)).toBe('-₹50');
    expect(formatSigned(0)).toBe('₹0');
  });
});

describe('links', () => {
  const place = { ...PLACE, latitude: null, longitude: null };

  it('opens directions to the pin when there is one, otherwise a search for the typed address', () => {
    expect(mapsLink({ ...place, latitude: 26.938912, longitude: 75.787301 }))
      .toEqual({ kind: 'navigate', url: 'https://www.google.com/maps/dir/?api=1&destination=26.938912,75.787301' });
    expect(mapsLink(place)).toEqual({
      kind: 'search', url: 'https://www.google.com/maps/search/?api=1&query=12%20Shastri%20Street%2C%20Gandhi%20Nagar%2C%20Jaipur%20302015',
    });
    // Zero is a real coordinate, not "no pin".
    expect(mapsLink({ ...place, latitude: 0, longitude: 0 }).kind).toBe('navigate');
  });

  it('says "Near" once, and only for a bare landmark', () => {
    expect(landmarkText('Temple')).toBe('Near Temple');
    expect(landmarkText('Near THE PIZZERIA')).toBe('Near THE PIZZERIA');
    expect(landmarkText('opposite the post office')).toBe('opposite the post office');
    expect(landmarkText('Nearby Stores')).toBe('Near Nearby Stores');
    expect(landmarkText('  ')).toBeNull();
    expect(landmarkText(null)).toBeNull();
  });

  it('writes the address without empty lines', () => {
    expect(addressLines(place)).toEqual(['12 Shastri Street', 'Near Temple', 'Gandhi Nagar', 'Jaipur - 302015']);
    expect(addressLines({ ...place, addressLine2: 'Flat 4', landmark: null })).toEqual(['12 Shastri Street', 'Flat 4', 'Gandhi Nagar', 'Jaipur - 302015']);
  });

  it('gives the dialer digits and WhatsApp a country code', () => {
    expect(phoneLink('+91 98765-43210')).toBe('tel:+919876543210');
    expect(phoneLink('98765 43210')).toBe('tel:9876543210');
    expect(whatsAppLink('98765 43210')).toBe('https://wa.me/919876543210');
    expect(whatsAppLink('+91 98765 43210')).toBe('https://wa.me/919876543210');
  });
});
