import type { ClientRateLimit } from '../queue/rateLimitPause.js';

/**
 * A provider catalogue (Jira projects, Freshworks agents, groups, departments, companies, workspaces) read page by page.
 * `truncated` is true when the page cap stopped the read while more pages were indicated, so entries may be missing.
 */
export interface MetadataList<T = any> {
  items: T[];
  truncated: boolean;
}

/** How long one client reuses a catalogue after its read finished (Project Pitfalls §33). */
export const METADATA_LIST_TTL_MS = 60_000;

/**
 * Reuses one read per key: shared while it runs (however long paced paging takes), then for METADATA_LIST_TTL_MS from
 * its end, so the parallel loads of the rule editor share it. A failed read is dropped at once and never served from
 * the cache. The keys are a fixed few per client and Freshservice workspace, so the cache needs no size bound.
 */
export class MetadataListCache {
  private entries = new Map<string, { list: Promise<MetadataList>; loadedAt: number | null }>();

  get(key: string, load: () => Promise<MetadataList>): Promise<MetadataList> {
    const cached = this.entries.get(key);
    if (cached && (cached.loadedAt === null || Date.now() - cached.loadedAt < METADATA_LIST_TTL_MS)) return cached.list;
    const entry: { list: Promise<MetadataList>; loadedAt: number | null } = { list: load(), loadedAt: null };
    this.entries.set(key, entry);
    entry.list.then(
      () => { entry.loadedAt = Date.now(); },
      () => { if (this.entries.get(key) === entry) this.entries.delete(key); }
    );
    return entry.list;
  }
}

/** A catalogue read was stopped because its site is paused or held for its rate limit. */
export class SiteRateLimitedError extends Error {}

/**
 * Stops a catalogue read before it sends a page to a site that is paused or held for its rate limit (by a 429 of this
 * read, a parallel one, or the sync). Pacing never waits out a pause, so without this a read would keep paging into an
 * exhausted site. Unpaced clients (no rate limit) always go on.
 */
export function assertSiteNotRateLimited(rateLimit: ClientRateLimit | undefined, provider: 'Jira' | 'Freshworks'): void {
  if (rateLimit && rateLimit.rateLimits.remainingMs(rateLimit.connectionId) > 0) {
    throw new SiteRateLimitedError(`The ${provider} site is rate limited; the list was not read completely. Try again later.`);
  }
}
