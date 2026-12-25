import type { ErrorCategory } from '../../types/index.js';

// Reads a category back from stored error text. Its own module without server imports, because the dashboard uses it too
// (src/web/diagnosticSummary.ts).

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
