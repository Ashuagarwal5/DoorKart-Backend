import { describe, expect, it } from 'vitest';

import {
  changeWishlist, emptyWishlist, MAX_WISHLIST_ITEMS, parseWishlist, syncWishlist, type WishlistChange, type WishlistServer, type WishlistState,
} from '../../App/BuyNest/src/features/wishlist/wishlist-sync.js';
import { ApiError, type ApiErrorCode } from '../../App/BuyNest/src/services/api/api-error.js';
import { MAX_WISHLIST_ITEMS as SERVER_LIMIT } from '../src/modules/wishlist/wishlist.service.js';

/** A stand-in account. `fail` answers the next call with an error; `during` runs while a request is on its way. */
function account(ids: string[]) {
  const shop = { ids, calls: [] as string[], fail: null as ApiErrorCode | null, during: null as (() => void) | null };
  const call = (name: string, change: () => void) => async () => {
    shop.calls.push(name);
    const { fail, during } = shop;
    shop.during = null;
    during?.();
    if (fail) throw new ApiError(fail);
    change();
    return [...shop.ids];
  };
  const server: WishlistServer = {
    load: () => call('load', () => undefined)(),
    merge: (added) => call(`merge ${added.join()}`, () => { shop.ids = [...added.filter((id) => !shop.ids.includes(id)), ...shop.ids]; })(),
    save: (id) => call(`save ${id}`, () => { if (!shop.ids.includes(id)) shop.ids = [id, ...shop.ids]; })(),
    remove: (id) => call(`remove ${id}`, () => { shop.ids = shop.ids.filter((entry) => entry !== id); })(),
  };
  return { shop, server };
}

function phone(state: WishlistState) {
  const store = { state, current: true, get: () => store.state, set: (next: WishlistState) => { store.state = next; }, isCurrent: () => store.current };
  const tap = (id: string, saved: boolean) => store.set(changeWishlist(store.state, { id, saved }, true));
  return { store, tap };
}

const refusals: [string, WishlistChange][] = [];
const sync = (id: string, server: WishlistServer, store: ReturnType<typeof phone>['store']) =>
  syncWishlist(id, server, store, (error, change) => refusals.push([error.code, change]));

describe('customer app: the wishlist and the account', () => {
  it('keeps the same limit as the server', () => {
    expect(MAX_WISHLIST_ITEMS).toBe(SERVER_LIMIT);
  });

  it('adds what was saved before signing in to the account', async () => {
    const { shop, server } = account(['web']);
    const { store } = phone({ ...emptyWishlist, ids: ['b', 'a'] });
    expect(await sync('asha', server, store)).toBeNull();
    expect(shop.calls).toEqual(['merge b,a']);
    expect(store.state).toEqual({ owner: 'asha', ids: ['b', 'a', 'web'], changes: [] });
  });

  it('takes the account list on a phone with nothing saved', async () => {
    const { shop, server } = account(['web']);
    const { store } = phone(emptyWishlist);
    await sync('asha', server, store);
    expect(shop.calls).toEqual(['load']);
    expect(store.state).toEqual({ owner: 'asha', ids: ['web'], changes: [] });
  });

  it('never mixes one person\'s list into another account, even without a connection', async () => {
    const { shop, server } = account(['ravi-1']);
    shop.fail = 'NETWORK_ERROR';
    const { store } = phone({ owner: 'asha', ids: ['asha-1'], changes: [{ id: 'asha-1', saved: true }] });
    expect((await sync('ravi', server, store))?.code).toBe('NETWORK_ERROR');
    expect(store.state).toEqual({ owner: 'ravi', ids: [], changes: [] });
    shop.fail = null;
    await sync('ravi', server, store);
    expect(shop.ids).toEqual(['ravi-1']);
    expect(store.state.ids).toEqual(['ravi-1']);
  });

  it('sends only what changed when the same person signs in again', async () => {
    const { shop, server } = account(['kept']); // "gone" was taken off on the website meanwhile
    const { store, tap } = phone({ owner: 'asha', ids: ['kept', 'gone'], changes: [] });
    tap('new', true);
    await sync('asha', server, store);
    expect(shop.calls).toEqual(['save new']);
    expect(store.state).toEqual({ owner: 'asha', ids: ['new', 'kept'], changes: [] });
  });

  it('keeps a change made without a connection and sends it later', async () => {
    const { shop, server } = account(['a']);
    const { store, tap } = phone({ owner: 'asha', ids: ['a'], changes: [] });
    shop.fail = 'NETWORK_ERROR';
    tap('b', true);
    tap('a', false);
    expect((await sync('asha', server, store))?.code).toBe('NETWORK_ERROR');
    expect(store.state.ids).toEqual(['b']);
    shop.fail = null;
    expect(await sync('asha', server, store)).toBeNull();
    expect(shop.ids).toEqual(['b']);
    expect(store.state).toEqual({ owner: 'asha', ids: ['b'], changes: [] });
  });

  it('ends up right when the same heart is tapped again while the first tap is on its way', async () => {
    const { shop, server } = account([]);
    const { store, tap } = phone({ owner: 'asha', ids: [], changes: [] });
    tap('a', true);
    shop.during = () => tap('a', false);
    await sync('asha', server, store);
    expect(shop.calls).toEqual(['save a', 'remove a']);
    expect(shop.ids).toEqual([]);
    expect(store.state).toEqual({ owner: 'asha', ids: [], changes: [] });
  });

  it('keeps a heart tapped while the first sign-in is still being merged', async () => {
    const { shop, server } = account(['web']);
    const { store, tap } = phone({ ...emptyWishlist, ids: ['a'] });
    shop.during = () => { tap('b', true); tap('a', false); };
    await sync('asha', server, store);
    expect(shop.ids).toEqual(['b', 'web']);
    expect(store.state).toEqual({ owner: 'asha', ids: ['b', 'web'], changes: [] });
  });

  it.each(['WISHLIST_FULL', 'PRODUCT_NOT_FOUND'] as const)('takes a heart back and says why when the server refuses with %s', async (code) => {
    refusals.length = 0;
    const { shop, server } = account(['a']);
    const { store, tap } = phone({ owner: 'asha', ids: ['a'], changes: [] });
    tap('b', true);
    server.save = async () => { shop.calls.push('save'); throw new ApiError(code); };
    expect(await sync('asha', server, store)).toBeNull();
    expect(store.state).toEqual({ owner: 'asha', ids: ['a'], changes: [] });
    expect(refusals).toEqual([[code, { id: 'b', saved: true }]]);
  });

  it('works on the phone alone with a server that has no account wishlist', async () => {
    const { shop, server } = account([]);
    shop.fail = 'ROUTE_NOT_FOUND';
    const { store, tap } = phone({ ...emptyWishlist, ids: ['a'] });
    expect((await sync('asha', server, store))?.code).toBe('ROUTE_NOT_FOUND');
    tap('b', true);
    await sync('asha', server, store);
    expect(store.state.ids).toEqual(['b', 'a']);
    expect(store.state.owner).toBeNull();
    // Once the server has it, everything arrives.
    shop.fail = null;
    await sync('asha', server, store);
    expect(shop.ids).toEqual(['b', 'a']);
    expect(store.state).toEqual({ owner: 'asha', ids: ['b', 'a'], changes: [] });
  });

  it.each(['merge', 'save', 'load'])('ignores an answer (%s) that arrives after signing out', async (step) => {
    const { shop, server } = account(['web']);
    const { store, tap } = phone(step === 'merge' ? { ...emptyWishlist, ids: ['a'] } : { owner: 'asha', ids: ['a'], changes: [] });
    if (step === 'save') tap('b', true);
    let after: WishlistState | null = null;
    shop.during = () => { store.current = false; after = store.state; };
    await sync('asha', server, store);
    expect(store.state).toBe(after);
  });
});

describe('customer app: the wishlist stored on the phone', () => {
  it('reads the list an older version saved', () => {
    expect(parseWishlist(['a', 'b', 'a', 3, ''])).toEqual({ owner: null, ids: ['a', 'b'], changes: [] });
  });

  it('reads its own format, and treats anything damaged as empty', () => {
    const state: WishlistState = { owner: 'asha', ids: ['a'], changes: [{ id: 'a', saved: true }] };
    expect(parseWishlist(JSON.parse(JSON.stringify(state)))).toEqual(state);
    for (const bad of [null, 'x', 7, {}, { owner: 5, ids: 'a', changes: [null, { id: 1 }] }]) expect(parseWishlist(bad)).toEqual(emptyWishlist);
  });
});
