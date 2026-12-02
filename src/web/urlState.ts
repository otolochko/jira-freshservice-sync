// Pure helpers for the dashboard's URL state: the active tab and the Audit logs filters live in `location.hash`
// as `#<tab>` or `#logs?q=...&status=FAILED&integration=...&source=...&direction=...&from=YYYY-MM-DD&to=YYYY-MM-DD`
// (only the filters that are set). Nothing here touches `location`, `history` or the DOM.

/** Every dashboard tab, in sidebar order. */
export const TABS = ['dashboard', 'inbox', 'links', 'queue', 'integrations', 'connections', 'migration', 'alerts', 'settings', 'logs'] as const;

const STATUSES = ['SUCCESS', 'FAILED', 'SKIPPED'];
const SOURCES = ['POLLING', 'MANUAL', 'MIGRATION', 'RESYNC_CHECKS'];
const DIRECTIONS = ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'];
const MAX_SEARCH = 200;

/** The Audit logs filters; '' (and 'ALL' for the status) means any. */
export interface LogFilters {
  status: string;
  search: string;
  integrationId: string;
  triggerSource: string;
  direction: string;
  from: string;
  to: string;
}

export const NO_LOG_FILTERS: Readonly<LogFilters> = { status: 'ALL', search: '', integrationId: '', triggerSource: '', direction: '', from: '', to: '' };

/** The hash parameter of each filter. */
const PARAMS = [
  ['q', 'search'], ['status', 'status'], ['integration', 'integrationId'], ['source', 'triggerSource'],
  ['direction', 'direction'], ['from', 'from'], ['to', 'to'],
] as const;

/** Encodes name/value pairs like URLSearchParams does (space as +); the dashboard's tests run without that global. */
export function encodeQuery(pairs: Array<[string, string]>): string {
  const encode = (text: string) => encodeURIComponent(text).replace(/%20/g, '+');
  return pairs.map(([name, value]) => encode(name) + '=' + encode(value)).join('&');
}

function decodeQuery(query: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const part of query.split('&')) {
    if (!part) continue;
    const at = part.indexOf('=');
    const decode = (text: string) => { try { return decodeURIComponent(text.replace(/\+/g, ' ')); } catch (_e) { return text; } };
    const name = decode(at < 0 ? part : part.slice(0, at));
    if (!found.has(name)) found.set(name, at < 0 ? '' : decode(part.slice(at + 1)));
  }
  return found;
}

/** True for a real calendar day written as YYYY-MM-DD. */
export function isLogDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return date.getUTCFullYear() === Number(match[1]) && date.getUTCMonth() === Number(match[2]) - 1 && date.getUTCDate() === Number(match[3]);
}

/** One filter value from the URL: the value when valid, otherwise the default. */
function valid(name: keyof LogFilters, value: string): string {
  switch (name) {
    case 'status': return STATUSES.includes(value) ? value : 'ALL';
    case 'triggerSource': return SOURCES.includes(value) ? value : '';
    case 'direction': return DIRECTIONS.includes(value) ? value : '';
    case 'integrationId': return /^[A-Za-z0-9_-]{1,100}$/.test(value) ? value : '';
    case 'from': case 'to': return isLogDate(value) ? value : '';
    case 'search': return value.trim().slice(0, MAX_SEARCH);
  }
}

/** Reads a hash. `tab` is null for an empty hash or an unknown tab; the filters are read for `logs` only, invalid values dropped. */
export function parseHash(hash: string): { tab: string | null; filters: LogFilters } {
  const raw = String(hash || '').replace(/^#/, '');
  const split = raw.indexOf('?');
  const name = split < 0 ? raw : raw.slice(0, split);
  const filters = { ...NO_LOG_FILTERS };
  if (!(TABS as readonly string[]).includes(name)) return { tab: null, filters };
  if (name === 'logs' && split >= 0) {
    const params = decodeQuery(raw.slice(split + 1));
    for (const [param, key] of PARAMS) {
      const value = params.get(param);
      if (value !== undefined) filters[key] = valid(key, value);
    }
  }
  return { tab: name, filters };
}

/** The hash of a tab; the Audit logs tab carries its filters that are set. */
export function serializeHash(tab: string, filters: LogFilters): string {
  if (tab !== 'logs') return '#' + tab;
  const pairs: Array<[string, string]> = [];
  for (const [param, key] of PARAMS) {
    const value = key === 'search' ? filters.search.trim() : filters[key];
    if (value && value !== NO_LOG_FILTERS[key]) pairs.push([param, value]);
  }
  const text = encodeQuery(pairs);
  return '#logs' + (text ? '?' + text : '');
}

/** Query string of GET /api/logs/runs and /api/logs/export for the filters (no limit, cursor or format). */
export function logFilterQuery(filters: LogFilters): string {
  const pairs: Array<[string, string]> = [];
  if (filters.status !== 'ALL') pairs.push(['status', filters.status]);
  if (filters.search.trim()) pairs.push(['q', filters.search.trim()]);
  if (filters.integrationId) pairs.push(['integrationId', filters.integrationId]);
  if (filters.triggerSource) pairs.push(['triggerSource', filters.triggerSource]);
  if (filters.direction) pairs.push(['direction', filters.direction]);
  if (filters.from) pairs.push(['from', filters.from]);
  if (filters.to) pairs.push(['to', filters.to]);
  return encodeQuery(pairs);
}
