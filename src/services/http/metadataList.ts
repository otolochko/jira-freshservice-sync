/**
 * A provider catalogue (Jira projects, Freshworks agents, groups, departments) read page by page.
 * `truncated` is true when the page cap stopped the read while pages were still full, so entries may be missing.
 */
export interface MetadataList<T = any> {
  items: T[];
  truncated: boolean;
}

/** How long one client reuses a catalogue it has read (Project Pitfalls §33). */
export const METADATA_LIST_TTL_MS = 60_000;

/**
 * Reuses one read per key for METADATA_LIST_TTL_MS, also while it is still running, so the parallel loads of the rule
 * editor share it. A failed read is dropped at once and never served from the cache. The keys are a fixed few per
 * client, so the cache needs no size bound.
 */
export class MetadataListCache {
  private entries = new Map<string, { list: Promise<MetadataList>; timestamp: number }>();

  get(key: string, load: () => Promise<MetadataList>): Promise<MetadataList> {
    const cached = this.entries.get(key);
    if (cached && Date.now() - cached.timestamp < METADATA_LIST_TTL_MS) return cached.list;
    const entry = { list: load(), timestamp: Date.now() };
    this.entries.set(key, entry);
    entry.list.catch(() => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
    });
    return entry.list;
  }
}
