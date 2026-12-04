import type { ApiClient } from '../../apiClient.js';
import type { App } from '../../app.js';
import { defaultFreshStatuses, defaultJiraIssueTypes, defaultJiraPriorities, defaultJiraProjects, defaultJiraStatuses } from './catalogues.js';
import type { FieldOption, FreshStatus, IdName, JiraIssueType, JiraPriority, JiraProject, JiraStatus } from './types.js';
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
  choices?: Array<string | { value?: unknown; label?: unknown; name?: unknown } | null>;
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
    // Freshworks catalogues that stopped at the page cap (GET /api/fresh/metadata `truncated`), e.g. ['groups'].
    freshListsTruncated: [] as string[],
    // Statuses of the Freshworks connection (GET /api/fresh/metadata `statuses`); empty until loaded.
    freshStatuses: [] as FreshStatus[],
    isLoadingSchema: false,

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

    filteredJiraIssueTypes(search: string): JiraIssueType[] {
      const q = (search || '').toLowerCase().trim();
      const list = (this.jiraIssueTypes && this.jiraIssueTypes.length > 0) 
        ? this.jiraIssueTypes 
        : ((this.globalJiraIssueTypes && this.globalJiraIssueTypes.length > 0) ? this.globalJiraIssueTypes : defaultJiraIssueTypes);
      if (!q) return list;
      return list.filter(t => (t.name && t.name.toLowerCase().includes(q)) || (t.id && String(t.id).toLowerCase().includes(q)));
    },

    getJiraIssueTypeLabel(type: string): string {
      if (!type) return 'Select Jira Issue Type...';
      const list = (this.jiraIssueTypes && this.jiraIssueTypes.length > 0) 
        ? this.jiraIssueTypes 
        : ((this.globalJiraIssueTypes && this.globalJiraIssueTypes.length > 0) ? this.globalJiraIssueTypes : defaultJiraIssueTypes);
      const found = list.find(t => t.name.toLowerCase() === type.toLowerCase());
      return found ? found.name : type;
    },

    async selectJiraProject(proj: JiraProject): Promise<void> {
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
      this.isLoadingIssueTypes = true;
      try {
        const res = await api.request(`/api/jira/project/${encodeURIComponent(key)}/details?connectionId=${encodeURIComponent(connectionId)}`);
        if (res.ok && connectionId === this.wizardForm.jiraConnectionId) {
          const data = await res.json();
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

    async loadSchemaMetadata(projectKey?: string): Promise<void> {
      this.isLoadingSchema = true;
      try {
        // 1. Freshworks fields
        const freshConnectionId = this.wizardForm.freshConnectionId;
        if (freshConnectionId) {
          try {
            const res = await api.request('/api/fresh/metadata?connectionId=' + encodeURIComponent(freshConnectionId));
            if (res.ok) {
              const data = await res.json();
              if (freshConnectionId === this.wizardForm.freshConnectionId) {
                if (Array.isArray(data.fields)) {
                  this.freshFields = data.fields.map((f: RawFreshField) => ({
                    id: f.name || String(f.id),
                    name: f.label || f.name || String(f.id),
                    type: f.type || 'text'
                  }));
                }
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
                this.freshListsTruncated = Array.isArray(data.truncated) ? data.truncated.filter((x: unknown): x is string => typeof x === 'string') : [];
                this.freshStatuses = (Array.isArray(data.statuses) ? data.statuses : [])
                  .map((x: { id?: unknown; name?: unknown } | null) => ({ id: Number(x?.id), name: String(x?.name || ('Status ' + x?.id)) }))
                  .filter((x: FreshStatus) => Number.isInteger(x.id) && x.id > 0);
              }
            }
          } catch (e) {
            console.warn('Could not load Freshworks metadata', e);
          }
        }
        // 2. Jira fields & project issue types
        const key = projectKey || this.wizardForm.jiraProjectKey;
        if (key && this.wizardForm.jiraConnectionId) {
          await this.loadJiraProjectDetails(key);
        }
      } finally {
        this.isLoadingSchema = false;
      }
    },
  } satisfies ThisType<App>;
}
