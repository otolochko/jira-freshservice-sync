import axios, { AxiosInstance } from 'axios';
import FormData from 'form-data';
import { normalizeFreshPayload } from './freshPayload.js';
import { FreshConfig, FreshTicket } from '../../types/index.js';
import { downloadAttachment } from '../http/attachmentDownloader.js';
import type { ClientRateLimit } from '../queue/rateLimitPause.js';
import { installClientInterceptors } from '../trace/httpTrace.js';
import { currentTrace } from '../trace/traceContext.js';
import { assertSiteNotRateLimited, MetadataListCache, type MetadataList } from '../http/metadataList.js';

const MAX_CONVERSATION_PAGES = 100;
/** How long the provider may be silent in one request of the connection diagnostics, and the largest answer it takes. */
const DIAGNOSTIC_TIMEOUT_MS = 10_000;
const DIAGNOSTIC_MAX_BYTES = 5 * 1024 * 1024;
/** Freshworks list endpoints accept at most 100 per page. */
const METADATA_PAGE_SIZE = 100;
/** Catalogues stop at 5,000 entries and say so (`truncated`, Project Pitfalls §33). */
const METADATA_MAX_PAGES = 50;

const FRESHDESK_NO_WORKSPACES = 'Freshdesk has no workspaces; clear the Freshservice workspace of this rule';
const FRESHDESK_NO_DEPARTMENT_QUERY = 'Freshdesk has no departments; remove department_id from the migration query, and clear the Freshworks department if this rule has one';
const FRESHDESK_NO_TASKS = 'Freshdesk has no ticket tasks; turn off sub-task sync for this rule';

/** 403/404 mean no permission or the feature is absent on this platform; anything else is a real failure. */
function isMissingOrForbidden(err: any): boolean {
  return err?.response?.status === 403 || err?.response?.status === 404;
}

/** Freshservice catalog requests require item-specific inputs and cannot use ticket creation. */
export function assertFreshTicketTypeCanCreate(platform: FreshConfig['platform'], type?: unknown): void {
  if (type === undefined || type === null || type === '') return;
  if (typeof type !== 'string') throw Object.assign(new Error('Freshworks ticket type must be a string'), { status: 400 });
  if (platform === 'freshservice' && type.trim().toLowerCase() !== 'incident') {
    throw Object.assign(new Error('Freshservice Service Request creation requires a service catalog item and is not supported; choose Incident or use Fresh-to-Jira only'), { status: 400 });
  }
}

/**
 * The ticket type a create sends: none on Freshservice, whose `/tickets` creates incidents (service requests use the
 * catalog API); otherwise the rule's ticket type, else the mapped one. Shared by `createTicket` and the rule preview
 * (Project Pitfalls §10).
 */
export function freshCreateTicketType(platform: FreshConfig['platform'] | undefined, ticketType: unknown, mappedType: unknown): unknown {
  return platform === 'freshservice' ? undefined : ticketType || mappedType;
}

/**
 * Freshdesk has neither ticket tasks nor departments nor workspaces, so an enabled rule on it cannot use sub-task sync, a
 * department or a workspace; Freshservice tickets have no company or product, so one on it cannot use those.
 */
export function assertFreshRuleOptionsSupported(
  platform: FreshConfig['platform'], rule: { subtaskSync?: { enabled?: boolean } | null; freshDepartmentId?: number | null; freshCompanyId?: number | null; freshProductId?: number | null; freshWorkspaceId?: number | null }
): void {
  if (platform !== 'freshdesk') {
    if (rule.freshCompanyId || rule.freshProductId) {
      throw Object.assign(new Error('Freshservice tickets have no company or product; clear the Freshdesk company and product of this rule'), { status: 400 });
    }
    return;
  }
  if (rule.subtaskSync?.enabled) throw Object.assign(new Error(FRESHDESK_NO_TASKS), { status: 400 });
  if (rule.freshDepartmentId) throw Object.assign(new Error('Freshdesk has no departments; clear the Freshworks department of this rule'), { status: 400 });
  if (rule.freshWorkspaceId) throw Object.assign(new Error(FRESHDESK_NO_WORKSPACES), { status: 400 });
}

/** Normalizes a configured Freshworks domain (hostname or URL) to an `https://host` base URL without trailing slash. */
export function normalizeFreshBaseUrl(configuredDomain: string): string {
  let domain = configuredDomain.trim();
  try {
    if (domain.startsWith('http://') || domain.startsWith('https://')) {
      const u = new URL(domain);
      domain = `${u.protocol}//${u.host}`;
    } else {
      domain = `https://${domain.replace(/\/.*$/, '')}`;
    }
  } catch {
    if (!domain.startsWith('http://') && !domain.startsWith('https://')) {
      domain = `https://${domain}`;
    }
    domain = domain.replace(/\/+$/, '');
  }
  return domain.replace(/\/+$/, '');
}

/** Agent-portal URL of a ticket; Freshdesk and Freshservice use different paths. Pure, uses no credentials. */
export function buildFreshTicketUrl(config: Pick<FreshConfig, 'domain' | 'platform'>, ticketId: number): string {
  const baseUrl = normalizeFreshBaseUrl(config.domain);
  return config.platform === 'freshdesk' ? `${baseUrl}/a/tickets/${ticketId}` : `${baseUrl}/helpdesk/tickets/${ticketId}`;
}

export class FreshClient {
  private client: AxiosInstance;
  private config: FreshConfig;
  private baseUrl: string;
  private userNames = new Map<number, { name: string | null; forbidden: boolean; timestamp: number }>();
  private metadataLists = new MetadataListCache();
  /** Set when the client is paced (`SyncEngine` clients); catalogue reads stop at a paused site. */
  private readonly rateLimit?: ClientRateLimit;
  private readonly USER_NAME_TTL_MS = 5 * 60 * 1000;
  private readonly USER_NAME_MAX_ENTRIES = 500;

  /** @param rateLimit Paces requests and attributes errors to the connection (Project Pitfalls §20). */
  constructor(config: FreshConfig, rateLimit?: ClientRateLimit) {
    this.config = config;
    this.rateLimit = rateLimit;
    this.baseUrl = normalizeFreshBaseUrl(config.domain);

    const authHeader = `Basic ${Buffer.from(`${config.apiKey}:X`).toString('base64')}`;

    this.client = axios.create({
      baseURL: this.baseUrl,
      headers: {
        Authorization: authHeader,
        Accept: 'application/json',
        'Content-Type': 'application/json'
      },
      timeout: 30000
    });
    installClientInterceptors(this.client, { provider: 'fresh', rateLimit });
  }

  /**
   * Portal URL of an attachment, usable as an <img> source in note HTML on Freshservice and Freshdesk alike.
   * Both serve it to signed-in users only (302 to login otherwise); Freshworks strips data: URIs.
   */
  getAttachmentPageUrl(attachmentId: number): string | null {
    if (!Number.isSafeInteger(attachmentId) || attachmentId <= 0) return null;
    return `${this.baseUrl}/helpdesk/attachments/${attachmentId}`;
  }

  /** The connection's time zone of dates (JFSHD-206); undefined reads and writes them in UTC. */
  get dateTimezone(): string | undefined {
    return this.config.dateTimezone;
  }

  getTicketUrl(ticketId: number): string {
    return buildFreshTicketUrl(this.config, ticketId);
  }

  /** Application type and icon of the Jira remote link of a pair, following the connection's product. */
  getRemoteLinkBranding(): { applicationType: string; iconUrl: string } {
    return this.config.platform === 'freshdesk'
      ? { applicationType: 'com.freshworks.freshdesk', iconUrl: 'https://freshdesk.com/favicon.ico' }
      : { applicationType: 'com.freshworks.freshservice', iconUrl: 'https://freshservice.com/favicon.ico' };
  }

  private formatErrorMessage(err: any): string {
    if (err.response?.status === 404) {
      const platformName = this.config.platform === 'freshdesk' ? 'Freshdesk' : 'Freshservice';
      return `Resource or domain not found (HTTP 404). Please verify that the domain ("${this.baseUrl}") and platform selection (${platformName}) are correct.`;
    }
    if (err.response?.status === 401) {
      return 'Authentication failed (HTTP 401 Unauthorized). Please check your Freshworks API key.';
    }
    if (err.response?.status === 403) {
      return 'Access forbidden (HTTP 403). The API key does not have sufficient permissions to access this Freshworks instance.';
    }
    if (err.code === 'ENOTFOUND') {
      return `Domain could not be resolved ("${this.baseUrl}"). Please check the domain hostname.`;
    }
    if (err.code === 'ECONNREFUSED') {
      return `Connection refused to "${this.baseUrl}". Please check network access.`;
    }
    const data = err.response?.data;
    if (typeof data === 'string') {
      return data.length < 200 ? data : err.message;
    }
    if (data?.description) return data.description;
    if (data?.message) return data.message;
    if (Array.isArray(data?.errors) && data.errors.length > 0) {
      return data.errors.map((e: any) => e.message || e).join(', ');
    }
    return err.message || 'Unknown network error';
  }

  /**
   * One GET for the connection diagnostics (JFSHD-187), through the paced client. No catch, fallback or cache: the
   * catalogue methods turn 403/404 into an empty list or swallow a failure, which would hide what the diagnostics must show.
   */
  async diagnosticRead(path: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const res = await this.client.get(path, { params, signal, timeout: DIAGNOSTIC_TIMEOUT_MS, maxContentLength: DIAGNOSTIC_MAX_BYTES });
    return res.data;
  }

  async testConnection(): Promise<{ success: boolean; data?: any; agent?: any; error?: string }> {
    // 1. Try /api/v2/agents/me (works on both Freshservice and Freshdesk with Basic API Key auth)
    try {
      const meRes = await this.client.get('/api/v2/agents/me');
      const agent = meRes.data?.agent || meRes.data;
      return { success: true, data: meRes.data, agent };
    } catch (err: any) {
      if (err.response?.status === 401 || err.response?.status === 403) {
        return { success: false, error: this.formatErrorMessage(err) };
      }
      // If 404, the endpoint might not be available in this environment/account scope; fallback below
    }

    // 2. Try platform-specific fields endpoint
    const isDesk = this.config.platform === 'freshdesk';
    const primary = isDesk ? '/api/v2/ticket_fields' : '/api/v2/ticket_form_fields';
    const fallback = isDesk ? '/api/v2/ticket_form_fields' : '/api/v2/ticket_fields';

    try {
      const res = await this.client.get(primary);
      return { success: true, data: res.data };
    } catch (err: any) {
      if (err.response?.status === 404) {
        try {
          const fbRes = await this.client.get(fallback);
          return { success: true, data: fbRes.data };
        } catch (fbErr: any) {
          if (fbErr.response?.status === 404) {
            // General connectivity check fallback
            try {
              const ticketsRes = await this.client.get('/api/v2/tickets', { params: { per_page: 1 } });
              return { success: true, data: ticketsRes.data };
            } catch (tErr: any) {
              return { success: false, error: this.formatErrorMessage(tErr) };
            }
          }
          return { success: false, error: this.formatErrorMessage(fbErr) };
        }
      }
      return { success: false, error: this.formatErrorMessage(err) };
    }
  }

  /** Every agent, read page by page (Project Pitfalls §33). */
  getAgents(): Promise<MetadataList> {
    return this.metadataLists.get('agents', () => this.listAllPages('/api/v2/agents', 'agents'));
  }

  /** Every department (Freshservice only), read page by page (Project Pitfalls §33). */
  getDepartments(): Promise<MetadataList> {
    // Freshdesk routing uses groups. Its departments endpoint can reject API-key authentication.
    if (this.config.platform === 'freshdesk') return Promise.resolve({ items: [], truncated: false });
    return this.metadataLists.get('departments', () => this.listAllPages('/api/v2/departments', 'departments'));
  }

  /** Every company (Freshdesk only), read page by page (Project Pitfalls §33). */
  getCompanies(): Promise<MetadataList> {
    if (this.config.platform !== 'freshdesk') return Promise.resolve({ items: [], truncated: false });
    return this.metadataLists.get('companies', () => this.listAllPages('/api/v2/companies', 'companies'));
  }

  /** Every workspace the API agent can see (Freshservice only), read page by page (Project Pitfalls §33). */
  getWorkspaces(): Promise<MetadataList> {
    if (this.config.platform === 'freshdesk') return Promise.resolve({ items: [], truncated: false });
    return this.metadataLists.get('workspaces', () => this.listAllPages('/api/v2/workspaces', 'workspaces'));
  }

  /** Every agent group, of one Freshservice workspace or, without one, of the primary workspace, read page by page (Project Pitfalls §33). */
  getGroups(workspaceId?: number): Promise<MetadataList> {
    const scope = this.workspaceParam(workspaceId);
    return this.metadataLists.get(`groups:${scope.workspace_id ?? ''}`, () => this.listAllPages('/api/v2/groups', 'groups', scope));
  }

  /**
   * The query parameter that selects a Freshservice workspace; empty without one, which Freshservice reads as the primary
   * workspace, and on Freshdesk. Never 0 ("all workspaces"): an account with one workspace answers it with an empty list
   * (Project Pitfalls §45).
   */
  private workspaceParam(workspaceId?: number): { workspace_id?: number } {
    return workspaceId && this.config.platform !== 'freshdesk' ? { workspace_id: workspaceId } : {};
  }

  /**
   * Reads a catalogue page by page while the `Link` header names a next page (Freshworks sets it only when there is one)
   * or the page was full, up to METADATA_MAX_PAGES (then `truncated`); an empty page always ends it. Following `Link` too
   * keeps an endpoint that caps `per_page` below 100 from ending the read after its first page. No page is sent to a
   * site paused for its rate limit (`assertSiteNotRateLimited`). 403/404 mean no permission or no such catalogue on this
   * platform and give an empty list; other errors propagate.
   */
  private async listAllPages(path: string, key: string, scope: { workspace_id?: number } = {}): Promise<MetadataList> {
    const items: any[] = [];
    try {
      for (let page = 1; page <= METADATA_MAX_PAGES; page++) {
        assertSiteNotRateLimited(this.rateLimit, 'Freshworks');
        const res = await this.client.get(path, { params: { page, per_page: METADATA_PAGE_SIZE, ...scope } });
        const batch = res.data?.[key] || (Array.isArray(res.data) ? res.data : []);
        if (!Array.isArray(batch) || batch.length === 0) return { items, truncated: false };
        items.push(...batch);
        const nextLinked = /rel="?next"?/i.test(String(res.headers?.link ?? ''));
        if (!nextLinked && batch.length < METADATA_PAGE_SIZE) return { items, truncated: false };
      }
    } catch (err: any) {
      if (isMissingOrForbidden(err)) return { items: [], truncated: false };
      throw err;
    }
    return { items, truncated: true };
  }

  /** Finds the agent with this e-mail; its id is valid as a ticket responder_id. */
  async findAgentByEmail(email: string): Promise<any | null> {
    const wanted = (email || '').trim().toLowerCase();
    if (!wanted) return null;
    try {
      const res = await this.client.get('/api/v2/agents', { params: { email } });
      const list: any[] = res.data?.agents || (Array.isArray(res.data) ? res.data : []);
      // Never trust the server-side filter: assigning the wrong agent is worse than none.
      const agent = list.find(a => String(a?.email ?? a?.contact?.email ?? '').trim().toLowerCase() === wanted) ?? null;
      currentTrace()?.debug(agent ? `Freshworks agent lookup by e-mail: agent ${String(agent.id)}` : `Freshworks agent lookup by e-mail: no agent matches (${list.length} returned)`,
        { email, agentId: agent?.id ?? null, returned: list.length });
      return agent;
    } catch (err: any) {
      if (err?.response?.status === 400 || isMissingOrForbidden(err)) {
        // The HTTP layer already wrote the failed call as WARN.
        currentTrace()?.info(`Freshworks agent lookup by e-mail answered HTTP ${String(err.response.status)}: treated as no agent`, { email });
        return null;
      }
      // Auth, rate-limit, 5xx and network errors must propagate so the queue retries instead of dropping the assignee.
      throw err;
    }
  }

  async getTicket(ticketId: number): Promise<FreshTicket> {
    const res = await this.client.get(`/api/v2/tickets/${ticketId}`, {
      // Freshservice omits `tags` from the response unless it is requested via include (Freshdesk returns it by default).
      // Every include costs extra API credits; conversations are read with `getConversations`.
      params: this.config.platform === 'freshdesk' ? {} : { include: 'tags' }
    });
    return res.data.ticket || res.data;
  }

  async createTicket(params: {
    subject: string;
    description: string;
    email?: string; // Requester email
    responderId?: number; // Agent ID (Assignee)
    status?: number; // 2=Open, 3=Pending, 4=Resolved, 5=Closed
    priority?: number; // 1=Low, 2=Medium, 3=High, 4=Urgent
    departmentId?: number;
    groupId?: number;
    productId?: number;
    workspaceId?: number; // Freshservice only
    ticketType?: string;
    standardFields?: Record<string, any>;
    customFields?: Record<string, any>;
  }): Promise<FreshTicket> {
    const standard = params.standardFields || {};
    if (params.ticketType && standard.type && String(params.ticketType).trim().toLowerCase() !== String(standard.type).trim().toLowerCase()) {
      currentTrace()?.error('Freshworks ticket create refused locally: the mapped type conflicts with the rule ticket type', { ticketType: params.ticketType, type: standard.type });
      throw Object.assign(new Error('Mapped Freshworks type conflicts with the integration ticket type'), { status: 400 });
    }
    const ticketType = params.ticketType ?? standard.type;
    assertFreshTicketTypeCanCreate(this.config.platform, ticketType);
    const payload: Record<string, any> = {
      subject: params.subject,
      description: params.description,
      status: params.status ?? 2,
      priority: params.priority ?? 2,
      ...(params.responderId != null ? { responder_id: params.responderId } : {}),
      ...(params.departmentId != null ? { department_id: params.departmentId } : {}),
      ...(params.groupId != null ? { group_id: params.groupId } : {}),
      ...(params.productId != null ? { product_id: params.productId } : {}),
      ...this.workspaceParam(params.workspaceId),
      ...standard
    };
    if (params.email !== undefined && payload.email === undefined) payload.email = params.email;
    if (payload.email == null || (typeof payload.email === 'string' && !payload.email.trim())) delete payload.email;
    if (payload.requester_id == null || (typeof payload.requester_id === 'string' && !payload.requester_id.trim())) {
      delete payload.requester_id;
    }
    if (payload.email == null && payload.requester_id == null) {
      // Without a mapped requester the ticket is raised by the connected service account.
      if (!this.config.serviceAgentId) {
        currentTrace()?.error('Freshworks ticket create refused locally: no requester is mapped and the service agent ID is not configured', { serviceAgentId: this.config.serviceAgentId ?? null });
        throw Object.assign(new Error('Freshworks service agent ID is not configured; it is used as the requester of created tickets'), { status: 400 });
      }
      payload.requester_id = this.config.serviceAgentId;
      currentTrace()?.debug('Freshworks ticket requester: the connection service agent (serviceAgentId), no requester is mapped', { requester_id: payload.requester_id });
    } else {
      currentTrace()?.debug(`Freshworks ticket requester: the mapped ${payload.email != null ? 'email' : 'requester_id'}`, payload.email != null ? { email: payload.email } : { requester_id: payload.requester_id });
    }
    const type = freshCreateTicketType(this.config.platform, params.ticketType, standard.type);
    if (type === undefined) delete payload.type;
    else payload.type = type;
    if (params.customFields && Object.keys(params.customFields).length > 0) {
      payload.custom_fields = params.customFields;
    }

    const res = await this.client.post('/api/v2/tickets', normalizeFreshPayload(payload));
    return res.data.ticket || res.data;
  }

  /**
   * Updates a ticket. `options.bypassMandatory` sends `bypass_mandatory=true` so Freshservice accepts the update
   * without its mandatory fields; it is ignored on Freshdesk, where the parameter was not verified.
   */
  async updateTicket(
    ticketId: number,
    fields: {
      subject?: string;
      description?: string;
      status?: number;
      priority?: number;
      responderId?: number;
      customFields?: Record<string, any>;
      [key: string]: any;
    },
    options: { bypassMandatory?: boolean } = {}
  ): Promise<FreshTicket> {
    const payload: Record<string, any> = {};

    if (fields.subject !== undefined) payload.subject = fields.subject;
    if (fields.description !== undefined) payload.description = fields.description;
    if (fields.status !== undefined) payload.status = fields.status;
    if (fields.priority !== undefined) payload.priority = fields.priority;
    if (fields.responderId !== undefined) payload.responder_id = fields.responderId;
    if (fields.customFields && Object.keys(fields.customFields).length > 0) {
      payload.custom_fields = fields.customFields;
    }

    // Pass through any other fields
    for (const [key, val] of Object.entries(fields)) {
      if (!['subject', 'description', 'status', 'priority', 'responderId', 'customFields'].includes(key)) {
        payload[key] = val;
      }
    }

    const bypass = options.bypassMandatory === true && this.config.platform === 'freshservice';
    const res = bypass
      ? await this.client.put(`/api/v2/tickets/${ticketId}`, normalizeFreshPayload(payload), { params: { bypass_mandatory: true } })
      : await this.client.put(`/api/v2/tickets/${ticketId}`, normalizeFreshPayload(payload));
    return res.data.ticket || res.data;
  }

  /**
   * Tickets updated since `updatedSince`, oldest first; never falls back to an unfiltered listing on errors. Freshdesk
   * lists by `updated_at`, or by creation time with `orderBy: 'created_at'` (an operator's marker scan: an update then
   * does not move a ticket between pages). Freshservice documents creation time as its only order; it also takes
   * `order_by=updated_at`, sent only when a caller asks for it because the reference does not name it (polling, which
   * handles a refusal, Project Pitfalls §8). It lists the workspace `workspaceId`, or the primary one without it, and
   * with `companyId` (Freshdesk) only the tickets of that company. Freshservice lists descriptions; Freshdesk only with
   * `includeDescription`, for two more API credits per page.
   */
  async getUpdatedTickets(updatedSince: string, page = 1,
    options: { orderBy?: 'created_at' | 'updated_at'; perPage?: number; workspaceId?: number; companyId?: number; includeDescription?: boolean } = {}): Promise<FreshTicket[]> {
    const order = this.config.platform === 'freshdesk' ? { order_by: options.orderBy ?? 'updated_at' }
      : options.orderBy === 'updated_at' ? { order_by: options.orderBy } : {};
    const res = await this.client.get('/api/v2/tickets', {
      params: { updated_since: updatedSince, page, per_page: options.perPage ?? 30, order_type: 'asc', ...order, ...this.workspaceParam(options.workspaceId),
        ...(options.companyId ? { company_id: options.companyId } : {}),
        ...(options.includeDescription && this.config.platform === 'freshdesk' ? { include: 'description' } : {}) }
    });
    const tickets = Array.isArray(res.data) ? res.data : res.data?.tickets;
    if (!Array.isArray(tickets)) throw new Error('Invalid Freshworks ticket listing response');
    return tickets;
  }

  /**
   * `pageSize` is the per-page count requested, so a caller can tell a short (last) page from a full one. With
   * `workspaceId` (Freshservice only) the listing and any query cover that workspace. `sample`: the caller reads only the
   * first records, so a Freshdesk search that matches more than its 300 readable tickets is not refused.
   */
  async filterTickets(filterQuery?: string, page = 1, workspaceId?: number, sample = false): Promise<{ tickets: FreshTicket[]; total?: number; pageSize: number }> {
    const q = (filterQuery || '').trim();
    const historicalSince = '1970-01-01T00:00:00Z';

    // The default listing otherwise omits historical Freshservice tickets.
    if (!q) {
      if (this.config.platform === 'freshdesk' && page > 300) {
        throw new Error('Freshdesk ticket listing page limit reached; narrow the migration scope');
      }
      // Both products allow at most 100 per page; Freshdesk also stops at 300 pages (30,000 tickets).
      const pageSize = 100;
      const res = await this.client.get('/api/v2/tickets', {
        params: { page, per_page: pageSize, updated_since: historicalSince, ...this.workspaceParam(workspaceId) }
      });
      const tickets = Array.isArray(res.data) ? res.data : res.data?.tickets;
      if (!Array.isArray(tickets)) throw new Error('Invalid Freshworks ticket listing response');
      return { tickets, pageSize };
    }

    // 2. A Freshdesk company: "company_id:12345". The Freshservice listing refuses `department_id` (HTTP 400), so a
    // department is a filter expression there (below).
    const isDesk = this.config.platform === 'freshdesk';
    // Refused anywhere in a query, except inside a quoted value.
    if (isDesk && /\bdepartment_id:/.test(q.replace(/'[^']*'/g, ''))) throw Object.assign(new Error(FRESHDESK_NO_DEPARTMENT_QUERY), { status: 400 });
    const companyId = isDesk ? q.match(/^company_id:(\d+)$/)?.[1] : undefined;
    if (companyId !== undefined) {
      if (Number(companyId) === 0) throw new Error('Invalid company ID in migration filter');
      if (page > 300) {
        throw new Error('Freshdesk ticket listing page limit reached; narrow the migration scope');
      }
      const pageSize = 100;
      const res = await this.client.get('/api/v2/tickets', {
        params: { company_id: companyId, page, per_page: pageSize, updated_since: historicalSince }
      });
      const tickets = Array.isArray(res.data) ? res.data : res.data?.tickets;
      if (!Array.isArray(tickets)) throw new Error('Invalid Freshworks ticket listing response');
      return { tickets, pageSize };
    }

    // 3. Custom query expression: e.g. "status:2", "created_at:>'2024-01-01'" or, on Freshservice, "department_id:12345"
    if (isDesk && page > 10) throw new Error('Freshdesk filter page limit reached; narrow the migration query');
    const unquoted = q.startsWith('"') && q.endsWith('"') ? q.slice(1, -1) : q;
    // The filter endpoint refused a `workspace_id` URL parameter (HTTP 400) on an account with one workspace and took it on
    // one with three (Project Pitfalls §45), so the workspace joins the query, which works on both.
    const { workspace_id: workspace } = this.workspaceParam(workspaceId);
    const queryStr = workspace ? `"(${unquoted}) AND workspace_id:${workspace}"` : `"${unquoted}"`;
    const res = await this.client.get(isDesk ? '/api/v2/search/tickets' : '/api/v2/tickets/filter', {
      params: { query: queryStr, page }
    });
    const tickets = isDesk ? res.data?.results : res.data?.tickets;
    const total = res.data?.total;
    if (!Array.isArray(tickets) || !Number.isSafeInteger(total) || total < 0) {
      throw new Error('Invalid Freshworks filtered ticket response');
    }
    if (isDesk && total > 300 && !sample) throw new Error('Freshdesk filter exceeds the 300 ticket limit; narrow the migration query');
    return { tickets, total, pageSize: 30 };
  }

  async addNote(
    ticketId: number,
    body: string,
    isPrivate: boolean = true,
    attachments: Array<{ filename: string; buffer: Buffer }> = []
  ): Promise<any> {
    if (attachments.length) {
      const form = new FormData();
      form.append('body', body);
      form.append('private', String(isPrivate));
      for (const attachment of attachments) form.append('attachments[]', attachment.buffer, { filename: attachment.filename });
      currentTrace()?.debug(`Freshworks note on ticket ${ticketId} with attachments (multipart)`, {
        body, private: isPrivate, files: attachments.map(attachment => ({ filename: attachment.filename, size: attachment.buffer.length }))
      });
      const res = await this.client.post(`/api/v2/tickets/${ticketId}/notes`, form, { headers: form.getHeaders() });
      return res.data.conversation || res.data;
    }
    const res = await this.client.post(`/api/v2/tickets/${ticketId}/notes`, {
      body,
      private: isPrivate
    });
    return res.data.conversation || res.data;
  }

  /**
   * Display name of an agent, else of a requester/contact (private notes and agents' conversations name their author
   * only by user_id). Missing or forbidden users resolve to null; misses are cached too, and
   * {@link userLookupForbidden} tells a forbidden one apart. Other errors propagate and are not cached.
   */
  async getUserDisplayName(userId: number): Promise<string | null> {
    const now = Date.now();
    const cached = this.userNames.get(userId);
    if (cached && now - cached.timestamp < this.USER_NAME_TTL_MS) return cached.name;
    if (cached) this.userNames.delete(userId);
    const endpoints: Array<[string, string]> = this.config.platform === 'freshdesk'
      ? [['agents', 'agent'], ['contacts', 'contact']] : [['agents', 'agent'], ['requesters', 'requester']];
    let name: string | null = null;
    let forbidden = false;
    for (const [path, key] of endpoints) {
      try {
        const res = await this.client.get(`/api/v2/${path}/${userId}`);
        const user = res.data?.[key] || res.data || {};
        const contact = user.contact || {};
        const full = [user.first_name, user.last_name].map(part => String(part ?? '').trim()).filter(Boolean).join(' ');
        name = full || String(user.name || contact.name || user.primary_email || user.email || contact.email || '').trim() || null;
        break;
      } catch (err: any) {
        if (!isMissingOrForbidden(err)) throw err;
        if (err?.response?.status === 403) forbidden = true;
      }
    }
    const stamp = Date.now();
    if (this.userNames.size >= this.USER_NAME_MAX_ENTRIES) {
      for (const [key, entry] of this.userNames) {
        if (stamp - entry.timestamp >= this.USER_NAME_TTL_MS) this.userNames.delete(key);
      }
      while (this.userNames.size >= this.USER_NAME_MAX_ENTRIES) {
        this.userNames.delete(this.userNames.keys().next().value!);
      }
    }
    this.userNames.set(userId, { name, forbidden: !name && forbidden, timestamp: stamp });
    return name;
  }

  /**
   * Whether the last {@link getUserDisplayName} of this user found no name because an endpoint answered HTTP 403: the
   * connection's agent may not read agents or requesters (on Freshservice that takes an account-level admin role).
   * Read only to explain a header in a debug trace (Project Pitfalls §48).
   */
  userLookupForbidden(userId: number): boolean {
    return this.userNames.get(userId)?.forbidden === true;
  }

  /**
   * Replaces the body of an existing conversation/note (PUT /api/v2/conversations/{id}).
   * With attachments the update is multipart and the files are appended to the note (verified live on Freshdesk and Freshservice, 2026-11-26).
   */
  async updateNote(conversationId: number, body: string, attachments: Array<{ filename: string; buffer: Buffer }> = []): Promise<any> {
    if (attachments.length) {
      const form = new FormData();
      form.append('body', body);
      for (const attachment of attachments) form.append('attachments[]', attachment.buffer, { filename: attachment.filename });
      currentTrace()?.debug(`Freshworks note ${conversationId} update with attachments (multipart)`, {
        body, files: attachments.map(attachment => ({ filename: attachment.filename, size: attachment.buffer.length }))
      });
      const res = await this.client.put(`/api/v2/conversations/${conversationId}`, form, { headers: form.getHeaders() });
      return res.data?.conversation || res.data;
    }
    const res = await this.client.put(`/api/v2/conversations/${conversationId}`, { body });
    return res.data?.conversation || res.data;
  }

  async getConversations(ticketId: number): Promise<any[]> {
    const conversations: any[] = [];
    const pageSize = 30;
    let page = 1;
    while (true) {
      const res = await this.client.get(`/api/v2/tickets/${ticketId}/conversations`, {
        params: { page: page++, per_page: pageSize }
      });
      const batch = Array.isArray(res.data) ? res.data : res.data?.conversations;
      if (!Array.isArray(batch)) throw new Error('Invalid Freshworks conversation listing response');
      conversations.push(...batch);
      if (batch.length < pageSize) return conversations;
      if (page > MAX_CONVERSATION_PAGES) throw new Error('Freshworks conversation listing exceeded the page limit');
    }
  }

  async addAttachmentAsNote(
    ticketId: number,
    filename: string,
    buffer: Buffer,
    noteBody: string = 'Attachment synced from Jira'
  ): Promise<any> {
    const form = new FormData();
    form.append('body', noteBody);
    form.append('private', 'true');
    form.append('attachments[]', buffer, { filename });
    currentTrace()?.debug(`Freshworks attachment note on ticket ${ticketId} (multipart)`, { body: noteBody, private: true, files: [{ filename, size: buffer.length }] });

    const res = await this.client.post(`/api/v2/tickets/${ticketId}/notes`, form, {
      headers: {
        ...form.getHeaders()
      }
    });
    return res.data;
  }

  async downloadAttachment(attachmentUrl: string, options?: { allowCredentialed?: boolean }): Promise<Buffer> {
    return downloadAttachment({
      url: attachmentUrl,
      baseUrl: this.baseUrl,
      provider: 'fresh',
      freshPlatform: this.config.platform,
      authorization: `Basic ${Buffer.from(`${this.config.apiKey}:X`).toString('base64')}`,
      allowCredentialed: options?.allowCredentialed
    });
  }

  /**
   * Field name -> type of every ticket field, cached like the other catalogues (60 seconds). Used to clear a text field
   * with '' instead of null, which Freshdesk rejects for text and paragraph fields (JFSHD-106).
   */
  async getTicketFieldTypes(workspaceId?: number): Promise<Map<string, string>> {
    return new Map((await this.cachedTicketFields(workspaceId)).map((field: any) => [String(field.name), String(field.type)]));
  }

  /**
   * Names of the date fields whose value holds a time: Freshservice `custom_date` fields with `date_only: false`. A
   * Freshdesk date field takes only a date, and its catalogue has no `date_only`.
   */
  async getTimedDateFields(workspaceId?: number): Promise<Set<string>> {
    return new Set((await this.cachedTicketFields(workspaceId))
      .filter((field: any) => field.type === 'custom_date' && field.date_only === false).map((field: any) => String(field.name)));
  }

  private async cachedTicketFields(workspaceId?: number): Promise<any[]> {
    const key = `ticketFieldTypes:${this.workspaceParam(workspaceId).workspace_id ?? ''}`;
    return (await this.metadataLists.get(key, async () => ({ items: await this.getTicketFields(workspaceId), truncated: false }))).items;
  }

  /** The ticket fields: on Freshservice the global ones and those of one workspace (the primary one without `workspaceId`). */
  async getTicketFields(workspaceId?: number): Promise<any[]> {
    const isDesk = this.config.platform === 'freshdesk';
    const primary = isDesk ? '/api/v2/ticket_fields' : '/api/v2/ticket_form_fields';
    const fallback = isDesk ? '/api/v2/ticket_form_fields' : '/api/v2/ticket_fields';

    let rawList: any[] = [];
    const params = this.workspaceParam(workspaceId);
    try {
      const res = await this.client.get(primary, { params });
      rawList = res.data?.ticket_fields || (Array.isArray(res.data) ? res.data : []);
    } catch (err: any) {
      if (err.response?.status === 404) {
        try {
          // The workspace goes to the fallback too, so a rule never reads the catalogue of another workspace (Project Pitfalls §45).
          const fbRes = await this.client.get(fallback, { params });
          rawList = fbRes.data?.ticket_fields || (Array.isArray(fbRes.data) ? fbRes.data : []);
        } catch (fallbackErr: any) {
          if (!isMissingOrForbidden(fallbackErr)) throw fallbackErr;
          rawList = [];
        }
      } else if (err.response?.status !== 403) {
        throw err;
      }
    }

    return rawList.map((f: any) => ({
      ...f,
      name: f.name || String(f.id),
      label: f.label || f.name,
      type: f.field_type || f.type || 'string'
    }));
  }

  // --- Ticket Tasks API (Subtasks) ---
  /**
   * Freshdesk has no /tickets/{id}/tasks resource. Refusing here, before any request, gives status 400, which the queue
   * classifies as a fatal validation error (errorClassifier.ts): the job fails once with this message instead of a 404
   * that would flag the pair as missing remotely.
   */
  private assertTasksSupported(): void {
    if (this.config.platform === 'freshdesk') throw Object.assign(new Error(FRESHDESK_NO_TASKS), { status: 400 });
  }

  async createTask(ticketId: number, params: {
    title: string;
    description?: string;
    status?: number; // 1 = Open, 2 = In Progress, 3 = Completed, 4 = Blocked
    dueDate?: string;
    agentId?: number;
    groupId?: number;
  }): Promise<any> {
    this.assertTasksSupported();
    const payload: Record<string, any> = {
      title: params.title,
      status: params.status || 1
    };
    if (params.description) payload.description = params.description;
    if (params.dueDate) payload.due_date = params.dueDate;
    if (params.agentId) payload.agent_id = params.agentId;
    if (params.groupId) payload.group_id = params.groupId;

    const res = await this.client.post(`/api/v2/tickets/${ticketId}/tasks`, payload);
    return res.data.task || res.data;
  }

  async updateTask(ticketId: number, taskId: number, params: {
    title?: string;
    status?: number;
  }): Promise<any> {
    this.assertTasksSupported();
    const payload: Record<string, any> = {};
    if (params.title !== undefined) payload.title = params.title;
    if (params.status !== undefined) payload.status = params.status;

    const res = await this.client.put(`/api/v2/tickets/${ticketId}/tasks/${taskId}`, payload);
    return res.data.task || res.data;
  }

  async getTasks(ticketId: number): Promise<any[]> {
    this.assertTasksSupported();
    const tasks: any[] = [];
    for (let page = 1; ; page++) {
      const res = await this.client.get(`/api/v2/tickets/${ticketId}/tasks`, { params: { page, per_page: 30 } });
      const batch = Array.isArray(res.data) ? res.data : res.data?.tasks;
      if (!Array.isArray(batch)) throw new Error('Invalid Freshworks task listing response');
      tasks.push(...batch);
      if (batch.length < 30) return tasks;
      if (page >= 1000) throw new Error('Freshworks task listing exceeded recovery page limit');
    }
  }
}
