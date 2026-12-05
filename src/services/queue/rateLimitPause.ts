import type { AxiosInstance } from 'axios';
import type { AppDatabase } from '../../db/database.js';

/** Longest a provider rate limit may hold work, whatever `Retry-After` asks for. */
export const MAX_RATE_LIMIT_PAUSE_SEC = 900;
/** Longest one request waits for pacing; anything beyond that is left to the provider's 429 and `Retry-After`. */
export const MAX_PACING_WAIT_MS = 10_000;
/** Freshworks limits are per minute and do not say when the window started. */
const FRESH_WINDOW_MS = 60_000;
/** Below this share of the Freshworks per-minute budget, requests are spaced at the steady rate. */
const PACING_THRESHOLD = 0.2;

export type RateLimitProvider = 'jira' | 'fresh';

/** What a provider client needs to be paced and to attribute its errors to its connection. */
export interface ClientRateLimit {
  connectionId: string;
  rateLimits: RateLimitPause;
}

interface Bucket {
  /** End of the HTTP 429 pause. */
  pausedUntil: number;
  /** End of a Freshworks window whose budget the headers reported as used up (not a 429). */
  heldUntil: number;
  /** When the hold was armed: while it lasts, responses to requests sent until then leave it and the spacing alone (a 429 with `Retry-After` excepted). */
  heldSince: number;
  /** No request before this instant (Jira `X-RateLimit-NearLimit`). */
  notBefore: number;
  /** Next free request slot while spacing applies. */
  nextSlot: number;
  /** Gap between requests while the Freshworks budget is low, 0 otherwise. */
  spacingMs: number;
}

/**
 * Provider rate limits per site, shared by the queue worker, polling and historical migration (Project Pitfalls §20).
 * Callers address connections by id; connections registered with the same bucket key (type and `connectionSiteKey`)
 * share one pause and one pacer, because Freshworks counts its limit per domain and Jira Cloud per tenant. A 429 on
 * connection A therefore also holds back its same-site sibling B, never an unrelated connection. An unregistered id
 * is a bucket of its own.
 */
export class RateLimitPause {
  private readonly connections = new Map<string, string>();
  private readonly buckets = new Map<string, Bucket>();
  private readonly pauses = new Map<string, number>();
  private stopped = false;

  /**
   * @param now Clock in epoch milliseconds; injectable so tests need no real waiting.
   * @param sleep Waits for pacing; injectable for the same reason.
   */
  constructor(
    readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms))
  ) {}

  /** Puts a connection into the bucket of its site; called whenever its clients are resolved, so a site move re-buckets it. */
  register(connectionId: string, bucketKey: string): void {
    if (connectionId) this.connections.set(connectionId, bucketKey);
  }

  /**
   * Pauses the connection's site for `seconds` (capped at 15 minutes) after an HTTP 429. Only extends: a longer pause
   * already in force stays. Returns the instant the site may be called again (epoch ms); 0 for an empty id.
   */
  pause(connectionId: string, seconds: number): number {
    if (!connectionId) return 0;
    this.pauses.set(connectionId, (this.pauses.get(connectionId) ?? 0) + 1);
    const bucket = this.bucketOf(connectionId);
    const until = this.now() + Math.min(MAX_RATE_LIMIT_PAUSE_SEC, seconds) * 1000;
    if (until > bucket.pausedUntil) bucket.pausedUntil = until;
    return this.until(connectionId);
  }

  /** Milliseconds until the connection's site may be called again (429 pause or used-up window), 0 when free. */
  remainingMs(connectionId: string, now: number = this.now()): number {
    return connectionId ? Math.max(0, this.until(connectionId) - now) : 0;
  }

  /** The instant the connection's pause or hold ends (epoch ms); in the past or 0 when none is active. */
  until(connectionId: string): number {
    const bucket = this.buckets.get(this.keyOf(connectionId));
    return bucket ? Math.max(bucket.pausedUntil, bucket.heldUntil) : 0;
  }

  /** Connections whose site is paused or held right now, same-site siblings included. */
  pausedConnectionIds(now: number = this.now()): string[] {
    const ids = [...this.connections.keys()].filter(id => this.remainingMs(id, now) > 0);
    for (const key of this.buckets.keys()) {
      const id = key.startsWith(FALLBACK) ? key.slice(FALLBACK.length) : '';
      if (id && !this.connections.has(id) && this.remainingMs(id, now) > 0) ids.push(id);
    }
    return ids;
  }

  /** The connection and every registered connection that shares its pause. */
  connectionsSharingPause(connectionId: string): string[] {
    const key = this.keyOf(connectionId);
    return [connectionId, ...[...this.connections].filter(([id, k]) => k === key && id !== connectionId).map(([id]) => id)];
  }

  /** Number of 429 pauses per connection since the process started. */
  pauseCounts(): ReadonlyMap<string, number> {
    return this.pauses;
  }

  /**
   * Reads the provider's rate-limit headers from a response (axios lower-cases their names). Freshworks: below 20% of
   * `X-Ratelimit-Total` remaining, requests are spaced at the steady per-minute rate; at none remaining the site is
   * held until the window ends (`X-RateLimit-Account-Window-End-At` when sent, otherwise one window), unless the
   * response is a 429 with `Retry-After`, which the caller's pause covers. Jira:
   * `X-RateLimit-NearLimit: true`, or below 20% of `X-RateLimit-Limit` remaining, delays the next request to the
   * next second (burst limits are per second). Missing or malformed headers change nothing.
   * @param sentAt When the request was sent (the client interceptors pass it). Requests of several queue slots overlap,
   * so a response to a request sent before an active Freshworks hold was armed is older news than the used-up budget
   * and changes neither the hold nor the spacing; a 429 with `Retry-After` still replaces the hold (see above). Without
   * it the response counts as current.
   */
  observe(connectionId: string, provider: RateLimitProvider, headers: unknown, now: number = this.now(), sentAt?: number): void {
    if (!connectionId || !headers || typeof headers !== 'object') return;
    const read = (name: string) => (headers as Record<string, unknown>)[name];
    // A missing, empty or non-numeric header is "not sent" (NaN), never 0.
    const num = (name: string) => {
      const value = read(name);
      const text = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
      return text ? Number(text) : NaN;
    };
    if (provider === 'fresh') {
      // A 429 says when to come back (Retry-After) and its caller pauses the site for exactly that long, so the
      // provider's answer replaces a hold that an earlier response armed.
      const retryAfter = read('retry-after') !== undefined;
      if (retryAfter) {
        const held = this.buckets.get(this.keyOf(connectionId));
        if (held) held.heldUntil = 0;
      }
      const total = num('x-ratelimit-total');
      const remaining = num('x-ratelimit-remaining');
      if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(remaining)) return;
      const bucket = this.bucketOf(connectionId);
      if (sentAt !== undefined && bucket.heldUntil > now && sentAt <= bucket.heldSince) return;
      bucket.spacingMs = remaining < PACING_THRESHOLD * total ? Math.ceil(FRESH_WINDOW_MS / total) : 0;
      const windowEnd = Date.parse(String(read('x-ratelimit-account-window-end-at')));
      if (remaining > 0) bucket.heldUntil = 0;
      else if (bucket.heldUntil <= now && !retryAfter) {
        bucket.heldUntil = windowEnd > now && windowEnd <= now + FRESH_WINDOW_MS ? windowEnd : now + FRESH_WINDOW_MS;
        bucket.heldSince = now;
      }
    } else if (String(read('x-ratelimit-nearlimit')).toLowerCase() === 'true'
      || num('x-ratelimit-remaining') < PACING_THRESHOLD * num('x-ratelimit-limit')) {
      const bucket = this.bucketOf(connectionId);
      bucket.notBefore = Math.max(bucket.notBefore, Math.floor(now / 1000) * 1000 + 1000);
    }
  }

  /** Reserves the connection's next request slot and returns how long to wait for it (at most MAX_PACING_WAIT_MS). */
  reserve(connectionId: string, now: number = this.now()): number {
    const bucket = this.buckets.get(this.keyOf(connectionId));
    if (this.stopped || !bucket) return 0;
    const start = Math.max(now, bucket.notBefore, bucket.spacingMs ? bucket.nextSlot : now);
    if (bucket.spacingMs) bucket.nextSlot = Math.min(start + bucket.spacingMs, now + MAX_PACING_WAIT_MS);
    return Math.min(start - now, MAX_PACING_WAIT_MS);
  }

  /**
   * Waits for the connection's next request slot. Never throws, so a request is delayed, never failed (a 429-shaped
   * error would mark a creation rejected, Project Pitfalls §7), and never waits out a pause: callers schedule around it.
   */
  async pace(connectionId: string): Promise<void> {
    const wait = this.reserve(connectionId);
    if (wait > 0) await this.sleep(wait);
  }

  /** Ends pacing for good (shutdown): later requests are sent at once. */
  stop(): void {
    this.stopped = true;
  }

  private keyOf(connectionId: string): string {
    return this.connections.get(connectionId) ?? FALLBACK + connectionId;
  }

  private bucketOf(connectionId: string): Bucket {
    const key = this.keyOf(connectionId);
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { pausedUntil: 0, heldUntil: 0, heldSince: 0, notBefore: 0, nextSlot: 0, spacingMs: 0 };
      this.buckets.set(key, bucket);
    }
    return bucket;
  }
}

const FALLBACK = 'connection\n';

/**
 * The connections a rate-limit error is attributed to: the connection the client tagged it with when it is one of
 * `candidates`, otherwise every candidate (an untagged error could have come from any of them).
 */
export function rateLimitedConnections(error: unknown, candidates: Array<string | undefined>): string[] {
  const tagged = (error as { connectionId?: unknown } | null | undefined)?.connectionId;
  const known = candidates.filter((id): id is string => Boolean(id));
  return typeof tagged === 'string' && known.includes(tagged) ? [tagged] : known;
}

/**
 * Moves the PENDING queue jobs of every integration using a paused connection (or its same-site siblings) to the end
 * of that site's own pause, so the worker keeps claiming jobs of other connections. Uses no attempt.
 */
export function parkPausedJobs(pause: RateLimitPause, db: Pick<AppDatabase, 'parkQueueJobsForConnections'>, connectionIds: string[]): void {
  const done = new Set<string>();
  for (const id of connectionIds) {
    if (done.has(id) || pause.remainingMs(id) === 0) continue;
    const site = pause.connectionsSharingPause(id);
    site.forEach(sibling => done.add(sibling));
    db.parkQueueJobsForConnections(site, new Date(pause.until(id)));
  }
}

/**
 * Handles an HTTP 429 the same way for the queue worker, polling and migration: pauses the sites of `connectionIds`
 * and parks their queue jobs. Returns when the latest of them ends (epoch ms); with no connection nothing is paused
 * and it returns the delay from now.
 */
export function applyRateLimit(pause: RateLimitPause, db: Pick<AppDatabase, 'parkQueueJobsForConnections'>, connectionIds: string[], seconds: number): number {
  let until = pause.now() + Math.min(MAX_RATE_LIMIT_PAUSE_SEC, seconds) * 1000;
  if (!connectionIds.length) return until;
  until = Math.max(...connectionIds.map(id => pause.pause(id, seconds)));
  parkPausedJobs(pause, db, connectionIds);
  return until;
}

/**
 * Paces a provider client's requests and reports its rate-limit headers to the coordinator. Errors are tagged with
 * the connection id (`err.connectionId`) so callers can pause the right site; they are rethrown unchanged otherwise.
 */
export function installRateLimitInterceptors(client: AxiosInstance, provider: RateLimitProvider, { connectionId, rateLimits }: ClientRateLimit): void {
  // Send time per request config (axios hands the same object to the response and to its error).
  const sentAt = new WeakMap<object, number>();
  client.interceptors.request.use(async config => {
    await rateLimits.pace(connectionId);
    sentAt.set(config, rateLimits.now());
    return config;
  });
  client.interceptors.response.use(response => {
    rateLimits.observe(connectionId, provider, response.headers, undefined, response.config && sentAt.get(response.config));
    return response;
  }, (error: unknown) => {
    if (error && typeof error === 'object') {
      const { response, config } = error as { response?: { headers?: unknown }; config?: object };
      rateLimits.observe(connectionId, provider, response?.headers, undefined, config && sentAt.get(config));
      (error as { connectionId?: string }).connectionId = connectionId;
    }
    return Promise.reject(error);
  });
}
