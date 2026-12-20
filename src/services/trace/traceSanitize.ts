import { SIGNATURE_PARAM } from '../http/signedUrl.js';

/**
 * Sanitizing of debug trace content (Project Pitfalls §48).
 *
 * `sanitizeTraceData(value)` returns a JSON-safe copy of `value` with credentials, signed URL parameters and binary
 * contents removed and sizes capped; `sanitizeTraceText(text)` does the same to one string. Neither ever throws.
 * Personal data and the pairing and creation markers (`[###…]`, `syncintent…`) are kept on purpose: a trace exists to
 * show what was read and written.
 */

const MAX_DEPTH = 32;
const MAX_ITEMS = 100;
const MAX_KEYS = 200;
const MAX_STRING = 8192;
const MAX_STACK = 4096;
/**
 * Approximate output size after which the walk stops copying (values become '[truncated]'). A trace line keeps at most
 * 64 KB of data, so this only bounds the work spent on very large inputs (a search response, an ADF tree).
 */
const WALK_BUDGET = 1024 * 1024;

/**
 * Names whose values are credentials, as object keys and as query parameters, compared after `secretName`: lower
 * case without `-` and `_`, so `clientSecret`, `client_secret` and `client-secret` are one name. Whole names only:
 * `nextPageToken` is kept.
 */
const SECRET_NAMES: ReadonlySet<string> = new Set([
  'authorization', 'proxyauthorization', 'cookie', 'setcookie', 'password', 'passwd', 'apitoken', 'apikey', 'xapikey',
  'token', 'accesstoken', 'refreshtoken', 'idtoken', 'sessiontoken', 'secret', 'clientsecret', 'signingsecret',
  'privatekey', 'webhookurl'
]);
/** Query parameter names that are credentials only there (`key` is also a Jira issue's key in a body). */
const SECRET_PARAM_ONLY: ReadonlySet<string> = new Set(['sig', 'key', 'auth', 'credential', 'credentials']);

/** A key or parameter name as `SECRET_NAMES` holds it. */
function secretName(name: string): string {
  return name.toLowerCase().replace(/[-_]/g, '');
}
/**
 * One query or fragment parameter anywhere in a text, whether or not its URL parses (relative and protocol-relative
 * paths, a URL glued to another, markdown and wiki links): its separator — also as an HTML entity or a JSON escape —,
 * its name and its value. Linear: the name is bounded and the value stops at the next separator or a closing `)`, `]`
 * or `|` (markdown and wiki links).
 */
const PARAM_PATTERN = /(&amp;|&#0*38;|&#x0*26;|\\u0026|[?&;#])([A-Za-z0-9_.~%[\]-]{1,100})=([^&\s"'<>#\\)\]|]*)/gi;
/** The userinfo of an absolute URL (`https://user:password@host`). */
const USERINFO_PATTERN = /\b(https?:\/\/)[^\s/?#@"'<>`\\]+@/gi;
const AUTH_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9+/=._~-]{16,}/gi;

function isSecretParam(rawName: string): boolean {
  let name = rawName.replace(/\+/g, ' ');
  try { name = decodeURIComponent(name); } catch { /* keep the raw name */ }
  name = name.replace(/\[\]$/, ''); // array syntax: token[]=…
  const normalized = secretName(name);
  return SIGNATURE_PARAM.test(name) || SECRET_NAMES.has(normalized) || SECRET_PARAM_ONLY.has(normalized);
}

/** Punctuation that ends a sentence rather than a value ("…?token=abc."): kept after the redaction. */
const TRAILING = '.,:!?';

function redactParam(match: string, separator: string, name: string, value: string): string {
  if (!value || !isSecretParam(name)) return match;
  let end = value.length;
  while (end > 0 && TRAILING.includes(value[end - 1])) end--;
  return end === 0 ? match : `${separator}${name}=[redacted]${value.slice(end)}`;
}

/**
 * Removes credentials from one string: URL userinfo, the values of credential and signature parameters
 * (`SIGNATURE_PARAM`, `key`, `access_token`, …) wherever a `?`, `&`, `;` or `#` (also `&amp;`, `&#38;`, `\u0026`)
 * introduces them — so a URL that does not parse is redacted too —, and `Bearer`/`Basic` tokens. Other parameters
 * (`jql`, `nextPageToken`, …) and the rest of the text stay byte for byte. Never throws.
 */
export function sanitizeTraceText(text: string): string {
  try {
    const value = typeof text === 'string' ? text : String(text);
    return value.replace(USERINFO_PATTERN, '$1').replace(PARAM_PATTERN, redactParam).replace(AUTH_PATTERN, '$1 [redacted]');
  } catch {
    return '[unsanitizable text]';
  }
}

function capString(text: string, max: number): string {
  const clean = sanitizeTraceText(text);
  return clean.length > max ? `${clean.slice(0, max)}…[+${clean.length - max} chars]` : clean;
}

interface WalkState {
  /** Objects on the path from the root: a repeat is a circular reference (a shared one is copied again). */
  ancestors: Set<object>;
  budget: number;
}

const OMIT = Symbol('omit');

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function className(value: object): string {
  try {
    const name = (value as { constructor?: { name?: unknown } }).constructor?.name;
    return typeof name === 'string' && name ? name : 'Object';
  } catch {
    return 'Object';
  }
}

/** Error-like values keep an allowlist; an axios error's config, request and headers are never copied. */
function walkError(error: Record<string, unknown>, depth: number, state: WalkState): Record<string, unknown> {
  const isAxios = Boolean(error.isAxiosError);
  const out: Record<string, unknown> = {
    name: typeof error.name === 'string' ? error.name : (isAxios ? 'AxiosError' : 'Error'),
    message: capString(typeof error.message === 'string' ? error.message : String(error.message ?? ''), MAX_STRING)
  };
  if (typeof error.code === 'string' || typeof error.code === 'number') out.code = typeof error.code === 'string' ? capString(error.code, 200) : error.code;
  const status = error.status ?? error.statusCode;
  if (typeof status === 'number' || typeof status === 'string') out.status = status;
  const response = error.response;
  if (response && typeof response === 'object') {
    const res = response as Record<string, unknown>;
    out.response = { status: typeof res.status === 'number' ? res.status : undefined, data: walk(res.data, depth + 2, state) };
  }
  if (!isAxios && typeof error.stack === 'string') out.stack = capString(error.stack, MAX_STACK);
  return out;
}

function walkEntries(entries: Iterable<[unknown, unknown]>, depth: number, state: WalkState): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let count = 0;
  let more = 0;
  for (const [rawKey, value] of entries) {
    if (typeof rawKey === 'symbol') continue;
    if (count >= MAX_KEYS) {
      more++;
      continue;
    }
    count++;
    const key = String(rawKey);
    if (SECRET_NAMES.has(secretName(key)) && value !== undefined && value !== null) {
      out[key] = '[redacted]';
      continue;
    }
    const copy = walk(value, depth + 1, state);
    if (copy !== OMIT) out[key] = copy;
  }
  if (more > 0) out._moreKeys = more;
  return out;
}

function walkArray(items: Iterable<unknown>, length: number, depth: number, state: WalkState): unknown[] {
  const out: unknown[] = [];
  let index = 0;
  for (const item of items) {
    if (index++ >= MAX_ITEMS) break;
    const copy = walk(item, depth + 1, state);
    if (copy !== OMIT) out.push(copy);
  }
  if (length > MAX_ITEMS) out.push(`…${length - MAX_ITEMS} more items`);
  return out;
}

function walk(value: unknown, depth: number, state: WalkState): unknown {
  try {
    if (state.budget <= 0) return '[truncated]';
    switch (typeof value) {
      case 'string': {
        const text = capString(value, MAX_STRING);
        state.budget -= text.length;
        return text;
      }
      case 'number':
      case 'boolean':
      case 'undefined':
        state.budget -= 8;
        return value;
      case 'bigint':
        state.budget -= 8;
        return value.toString();
      case 'function':
      case 'symbol':
        return OMIT;
    }
    if (value === null) return null;
    const obj = value as object;
    state.budget -= 16;
    if (ArrayBuffer.isView(obj) || obj instanceof ArrayBuffer || obj instanceof SharedArrayBuffer) return `[binary ${obj.byteLength} bytes]`;
    if (obj instanceof Date) return Number.isNaN(obj.getTime()) ? 'Invalid Date' : obj.toISOString();
    const record = obj as Record<string, unknown>;
    if (typeof record.getHeaders === 'function' && typeof record.pipe === 'function') return '[multipart]';
    if (typeof record.pipe === 'function') return '[stream]';
    if (depth > MAX_DEPTH) return '[depth]';
    if (state.ancestors.has(obj)) return '[circular]';
    state.ancestors.add(obj);
    try {
      if (obj instanceof Error || record.isAxiosError) return walkError(record, depth, state);
      if (Array.isArray(obj)) return walkArray(obj, obj.length, depth, state);
      if (obj instanceof Map) return walkEntries(obj.entries(), depth, state);
      if (obj instanceof Set) return walkArray(obj.values(), obj.size, depth, state);
      if (isPlainObject(obj)) return walkEntries(Object.entries(obj), depth, state);
      return `[${className(obj)}]`;
    } finally {
      state.ancestors.delete(obj);
    }
  } catch {
    return '[unreadable]';
  }
}

/**
 * A JSON-safe deep copy of `value` for a trace line: credential keys (`authorization`, `token`, `apiKey`, …) redacted,
 * every string sanitized by `sanitizeTraceText` and capped at 8192 characters, depth (32), arrays (100 items) and
 * objects (200 keys) capped, binary data, streams and multipart bodies replaced by a placeholder, errors reduced to an
 * allowlist and other class instances to `[ClassName]`. Functions and symbols are omitted. Never throws.
 */
export function sanitizeTraceData(value: unknown): unknown {
  try {
    const copy = walk(value, 0, { ancestors: new Set(), budget: WALK_BUDGET });
    return copy === OMIT ? undefined : copy;
  } catch {
    return '[unreadable]';
  }
}
