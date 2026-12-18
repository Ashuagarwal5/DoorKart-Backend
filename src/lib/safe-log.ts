import { randomBytes } from 'node:crypto';

/**
 * Error text that is safe to write to a log, in every environment.
 *
 * An unexpected error can carry customer data or credentials in its message: a database error repeats
 * the values of the failed query (names, phone numbers, addresses), a duplicate-key error names the
 * duplicate value, a failed connection can include its URL with the password. So a log line never
 * carries a raw message or the raw error object. It keeps:
 *   - the error's class and code (for database errors also the table and field names, never values);
 *   - the first line of the message, with quoted text, key values, emails, phone-like numbers, long
 *     tokens and credentials masked, cut to 200 characters;
 *   - the stack frames (function, file and line only), which point at code, not data.
 */

const MAX_MESSAGE = 200;
const MAX_FRAMES = 8;

const MASKS: [RegExp, string][] = [
  // Private keys (a Firebase service account, for example).
  [/-----BEGIN [A-Z ]+-----[\s\S]*?(-----END [A-Z ]+-----|$)/g, '<key>'],
  // Credentials inside a URL: postgres://user:password@host
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, '$1<credentials>@'],
  // Authorization headers and bearer tokens.
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 <redacted>'],
  // name=value or name: value where the name says it is secret.
  [
    /\b(pass(word|phrase)?|pwd|secret|token|api[_-]?key|private[_-]?key|authorization|cookie|session|otp)(["'`]?\s*[:=]\s*)("[^"]*"|'[^']*'|`[^`]*`|[^\s,;&)]+)/gi,
    '$1$3<redacted>',
  ],
  // PostgreSQL repeats the offending value: Key (email)=(someone@example.com) already exists.
  [/=\([^)]*\)/g, '=(<value>)'],
  // Quoted values: Prisma and JSON errors quote what was sent. Backticks (field and table names) stay.
  [/"[^"\n]*"/g, '"<value>"'],
  [/'[^'\n]*'/g, "'<value>'"],
  [/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '<email>'],
  // Phone numbers and other long digit runs (an order number keeps its DK- prefix but loses the digits).
  [/\+?\d[\d\s-]{6,}\d/g, '<number>'],
  // Long random-looking strings: tracking tokens, session tokens, hashes.
  [/[A-Za-z0-9_-]{24,}/g, '<token>'],
];

/** Masks anything in `text` that looks like personal data or a secret, and keeps it printable and short. */
export function redact(text: string, max = MAX_MESSAGE): string {
  let out = text;
  for (const [pattern, replacement] of MASKS) out = out.replace(pattern, replacement);
  out = out.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}

function firstLine(message: string): string {
  return message.split('\n').map((line) => line.trim()).find((line) => line !== '') ?? '';
}

type ErrorLike = { name?: unknown; code?: unknown; message?: unknown; stack?: unknown; meta?: unknown; cause?: unknown };

function asErrorLike(value: unknown): ErrorLike | null {
  return typeof value === 'object' && value !== null ? (value as ErrorLike) : null;
}

/** Table and field names from a Prisma error's `meta`; never the values. */
function prismaMeta(meta: unknown): string {
  if (typeof meta !== 'object' || meta === null) return '';
  const { modelName, target } = meta as { modelName?: unknown; target?: unknown };
  const names = (value: unknown) =>
    (Array.isArray(value) ? value : [value]).filter((item): item is string => typeof item === 'string' && /^[A-Za-z0-9_.]{1,64}$/.test(item));
  const parts = [
    ...names(modelName).map((name) => `model=${name}`),
    ...(names(target).length ? [`fields=${names(target).join(',')}`] : []),
  ];
  return parts.length ? ` ${parts.join(' ')}` : '';
}

/** One line: class, code and the masked first line of the message. */
function summarize(error: unknown): string {
  const like = asErrorLike(error);
  if (!like) return `non-error value (${typeof error})`;
  const name = typeof like.name === 'string' && /^[A-Za-z0-9_$.]{1,64}$/.test(like.name) ? like.name : 'Error';
  const code = typeof like.code === 'string' || typeof like.code === 'number' ? ` [${redact(String(like.code), 40)}]` : '';
  const message = typeof like.message === 'string' ? redact(firstLine(like.message)) : '';
  return `${name}${code}${prismaMeta(like.meta)}${message ? `: ${message}` : ''}`;
}

function frames(error: unknown): string[] {
  const stack = asErrorLike(error)?.stack;
  if (typeof stack !== 'string') return [];
  return stack
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('at '))
    .slice(0, MAX_FRAMES)
    .map((line) => `    ${line.slice(0, 300)}`);
}

/**
 * What to log about an error: a masked summary (plus one level of `cause`) and, unless `stack` is false,
 * the stack frames on the following lines.
 */
export function describeError(error: unknown, options: { stack?: boolean } = {}): string {
  const cause = asErrorLike(error)?.cause;
  const head = `${summarize(error)}${cause !== undefined && cause !== null ? ` (cause: ${summarize(cause)})` : ''}`;
  return options.stack === false ? head : [head, ...frames(error)].join('\n');
}

/** A short random reference for one unexpected error, shown to the caller and written to the log line. */
export function newErrorReference(): string {
  return randomBytes(4).toString('hex').toUpperCase();
}
