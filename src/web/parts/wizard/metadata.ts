import type { ApiClient } from '../../apiClient.js';
import type { App } from '../../app.js';
import { defaultFreshStatuses, defaultJiraIssueTypes, defaultJiraPriorities, defaultJiraProjects, defaultJiraStatuses, freshTicketKey } from './catalogues.js';
import { completeFreshIds } from './mappings.js';
import type { FieldOption, FreshAgentOption, FreshStatus, IdName, JiraIssueType, JiraPriority, JiraProject, JiraStatus, JiraUserOption } from './types.js';
import type { JiraFieldSchema } from '../../wizardWarnings.js';

/** The parts of a Jira status the loaders read. */
interface RawJiraStatus {
  id: string | number;
  name: string;
  statusCategory?: { name?: string };
}

/** The parts of a Freshworks ticket form field the loaders read. */
interface RawFreshField {
  id?: string | number;
  name?: string;
  label?: string;
  type?: string;
  custom?: boolean;
  date_only?: unknown;
  choices?: Array<string | { value?: unknown; label?: unknown; name?: unknown } | null>;
}

/** The parts of a Jira user (GET /api/jira/project/:key/details `assignableUsers`) the loader reads. */
interface RawJiraUser {
  accountId?: unknown;
  displayName?: unknown;
  emailAddress?: unknown;
}

/** The parts of a Freshservice (`first_name`, `last_name`, `email`) or Freshdesk (`contact`) agent the loader reads. */
interface RawFreshAgent {
  id?: unknown;
  first_name?: unknown;
  last_name?: unknown;
  email?: unknown;
  contact?: { name?: unknown; email?: unknown } | null;
}

/** The parts of GET /api/jira/project/:key/details the loader reads. */
export interface JiraProjectAnswer {
  fields?: Array<{ id: string; name?: string; custom?: boolean; schema?: JiraFieldSchema }>;
  issueTypes?: JiraIssueType[];
  project?: { issueTypes?: JiraIssueType[] };
  /** The project's issue types, each with its statuses. */
  statuses?: Array<JiraIssueType & { statuses?: Array<RawJiraStatus | null> }>;
  projectStatuses?: JiraStatus[];
  priorities?: Array<{ id: string | number; name: string }>;
  assignableUsers?: unknown;
  assignableUsersTruncated?: unknown;
}

/** The parts of GET /api/fresh/metadata the loader reads. */
export interface FreshMetadataAnswer {
  fields?: RawFreshField[];
  fieldOptions?: Record<string, unknown>;
  statuses?: Array<{ id?: unknown; name?: unknown } | null>;
  workspaces?: Array<{ id?: unknown; name?: unknown; primary?: unknown } | null>;
  agents?: unknown;
  departments?: unknown;
  groups?: unknown;
  companies?: unknown;
  products?: unknown;
  truncated?: unknown;
}

const textOf = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** Assignable users with an account id, each once, in the order Jira listed them. */
export function toJiraUserOptions(list: unknown): JiraUserOption[] {
  const seen = new Set<string>();
  return (Array.isArray(list) ? list as Array<RawJiraUser | null> : [])
    .map(u => ({ accountId: textOf(u?.accountId), displayName: textOf(u?.displayName), email: textOf(u?.emailAddress) }))
    .filter(u => u.accountId && !seen.has(u.accountId) && seen.add(u.accountId))
    .map(u => ({ ...u, displayName: u.displayName || u.accountId }));
}

/** Agents with a positive integer id, each once, named from Freshservice or Freshdesk fields (else by e-mail or id). */
export function toFreshAgentOptions(list: unknown): FreshAgentOption[] {
  const seen = new Set<number>();
  return (Array.isArray(list) ? list as Array<RawFreshAgent | null> : [])
    .map(a => {
      const id = Number(a?.id);
      const email = textOf(a?.email) || textOf(a?.contact?.email);
      const name = textOf(a?.contact?.name) || [textOf(a?.first_name), textOf(a?.last_name)].filter(Boolean).join(' ');
      return { id, name: name || email || 'Agent ' + a?.id, email };
    })
    .filter(a => Number.isSafeInteger(a.id) && a.id > 0 && !seen.has(a.id) && seen.add(a.id));
}

/** What the issue type statuses of the project details belong to: the Jira connection and project ('' while one is missing). */
export function projectStatusesKey(connectionId: string | null | undefined, projectKey: string | null | undefined): string {
  const project = (projectKey || '').trim().toUpperCase();
  return connectionId && project ? connectionId + '\n' + project : '';
}

/** Jira and Freshworks metadata of the rule editor: projects, issue types, statuses, priorities and fields. */
export function wizardMetadataPart(api: ApiClient) {
  return {
    jiraProjects: [] as JiraProject[],
    // The project list stopped at the server's page cap (GET /api/jira/projects `truncated`, Project Pitfalls §33).
    jiraProjectsTruncated: false,
    jiraIssueTypes: [] as JiraIssueType[],
    globalJiraIssueTypes: [] as JiraIssueType[],
    jiraStatuses: [] as JiraStatus[],
    // Status names per issue type (lowercased name) of the project details, for the projectStatusesKey they were loaded for.
    jiraIssueTypeStatuses: {} as Record<string, string[]>,
    jiraIssueTypeStatusesKey: '',
    globalJiraStatuses: [] as JiraStatus[],
    jiraPriorities: [] as JiraPriority[],
    isLoadingProjects: false,
    isLoadingIssueTypes: false,
    isLoadingStatuses: false,
    isLoadingPriorities: false,
    jiraFields: [] as FieldOption[],
    freshFields: [] as FieldOption[],
    freshTicketTypes: [] as string[],
    freshDepartments: [] as IdName[],
    freshGroups: [] as IdName[],
    // Freshdesk only; empty on Freshservice.
    freshCompanies: [] as IdName[],
    freshProducts: [] as IdName[],
    // Freshservice only, with the primary one marked (`primary`); empty on Freshdesk or when the agent may not list them.
    freshWorkspaces: [] as IdName[],
    // Freshworks catalogues that stopped at the page cap (GET /api/fresh/metadata `truncated`), e.g. ['groups'].
    freshListsTruncated: [] as string[],
    // Statuses of the Freshworks connection (GET /api/fresh/metadata `statuses`); empty until loaded.
    freshStatuses: [] as FreshStatus[],
    // Users the rule's Jira project can assign, and whether the one page read was full (more may exist).
    jiraAssignableUsers: [] as JiraUserOption[],
    jiraAssignableUsersTruncated: false,
    // Agents of the Freshworks connection; cut at the page cap when freshListsTruncated holds 'agents'.
    freshAgents: [] as FreshAgentOption[],
    isLoadingSchema: false,
    schemaLoadSeq: 0,

    filteredJiraProjects(search: string): JiraProject[] {
      const q = (search || '').toLowerCase().trim();
      const list = this.jiraProjects && this.jiraProjects.length > 0 ? this.jiraProjects : defaultJiraProjects;
      if (!q) return list;
      return list.filter(p => (p.key && p.key.toLowerCase().includes(q)) || (p.name && p.name.toLowerCase().includes(q)));
    },

    getJiraProjectLabel(key: string): string {
      if (!key) return 'Select Jira Project...';
      const list = this.jiraProjects && this.jiraProjects.length > 0 ? this.jiraProjects : defaultJiraProjects;
      const found = list.find(p => p.key.toUpperCase() === key.toUpperCase());
      return found ? `[${found.key}] ${found.name}` : `[${key}]`;
    },

    /** The project's label without its leading `[KEY] ` (the picker shows the key apart); '' for a project not listed. */
    jiraProjectName(key: string): string {
      return this.getJiraProjectLabel(key).replace(/^\[.*?\]\s*/, '');
    },

    /** True when the typed search names no listed project exactly (by key or name): the picker offers it as a custom key. */
    offersCustomJiraProject(search: string): boolean {
      return !!search && !this.filteredJiraProjects(search).some(p => p.key.toLowerCase() === search.toLowerCase() || p.name.toLowerCase() === search.toLowerCase());
    },

    filteredJiraIssueTypes(search: string): JiraIssueType[] {
      const q = (search || '').toLowerCase().trim();
      const list = (this.jiraIssueTypes && this.jiraIssueTypes.length > 0) 
        ? this.jiraIssueTypes 
        : ((this.globalJiraIssueTypes && this.globalJiraIssueTypes.length > 0) ? this.globalJiraIssueTypes : defaultJiraIssueTypes);
      if (!q) return list;
      return list.filter(t => (t.name && t.name.toLowerCase().includes(q)) || (t.id && String(t.id).toLowerCase().includes(q)));
    },

    /** True when the typed search names no listed issue type exactly: the picker offers it as a custom type. */
    offersCustomJiraIssueType(search: string): boolean {
      return !!search && !this.filteredJiraIssueTypes(search).some(t => t.name.toLowerCase() === search.toLowerCase());
    },

    async selectJiraProject(proj: JiraProject): Promise<void> {
      if (proj.key.toUpperCase() !== (this.wizardForm.jiraProjectKey || '').trim().toUpperCase()) {
        // The users of the old project are not assignable in the new one; keep none if its details fail to load.
        this.jiraAssignableUsers = [];
        this.jiraAssignableUsersTruncated = false;
      }
      this.wizardForm.jiraProjectKey = proj.key;
      await this.loadJiraProjectDetails(proj.key);
      if (this.jiraIssueTypes.length > 0) {
        const hasCurrent = this.jiraIssueTypes.some(t => t.name.toLowerCase() === (this.wizardForm.jiraIssueType || '').toLowerCase());
        if (!hasCurrent) {
          const standard = this.jiraIssueTypes.find(t => !t.subtask) || this.jiraIssueTypes[0];
          if (standard) this.wizardForm.jiraIssueType = standard.name;
        }
      }
      void this.loadJiraCreateMeta();
    },

    selectJiraIssueType(type: JiraIssueType): void {
      this.wizardForm.jiraIssueType = type.name;
      void this.loadJiraCreateMeta();
    },

    async fetchJiraProjects(): Promise<void> {
      const connectionId = this.wizardForm.jiraConnectionId;
      if (!connectionId) return;
      this.isLoadingProjects = true;
      try {
        const res = await api.request('/api/jira/projects?connectionId=' + encodeURIComponent(connectionId));
        if (res.ok) {
          const data = await res.json();
          if (connectionId === this.wizardForm.jiraConnectionId && Array.isArray(data.projects)) {
            this.jiraProjectsTruncated = data.truncated === true;
            this.jiraProjects = data.projects.map((p: JiraProject) => ({
              id: p.id,
              key: p.key,
              name: (p.name || p.key).trim(),
              projectTypeKey: p.projectTypeKey
            }));
          }
        }
      } catch (e) {
        console.warn('Could not load Jira projects', e);
      } finally {
        this.isLoadingProjects = false;
      }
    },

    async fetchGlobalJiraIssueTypes(): Promise<void> {
      const connectionId = this.wizardForm.jiraConnectionId;
      if (!connectionId) return;
      try {
        const res = await api.request('/api/jira/issuetypes?connectionId=' + encodeURIComponent(connectionId));
        if (res.ok) {
          const data = await res.json();
          if (connectionId === this.wizardForm.jiraConnectionId && Array.isArray(data.issueTypes)) {
            this.globalJiraIssueTypes = data.issueTypes.map((t: JiraIssueType) => ({
              id: t.id,
              name: t.name,
              subtask: Boolean(t.subtask)
            }));
          }
        }
      } catch (e) {
        console.warn('Could not load global Jira issue types', e);
      }
    },

    async fetchGlobalJiraStatuses(): Promise<void> {
      const connectionId = this.wizardForm.jiraConnectionId;
      if (!connectionId) return;
      this.isLoadingStatuses = true;
      try {
        const res = await api.request('/api/jira/statuses?connectionId=' + encodeURIComponent(connectionId));
        if (res.ok) {
          const data = await res.json();
          if (connectionId === this.wizardForm.jiraConnectionId && Array.isArray(data.statuses)) {
            this.globalJiraStatuses = data.statuses.map((s: RawJiraStatus) => ({
              id: String(s.id),
              name: s.name,
              category: s.statusCategory?.name
            }));
          }
        }
      } catch (e) {
        console.warn('Could not load global Jira statuses', e);
      } finally {
        this.isLoadingStatuses = false;
      }
    },

    async fetchJiraPriorities(): Promise<void> {
      const connectionId = this.wizardForm.jiraConnectionId;
      if (!connectionId) return;
      this.isLoadingPriorities = true;
      try {
        const res = await api.request('/api/jira/priorities?connectionId=' + encodeURIComponent(connectionId));
        if (res.ok) {
          const data = await res.json();
          if (connectionId === this.wizardForm.jiraConnectionId && Array.isArray(data.priorities)) {
            this.jiraPriorities = data.priorities.map((p: { id: string | number; name: string }) => ({
              id: String(p.id),
              name: p.name
            }));
          }
        }
      } catch (e) {
        console.warn('Could not load Jira priorities', e);
      } finally {
        this.isLoadingPriorities = false;
      }
    },

    getAvailableJiraStatuses(currentValue: string): JiraStatus[] {
      const base: JiraStatus[] = (this.jiraStatuses && this.jiraStatuses.length > 0)
        ? this.jiraStatuses
        : ((this.globalJiraStatuses && this.globalJiraStatuses.length > 0) ? this.globalJiraStatuses : defaultJiraStatuses);
      
      const list = [...base];
      if (currentValue && !list.some(s => s.name.toLowerCase() === currentValue.toLowerCase())) {
        list.unshift({ name: currentValue, category: 'Configured' });
      }
      return list;
    },

    getAvailableJiraPriorities(currentValue: string): JiraPriority[] {
      const base: JiraPriority[] = (this.jiraPriorities && this.jiraPriorities.length > 0)
        ? this.jiraPriorities
        : defaultJiraPriorities;
      
      const list = [...base];
      if (currentValue && !list.some(p => p.name.toLowerCase() === currentValue.toLowerCase())) {
        list.unshift({ name: currentValue });
      }
      return list;
    },

    /**
     * Freshworks status choices of a status row: the connection's statuses, or the four defaults while none are loaded,
     * plus the row's saved code when it is not among them, so a saved value is never lost or silently changed.
     */
    getAvailableFreshStatuses(currentValue: unknown): FreshStatus[] {
      const loaded = this.freshStatuses.length > 0;
      const list = [...(loaded ? this.freshStatuses : defaultFreshStatuses)];
      const code = Number(currentValue);
      if (currentValue !== '' && currentValue !== null && currentValue !== undefined && Number.isInteger(code) && code > 0
        && !list.some(s => s.id === code)) {
        list.push({ id: code, name: 'Status ' + code + (loaded ? ' (not found)' : '') });
      }
      return list;
    },

    async loadJiraProjectDetails(projectKey: string): Promise<void> {
      const connectionId = this.wizardForm.jiraConnectionId;
      if (!projectKey || !connectionId) return;
      const key = projectKey.trim().toUpperCase();
      // The project was switched while the lists before it loaded: the switch loads its own.
      if (key !== (this.wizardForm.jiraProjectKey || '').trim().toUpperCase()) return;
      this.isLoadingIssueTypes = true;
      try {
        // Null also for a late answer for another connection or project.
        const data = await this.requestWizardMetadata('project', `/api/jira/project/${encodeURIComponent(key)}/details?connectionId=${encodeURIComponent(connectionId)}`);
        if (data) {
          if (Array.isArray(data.fields)) {
            this.jiraFields = data.fields.map((f: { id: string; name?: string; custom?: boolean; schema?: JiraFieldSchema }) => ({
              id: f.id,
              name: f.name || f.id,
              custom: Boolean(f.custom),
              schema: f.schema
            }));
          }
          const rawTypes = data.issueTypes || data.project?.issueTypes || data.statuses;
          if (Array.isArray(rawTypes)) {
            this.jiraIssueTypes = rawTypes.map((t: JiraIssueType) => ({
              id: t.id,
              name: t.name,
              subtask: Boolean(t.subtask)
            }));
          }
          if (Array.isArray(data.projectStatuses) && data.projectStatuses.length > 0) {
            this.jiraStatuses = data.projectStatuses;
          } else if (Array.isArray(data.statuses)) {
            const sMap = new Map<string, JiraStatus>();
            data.statuses.forEach((it: { statuses?: Array<RawJiraStatus | null> }) => {
              (it.statuses || []).forEach(s => {
                if (s?.name && !sMap.has(s.name.toLowerCase())) {
                  sMap.set(s.name.toLowerCase(), {
                    id: String(s.id),
                    name: s.name,
                    category: s.statusCategory?.name
                  });
                }
              });
            });
            this.jiraStatuses = Array.from(sMap.values());
          }
          // The statuses of each issue type (the raw project statuses answer), for the warnings about Jira statuses without a row.
          const byType: Record<string, string[]> = {};
          if (Array.isArray(data.statuses)) {
            data.statuses.forEach((it: { name?: string; statuses?: Array<RawJiraStatus | null> }) => {
              if (it?.name && Array.isArray(it.statuses)) byType[it.name.trim().toLowerCase()] = it.statuses.flatMap(s => s?.name ? [s.name] : []);
            });
          }
          this.jiraIssueTypeStatuses = byType;
          this.jiraIssueTypeStatusesKey = Object.keys(byType).length > 0 ? projectStatusesKey(connectionId, key) : '';
          this.jiraAssignableUsers = toJiraUserOptions(data.assignableUsers);
          this.jiraAssignableUsersTruncated = data.assignableUsersTruncated === true;
          if (Array.isArray(data.priorities) && data.priorities.length > 0) {
            this.jiraPriorities = data.priorities.map((p: { id: string | number; name: string }) => ({
              id: String(p.id),
              name: p.name
            }));
          }
          void this.loadJiraCreateMeta();
        }
      } catch (e) {
        console.warn('Could not load Jira project details', e);
      } finally {
        this.isLoadingIssueTypes = false;
      }
    },

    /** Loads the Freshworks lists of the form's connection and workspace: ticket fields and statuses, routing lists and agents. */
    async loadFreshMetadata(): Promise<void> {
      // The fields and groups are those of the rule's workspace, so an answer for another one is dropped as well.
      const workspaceId = this.wizardForm.freshWorkspaceId || '';
      const data = await this.requestWizardMetadata('fresh', '/api/fresh/metadata?connectionId=' + encodeURIComponent(this.wizardForm.freshConnectionId || '')
        + (workspaceId ? '&workspaceId=' + encodeURIComponent(workspaceId) : ''));
      if (!data) return;
      try {
        if (Array.isArray(data.fields)) {
          const fieldOptions: Record<string, unknown> = data.fieldOptions && typeof data.fieldOptions === 'object' ? data.fieldOptions : {};
          this.freshFields = data.fields.map((f: RawFreshField) => {
            const options = f.name && Array.isArray(fieldOptions[f.name])
              ? (fieldOptions[f.name] as unknown[]).filter((o): o is string => typeof o === 'string') : [];
            return {
              id: f.name ? freshTicketKey(f.name, f.custom === true) : String(f.id),
              name: f.label || f.name || String(f.id),
              type: f.type || 'text',
              custom: f.custom === true,
              ...(f.type === 'custom_date' && f.date_only === false ? { timed: true } : {}),
              ...(options.length ? { options } : {})
            };
          });
          // Rules saved before the picker offered ticket keys hold the form field name, which Freshworks rejects.
          const renamed = new Set<string>();
          // Closing the field settings keeps their copy of the row, which can belong to another rule: only open ones count.
          // A closed editor keeps its form too, and has nothing to save.
          if (this.wizardOpen) for (const row of [...(this.wizardForm.fieldMappings || []), this.fieldSettingsModalOpen ? this.selectedFieldMapping : null]) {
            const field = row && (data.fields as RawFreshField[]).find(f => f.name === row.freshField);
            const key = field?.name ? freshTicketKey(field.name, field.custom === true) : '';
            if (!row || !key || key === row.freshField) continue;
            renamed.add(row.freshField + ' → ' + key);
            row.freshField = key;
          }
          if (renamed.size) this.notify('Field mapping keys corrected: ' + [...renamed].join(', ') + '. Check their option rows and save the rule.', 'info', 20000);
        }
        this.freshAgents = toFreshAgentOptions(data.agents);
        const fields: Array<RawFreshField | null> = Array.isArray(data.fields) ? data.fields : [];
        const typeField = fields.find(f => f?.name === 'ticket_type')
          ?? (this.wizardFreshPlatform === 'freshdesk' ? fields.find(f => f?.name === 'type') : undefined);
        const typeNames = Array.isArray(typeField?.choices)
          ? typeField.choices.map(c => String(typeof c === 'string' ? c : (c?.value ?? c?.label ?? c?.name ?? '')).trim()).filter(Boolean)
          : [];
        this.freshTicketTypes = [...new Set(typeNames)];
        const toIdNameList = (list: unknown): IdName[] => Array.isArray(list)
          ? list.map((x: { id?: unknown; name?: unknown } | null) => ({ id: Number(x?.id), name: String(x?.name || ('ID ' + x?.id)) }))
              .filter(x => Number.isInteger(x.id) && x.id > 0)
          : [];
        this.freshDepartments = toIdNameList(data.departments);
        this.freshGroups = toIdNameList(data.groups);
        this.freshCompanies = toIdNameList(data.companies);
        this.freshProducts = toIdNameList(data.products);
        const primaryId = Array.isArray(data.workspaces) ? Number(data.workspaces.find((w: { primary?: unknown } | null) => w?.primary === true)?.id) : NaN;
        this.freshWorkspaces = toIdNameList(data.workspaces).map(w => ({ ...w, primary: w.id === primaryId }));
        // Field settings opened before the groups arrived get their ids now, as those opened later do.
        if (this.fieldSettingsModalOpen && this.selectedFieldMapping) completeFreshIds(this.selectedFieldMapping, this.valueMappingOptions('fresh'));
        this.freshListsTruncated = Array.isArray(data.truncated) ? data.truncated.filter((x: unknown): x is string => typeof x === 'string') : [];
        this.freshStatuses = (Array.isArray(data.statuses) ? data.statuses : [])
          .map((x: { id?: unknown; name?: unknown } | null) => ({ id: Number(x?.id), name: String(x?.name || ('Status ' + x?.id)) }))
          .filter((x: FreshStatus) => Number.isInteger(x.id) && x.id > 0);
      } catch (e) {
        console.warn('Could not load Freshworks metadata', e);
      }
    },

    async loadSchemaMetadata(projectKey?: string): Promise<void> {
      const seq = ++this.schemaLoadSeq;
      this.isLoadingSchema = true;
      try {
        // 1. Freshworks fields
        if (this.wizardForm.freshConnectionId) await this.loadFreshMetadata();
        // 2. Jira fields & project issue types
        const key = projectKey || this.wizardForm.jiraProjectKey;
        if (key && this.wizardForm.jiraConnectionId) {
          await this.loadJiraProjectDetails(key);
        }
      } finally {
        // An older load can end while the one of the rule opened after it still runs.
        if (seq === this.schemaLoadSeq) this.isLoadingSchema = false;
      }
    },
  } satisfies ThisType<App>;
}
