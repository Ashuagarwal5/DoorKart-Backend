import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { withRequestTimeout } from '../../App/DoorKartRider/src/services/api/request-lifecycle.js';
import {
  ApiError, classifyError, SERVER_CODE_CATEGORY, toApiError, waitText,
} from '../../App/DoorKartRider/src/services/api/rider-errors.js';

/** The rider app's error rules (App/DoorKartRider): what a failed request means, and what the rider is told. No database. */

const SRC = path.resolve(import.meta.dirname, '../src');

/** Where the rider endpoints' errors come from: the routes, and the services the five actions and the reads call. */
const RIDER_SOURCES = [
  'middleware/error-handler.ts',
  'modules/rider-app/rider-app.routes.ts',
  'modules/admin/auth/admin-auth.routes.ts',
  'modules/admin/orders/admin-orders.service.ts',
  'modules/admin/payments/payments.service.ts',
  'modules/admin/returns/returns.service.ts',
  'modules/delivery/location-check.ts',
  'modules/orders/order-lifecycle.ts',
  'modules/returns/return-cases.ts',
  ...readdirSync(path.join(SRC, 'modules/admin/riders')).map((file) => `modules/admin/riders/${file}`),
];

/** Every code in the API's ErrorCode type. */
function allCodes(): string[] {
  const source = readFileSync(path.join(SRC, 'lib/errors.ts'), 'utf8');
  const type = source.slice(source.indexOf('export type ErrorCode'), source.indexOf(';'));
  return [...type.matchAll(/'([A-Z_]+)'/g)].map((match) => match[1]!);
}

describe('the list of codes', () => {
  it('classifies every code a rider endpoint can answer with', () => {
    const codes = allCodes();
    expect(codes).toContain('TASK_CHANGED');
    const helpers = ['UNAUTHENTICATED', 'FORBIDDEN'];
    const used = codes.filter((code) => RIDER_SOURCES.some((file) => readFileSync(path.join(SRC, file), 'utf8').includes(`'${code}'`)));
    // A 5xx is "maybe done" whatever its code, so it needs no entry.
    const missing = [...used, ...helpers].filter((code) => code !== 'INTERNAL_ERROR' && !(code in SERVER_CODE_CATEGORY));
    expect(missing).toEqual([]);
    // The scan still finds what the actions really throw, so an empty result above means something.
    expect(used).toEqual(expect.arrayContaining(['TASK_CHANGED', 'IDEMPOTENCY_CONFLICT', 'PAYMENT_NOT_ALLOWED', 'RETURN_CONFLICT', 'LOCATION_NOT_CHECKED']));
  });

  it('knows no code the API does not have', () => {
    const codes = allCodes();
    expect(Object.keys(SERVER_CODE_CATEGORY).filter((code) => !codes.includes(code))).toEqual([]);
  });
});

describe('what an answer means', () => {
  it('follows the plan\'s categories', () => {
    expect(classifyError('INVALID_CREDENTIALS', 401)).toBe('SIGN_IN_REFUSED');
    expect(classifyError('UNAUTHENTICATED', 401)).toBe('SESSION_ENDED');
    expect(classifyError('FORBIDDEN', 403)).toBe('NOT_A_RIDER');
    expect(classifyError('TOO_MANY_REQUESTS', 429)).toBe('RATE_LIMITED');
    expect(classifyError('VALIDATION_ERROR', 400)).toBe('INVALID_REQUEST');
    expect(classifyError('ORDER_NOT_FOUND', 404)).toBe('NOT_ON_LIST');
    expect(classifyError('ROUTE_NOT_FOUND', 404)).toBe('OUT_OF_STEP');
    expect(classifyError('TASK_CHANGED', 409)).toBe('STALE_TASK');
    expect(classifyError('INVALID_ORDER_TRANSITION', 409)).toBe('STATE_REFUSAL');
    expect(classifyError('IDEMPOTENCY_CONFLICT', 409)).toBe('KEY_REUSED');
    expect(classifyError('LOCATION_NOT_CHECKED', 409)).toBe('BUSINESS_REFUSAL');
    expect(classifyError('PAYMENT_NOT_ALLOWED', 422)).toBe('BUSINESS_REFUSAL');
  });

  it('treats a new 4xx code as a definite no, but never a 5xx or a missing answer', () => {
    expect(classifyError('SOMETHING_NEW', 409)).toBe('UNEXPECTED_REFUSAL');
    expect(classifyError('INTERNAL_ERROR', 500)).toBe('OUTCOME_UNKNOWN');
    expect(classifyError('PAYMENT_NOT_ALLOWED', 503)).toBe('OUTCOME_UNKNOWN');
    for (const code of ['NETWORK_ERROR', 'TIMEOUT', 'SERVER_ERROR', 'MALFORMED_RESPONSE', 'UNKNOWN_ERROR']) {
      expect(new ApiError(code).isOutcomeUnknown, code).toBe(true);
    }
    // A server code without a server status did not come from the API's own error format.
    expect(classifyError('TASK_CHANGED')).toBe('OUTCOME_UNKNOWN');
    // Nothing was sent.
    expect(new ApiError('STORAGE_ERROR').isOutcomeUnknown).toBe(false);
    // Names every object has are not codes.
    expect(classifyError('constructor', 409)).toBe('UNEXPECTED_REFUSAL');
  });

  it('ends the sign-in only on a definite answer', () => {
    expect(new ApiError('UNAUTHENTICATED', { status: 401 }).endsSession).toBe(true);
    expect(new ApiError('FORBIDDEN', { status: 403 }).endsSession).toBe(true);
    for (const error of [
      new ApiError('INVALID_CREDENTIALS', { status: 401 }), new ApiError('NETWORK_ERROR'), new ApiError('UNKNOWN_ERROR'),
      new ApiError('TASK_CHANGED', { status: 409 }), toApiError(new Error('bug')),
    ]) expect(error.endsSession, error.code).toBe(false);
  });
});

describe('what the rider reads', () => {
  it('shows the server\'s words for business refusals and its own for the rest', () => {
    const serverMessage = 'The most you can collect is Rs 450.';
    expect(new ApiError('PAYMENT_NOT_ALLOWED', { status: 422, serverMessage }).message).toBe(serverMessage);
    expect(new ApiError('LOCATION_NOT_CHECKED', { status: 409, serverMessage }).message).toBe(serverMessage);
    expect(new ApiError('LOCATION_NOT_CHECKED', { status: 409 }).message).toContain('call the shop');
    expect(new ApiError('VALIDATION_ERROR', { status: 400, serverMessage: 'attemptKey: Required' }).message).not.toContain('attemptKey');
    expect(new ApiError('INTERNAL_ERROR', { status: 500, serverMessage: 'stack trace' }).message).not.toContain('stack');
  });

  it('gives a wrong password and a shop account the same message', () => {
    const message = (serverMessage: string) => new ApiError('INVALID_CREDENTIALS', { status: 401, serverMessage }).message;
    expect(message('a')).toBe(message('b'));
  });

  it('says how long to wait after too many attempts, rounded up', () => {
    expect(waitText(40)).toBe('40 seconds');
    expect(waitText(60)).toBe('1 minute');
    expect(waitText(841)).toBe('15 minutes');
    expect(new ApiError('TOO_MANY_REQUESTS', { status: 429, retryAfterSeconds: 841 }).message).toContain('15 minutes');
    expect(new ApiError('TOO_MANY_REQUESTS', { status: 429 }).message).toContain('Please wait');
  });
});

describe('a request that never finishes', () => {
  it('ends as a timeout, so no screen loads for ever', async () => {
    const never = (signal: AbortSignal) => new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
    await expect(withRequestTimeout(never, undefined, 5)).rejects.toMatchObject({ code: 'TIMEOUT', category: 'OUTCOME_UNKNOWN' });
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(withRequestTimeout(never, cancelled.signal, 1000)).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
  });
});
