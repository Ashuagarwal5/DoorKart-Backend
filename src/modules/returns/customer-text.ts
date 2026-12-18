import { z } from 'zod';
import { cleanText } from '../notifications/format.js';

/** Links and markup are refused: this text reaches customers through the shop's own app and notifications. */
const LINK = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|in|net|org|io|app|me|link|ly)\b)/i;
const MARKUP = /[<>]|\{\{|\}\}/;

/**
 * One line of plain text written by one side for the other to read in the app or a notification: the
 * customer's details for staff, or the shop's rejection reason for the customer. Control characters and
 * runs of spaces are tidied first, then the length is checked on what will actually be shown.
 */
export function customerFacingText(min: number, max: number) {
  return z
    .string()
    .max(max * 2)
    .transform(cleanText)
    .pipe(
      z
        .string()
        .min(min, `Write at least ${min} characters`)
        .max(max, `Keep it under ${max} characters`)
        .refine((value) => !MARKUP.test(value), 'Use plain text without < > or {{ }}')
        .refine((value) => !LINK.test(value), 'Leave out web links')
    );
}
