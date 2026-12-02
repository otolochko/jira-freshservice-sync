import crypto from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { AppDatabase } from '../../db/database.js';

export const SESSION_COOKIE_NAME = 'sync_hub_session';
export const DEFAULT_SESSION_TTL_HOURS = 24;
export const MIN_SESSION_TTL_HOURS = 1;
export const MAX_SESSION_TTL_HOURS = 168;

/** Parses `SESSION_TTL_HOURS` (1–168h, default 24h) into milliseconds. */
export function sessionTtlMs(rawValue: string | undefined = process.env.SESSION_TTL_HOURS): number {
  const hours = Number(rawValue);
  if (!Number.isFinite(hours) || hours <= 0) return DEFAULT_SESSION_TTL_HOURS * 3600_000;
  const clamped = Math.min(MAX_SESSION_TTL_HOURS, Math.max(MIN_SESSION_TTL_HOURS, hours));
  return Math.round(clamped * 3600_000);
}

/** Constant-time string comparison for management tokens. */
export function safeTokenEqual(actual: string, expected: string): boolean {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Returns true only when `MANAGEMENT_API_TOKEN` is unset and `ALLOW_INSECURE_LOCAL=true`. */
export function isInsecureLocalMode(managementToken: string | undefined): boolean {
  return !managementToken?.trim() && process.env.ALLOW_INSECURE_LOCAL === 'true';
}

/** Generates a 256-bit URL-safe random session token. */
export function generateSessionToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

/** Hashes a raw session cookie token with SHA-256 for storage/lookup in SQLite. */
export function hashSessionToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

/** Binds persisted sessions to the active `MANAGEMENT_API_TOKEN` so token rotation invalidates old sessions. */
export function managementTokenDigest(managementToken: string): string {
  return crypto.createHash('sha256').update(`sync-hub-session-bind:${managementToken}`).digest('hex');
}

/** Extracts the raw session cookie value from the Cookie request header, if present and non-empty. */
export function readSessionCookie(req: Pick<FastifyRequest, 'headers'>): string | undefined {
  const header = req.headers.cookie;
  if (typeof header !== 'string' || !header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (name !== SESSION_COOKIE_NAME) continue;
    const value = part.slice(eq + 1).trim();
    if (value) return value;
  }
  return undefined;
}

/** True when the request arrived over HTTPS (directly or via a trusted reverse proxy). */
export function isHttpsRequest(req: Pick<FastifyRequest, 'protocol'>): boolean {
  return req.protocol === 'https';
}

/** Formats the Set-Cookie header for an active HttpOnly SameSite=Strict session cookie. */
export function formatSessionCookie(rawToken: string, maxAgeSeconds: number, secure: boolean): string {
  const maxAge = Math.max(0, Math.floor(maxAgeSeconds));
  return `${SESSION_COOKIE_NAME}=${rawToken}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

/** Formats the Set-Cookie header that immediately clears the session cookie in the browser. */
export function formatClearSessionCookie(secure: boolean): string {
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`;
}

/** Checks whether the request carries a valid, unexpired session cookie bound to the current management token. */
export function hasValidRequestSession(
  req: Pick<FastifyRequest, 'headers'>,
  db: AppDatabase,
  managementToken: string | undefined,
  nowMs: number
): { valid: boolean; rawCookie?: string; tokenHash?: string } {
  const rawCookie = readSessionCookie(req);
  const trimmedToken = managementToken?.trim();
  if (!rawCookie || !trimmedToken) return { valid: false, rawCookie };
  const tokenHash = hashSessionToken(rawCookie);
  const valid = db.hasValidSession(tokenHash, managementTokenDigest(trimmedToken), nowMs);
  return { valid, rawCookie, tokenHash };
}

export type OriginCheckResult =
  | { ok: true }
  | { ok: false; origin: string | undefined; expected: string | null; protocolMismatch: boolean };

/**
 * Verifies that `Origin` strictly matches the request's effective `${protocol}://${host}`.
 * Rejects missing, `"null"`, unparseable, or cross-origin headers.
 */
export function verifySameOrigin(req: Pick<FastifyRequest, 'headers' | 'protocol' | 'host'>): OriginCheckResult {
  let expectedUrl: URL;
  try {
    expectedUrl = new URL(`${req.protocol}://${req.host}`);
  } catch {
    return {
      ok: false,
      origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
      expected: null,
      protocolMismatch: false
    };
  }
  const rawOrigin = req.headers.origin;
  if (typeof rawOrigin !== 'string' || !rawOrigin || rawOrigin === 'null') {
    return { ok: false, origin: typeof rawOrigin === 'string' ? rawOrigin : undefined, expected: expectedUrl.origin, protocolMismatch: false };
  }
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(rawOrigin);
  } catch {
    return { ok: false, origin: rawOrigin, expected: expectedUrl.origin, protocolMismatch: false };
  }
  if (parsedOrigin.origin === expectedUrl.origin) return { ok: true };
  return {
    ok: false,
    origin: parsedOrigin.origin,
    expected: expectedUrl.origin,
    protocolMismatch: parsedOrigin.host === expectedUrl.host && parsedOrigin.protocol !== expectedUrl.protocol
  };
}
