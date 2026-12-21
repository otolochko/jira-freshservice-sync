import type { ErrorCategory } from '../../types/index.js';
import { MAX_RATE_LIMIT_PAUSE_SEC } from './rateLimitPause.js';

export type { ErrorCategory };

/** Every category, in the order the dashboard lists them. */
export const ERROR_CATEGORIES = ['VALIDATION', 'AUTH', 'NOT_FOUND', 'RATE_LIMIT', 'UPSTREAM_OUTAGE', 'NETWORK_ERROR', 'CONFLICT', 'UNKNOWN'] as const satisfies readonly ErrorCategory[];

export interface ErrorClassification {
  isTransient: boolean;
  isFatal: boolean;
  statusCode?: number;
  retryDelaySec?: number;
  /** A rate limit only: the header that set `retryDelaySec`, or `default` when none gave a usable delay (shown in debug traces). */
  retryDelaySource?: 'retry-after' | 'x-ratelimit-reset' | 'default';
  category: ErrorCategory;
  sanitizedMessage: string;
}

/**
 * Extracts a concise error message from HTML error pages returned by Cloudflare, Nginx, or Atlassian.
 */
function extractTitleFromHtml(html: string): string | null {
  const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  if (titleMatch && titleMatch[1]) {
    return titleMatch[1].trim();
  }
  const h1Match = html.match(/<h1[^>]*>([^<]+)<\/h1>/i);
  if (h1Match && h1Match[1]) {
    return h1Match[1].trim();
  }
  return null;
}

/** Render provider validation payloads (Jira and Freshworks use different shapes) safely. */
function extractProviderDetail(data: any): string {
  if (typeof data === 'string') {
    if (data.includes('<html') || data.includes('<!DOCTYPE html')) {
      return extractTitleFromHtml(data) || 'Upstream returned HTML error page';
    }
    return data;
  }
  if (!data || typeof data !== 'object') return '';

  const parts: string[] = [];
  if (Array.isArray(data.errorMessages)) parts.push(...data.errorMessages.map(String));
  if (Array.isArray(data.errors)) {
    // Missing and rule-required fields first (Freshworks `missing_field`, Freshservice `business_rules`): the text is
    // cut at 1000 characters, and a long message before them (a dropdown's allowed values) would cut them off.
    const required = (error: any) => !!error && typeof error === 'object' && (error.code === 'missing_field' || error.field === 'business_rules');
    for (const error of [...data.errors.filter(required), ...data.errors.filter((error: any) => !required(error))]) {
      if (typeof error === 'string') parts.push(error);
      else if (error && typeof error === 'object') {
        const field = error.field || error.name || error.code;
        const message = error.message || error.description || error.error;
        // A named field keeps the provider's code (Freshworks `missing_field`) right after it: the message often says
        // only the type, and a long one (the allowed values of a dropdown) would push a trailing code past the cut.
        const code = typeof error.code === 'string' && error.code && error.code !== field ? ` (${error.code})` : '';
        if (field && message) parts.push(`${field}${code}: ${message}`);
        else if (message) parts.push(String(message));
      }
    }
  } else if (data.errors && typeof data.errors === 'object') {
    for (const [field, value] of Object.entries(data.errors)) {
      const message = Array.isArray(value) ? value.map(String).join(', ')
        : value && typeof value === 'object' ? (value as any).message || (value as any).description || JSON.stringify(value)
        : String(value);
      parts.push(`${field}: ${message}`);
    }
  }
  for (const key of ['description', 'message', 'detail', 'error']) {
    if (typeof data[key] === 'string' && data[key].trim()) parts.push(data[key]);
  }
  return [...new Set(parts.map((part) => part.trim()).filter(Boolean))].join('; ');
}

/** Strips control characters, redacts credential-looking text and caps the length of provider text. */
export function sanitizeProviderDetail(value: string): string {
  return value
    // eslint-disable-next-line no-control-regex -- intentionally strips control characters
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(/\b(api[_ -]?key|token|password|authorization)\s*[:=]\s*[^,;\s]+/gi, '$1=[REDACTED]')
    .slice(0, 1000);
}

/**
 * Classifies an error thrown during sync operations (Jira REST API, Freshworks REST API, network)
 * to intelligently determine whether it is transient (retryable with backoff) or fatal (stop immediately).
 */
export function classifySyncError(error: unknown): ErrorClassification {
  const err: any = error != null && (typeof error === 'object' || typeof error === 'function') ? error : {};
  const status: number | undefined = err.response?.status || err.status;
  const rawData = err.response?.data;
  const rawMessage = sanitizeProviderDetail(typeof err.message === 'string' ? err.message : typeof error === 'string' ? error : error == null ? '' : String(error));

  const detailMessage = sanitizeProviderDetail(extractProviderDetail(rawData));

  const combinedText = `${rawMessage} ${detailMessage}`.trim();

  // 1. Rate Limit (HTTP 429)
  if (status === 429) {
    // Retry-After first; Jira Cloud also sends X-RateLimit-Reset (ISO 8601) with a 429. A reset given as digits is a
    // Unix time in seconds when it is that large (a gateway may send one), otherwise a delay.
    let retryDelaySec = 60;
    let retryDelaySource: NonNullable<ErrorClassification['retryDelaySource']> = 'default';
    for (const [name, header] of [['retry-after', err.response?.headers?.['retry-after']], ['x-ratelimit-reset', err.response?.headers?.['x-ratelimit-reset']]]) {
      if (!header) continue;
      const value = String(header).trim();
      const parsed = !/^\d+$/.test(value) ? Math.ceil((Date.parse(value) - Date.now()) / 1000)
        : name === 'x-ratelimit-reset' && Number(value) > 1e9 ? Math.ceil(Number(value) - Date.now() / 1000)
          : Number(value);
      if (!Number.isNaN(parsed) && parsed > 0) {
        retryDelaySec = Math.min(MAX_RATE_LIMIT_PAUSE_SEC, parsed);
        retryDelaySource = name === 'retry-after' ? 'retry-after' : 'x-ratelimit-reset';
        break;
      }
    }
    return {
      isTransient: true,
      isFatal: false,
      statusCode: 429,
      retryDelaySec,
      retryDelaySource,
      category: 'RATE_LIMIT',
      sanitizedMessage: `HTTP 429 Rate Limit Exceeded: ${detailMessage || 'Too Many Requests'}. Retrying in ${retryDelaySec}s.`
    };
  }

  // 2. Gateway & Proxy Outages (502, 503, 504)
  if (status === 502 || status === 503 || status === 504) {
    return {
      isTransient: true,
      isFatal: false,
      statusCode: status,
      retryDelaySec: 30,
      category: 'UPSTREAM_OUTAGE',
      sanitizedMessage: `HTTP ${status} Upstream Service Outage / Gateway Timeout: ${detailMessage || rawMessage}`
    };
  }

  // 3. Transient 500 Internal Server Errors (AWS RDS CircuitBreaker, Postgres semaphore, Lucene SearchInternalException)
  if (status === 500) {
    const isCircuitBreaker = combinedText.includes('CircuitBreaker') || combinedText.includes('CallNotPermittedException');
    const isDbExhaustion = combinedText.includes('semaphore') || combinedText.includes('connection pool') || combinedText.includes('SQLException');
    const isIndexGlitch = combinedText.includes('SearchInternalException');
    const isHtmlError = typeof rawData === 'string' && (rawData.includes('<html') || rawData.includes('<!DOCTYPE html'));

    if (isCircuitBreaker || isDbExhaustion || isIndexGlitch || isHtmlError) {
      return {
        isTransient: true,
        isFatal: false,
        statusCode: 500,
        retryDelaySec: 45,
        category: 'UPSTREAM_OUTAGE',
        sanitizedMessage: `HTTP 500 Transient Upstream Outage (${isCircuitBreaker ? 'CircuitBreaker OPEN' : isDbExhaustion ? 'Database Connection Exhaustion' : isIndexGlitch ? 'JQL SearchInternalException' : 'HTML Error'}): ${detailMessage || rawMessage}`
      };
    }

    return {
      isTransient: true,
      isFatal: false,
      statusCode: 500,
      category: 'UPSTREAM_OUTAGE',
      sanitizedMessage: `HTTP 500 Internal Server Error: ${detailMessage || rawMessage}`
    };
  }

  // 4. Concurrent modification lock collision (HTTP 409)
  if (status === 409) {
    return {
      isTransient: true,
      isFatal: false,
      statusCode: 409,
      retryDelaySec: 10,
      category: 'CONFLICT',
      sanitizedMessage: `HTTP 409 Concurrent Modification Conflict: ${detailMessage || rawMessage}. Retrying with lock jitter.`
    };
  }

  // 5. Fatal Client Errors: Validation / Schema (HTTP 400, 405, 413, 422)
  if (status === 405 || status === 413 || status === 422) {
    const label = status === 405 ? 'Method Not Allowed' : status === 413 ? 'Payload Too Large' : 'Unprocessable Entity';
    return {
      isTransient: false,
      isFatal: true,
      statusCode: status,
      category: 'VALIDATION',
      sanitizedMessage: `HTTP ${status} ${label}: ${detailMessage || rawMessage}`
    };
  }
  if (status === 400) {
    return {
      isTransient: false,
      isFatal: true,
      statusCode: 400,
      category: 'VALIDATION',
      sanitizedMessage: `HTTP 400 Field Validation Error: ${detailMessage || rawMessage}`
    };
  }

  // 6. Fatal Client Errors: Authentication / Permissions (HTTP 401, 403)
  if (status === 401 || status === 403) {
    return {
      isTransient: false,
      isFatal: true,
      statusCode: status,
      category: 'AUTH',
      sanitizedMessage: `HTTP ${status} Authentication/Permission Denied: ${detailMessage || rawMessage}`
    };
  }

  // 7. Fatal Client Errors: Not Found (HTTP 404)
  if (status === 404) {
    return {
      isTransient: false,
      isFatal: true,
      statusCode: 404,
      category: 'NOT_FOUND',
      sanitizedMessage: `HTTP 404 Entity Not Found (Deleted or moved): ${detailMessage || rawMessage}`
    };
  }

  // 8. Low-level Network & Socket Errors (Transient)
  // EPROTO covers a TLS handshake the provider aborted (e.g. "ssl/tls alert handshake failure").
  const networkErrorCodes = ['ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'EPROTO', 'EPIPE', 'ECONNABORTED'];
  const isNetwork = networkErrorCodes.includes(err.code) ||
    combinedText.includes('Connection reset') ||
    combinedText.includes('Read timed out') ||
    combinedText.includes('socket hang up') ||
    combinedText.includes('timeout of') ||
    combinedText.includes('Network Error');

  if (isNetwork) {
    return {
      isTransient: true,
      isFatal: false,
      retryDelaySec: 15,
      category: 'NETWORK_ERROR',
      sanitizedMessage: `Network Socket Error (${sanitizeProviderDetail(typeof err.code === 'string' ? err.code : 'TIMEOUT')}): ${combinedText}`
    };
  }

  // 9. Default / Unknown
  return {
    isTransient: true,
    isFatal: false,
    category: 'UNKNOWN',
    sanitizedMessage: combinedText || 'Unknown sync error'
  };
}

/** Whether a persisted `lastError` string was produced by an HTTP 401/403 AUTH classification. */
export function isAuthErrorMessage(error?: string | null): boolean {
  return typeof error === 'string' && /^HTTP (?:401|403) Authentication\/Permission Denied:/.test(error);
}

/**
 * The category `classifySyncError` gave a persisted `sanitizedMessage`, read from its template prefix (only the
 * classifier's own labels count, so `HTTP 400 priority` is UNKNOWN). Any other text, including the fixed queue texts and
 * thrown messages without an HTTP status, is UNKNOWN, as the classifier made it. A changed template must change this too
 * (the contract test in inboxCause.test.ts).
 */
export function errorCategoryOf(message: string | null | undefined): ErrorCategory {
  if (typeof message !== 'string') return 'UNKNOWN';
  if (/^HTTP 429 Rate Limit Exceeded: /.test(message)) return 'RATE_LIMIT';
  if (/^HTTP (?:(?:502|503|504) Upstream Service Outage \/ Gateway Timeout|500 Transient Upstream Outage \([^)]*\)|500 Internal Server Error): /.test(message)) return 'UPSTREAM_OUTAGE';
  if (/^HTTP 409 Concurrent Modification Conflict: /.test(message)) return 'CONFLICT';
  if (/^HTTP (?:400 Field Validation Error|405 Method Not Allowed|413 Payload Too Large|422 Unprocessable Entity): /.test(message)) return 'VALIDATION';
  if (isAuthErrorMessage(message)) return 'AUTH';
  if (/^HTTP 404 Entity Not Found \(Deleted or moved\): /.test(message)) return 'NOT_FOUND';
  if (/^Network Socket Error \([^)]*\): /.test(message)) return 'NETWORK_ERROR';
  return 'UNKNOWN';
}
