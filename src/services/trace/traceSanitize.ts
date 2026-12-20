import { SIGNATURE_PARAM } from '../http/signedUrl.js';

/**
 * Sanitizing of debug trace content (Project Pitfalls §48).
 *
 * - `sanitizeTraceData(value)`: a JSON-safe, size-capped copy of a value for a trace line (write time).
 * - `sanitizeTraceValue(value)`: the same redaction over a parsed JSON value without caps (stored lines on the way
 *   out, a rule snapshot in an export).
 * - `sanitizeTraceText(text)`: one raw string. Never run it over serialized JSON: walk the value instead.
 *
 * All three remove credentials and the values of signed URL parameters, are idempotent and never throw. Personal data
 * and the pairing and creation markers (`[###…]`, `syncintent…`) are kept on purpose: a trace exists to show what was
 * read and written. Text redaction is pattern-based and cannot be complete; structured data is redacted by key.
 */

/** Size caps of `sanitizeTraceData`; tighter ones are used to fit a large value into one trace line. */
export interface TraceDataCaps {
  string: number;
  items: number;
  keys: number;
}

export const DEFAULT_TRACE_DATA_CAPS: TraceDataCaps = { string: 8192, items: 100, keys: 200 };
const MAX_DEPTH = 32;
const MAX_STACK = 4096;
/**
 * Approximate output size after which the walk stops copying (values become '[truncated]'). A trace line keeps at most
 * 64 KB of data, so this only bounds the work spent on very large inputs (a search response, an ADF tree).
 */
const WALK_BUDGET = 1024 * 1024;

// ---------------------------------------------------------------------------------------------------------------------
// Names

/** A key or parameter name as the name sets hold it: lower case without `-`, `_`, `.` and white space. */
function secretName(name: string): string {
  return name.toLowerCase().replace(/[-_.\s]/g, '');
}

/**
 * Names whose values are credentials, as object keys, JSON pairs and query parameters, compared after `secretName`
 * (`clientSecret`, `client_secret`, `client-secret` are one name).
 */
const SECRET_NAMES: ReadonlySet<string> = new Set([
  'authorization', 'proxyauthorization', 'cookie', 'setcookie', 'password', 'passwd', 'pwd', 'passphrase',
  'apitoken', 'apikey', 'xapikey', 'xapitoken', 'token', 'accesstoken', 'refreshtoken', 'idtoken', 'sessiontoken',
  'authtoken', 'xauthtoken', 'bearertoken', 'oauthtoken', 'oauthsignature', 'privatetoken', 'securitytoken', 'secret',
  'clientsecret', 'signingsecret', 'secretkey', 'accesskey', 'secretaccesskey', 'privatekey', 'webhookurl', 'sessionid',
  'jsessionid', 'clientassertion', 'signature', 'jwt', 'sig', 'credential', 'credentials'
]);
/**
 * Endings that make a compound name a credential (`cf_temporary_password`, `newPassword`, `api_secret`,
 * `JIRA_API_TOKEN`). A bare `token` ending is not one: `nextPageToken`, `syncToken` stay.
 */
const SECRET_SUFFIXES: readonly string[] = [
  'password', 'passwd', 'passphrase', 'secret', 'apikey', 'apitoken', 'accesstoken', 'refreshtoken', 'authtoken',
  'bearertoken', 'sessiontoken', 'privatekey', 'secretkey', 'accesskey'
];
/** Query parameter names that are credentials only there (`auth`); `key` only with a long value (see `isSecretParam`). */
const SECRET_PARAM_ONLY: ReadonlySet<string> = new Set(['auth', 'key']);
/** Parameters of a signed URL that grant nothing and tell whether it expired: kept for debugging attachment reads. */
const SIGNED_URL_METADATA: ReadonlySet<string> = new Set([
  'expires', 'xamzdate', 'xamzexpires', 'xamzalgorithm', 'xamzsignedheaders', 'xgoogdate', 'xgoogexpires',
  'xgoogalgorithm', 'xgoogsignedheaders'
]);
/** Header names whose value is a credential, in a name/value structure (HAR, Postman) or a `[name, value]` tuple. */
const HEADER_NAMES: ReadonlySet<string> = new Set([
  'authorization', 'proxyauthorization', 'cookie', 'setcookie', 'xapikey', 'xapitoken', 'xauthtoken'
]);

/** `exact`: any non-empty value is a credential; `suffix` (a compound name): a string or number value; null: none. */
function secretKeyKind(name: string): 'exact' | 'suffix' | null {
  const normalized = secretName(name);
  if (SIGNED_URL_METADATA.has(normalized)) return null;
  if (SECRET_NAMES.has(normalized) || normalized.startsWith('xamz') || normalized.startsWith('xgoog')) return 'exact';
  return SECRET_SUFFIXES.some(suffix => normalized.endsWith(suffix)) ? 'suffix' : null;
}

/** Whether an object key or a JSON pair name holds a credential (`x-amz-*`/`x-goog-*` signing values included). */
export function isSecretKey(name: string): boolean {
  return secretKeyKind(name) !== null;
}

/** Whether the value under `name` is redacted: any value of an exact name; a string or number of a compound one. */
function redactsValue(name: string, value: unknown): boolean {
  if (value === null || value === undefined || value === '' || value === '[redacted]') return false;
  const kind = secretKeyKind(name);
  return kind === 'exact' || (kind === 'suffix' && (typeof value === 'string' || typeof value === 'number'));
}

/** A parameter name decoded as often as it was encoded (bounded), without an array suffix (`token[]`, `token[0]`). */
function decodedParamName(raw: string): string {
  let name = raw;
  for (let i = 0; i < 5; i++) {
    let next: string;
    try { next = decodeURIComponent(name.replace(/\+/g, ' ')); } catch { break; }
    if (next === name) break;
    name = next;
  }
  return name.replace(/\[\d*\]$/, '');
}

function isSecretParam(rawName: string, value: string): boolean {
  const name = decodedParamName(rawName);
  const normalized = secretName(name);
  if (SIGNED_URL_METADATA.has(normalized)) return false;
  // `key` is an issue or property key in Jira URLs; only a long value is taken for an API key.
  if (normalized === 'key') return value.length >= 16;
  return SIGNATURE_PARAM.test(name) || isSecretKey(name) || SECRET_PARAM_ONLY.has(normalized);
}

// ---------------------------------------------------------------------------------------------------------------------
// Tokens

const AUTH_SCHEMES = '(?:Bearer|Basic|Token|Digest|Negotiate|SSWS|ApiKey|GenieKey|OAuth)';
const SCHEME_WORD = new RegExp(`^${AUTH_SCHEMES}$`, 'i');

/** A Basic credential: base64 of `user:secret` (printable, with a colon), not a word such as "SharePoint". */
function isBasicCredential(token: string): boolean {
  if (token.length >= 40) return true;
  if (!/^[A-Za-z0-9+/]{4,}={0,2}$/.test(token)) return false;
  const decoded = Buffer.from(token, 'base64').toString('latin1');
  return decoded.length >= 3 && decoded.includes(':') && /^[\x20-\x7e]+$/.test(decoded);
}

/** A bearer-like credential: a JWT, a Basic credential, or a long run of letters with digits. */
function looksLikeToken(token: string): boolean {
  return /^eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]/.test(token) || isBasicCredential(token)
    || (token.length >= 20 && /[0-9]/.test(token) && /[A-Za-z]/.test(token)) || token.length >= 40;
}

// ---------------------------------------------------------------------------------------------------------------------
// Text patterns

/** `%`, `%25`, `%2525`, …: a character percent-encoded up to five times (a link wrapped in redirects). */
const PCT = '%(?:25){0,4}';
/** A quote in text: literal, an HTML entity (also numeric, either case), or backslash-escaped (JSON in a JSON string). */
const QUOTE = '(?:"|\'|&quot;|&apos;|&#0*3[49];|&#[xX]0*2[27];|\\\\")';
/**
 * One query or fragment parameter anywhere in a text, whether or not its URL parses (relative and protocol-relative
 * paths, a URL glued to another, markdown and wiki links, a URL nested in another's parameter, encoded up to five
 * times), or a `name=value` pair at the start of the text or after white space, `(`, `,` or `{` (a form body). Its
 * separator (`?`, `&`, `;`, `#`, also as an HTML entity, a JSON escape or percent-encoded), its name (also
 * percent-encoded, with an optional `[]`/`[n]` suffix), its equals sign (also encoded) and its value, which ends at
 * the next separator: a parameter nested in an earlier value is matched on its own. A value never starts with `[` or
 * a quote, so `[redacted]` is never redacted again. Linear: every step looks ahead a bounded number of characters.
 */
const PARAM_PATTERN = new RegExp(
  `(&amp;|&#0*38;|&#[xX]0*26;|&#0*63;|&#[xX]0*3[Ff];|&quest;|\\\\u0026|\\\\u003[Ff]|${PCT}(?:26|3[BbFf]|23)|[?&;#]|(?<=^|[\\s(,{]))`
  + `((?:[A-Za-z0-9_.~-]|%(?!(?:25){0,4}(?:26|3[BbDdFf]|23))[0-9A-Fa-f]{2}){1,100}(?:\\[\\d{0,6}\\]|${PCT}5[Bb]\\d{0,6}${PCT}5[Dd])?)`
  + `(=|${PCT}3[Dd]|&#0*61;|&#[xX]0*3[Dd];|&equals;|\\\\u003[Dd])`
  + `((?:[^&\\s"'<>#\\\\)\\][|?;%]|%(?!(?:25){0,4}(?:26|3[BbFf]|23)))*)`, 'g');
/** A quoted assignment (`password='x'`, `export API_TOKEN="x"`, `?token="x"`): redacted inside its quotes. */
const QUOTED_ASSIGN_PATTERN = /(?<=^|[\s(,{;&?|:])([A-Za-z_][A-Za-z0-9_.-]{0,99})(\s*=\s*)(["'])([^"'\r\n]{1,4096})\3/g;
/** The userinfo of a URL with literal slashes (also escaped, `https:\/\/`): to the last `@` before the path. */
const USERINFO_PATTERN = /((?:[A-Za-z][A-Za-z0-9+.-]{0,20}:)?(?:\/\/|\\\/\\\/))[^\s/?#"'<>`\\]+@/g;
/** The userinfo of a percent-encoded URL (nested in a parameter, up to five times): to the last encoded `@`. */
const USERINFO_ENCODED_PATTERN = new RegExp(
  `((?:[A-Za-z][A-Za-z0-9+.-]{0,20}(?::|${PCT}3[Aa]))?${PCT}2[Ff]${PCT}2[Ff])`
  + `(?:[^\\s/?#"'<>\`\\\\%]|%(?!(?:25){0,4}(?:2[Ff]|3[Ff]|23))[0-9A-Fa-f]{2})+${PCT}40`, 'g');
/** A credential header written as text; `redactHeader` decides whether its value is a credential. */
const HEADER_PATTERN = new RegExp(
  `(?<![A-Za-z0-9_-])((?:proxy-)?authorization|set-cookie|cookie|x-api-key|x-api-token|x-auth-token)(["']?[ \\t]*[:=][ \\t]*)(${QUOTE})?([^\\r\\n<]*)`, 'gi');
/** `Bearer`/`Basic` followed by a credential elsewhere in a text. */
const AUTH_PATTERN = /(?<![A-Za-z0-9])(Bearer|Basic)(\s+)([A-Za-z0-9+/=._~-]{4,})/gi;
/** An Atlassian API token anywhere (the credential type this product holds). */
const ATLASSIAN_TOKEN_PATTERN = /ATATT3[A-Za-z0-9_=-]{20,}/g;
/** `curl -u user:secret`, `--user=user:secret`: the whole pair (a Freshworks API key is the user part). */
const CURL_USER_PATTERN = /((?:^|\s)(?:-u|--user)(?:\s+|=)["']?)([^\s"':]+:[^\s"']*)/g;
/**
 * A `"name": "value"` pair in text holding JSON or a dump of an object, with any kind of quote (literal, an HTML entity
 * from an ADF → HTML conversion, backslash-escaped). The value is unbounded: it cannot run past the next quote of its
 * kind, so the work stays linear.
 */
const JSON_PAIR_PATTERN = new RegExp(`(${QUOTE})([A-Za-z0-9_.\\s-]{1,64})\\1(\\s*:\\s*)(${QUOTE})((?:(?!\\4)(?:[^\\\\]|\\\\.))*)\\4`, 'g');
/** A `"name": 12345678` pair (a numeric PIN or password). */
const JSON_NUMBER_PAIR_PATTERN = new RegExp(`(${QUOTE})([A-Za-z0-9_.\\s-]{1,64})\\1(\\s*:\\s*)(-?\\d{4,})(?![\\d.])`, 'g');

/** Punctuation that ends a sentence rather than a value ("…?token=abc."): kept after the redaction. */
const TRAILING = '.,:!?';

function redactParam(match: string, separator: string, name: string, equals: string, value: string): string {
  let end = value.length;
  while (end > 0 && TRAILING.includes(value[end - 1])) end--;
  // `authorization=Bearer …`: the scheme stays; the header rule decides about what follows it.
  if (end === 0 || SCHEME_WORD.test(value.slice(0, end)) || !isSecretParam(name, value.slice(0, end))) return match;
  return `${separator}${name}${equals}[redacted]${value.slice(end)}`;
}

function redactQuotedAssign(match: string, name: string, equals: string, quote: string, value: string): string {
  return value !== '[redacted]' && isSecretParam(name, value) ? `${name}${equals}${quote}[redacted]${quote}` : match;
}

/**
 * The value of a credential header written as text, up to `<` or the end of the line (or its closing quote when
 * quoted; up to `&` or white space as a query parameter). Authorization: redacted after a known scheme, else only a
 * token-like first word ("Authorization: pending manager approval" stays). Cookie: only `name=value` pairs ("Cookie:
 * chocolate chip" stays). x-api-key and the like: a token-like or long first word.
 */
function redactHeader(match: string, name: string, separator: string, quote: string | undefined, rest: string): string {
  let value = rest;
  let tail = '';
  const close = quote ? rest.indexOf(quote) : -1;
  if (close >= 0) { value = rest.slice(0, close); tail = rest.slice(close); }
  else if (separator.includes('=')) {
    const stop = rest.search(/[&"'\s]/);
    if (stop >= 0 && !SCHEME_WORD.test(rest.slice(0, stop))) { value = rest.slice(0, stop); tail = rest.slice(stop); }
  }
  const head = `${name}${separator}${quote ?? ''}`;
  const kind = secretName(name);
  const scheme = new RegExp(`^(${AUTH_SCHEMES}[ \\t]+)`, 'i').exec(value);
  if (kind === 'authorization' || kind === 'proxyauthorization') {
    if (scheme) {
      const credential = value.slice(scheme[1].length);
      const end = separator.includes('=') && !quote ? credential.search(/[&\s]/) : -1;
      const secret = end >= 0 ? credential.slice(0, end) : credential;
      if (!secret || secret.startsWith('[redacted]')) return match;
      return `${head}${scheme[1]}[redacted]${end >= 0 ? credential.slice(end) : ''}${tail}`;
    }
    const word = /^\S+/.exec(value)?.[0] ?? '';
    if (!word || word.startsWith('[redacted]') || !looksLikeToken(word)) return match;
    return `${head}[redacted]${value.slice(word.length)}${tail}`;
  }
  if (kind === 'cookie' || kind === 'setcookie') {
    if (!value.includes('=') || value.startsWith('[redacted]')) return match;
    return `${head}[redacted]${tail}`;
  }
  const word = /^\S+/.exec(value)?.[0] ?? '';
  if (!word || word.startsWith('[redacted]') || !(looksLikeToken(word) || word.length >= 12)) return match;
  return `${head}[redacted]${value.slice(word.length)}${tail}`;
}

function redactAuth(match: string, scheme: string, space: string, token: string): string {
  const credential = scheme.toLowerCase() === 'basic' ? isBasicCredential(token) : looksLikeToken(token);
  return credential ? `${scheme}${space}[redacted]` : match;
}

function redactJsonPair(match: string, quote: string, name: string, colon: string, valueQuote: string, value: string): string {
  return redactsValue(name, value) ? `${quote}${name}${quote}${colon}${valueQuote}[redacted]${valueQuote}` : match;
}

function redactJsonNumberPair(match: string, quote: string, name: string, colon: string): string {
  return isSecretKey(name) ? `${quote}${name}${quote}${colon}"[redacted]"` : match;
}

/**
 * Removes credentials from one raw string (never from serialized JSON: walk the value with `sanitizeTraceValue`): the
 * values of credential names in `"name": "value"` pairs (any quote kind); credential headers written as text; Atlassian
 * API tokens; `curl -u` credentials; URL userinfo; quoted assignments; the values of credential and signature parameters
 * wherever they appear, nested or encoded; and `Bearer`/`Basic` credentials in prose. Idempotent; other text stays
 * byte for byte. Never throws.
 */
export function sanitizeTraceText(text: string): string {
  try {
    const value = typeof text === 'string' ? text : String(text);
    return value
      .replace(JSON_PAIR_PATTERN, redactJsonPair)
      .replace(JSON_NUMBER_PAIR_PATTERN, redactJsonNumberPair)
      .replace(HEADER_PATTERN, redactHeader)
      .replace(ATLASSIAN_TOKEN_PATTERN, '[redacted]')
      .replace(CURL_USER_PATTERN, '$1[redacted]')
      .replace(USERINFO_PATTERN, '$1')
      .replace(USERINFO_ENCODED_PATTERN, '$1')
      .replace(QUOTED_ASSIGN_PATTERN, redactQuotedAssign)
      .replace(PARAM_PATTERN, redactParam)
      .replace(AUTH_PATTERN, redactAuth);
  } catch {
    return '[unsanitizable text]';
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Values

/** An object key as stored: sanitized, and distinct from the keys already in `out` (two keys may differ by a secret). */
function storedKey(out: Record<string, unknown>, key: string, redact?: (text: string) => string): string {
  const sanitized = sanitizeTraceText(key);
  const clean = redact ? redact(sanitized) : sanitized;
  if (!Object.prototype.hasOwnProperty.call(out, clean)) return clean;
  for (let n = 2; ; n++) {
    const candidate = sanitizeTraceText(`${clean} (${n})`);
    if (!Object.prototype.hasOwnProperty.call(out, candidate)) return candidate;
  }
}

/** A header name in a name/value structure or a tuple: a credential header or a credential name. */
function isCredentialName(name: unknown): boolean {
  return typeof name === 'string' && (HEADER_NAMES.has(secretName(name)) || isSecretKey(name));
}

/** HAR/Postman `{ name|key|header: 'Cookie', value|content: '…' }`: the value of a credential name is redacted. */
function redactNamedValue(out: Record<string, unknown>): void {
  const name = out.name ?? out.key ?? out.header;
  if (!isCredentialName(name)) return;
  for (const field of ['value', 'content']) {
    const value = out[field];
    if (typeof value === 'string' && value !== '' && value !== '[redacted]') out[field] = '[redacted]';
  }
}

/** A `[name, value]` tuple of strings (Node `rawHeaders` style): the value of a credential name is redacted. */
function redactTuple(out: unknown[]): void {
  if (out.length === 2 && typeof out[1] === 'string' && out[1] !== '' && isCredentialName(out[0])) out[1] = '[redacted]';
}

/**
 * Sanitizes a JSON value (stored trace lines, a rule snapshot) without size caps: every string through
 * `sanitizeTraceText`, every key sanitized, the value of a credential key redacted, and the value of a credential
 * name in a name/value structure or a tuple. Idempotent. Never throws.
 */
export function sanitizeTraceValue(value: unknown, depth = 0): unknown {
  try {
    if (typeof value === 'string') return sanitizeTraceText(value);
    if (value === null || typeof value !== 'object') return value;
    if (depth > 64) return '[depth]';
    if (Array.isArray(value)) {
      const out = value.map(item => sanitizeTraceValue(item, depth + 1));
      redactTuple(out);
      return out;
    }
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[storedKey(out, key)] = redactsValue(key, item) ? '[redacted]' : sanitizeTraceValue(item, depth + 1);
    }
    redactNamedValue(out);
    return out;
  } catch {
    return '[unreadable]';
  }
}

/** Recognize signed URLs and credentials before a registered value can obscure their names. */
function capString(text: string, max: number, state: WalkState): string {
  const clean = redactText(sanitizeTraceText(text), state);
  return clean.length > max ? `${clean.slice(0, max)}…[+${clean.length - max} chars]` : clean;
}

interface WalkState {
  /** Objects on the path from the root: a repeat is a circular reference (a shared one is copied again). */
  ancestors: Set<object>;
  budget: number;
  caps: TraceDataCaps;
  /** Replaces the values a session knows to be secret (`TraceSession.addSecretValues`) in every string and key. */
  redact?: (text: string) => string;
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
    name: typeof error.name === 'string' ? capString(error.name, state.caps.string, state) : (isAxios ? 'AxiosError' : 'Error'),
    message: capString(typeof error.message === 'string' ? error.message : String(error.message ?? ''), state.caps.string, state)
  };
  if (typeof error.code === 'string' || typeof error.code === 'number') out.code = typeof error.code === 'string' ? capString(error.code, 200, state) : walk(error.code, depth + 1, state);
  const status = error.status ?? error.statusCode;
  if (typeof status === 'number' || typeof status === 'string') out.status = walk(status, depth + 1, state);
  const response = error.response;
  if (response && typeof response === 'object') {
    const res = response as Record<string, unknown>;
    out.response = { status: typeof res.status === 'number' ? walk(res.status, depth + 1, state) : undefined, data: walk(res.data, depth + 2, state) };
  }
  if (!isAxios && typeof error.stack === 'string') out.stack = capString(error.stack, MAX_STACK, state);
  return out;
}

function walkEntries(entries: Iterable<[unknown, unknown]>, depth: number, state: WalkState): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  // Classify pairs by their original names, even if a session masks "Cookie", "name" or "value".
  let credentialPair = false;
  const pairKeys: string[] = [];
  let count = 0;
  let more = 0;
  for (const [rawKey, value] of entries) {
    if (typeof rawKey === 'symbol') continue;
    if (count >= state.caps.keys) {
      more++;
      continue;
    }
    count++;
    const key = String(rawKey);
    const stored = storedKey(out, key, state.redact);
    if (state.redact) {
      if ((key === 'name' || key === 'key' || key === 'header') && isCredentialName(value)) credentialPair = true;
      if ((key === 'value' || key === 'content') && typeof value === 'string' && value) pairKeys.push(stored);
    }
    if (redactsValue(key, value)) {
      out[stored] = '[redacted]';
      continue;
    }
    const copy = walk(value, depth + 1, state);
    if (copy !== OMIT) out[stored] = copy;
  }
  if (credentialPair) for (const key of pairKeys) out[key] = '[redacted]';
  if (more > 0) out._moreKeys = more;
  redactNamedValue(out);
  return out;
}

function walkArray(items: Iterable<unknown>, length: number, depth: number, state: WalkState): unknown[] {
  const out: unknown[] = [];
  let index = 0;
  let credentialTuple = false;
  for (const item of items) {
    if (index++ >= state.caps.items) break;
    if (length === 2 && index === 1 && isCredentialName(item)) credentialTuple = true;
    const copy = credentialTuple && index === 2 && typeof item === 'string' && item ? '[redacted]' : walk(item, depth + 1, state);
    if (copy !== OMIT) out.push(copy);
  }
  redactTuple(out);
  if (length > state.caps.items) out.push(`…${length - state.caps.items} more items`);
  return out;
}

/** A string with the session's known secret values replaced, when the walk has them. */
function redactText(text: string, state: WalkState): string {
  return state.redact ? state.redact(text) : text;
}

function walk(value: unknown, depth: number, state: WalkState): unknown {
  try {
    if (state.budget <= 0) return '[truncated]';
    switch (typeof value) {
      case 'string': {
        // Before the cap: a cut could leave part of a known secret that no longer matches it.
        const text = capString(value, state.caps.string, state);
        state.budget -= text.length;
        return text;
      }
      case 'number':
        state.budget -= 8;
        // Only a number that is a registered value as a whole: one that merely contains its digits (an id, a size) stays.
        return state.redact && state.redact(String(value)) === '[redacted]' ? '[redacted]' : value;
      case 'boolean':
      case 'undefined':
        state.budget -= 8;
        return value;
      case 'bigint':
        state.budget -= 8;
        return redactText(value.toString(), state);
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
 * A JSON-safe deep copy of `value` for a trace line: keys sanitized and credential keys (`isSecretKey`) redacted,
 * credential name/value structures and tuples redacted, every string sanitized by `sanitizeTraceText` and capped,
 * depth (32), arrays and objects capped (`caps`), binary data, streams and multipart bodies replaced by a placeholder,
 * errors reduced to an allowlist and other class instances to `[ClassName]`. Functions and symbols are omitted.
 * `redact` replaces values known to be secret (a session's `addSecretValues`) after structural and text sanitization, before truncation. Never
 * throws.
 */
export function sanitizeTraceData(value: unknown, caps: TraceDataCaps = DEFAULT_TRACE_DATA_CAPS, redact?: (text: string) => string): unknown {
  try {
    const copy = walk(value, 0, { ancestors: new Set(), budget: WALK_BUDGET, caps, redact });
    return copy === OMIT ? undefined : copy;
  } catch {
    return '[unreadable]';
  }
}
