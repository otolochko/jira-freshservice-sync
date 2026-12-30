import axios, { AxiosError, AxiosInstance, type AxiosResponseTransformer } from 'axios';
import FormData from 'form-data';
import { JiraConfig, JiraIssue } from '../../types/index.js';
import { adfToText, descriptionToAdf, textToAdf } from './adfHelper.js';
import { downloadAttachment } from '../http/attachmentDownloader.js';
import type { ClientRateLimit } from '../queue/rateLimitPause.js';
import { installClientInterceptors, JIRA_READ_POST } from '../trace/httpTrace.js';
import { currentTrace } from '../trace/traceContext.js';
import { assertSiteNotRateLimited, MetadataListCache, type MetadataList } from '../http/metadataList.js';

/** One field of a Jira create screen (createmeta). */
export interface CreateMetaField {
  fieldId: string;
  name: string;
  required: boolean;
  /** Jira fills the field itself when a create leaves it out. */
  hasDefaultValue: boolean;
  schema?: { type?: string; custom?: string; items?: string; system?: string };
  allowedValues?: any[];
}

/** Scoped API tokens (and so service accounts) only authenticate through this gateway, never on the site URL. */
export const JIRA_API_GATEWAY = 'https://api.atlassian.com/ex/jira';
/** Projects per `/project/search` page; Jira may return fewer, so paging follows the count it returned. */
const PROJECT_PAGE_SIZE = 100;
/** The project list stops after this many pages and says so (`truncated`, Project Pitfalls §33). */
const PROJECT_MAX_PAGES = 100;
/** Assignable users read in one request; a full page may have more behind it (`assignableUsersTruncated`). */
export const ASSIGNABLE_USERS_PAGE = 100;
/** Not always a plain UUID (e.g. `…-ecosystem`), but never anything outside this set. */
const CLOUD_ID = /^[A-Za-z0-9-]{1,100}$/;

/** The media UUID in the signed `Location` of Jira's 303 attachment redirect; undefined for any other answer. */
function mediaIdFromRedirect(status: number, rawLocation: unknown): string | undefined {
  if (status !== 303 || typeof rawLocation !== 'string') return undefined;
  try {
    const location = new URL(rawLocation);
    if (location.protocol !== 'https:' || location.port || location.username || location.password ||
        !['api.media.atlassian.com', 'media.atlassian.com'].includes(location.hostname)) return undefined;
    return /^\/file\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/binary$/i.exec(location.pathname)?.[1].toLowerCase();
  } catch { return undefined; }
}

/** The number of fields of screen metadata, for a trace line. */
function fieldCount(fields: unknown): number {
  return fields !== null && typeof fields === 'object' ? Object.keys(fields).length : 0;
}

/** Why a metadata read failed, for a trace line: the HTTP status or the error code, never the URL or the message. */
function readFailure(error: any): string {
  const status = error?.response?.status;
  if (typeof status === 'number') return `HTTP ${status}`;
  const code = error?.code ?? error?.name;
  return typeof code === 'string' && code ? code : 'error';
}

/**
 * Jira answers a request with rejected credentials on the site address like an anonymous one: 404 for an issue, HTTP 200
 * with no results for a search. Only this header tells, so such an answer becomes the 401 it is (Project Pitfalls §16).
 * A write that Jira accepted, on a site open to anonymous users, stays accepted: as refused it would be made again.
 */
const rejectAnonymousAnswer: AxiosResponseTransformer = function (data, headers, status) {
  if (headers.get('x-seraph-loginreason') !== 'AUTHENTICATED_FAILED') return data;
  if (status && status < 300 && this.method !== 'get' && !JIRA_READ_POST.test(this.url ?? '')) return data;
  data?.destroy?.(); // a streamed answer is not read
  const response = { status: 401, statusText: 'Unauthorized', headers, config: this, data: { errorMessages: ['Jira rejected the credentials of the connection'] } };
  throw new AxiosError('Request failed with status code 401', AxiosError.ERR_BAD_REQUEST, this, undefined, response);
};

/** How long the provider may be silent in one request of the connection diagnostics, and the largest answer it takes. */
const DIAGNOSTIC_TIMEOUT_MS = 10_000;
const DIAGNOSTIC_MAX_BYTES = 5 * 1024 * 1024;

/** Queries one `POST /rest/api/3/jql/match` takes: Jira Cloud answers more with HTTP 400 `Too many JQL queries` (seen 2026-12-23). */
export const JQL_MATCH_MAX = 10;

/** Fields an update sends also when the edit screen metadata does not list them. */
export const ALWAYS_EDITABLE_FIELDS = ['summary', 'description', 'priority', 'assignee', 'labels', 'issuetype', 'project'];

export class JiraClient {
  private client: AxiosInstance;
  private config: JiraConfig;
  private editMetaCache = new Map<string, { data: Record<string, any>; timestamp: number }>();
  private readonly EDIT_META_TTL_MS = 5 * 60 * 1000; // 5 minutes
  private readonly EDIT_META_MAX_ENTRIES = 200;
  private createMetaCache = new Map<string, { data: Record<string, CreateMetaField>; timestamp: number }>();
  private metadataLists = new MetadataListCache();

  /** Where REST calls go: the site URL, or the Atlassian API gateway for scoped tokens (see `cloudId`). */
  private readonly apiBase: string;
  /** The connection this client belongs to, when it is paced (set by `SyncEngine.getClients`). */
  private readonly connectionId?: string;
  /** Set when the client is paced; the project list stops at a paused site. */
  private readonly rateLimit?: ClientRateLimit;

  /** @param rateLimit Paces requests and attributes errors to the connection (Project Pitfalls §20). */
  constructor(config: JiraConfig, rateLimit?: ClientRateLimit) {
    this.config = config;
    const authHeader = `Basic ${Buffer.from(`${config.email}:${config.apiToken}`).toString('base64')}`;
    if (config.cloudId !== undefined && !CLOUD_ID.test(config.cloudId)) throw new Error('Invalid Jira cloud ID');
    this.apiBase = config.cloudId ? `${JIRA_API_GATEWAY}/${config.cloudId}` : config.baseUrl.replace(/\/+$/, '');

    this.client = axios.create({
      baseURL: this.apiBase,
      headers: {
        Authorization: authHeader,
        Accept: 'application/json',
        'Content-Type': 'application/json'
      },
      transformResponse: [...[axios.defaults.transformResponse ?? []].flat(), rejectAnonymousAnswer],
      timeout: 30000
    });
    this.connectionId = rateLimit?.connectionId;
    this.rateLimit = rateLimit;
    installClientInterceptors(this.client, { provider: 'jira', rateLimit });
  }

  /**
   * Reads the cloud ID of a Jira Cloud site from its anonymous `/_edge/tenant_info` endpoint.
   * Only Atlassian Cloud hosts are queried (even with ALLOW_CUSTOM_PROVIDER_HOSTS), without credentials or redirects.
   */
  static async resolveCloudId(baseUrl: string): Promise<string> {
    let site: URL;
    try { site = new URL(baseUrl); } catch { throw new Error('Invalid Jira site URL'); }
    const host = site.hostname.toLowerCase();
    if (site.protocol !== 'https:' || site.port || site.username || site.password || !host.endsWith('.atlassian.net')) {
      throw new Error('Scoped API tokens need an https://*.atlassian.net site URL');
    }
    const res = await axios.get(`${site.origin}/_edge/tenant_info`, {
      timeout: 10000, maxRedirects: 0, maxContentLength: 4096, responseType: 'json'
    });
    const cloudId = res.data?.cloudId;
    if (typeof cloudId !== 'string' || !CLOUD_ID.test(cloudId)) throw new Error('The site did not return a valid cloud ID');
    return cloudId;
  }

  /**
   * One GET for the connection diagnostics (JFSHD-187), through the paced client. No catch, fallback or cache: the
   * catalogue methods turn 403/404 into an empty list or swallow a failure, which would hide what the diagnostics must show.
   */
  async diagnosticRead(path: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const res = await this.client.get(path, { params, signal, timeout: DIAGNOSTIC_TIMEOUT_MS, maxContentLength: DIAGNOSTIC_MAX_BYTES });
    return res.data;
  }

  /**
   * One issue of a search, for the connection diagnostics (`legacy`: the Data Center endpoint). This POST only reads:
   * it selects issues and changes nothing.
   */
  async diagnosticSearch(jql: string, signal?: AbortSignal, legacy = false): Promise<unknown> {
    const res = await this.client.post(legacy ? '/rest/api/3/search' : '/rest/api/3/search/jql', { jql, maxResults: 1, fields: ['id'] },
      { signal, timeout: DIAGNOSTIC_TIMEOUT_MS, maxContentLength: DIAGNOSTIC_MAX_BYTES });
    return res.data;
  }

  async testConnection(): Promise<{ success: boolean; user?: any; error?: string; status?: number }> {
    try {
      const res = await this.client.get('/rest/api/3/myself');
      return { success: true, user: res.data };
    } catch (err: any) {
      return {
        success: false,
        error: err.response?.data?.errorMessages?.join(', ') || err.message,
        ...(err.response?.status ? { status: err.response.status } : {})
      };
    }
  }

  /**
   * Every project the account can browse, from the paged `/rest/api/3/project/search` until `isLast`, an empty page,
   * `total`, or PROJECT_MAX_PAGES (then `truncated`). A Jira without that endpoint (404/405 on the first page, Data
   * Center) is read once from the unpaged `/rest/api/3/project`. No page is sent to a site paused for its rate limit
   * (Project Pitfalls §33).
   */
  getAllProjects(): Promise<MetadataList> {
    return this.metadataLists.get('projects', async () => {
      const items: any[] = [];
      let startAt = 0;
      for (let page = 0; page < PROJECT_MAX_PAGES; page++) {
        assertSiteNotRateLimited(this.rateLimit, 'Jira');
        let data: any;
        try {
          data = (await this.client.get('/rest/api/3/project/search', { params: { startAt, maxResults: PROJECT_PAGE_SIZE } })).data;
        } catch (err: any) {
          if (page === 0 && (err.response?.status === 404 || err.response?.status === 405)) {
            const res = await this.client.get('/rest/api/3/project');
            return { items: Array.isArray(res.data) ? res.data : [], truncated: false };
          }
          throw err;
        }
        const values: any[] = Array.isArray(data?.values) ? data.values : [];
        items.push(...values);
        if (data?.isLast === true || values.length === 0) return { items, truncated: false };
        startAt += values.length;
        if (typeof data.total === 'number' && startAt >= data.total) return { items, truncated: false };
      }
      return { items, truncated: true };
    });
  }

  async getAllIssueTypes(): Promise<any[]> {
    const res = await this.client.get('/rest/api/3/issuetype');
    return res.data || [];
  }

  async getAllStatuses(): Promise<any[]> {
    const res = await this.client.get('/rest/api/3/status');
    return res.data || [];
  }

  async getAllPriorities(): Promise<any[]> {
    const res = await this.client.get('/rest/api/3/priority');
    return res.data || [];
  }

  async getIssue(issueIdOrKey: string): Promise<JiraIssue> {
    const res = await this.client.get(`/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}`, {
      params: {
        expand: 'renderedFields,transitions,names,schema'
      }
    });
    return res.data;
  }

  /** Inspect every oldest-first changelog page; absence is evidence only after a complete scan.
   * https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-issueidorkey-changelog-get
   */
  async getCreationStatusHistory(issueIdOrKey: string): Promise<'changed' | 'unchanged' | 'unknown'> {
    let startAt = 0;
    let expectedTotal: number | undefined;
    const seen = new Set<string>();
    for (let page = 0; page < 1000; page++) {
      let data: any;
      try {
        data = (await this.client.get(`/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}/changelog`, {
          params: { startAt, maxResults: 100 }
        })).data;
      } catch (error: any) {
        if ([400, 401, 403, 404, 405, 410, 501].includes(error?.response?.status)) return 'unknown';
        throw error;
      }
      if (!data || !Array.isArray(data.values) || data.startAt !== startAt ||
          !Number.isSafeInteger(data.total) || data.total < 0 ||
          !Number.isSafeInteger(data.maxResults) || data.maxResults <= 0 ||
          typeof data.isLast !== 'boolean' || data.values.length > data.maxResults ||
          startAt + data.values.length > data.total ||
          (expectedTotal !== undefined && expectedTotal !== data.total)) return 'unknown';
      expectedTotal = data.total;
      let changed = false;
      for (const history of data.values) {
        if (!history || typeof history.id !== 'string' || !history.id || seen.has(history.id) ||
            !Array.isArray(history.items)) return 'unknown';
        seen.add(history.id);
        for (const item of history.items) {
          if (!item || typeof item !== 'object') return 'unknown';
          const field = item.fieldId ?? item.field;
          if (typeof field !== 'string' || !field) return 'unknown';
          if (field.toLowerCase() === 'status') changed = true;
        }
      }
      if (changed) return 'changed';
      startAt += data.values.length;
      if (data.isLast) return startAt === data.total ? 'unchanged' : 'unknown';
      if (!data.values.length || startAt >= data.total) return 'unknown';
    }
    return 'unknown';
  }

  /** Search for an intent marker; absence is never proof that a create failed. */
  async findCreationMarker(marker: string): Promise<Array<{ id: string; key: string }>> {
    if (!/^syncintent[a-f0-9]{32}$/.test(marker)) throw new Error('Invalid creation marker');
    const matches: Array<{ id: string; key: string }> = [];
    let start = 0;
    let token: string | undefined;
    const seen = new Set<string>();
    const issueIds = new Set<string>();
    for (let pageNumber = 0; pageNumber < 100; pageNumber++) {
      const page = await this.searchIssues(`description ~ "${marker}"`, start, 50, ['description'], token, false);
      for (const issue of page.issues) {
        if (!issue.id || issueIds.has(String(issue.id))) throw new Error('Invalid or repeated Jira issue in creation scan');
        issueIds.add(String(issue.id));
        if (adfToText(issue.fields?.description).includes(marker)) matches.push({ id: issue.id, key: issue.key });
      }
      if (page.isLast) {
        const trace = currentTrace();
        if (trace) {
          const keys = matches.slice(0, 20).map(match => match.key);
          trace.info(`Jira creation marker search for ${marker}: ${matches.length} matches ${JSON.stringify(keys)}${matches.length > keys.length ? ' …' : ''} in ${pageNumber + 1} pages`, { marker, matches: matches.length, keys, pages: pageNumber + 1 });
        }
        return matches;
      }
      if (page.nextPageToken) {
        if (seen.has(page.nextPageToken)) throw new Error('Repeated Jira search cursor');
        seen.add(page.nextPageToken);
        token = page.nextPageToken;
      } else if (page.issues.length) {
        start += page.issues.length;
      } else throw new Error('Incomplete Jira creation marker search');
    }
    throw new Error('Jira creation scan exceeded 100 pages');
  }

  async createIssue(params: {
    projectKey: string;
    issueType: string;
    summary: string;
    description?: string;
    priorityName?: string;
    assigneeAccountId?: string;
    parentKey?: string;
    customFields?: Record<string, any>;
  }): Promise<{ id: string; key: string }> {
    const fields: Record<string, any> = {
      project: { key: params.projectKey },
      issuetype: { name: params.issueType },
      summary: params.summary,
      ...(params.customFields || {})
    };

    if (params.parentKey) {
      fields.parent = { key: params.parentKey };
    }

    if (params.description) {
      fields.description = descriptionToAdf(params.description);
    }

    if (params.priorityName) {
      fields.priority = { name: params.priorityName };
    }

    if (params.assigneeAccountId) {
      fields.assignee = { accountId: params.assigneeAccountId };
    }

    const res = await this.client.post('/rest/api/3/issue', { fields });
    return res.data;
  }

  async updateIssue(
    issueIdOrKey: string,
    fields: Record<string, any>,
    description?: string | Record<string, any>
  ): Promise<void> {
    const payload: Record<string, any> = { ...fields };

    // A string is converted to ADF; an ADF document (for example one with media nodes) is sent as it is.
    if (description !== undefined) {
      payload.description = typeof description === 'string' ? descriptionToAdf(description) : description;
    }

    await this.client.put(`/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}`, {
      fields: payload
    });
  }

  /**
   * Fetches edit screen metadata for a Jira issue (GET /rest/api/3/issue/{key}/editmeta).
   * Cached for 5 minutes in memory to eliminate repeated network calls.
   */
  async getEditMeta(issueIdOrKey: string): Promise<Record<string, any>> {
    const cached = this.editMetaCache.get(issueIdOrKey);
    if (cached && Date.now() - cached.timestamp < this.EDIT_META_TTL_MS) {
      const trace = currentTrace();
      if (trace) trace.debug(`Jira edit screen metadata of ${issueIdOrKey} from the cache (age ${Math.round((Date.now() - cached.timestamp) / 1000)} s, ${fieldCount(cached.data)} fields)`);
      return cached.data;
    }

    try {
      const res = await this.client.get(`/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}/editmeta`);
      const fields = res.data?.fields || {};
      // The client now lives across events, so keep the cache bounded: drop expired entries, then the oldest.
      if (this.editMetaCache.size >= this.EDIT_META_MAX_ENTRIES) {
        for (const [key, entry] of this.editMetaCache) {
          if (Date.now() - entry.timestamp >= this.EDIT_META_TTL_MS) this.editMetaCache.delete(key);
        }
        while (this.editMetaCache.size >= this.EDIT_META_MAX_ENTRIES) {
          this.editMetaCache.delete(this.editMetaCache.keys().next().value!);
        }
      }
      this.editMetaCache.set(issueIdOrKey, { data: fields, timestamp: Date.now() });
      currentTrace()?.debug(`Jira edit screen metadata of ${issueIdOrKey} read: ${fieldCount(fields)} fields`);
      return fields;
    } catch (error: any) {
      // A rate limit must park the job (Project Pitfalls §20); writing without the schema would send unshaped values.
      if (error?.response?.status === 429) throw error;
      const trace = currentTrace();
      if (trace) {
        trace.warn(`Jira edit screen metadata of ${issueIdOrKey} could not be read (${readFailure(error)}): mapped values are sent without shaping and the edit-screen validation accepts every field`);
      }
      // If editmeta fails (e.g. permission or older Jira), return empty object so we don't block sync
      return {};
    }
  }

  /**
   * Pre-flight validation against edit screen metadata.
   * Strips out custom fields that are NOT present on the issue edit screen,
   * completely preventing Jira API 400 Bad Request errors:
   * "Field 'customfield_XXXXX' cannot be set. It is not on the appropriate screen, or unknown."
   */
  async validateFieldsAgainstEditMeta(
    issueIdOrKey: string,
    fields: Record<string, any>
  ): Promise<{ validFields: Record<string, any>; droppedFields: string[] }> {
    const editMeta = await this.getEditMeta(issueIdOrKey);
    if (!editMeta || Object.keys(editMeta).length === 0) {
      currentTrace()?.debug(`Edit screen validation of ${issueIdOrKey} skipped: no edit screen metadata`);
      return { validFields: fields, droppedFields: [] };
    }

    const validFields: Record<string, any> = {};
    const droppedFields: string[] = [];

    for (const [key, val] of Object.entries(fields)) {
      // Standard built-in fields are always permitted or handled natively
      if (ALWAYS_EDITABLE_FIELDS.includes(key)) {
        validFields[key] = val;
        continue;
      }

      // Check if custom field exists on this issue's edit screen
      if (editMeta[key]) {
        validFields[key] = val;
      } else {
        droppedFields.push(key);
      }
    }

    const trace = currentTrace();
    if (trace) {
      const kept = Object.keys(validFields);
      trace.debug(`Edit screen validation of ${issueIdOrKey}: kept ${JSON.stringify(kept)}, dropped ${JSON.stringify(droppedFields)}`, { kept, dropped: droppedFields });
    }
    return { validFields, droppedFields };
  }

  /**
   * Transitions available for the issue. `expandFields` adds each transition's screen fields (schema, `required`,
   * `allowedValues`) through `expand=transitions.fields`.
   */
  async getTransitions(issueIdOrKey: string, options?: { expandFields?: boolean }): Promise<any[]> {
    const res = options?.expandFields
      ? await this.client.get(`/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}/transitions`, { params: { expand: 'transitions.fields' } })
      : await this.client.get(`/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}/transitions`);
    return res.data.transitions || [];
  }

  /** Runs one transition by id; `fields` (when not empty) are set on its screen. */
  async transitionIssue(issueIdOrKey: string, transitionId: string, fields?: Record<string, unknown>): Promise<void> {
    await this.client.post(`/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}/transitions`, {
      transition: { id: transitionId },
      ...(fields && Object.keys(fields).length ? { fields } : {})
    });
  }

  async transitionIssueToStatus(issueIdOrKey: string, targetStatusName: string): Promise<boolean> {
    const transitions = await this.getTransitions(issueIdOrKey);
    const wanted = targetStatusName.toLowerCase();
    const byStatus = transitions.find((t: any) => t.to?.name?.toLowerCase() === wanted);
    const target = byStatus ?? transitions.find((t: any) => t.name?.toLowerCase() === wanted);

    const trace = currentTrace();
    if (trace) {
      trace.debug(`Available transitions of ${issueIdOrKey}`, transitions.slice(0, 50).map((t: any) => ({ id: t?.id, name: t?.name, to: t?.to?.name })));
      if (target) trace.info(`Transition of ${issueIdOrKey} to ${JSON.stringify(targetStatusName)}: chose #${target.id} ${JSON.stringify(String(target.name ?? ''))} (${byStatus !== undefined ? 'by destination status' : 'by transition name'})`);
      else trace.info(`Transition of ${issueIdOrKey} to ${JSON.stringify(targetStatusName)}: no transition leads there`, { available: transitions.length });
    }

    if (!target) {
      return false;
    }

    await this.client.post(`/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}/transitions`, {
      transition: { id: target.id }
    });
    return true;
  }

  /**
   * Creates a clickable Remote Issue Link in Jira pointing to the Freshworks ticket
   */
  async createRemoteLink(
    issueIdOrKey: string,
    url: string,
    title: string,
    summary?: string,
    branding: { applicationType: string; iconUrl: string } = {
      applicationType: 'com.freshworks.freshservice',
      iconUrl: 'https://freshservice.com/favicon.ico'
    }
  ): Promise<any> {
    const body = {
      globalId: `freshworks:${url}`,
      application: {
        type: branding.applicationType,
        name: 'Freshworks Ticket'
      },
      object: {
        url,
        title,
        summary: summary || 'Linked Ticket',
        icon: {
          url16x16: branding.iconUrl,
          title: 'Freshworks'
        }
      }
    };

    try {
      const res = await this.client.post(`/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}/remotelink`, body);
      return res.data;
    } catch {
      // Ignore if remote link creation fails or already exists
      return null;
    }
  }

  /** Evaluate the configured JQL on Jira, without approximating its syntax locally. */
  async matchesIssueJql(issueIdOrKey: string, jql: string): Promise<boolean> {
    const issue = await this.getIssue(issueIdOrKey);
    const [matched] = await this.matchIssueJqls(issue.id, [jql]);
    if (matched instanceof Error) throw matched;
    return matched;
  }

  /**
   * Evaluates up to {@link JQL_MATCH_MAX} queries on one issue, given by its id, in one request. Answers in the order of
   * `jqls`: whether the issue matches, or the error of that query alone.
   */
  async matchIssueJqls(id: string | number | undefined, jqls: string[]): Promise<Array<boolean | Error>> {
    const issueId = Number(id);
    if (!Number.isSafeInteger(issueId) || issueId <= 0) throw new Error('Invalid Jira issue ID');
    const res = await this.client.post('/rest/api/3/jql/match', { issueIds: [issueId], jqls });
    return jqls.map((_jql, index) => {
      const match = res.data.matches?.[index];
      if (!match || match.errors?.length) return new Error(`JQL evaluation failed: ${match?.errors?.join(', ') || 'missing result'}`);
      return (match.matchedIssues || []).some((matchedId: number | string) => String(matchedId) === String(issueId));
    });
  }

  /**
   * Fetches approximate count of issues matching JQL query.
   * Uses Jira Cloud's POST /rest/api/3/search/approximate-count.
   * Falls back to POST /rest/api/3/search with maxResults=0 for Jira Data Center.
   */
  async countIssues(jql: string): Promise<number> {
    try {
      const res = await this.client.post('/rest/api/3/search/approximate-count', { jql });
      if (typeof res.data?.count === 'number') {
        return res.data.count;
      }
    } catch (err: any) {
      if (err.response?.status !== 404 && err.response?.status !== 405 && err.response?.status !== 410) {
        throw err;
      }
    }

    const res = await this.client.post('/rest/api/3/search', { jql, maxResults: 0 });
    return res.data?.total ?? 0;
  }

  /**
   * Searches Jira issues matching JQL query.
   * Primary: Jira Cloud POST /rest/api/3/search/jql (with nextPageToken cursor).
   * Fallback: Jira Data Center / Server POST /rest/api/3/search (offset-based).
   * Without `isLast`, a Cloud page that carries a token is not the last, even when it is empty.
   */
  async searchIssues(
    jql: string,
    startAt = 0,
    maxResults = 50,
    fields = ['summary', 'status', 'priority', 'created', 'updated'],
    nextPageToken?: string,
    countTotal = true
  ): Promise<{ total: number; issues: JiraIssue[]; nextPageToken?: string; isLast?: boolean }> {
    try {
      const payload: Record<string, any> = {
        jql,
        maxResults,
        fields
      };
      if (nextPageToken) {
        payload.nextPageToken = nextPageToken;
      }

      const res = await this.client.post('/rest/api/3/search/jql', payload);
      if (!Array.isArray(res.data?.issues)) throw new Error('Invalid Jira search response: missing issues array');
      const issues = res.data.issues;
      const token = res.data.nextPageToken;
      const isLast = res.data.isLast ?? !token;
      if (res.data.isLast === false && !token) {
        throw new Error('Invalid Jira search response: non-final page is missing nextPageToken');
      }

      let total = res.data.total;
      if (countTotal && total === undefined && !nextPageToken) {
        total = await this.countIssues(jql).catch(() => issues.length);
      }

      return {
        total: total ?? issues.length,
        issues,
        nextPageToken: token,
        isLast
      };
    } catch (err: any) {
      if (err.response?.status === 404 || err.response?.status === 405) {
        const res = await this.client.post('/rest/api/3/search', {
          jql,
          startAt,
          maxResults,
          fields
        });
        const total = res.data.total;
        if (!Number.isFinite(total)) throw new Error('Invalid Jira offset search response: missing total');
        if (!Array.isArray(res.data?.issues)) throw new Error('Invalid Jira search response: missing issues array');
        const issues = res.data.issues;
        return {
          total,
          issues,
          isLast: (startAt + issues.length) >= total
        };
      }
      throw err;
    }
  }

  /** One page of the project's assignable users (at most ASSIGNABLE_USERS_PAGE); 403/404 give an empty list. */
  async getAssignableUsers(projectKey: string): Promise<any[]> {
    try {
      const res = await this.client.get('/rest/api/3/user/assignable/search', {
        params: { project: projectKey, maxResults: ASSIGNABLE_USERS_PAGE }
      });
      return res.data || [];
    } catch (err: any) {
      if (err.response?.status === 403 || err.response?.status === 404) return [];
      throw err;
    }
  }

  async addComment(
    issueIdOrKey: string,
    comment: string | object,
    isInternal: boolean = false
  ): Promise<any> {
    const body = {
      body: typeof comment === 'string' ? textToAdf(comment) : comment,
      ...(isInternal
        ? {
            properties: [
              {
                key: 'sd.public.comment',
                value: { internal: true }
              }
            ]
          }
        : {})
    };

    const res = await this.client.post(`/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}/comment`, body);
    return res.data;
  }

  /** One comment; null on a 404, which Jira gives for a deleted comment and for one the account may not see. */
  async getComment(issueIdOrKey: string, commentId: string): Promise<any | null> {
    try {
      return (await this.client.get(`/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}/comment/${encodeURIComponent(commentId)}`)).data;
    } catch (err: any) {
      if (err.response?.status === 404) return null;
      throw err;
    }
  }

  /**
   * How many comments were deleted from the issue since `since`, by its history: Jira records each deletion as a change of the field
   * `comment` to nothing, and nothing when one is created, edited or hidden (creation and edit checked live 2026-12-29).
   */
  async countDeletedComments(issueIdOrKey: string, since: Date): Promise<number> {
    let deleted = 0;
    for (let startAt = 0; ;) {
      const { data } = await this.client.get(`/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}/changelog`, { params: { startAt, maxResults: 100 } });
      if (!Array.isArray(data?.values)) throw new Error('Invalid Jira changelog response');
      for (const history of data.values) {
        if (!(Date.parse(history.created) >= since.getTime())) continue;
        // hasOwn: every object has an inherited `toString`.
        for (const item of history.items ?? []) if (item.fieldId === 'comment' && !(Object.hasOwn(item, 'toString') && item.toString)) deleted++;
      }
      startAt += data.values.length;
      if (data.isLast !== false || !data.values.length) return deleted;
    }
  }

  /** Whether the account may browse the project; false also when Jira shows it no such project (404). */
  async canBrowseProject(projectKey: string): Promise<boolean> {
    try {
      const res = await this.client.get('/rest/api/3/mypermissions', { params: { projectKey, permissions: 'BROWSE_PROJECTS' } });
      return res.data?.permissions?.BROWSE_PROJECTS?.havePermission === true;
    } catch (err: any) {
      if (err.response?.status === 404) return false;
      throw err;
    }
  }

  /** Replaces the body of an existing comment; visibility properties are left untouched. */
  async updateComment(issueIdOrKey: string, commentId: string, body: object): Promise<any> {
    const res = await this.client.put(
      `/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}/comment/${encodeURIComponent(commentId)}`, { body });
    return res.data;
  }

  async getComments(issueIdOrKey: string): Promise<any[]> {
    const comments: any[] = [];
    const maxResults = 100;
    let startAt = 0;
    while (true) {
      const res = await this.client.get(`/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}/comment`, {
        params: { startAt, maxResults, expand: 'properties' }
      });
      const page = res.data?.comments;
      if (!Array.isArray(page)) throw new Error('Invalid Jira comment listing response');
      comments.push(...page);
      startAt += page.length;
      const done = res.data.total != null ? startAt >= res.data.total : page.length < maxResults;
      if (!page.length || done) break;
    }
    return comments;
  }

  async addAttachment(issueIdOrKey: string, filename: string, buffer: Buffer): Promise<any> {
    const form = new FormData();
    form.append('file', buffer, { filename });
    currentTrace()?.debug(`Jira attachment upload to ${issueIdOrKey} (multipart)`, { files: [{ filename, size: buffer.length }] });

    const res = await this.client.post(
      `/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}/attachments`,
      form,
      {
        headers: {
          ...form.getHeaders(),
          'X-Atlassian-Token': 'no-check'
        }
      }
    );
    return res.data;
  }

  async downloadAttachment(contentUrl: string): Promise<Buffer> {
    return downloadAttachment({ url: contentUrl, baseUrl: this.apiBase, provider: 'jira',
      authorization: `Basic ${Buffer.from(`${this.config.email}:${this.config.apiToken}`).toString('base64')}` });
  }

  /** Resolve Cloud ADF's media UUID from Jira's attachment redirect without following it. */
  async getAttachmentMediaId(attachmentId: string): Promise<string | undefined> {
    if (!/^[1-9][0-9]*$/.test(attachmentId)) throw new Error('Invalid Jira attachment ID');
    const response = await this.client.get(`/rest/api/3/attachment/content/${attachmentId}`, {
      params: { redirect: true }, maxRedirects: 0, responseType: 'stream', validateStatus: () => true
    });
    // Never read the file, follow the signed URL, or retain it in local state.
    response.data?.destroy?.();
    if (response.status >= 400) {
      currentTrace()?.debug(`Jira attachment ${attachmentId} media id lookup: HTTP ${response.status}`);
      throw Object.assign(new Error(`Jira attachment metadata request failed (HTTP ${response.status})`), {
        response: { status: response.status, headers: { 'retry-after': response.headers['retry-after'], 'x-ratelimit-reset': response.headers['x-ratelimit-reset'] } },
        connectionId: this.connectionId
      });
    }
    const mediaId = mediaIdFromRedirect(response.status, response.headers.location);
    // The status and whether an id came back only: the Location is a signed media URL.
    currentTrace()?.debug(`Jira attachment ${attachmentId} media id lookup: HTTP ${response.status}, ${mediaId ? 'a media id came back' : 'no media id'}`);
    return mediaId;
  }

  async getProjectFieldsAndStatuses(projectKey: string): Promise<any> {
    const [projectRes, statusesRes, fieldsRes, prioritiesRes] = await Promise.all([
      this.client.get(`/rest/api/3/project/${encodeURIComponent(projectKey)}`),
      this.client.get(`/rest/api/3/project/${encodeURIComponent(projectKey)}/statuses`),
      this.client.get('/rest/api/3/field'),
      this.client.get('/rest/api/3/priority').catch(() => ({ data: [] }))
    ]);

    return {
      project: projectRes.data,
      statuses: statusesRes.data,
      fields: fieldsRes.data,
      priorities: prioritiesRes.data || [],
      issueTypes: projectRes.data?.issueTypes || []
    };
  }

  /**
   * Create screen fields of the project's issue type with this name (case-insensitive), by field id, for shaping
   * Freshworks -> Jira values on create (JFSHD-106). Cached for 5 minutes per project and issue type. Undefined
   * when the issue type is not found or the screen cannot be read; a rate limit (429) is thrown (Project Pitfalls §20).
   */
  async getCreateFieldMeta(projectKey: string, issueTypeName: string): Promise<Record<string, CreateMetaField> | undefined> {
    const cacheKey = `${projectKey}\u0000${issueTypeName.toLowerCase()}`;
    const cached = this.createMetaCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < this.EDIT_META_TTL_MS) {
      const trace = currentTrace();
      if (trace) trace.debug(`Jira create screen metadata of ${projectKey}/${issueTypeName} from the cache (age ${Math.round((Date.now() - cached.timestamp) / 1000)} s, ${fieldCount(cached.data)} fields)`);
      return cached.data;
    }
    try {
      const issueTypes: any[] = [];
      for (let startAt = 0, page = 0; page < 20; page++) {
        const res = await this.client.get(`/rest/api/3/issue/createmeta/${encodeURIComponent(projectKey)}/issuetypes`, { params: { startAt, maxResults: 200 } });
        const items: any[] = Array.isArray(res.data?.issueTypes) ? res.data.issueTypes : Array.isArray(res.data?.values) ? res.data.values : [];
        issueTypes.push(...items);
        if (!items.length || res.data?.isLast === true) break;
        startAt += items.length;
        if (typeof res.data?.total === 'number' && startAt >= res.data.total) break;
      }
      const issueType = issueTypes.find(type => String(type?.name ?? '').toLowerCase() === issueTypeName.toLowerCase());
      if (!issueType?.id) {
        const trace = currentTrace();
        if (trace) {
          trace.warn(`Jira create screen of ${projectKey}/${issueTypeName}: issue type not found among the ${issueTypes.length} issue types of the project's create screens: mapped values are sent without shaping`,
            { issueTypes: issueTypes.slice(0, 50).map(type => type?.name) });
        }
        return undefined;
      }
      const fields = Object.fromEntries((await this.getCreateMetaFields(projectKey, String(issueType.id))).items.map(field => [field.fieldId, field]));
      if (this.createMetaCache.size >= this.EDIT_META_MAX_ENTRIES) this.createMetaCache.delete(this.createMetaCache.keys().next().value!);
      this.createMetaCache.set(cacheKey, { data: fields, timestamp: Date.now() });
      currentTrace()?.debug(`Jira create screen metadata of ${projectKey}/${issueTypeName} read: ${fieldCount(fields)} fields`);
      return fields;
    } catch (error: any) {
      if (error?.response?.status === 429) throw error;
      const trace = currentTrace();
      if (trace) trace.warn(`Jira create screen metadata of ${projectKey}/${issueTypeName} could not be read (${readFailure(error)}): mapped values are sent without shaping`);
      return undefined;
    }
  }

  /**
   * Fields offered on the create screen of one issue type, with schema and allowed option values.
   * Pages through `startAt`/`maxResults` until `isLast`, an empty page, `total`, or a page cap (then `truncated`).
   */
  async getCreateMetaFields(projectKey: string, issueTypeId: string): Promise<MetadataList<CreateMetaField>> {
    const MAX_PAGES = 20;
    const PAGE_SIZE = 200;
    const items: CreateMetaField[] = [];
    let startAt = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await this.client.get(
        `/rest/api/3/issue/createmeta/${encodeURIComponent(projectKey)}/issuetypes/${encodeURIComponent(issueTypeId)}`,
        { params: { startAt, maxResults: PAGE_SIZE } }
      );
      const data = res.data || {};
      const values: any[] = Array.isArray(data.fields) ? data.fields : Array.isArray(data.values) ? data.values : [];
      if (values.length === 0) return { items, truncated: false };
      for (const item of values) {
        const fieldId = item?.fieldId ?? item?.key;
        if (!fieldId) continue;
        items.push({
          fieldId: String(fieldId),
          name: String(item.name ?? fieldId),
          required: Boolean(item.required),
          hasDefaultValue: Boolean(item.hasDefaultValue),
          schema: item.schema,
          allowedValues: Array.isArray(item.allowedValues) ? item.allowedValues : undefined
        });
      }
      if (data.isLast === true) return { items, truncated: false };
      startAt += values.length;
      if (typeof data.total === 'number' && startAt >= data.total) return { items, truncated: false };
    }
    return { items, truncated: true };
  }
}
