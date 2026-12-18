import { beforeEach, describe, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => ({ getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn(), multiRemove: vi.fn() }));
vi.mock('../../App/BuyNest/node_modules/@react-native-async-storage/async-storage/lib/module/index.js', () => ({ default: storage }));
vi.mock('../../App/BuyNest/node_modules/@react-native-async-storage/async-storage/lib/commonjs/index.js', () => ({ default: storage }));

import {
  clearCustomerData, CUSTOMER_DATA_KEYS, hasUnsentOrder, KEPT_ON_SIGN_OUT,
} from '../../App/BuyNest/src/features/auth/customer-data.js';
import { StorageKeys } from '../../App/BuyNest/src/services/storage.js';

describe('customer data left on the phone at sign-out', () => {
  beforeEach(() => vi.resetAllMocks());

  it('removes everything about the customer and keeps only the theme and the install id', () => {
    expect([...KEPT_ON_SIGN_OUT].sort()).toEqual([StorageKeys.installationId, StorageKeys.themePreference].sort());
    expect([...CUSTOMER_DATA_KEYS].sort()).toEqual(
      [
        StorageKeys.cart, StorageKeys.wishlist, StorageKeys.addresses, StorageKeys.checkoutDetails,
        StorageKeys.trackedOrders, StorageKeys.pendingOrder, StorageKeys.legacyPendingOrder, StorageKeys.legacyLocalOrders,
      ].sort()
    );
    // Every key is one or the other, so a new key cannot be forgotten.
    expect(CUSTOMER_DATA_KEYS.length + KEPT_ON_SIGN_OUT.length).toBe(Object.keys(StorageKeys).length);
  });

  it('clears them in one call and reports a phone that refuses', async () => {
    storage.multiRemove.mockResolvedValueOnce(undefined);
    expect(await clearCustomerData()).toBe(true);
    expect(storage.multiRemove).toHaveBeenCalledWith([...CUSTOMER_DATA_KEYS]);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    storage.multiRemove.mockRejectedValueOnce(new Error('disk full'));
    expect(await clearCustomerData()).toBe(false);
  });

  it('treats an unsent order, or a phone that cannot tell, as needing the customer\'s consent', async () => {
    storage.getItem.mockResolvedValueOnce(null);
    expect(await hasUnsentOrder()).toBe(false);
    storage.getItem.mockResolvedValueOnce(JSON.stringify({ version: 2, attempt: { clientRequestId: 'x' } }));
    expect(await hasUnsentOrder()).toBe(true);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    storage.getItem.mockRejectedValueOnce(new Error('unavailable'));
    expect(await hasUnsentOrder()).toBe(true);
    expect(storage.getItem).toHaveBeenCalledWith(StorageKeys.pendingOrder);
  });
});
