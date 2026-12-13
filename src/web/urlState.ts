// Pure helpers for the dashboard's URL state: the active tab and the Audit logs filters live in `location.hash`
// as `#<tab>` or `#logs?q=...&status=FAILED&integration=...&source=...&direction=...&from=YYYY-MM-DD&to=YYYY-MM-DD`
// (only the filters that are set). The Admin changes view of the same tab is `#logs?view=admin&action=...&actor=...
// &type=...&resource=...&from=...&to=...` with its own filters. Nothing here touches `location`, `history` or the DOM.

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

/** The Admin changes filters (exact values, '' means any); `from`/`to` are UTC days. */
export interface AdminAuditFilters {
  action: string;
  actor: string;
  resourceType: string;
  resourceId: string;
  from: string;
  to: string;
}

export const NO_ADMIN_FILTERS: Readonly<AdminAuditFilters> = { action: '', actor: '', resourceType: '', resourceId: '', from: '', to: '' };

/** The hash parameter and the GET /api/audit/admin parameter of each Admin changes filter. */
const ADMIN_PARAMS = [
  ['action', 'action', 'action'], ['actor', 'actor', 'actor'], ['type', 'resourceType', 'resourceType'],
  ['resource', 'resourceId', 'resourceId'], ['from', 'from', 'from'], ['to', 'to', 'to'],
] as const;

/** One Admin changes filter value from the URL: a valid day, or text trimmed and cut to what the server accepts. */
function validAdmin(name: keyof AdminAuditFilters, value: string): string {
  if (name === 'from' || name === 'to') return isLogDate(value) ? value : '';
  return value.trim().slice(0, MAX_SEARCH);
}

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

/**
 * Reads a hash. `tab` is null for an empty hash or an unknown tab; the filters are read for `logs` only, invalid values
 * dropped. `admin` holds the Admin changes filters when the hash names that view (`view=admin`), and is null otherwise;
 * the sync filters are then left at their defaults.
 */
export function parseHash(hash: string): { tab: string | null; filters: LogFilters; admin: AdminAuditFilters | null } {
  const raw = String(hash || '').replace(/^#/, '');
  const split = raw.indexOf('?');
  const name = split < 0 ? raw : raw.slice(0, split);
  const filters = { ...NO_LOG_FILTERS };
  if (!(TABS as readonly string[]).includes(name)) return { tab: null, filters, admin: null };
  if (name === 'logs' && split >= 0) {
    const params = decodeQuery(raw.slice(split + 1));
    if (params.get('view') === 'admin') {
      const admin = { ...NO_ADMIN_FILTERS };
      for (const [param, key] of ADMIN_PARAMS) {
        const value = params.get(param);
        if (value !== undefined) admin[key] = validAdmin(key, value);
      }
      return { tab: name, filters, admin };
    }
    for (const [param, key] of PARAMS) {
      const value = params.get(param);
      if (value !== undefined) filters[key] = valid(key, value);
    }
  }
  return { tab: name, filters, admin: null };
}

/**
 * The hash of a tab; the Audit logs tab carries its filters that are set, or, with `admin`, `view=admin` and the Admin
 * changes filters that are set instead.
 */
export function serializeHash(tab: string, filters: LogFilters, admin: AdminAuditFilters | null = null): string {
  if (tab !== 'logs') return '#' + tab;
  const pairs: Array<[string, string]> = [];
  if (admin) {
    pairs.push(['view', 'admin']);
    for (const [param, key] of ADMIN_PARAMS) {
      const value = admin[key].trim();
      if (value) pairs.push([param, value]);
    }
  } else {
    for (const [param, key] of PARAMS) {
      const value = key === 'search' ? filters.search.trim() : filters[key];
      if (value && value !== NO_LOG_FILTERS[key]) pairs.push([param, value]);
    }
  }
  const text = encodeQuery(pairs);
  return '#logs' + (text ? '?' + text : '');
}

/** Query string of GET /api/audit/admin for the Admin changes filters (no limit or cursor); empty values are left out. */
export function adminAuditFilterQuery(filters: AdminAuditFilters): string {
  const pairs: Array<[string, string]> = [];
  for (const [, key, param] of ADMIN_PARAMS) {
    const value = filters[key].trim();
    if (value) pairs.push([param, value]);
  }
  return encodeQuery(pairs);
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
