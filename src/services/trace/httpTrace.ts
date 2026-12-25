import type { AxiosInstance, AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import type { ClientRateLimit, RateLimitProvider } from '../queue/rateLimitPause.js';
import { currentTrace } from './traceContext.js';
import { sanitizeTraceText } from './traceSanitize.js';

/**
 * HTTP lines of debug traces (Project Pitfalls §48) and rate-limit pacing of the provider clients (§20), installed
 * together so the order of axios interceptors never matters. Installed only on a client's own axios instance, never on
 * the global `axios`: alert webhooks post through it and carry their secret in the URL path.
 */

export interface ClientInterceptorOptions {
  provider: RateLimitProvider;
  /** Paces requests and attributes errors to the connection; unpaced clients (connection tests, previews) omit it. */
  rateLimit?: ClientRateLimit;
}

/** What the request interceptor learned about one request, keyed by its config (axios hands the same object on). */
interface RequestState {
  /** Send time on the rate-limit clock, for `observe`; only for paced clients. */
  sentAt?: number;
  /** Wall-clock send time, after pacing (traced requests only). */
  startedAt?: number;
  /** How long pacing held the request. */
  paceMs: number;
  /** The raw request body of a traced non-GET request, re-emitted when the request fails. */
  body?: unknown;
}

/** Jira searches, POSTed to but only read: their responses are summarized (count and keys), never logged in full. */
export const JIRA_READ_POST = /^\/rest\/api\/(?:3\/search(?:\/jql|\/approximate-count)?|2\/search|3\/jql\/match)$/;
/** Issue keys listed in the summary of one search page. */
const SUMMARY_KEYS_MAX = 100;

/**
 * Installs exactly one request interceptor and one response/error pair on a provider client:
 * - request: a DEBUG line with the method, the path with its parameters (credential parameters redacted) and the
 *   (non-GET) raw body; then, for a paced client, waits for
 *   the connection's next slot and measures the wait;
 * - response: reports the rate-limit headers to the coordinator, then a DEBUG line with status, duration and pacing,
 *   the response body of a write (which also marks the execution as having written remotely) or a summary of a read;
 * - error: reports the headers and tags the error with the connection id (`err.connectionId`) so callers can pause the
 *   right site, then a WARN line with the request and response bodies; the same error object is rejected.
 * Tracing never changes a request: every trace step catches its own errors and nothing is computed outside a session.
 * Without pacing the request interceptor is synchronous, so an unpaced client dispatches exactly as without one.
 */
export function installClientInterceptors(client: AxiosInstance, { provider, rateLimit }: ClientInterceptorOptions): void {
  const states = new WeakMap<object, RequestState>();

  const traceRequest = (config: InternalAxiosRequestConfig): boolean => {
    const trace = currentTrace();
    if (!trace) return false;
    try {
      const method = methodOf(config);
      const data: Record<string, unknown> = {};
      if (method !== 'GET' && config.data !== undefined) data.body = describeBody(config.data);
      trace.debug(`HTTP ${provider} → ${method} ${pathOf(config)}`, Object.keys(data).length ? data : undefined);
    } catch { /* a trace bug never changes a request */ }
    return true;
  };

  const remember = (config: InternalAxiosRequestConfig, traced: boolean, paceMs: number): void => {
    if (!traced && !rateLimit) return;
    const state: RequestState = { paceMs };
    if (rateLimit) state.sentAt = rateLimit.rateLimits.now();
    if (traced) {
      state.startedAt = Date.now();
      if (methodOf(config) !== 'GET' && config.data !== undefined) state.body = config.data;
    }
    states.set(config, state);
  };

  if (rateLimit) {
    client.interceptors.request.use(async config => {
      const traced = traceRequest(config);
      const before = Date.now();
      await rateLimit.rateLimits.pace(rateLimit.connectionId);
      remember(config, traced, Date.now() - before);
      return config;
    });
  } else {
    client.interceptors.request.use(config => {
      remember(config, traceRequest(config), 0);
      return config;
    }, undefined, { synchronous: true });
  }

  client.interceptors.response.use(response => {
    if (rateLimit) {
      rateLimit.rateLimits.observe(rateLimit.connectionId, provider, response.headers, undefined, response.config && states.get(response.config)?.sentAt);
    }
    traceResponse(provider, response, states);
    return response;
  }, (error: unknown) => {
    if (rateLimit && error && typeof error === 'object') {
      const { response, config } = error as { response?: { headers?: unknown }; config?: object };
      rateLimit.rateLimits.observe(rateLimit.connectionId, provider, response?.headers, undefined, config && states.get(config)?.sentAt);
      (error as { connectionId?: string }).connectionId = rateLimit.connectionId;
    }
    traceError(provider, error, states);
    return Promise.reject(error);
  });
}

function traceResponse(provider: RateLimitProvider, response: AxiosResponse, states: WeakMap<object, RequestState>): void {
  const trace = currentTrace();
  if (!trace) return;
  try {
    trace.count(`http.${provider}.${statusClass(response.status)}`);
    const config = (response.config ?? {}) as InternalAxiosRequestConfig;
    const state = states.get(config);
    const method = methodOf(config);
    const paceMs = state?.paceMs ?? 0;
    const read = method === 'GET' || isReadPost(provider, config);
    const data: Record<string, unknown> = {};
    if (read) {
      const length = headerOf(response.headers, 'content-length');
      if (length !== undefined && length !== '' && Number.isFinite(Number(length))) data.size = Number(length);
      if (!isOpaque(config) && isReadPost(provider, config)) Object.assign(data, searchSummary(response.data));
    } else {
      if (!isOpaque(config) && response.data !== undefined && response.data !== '') data.body = response.data;
      if (response.status >= 200 && response.status < 300) trace.noteRemoteWrite();
    }
    if (paceMs > 0) addRateLimitHeaders(data, response.headers);
    trace.debug(`HTTP ${provider} ← ${response.status} ${method} ${pathOf(config)}${durationOf(state)}${paceMs > 0 ? `, paced ${paceMs} ms` : ''}`,
      Object.keys(data).length ? data : undefined);
  } catch { /* a trace bug never changes a response */ }
}

function traceError(provider: RateLimitProvider, error: unknown, states: WeakMap<object, RequestState>): void {
  const trace = currentTrace();
  if (!trace) return;
  try {
    const { response, config, code } = (error && typeof error === 'object' ? error : {}) as {
      response?: { status?: number; data?: unknown; headers?: unknown }; config?: InternalAxiosRequestConfig; code?: unknown;
    };
    const state = config ? states.get(config) : undefined;
    const method = config ? methodOf(config) : '?';
    const status = response?.status ?? (typeof code === 'string' ? code : 'ERROR');
    trace.count(`http.${provider}.${typeof response?.status === 'number' ? statusClass(response.status) : 'error'}`);
    const data: Record<string, unknown> = {};
    if (state?.body !== undefined) data.requestBody = describeBody(state.body);
    if (response && !(config && isOpaque(config)) && response.data !== undefined && response.data !== '') data.responseBody = response.data;
    if (response && (response.status === 429 || (state?.paceMs ?? 0) > 0)) addRateLimitHeaders(data, response.headers);
    trace.warn(`HTTP ${provider} ✗ ${status} ${method} ${config ? pathOf(config) : '?'}${durationOf(state)}`,
      Object.keys(data).length ? data : undefined);
  } catch { /* a trace bug never changes an error */ }
}

/** The summary counter of a response status: 429 by itself (a rate limit), every other one by its class (`2xx`). */
function statusClass(status: number): string {
  return status === 429 ? '429' : `${Math.floor(status / 100)}xx`;
}

function methodOf(config: { method?: string }): string {
  return (config.method ?? 'get').toUpperCase();
}

/** `config.url` with `config.params` as its query; never `baseURL` (the gateway's cloud id) and never headers. */
function pathOf(config: { url?: string; params?: unknown }): string {
  const url = config.url ?? '';
  const params = config.params;
  if (!params || typeof params !== 'object') return redactQuery(url);
  const query = new URLSearchParams();
  const entries = params instanceof URLSearchParams ? [...params.entries()] : Object.entries(params as Record<string, unknown>);
  for (const [key, value] of entries) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item === undefined || item === null) continue;
      query.append(key, item instanceof Date ? item.toISOString() : typeof item === 'object' ? JSON.stringify(item) : String(item));
    }
  }
  const text = query.toString();
  return redactQuery(text ? `${url}${url.includes('?') ? '&' : '?'}${text}` : url);
}

/**
 * Redacts credential and signature parameters and userinfo of a relative or absolute path with the sanitizer's own
 * rules, which need no parseable URL; fails closed (`[unsanitizable text]`).
 */
function redactQuery(path: string): string {
  return sanitizeTraceText(path);
}

function urlPath(config: { url?: string }): string {
  return (config.url ?? '').split(/[?#]/)[0];
}

function isReadPost(provider: RateLimitProvider, config: { url?: string }): boolean {
  return provider === 'jira' && JIRA_READ_POST.test(urlPath(config));
}

/** A response body that must never be read: a stream (it would be consumed) or a binary buffer. */
function isOpaque(config: { responseType?: string }): boolean {
  return config.responseType === 'stream' || config.responseType === 'arraybuffer';
}

/** An npm `form-data` body holds file buffers and is a stream: only its kind is logged. */
function describeBody(body: unknown): unknown {
  if (body && typeof body === 'object' && typeof (body as { getHeaders?: unknown }).getHeaders === 'function'
    && typeof (body as { pipe?: unknown }).pipe === 'function') return '[multipart]';
  return body;
}

function durationOf(state: RequestState | undefined): string {
  return state?.startedAt !== undefined ? ` in ${Date.now() - state.startedAt} ms` : '';
}

function headerOf(headers: unknown, name: string): unknown {
  if (!headers || typeof headers !== 'object') return undefined;
  const get = (headers as { get?: unknown }).get;
  if (typeof get === 'function') {
    const value = (get as (n: string) => unknown).call(headers, name);
    if (value !== undefined && value !== null) return value;
  }
  return (headers as Record<string, unknown>)[name];
}

/** Adds the allowlisted rate-limit headers (`retry-after`, `x-ratelimit-*`) of a response, when it sent any. */
function addRateLimitHeaders(data: Record<string, unknown>, headers: unknown): void {
  if (!headers || typeof headers !== 'object') return;
  const toJSON = (headers as { toJSON?: unknown }).toJSON;
  const plain = (typeof toJSON === 'function' ? (toJSON as () => unknown).call(headers) : headers) as Record<string, unknown>;
  const picked: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(plain ?? {})) {
    const lower = name.toLowerCase();
    if (lower === 'retry-after' || lower.startsWith('x-ratelimit-')) picked[lower] = value;
  }
  if (Object.keys(picked).length) data.rateLimitHeaders = picked;
}

/** Count and issue keys of a Jira search page, the matches of `jql/match`, or the approximate count. */
function searchSummary(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object') return {};
  const data = body as Record<string, unknown>;
  const summary: Record<string, unknown> = {};
  if (Array.isArray(data.issues)) {
    summary.count = data.issues.length;
    summary.keys = data.issues.slice(0, SUMMARY_KEYS_MAX).map(issue => {
      const item = (issue ?? {}) as { key?: unknown; id?: unknown };
      return item.key ?? item.id ?? null;
    });
    if (typeof data.total === 'number') summary.total = data.total;
    if (typeof data.isLast === 'boolean') summary.isLast = data.isLast;
  }
  if (Array.isArray(data.matches)) {
    summary.matchedIssues = data.matches.map(match => {
      const ids = (match as { matchedIssues?: unknown } | null)?.matchedIssues;
      return Array.isArray(ids) ? ids.slice(0, SUMMARY_KEYS_MAX) : null;
    });
  }
  if (typeof data.count === 'number') summary.count = data.count;
  return summary;
}
