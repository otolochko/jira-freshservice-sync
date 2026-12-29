import type { ApiClient } from '../../apiClient.js';
import type { App } from '../../app.js';
import type { IntegrationRule } from '../../dto.js';
import { plural } from '../confirm.js';
import { IDLE_REQUEST } from './checks.js';
import { effectiveWorkingDays } from '../../../services/sync/scheduleHelper.js';
import type { AutoMapResult, AutoMapSkip, FilterScopeName, FilterSide, JiraIssueType, PriorityRow, RuleTemplate, StatusRow } from './types.js';

/** Opening a rule in the editor, rule templates and auto-mapping, and switching connections. */
export function wizardEditorPart(api: ApiClient) {
  return {
    ruleTemplates: [] as RuleTemplate[],
    ruleTemplatesRequested: false,
    appliedTemplateId: '',
    wizardTemplateSnapshot: '',
    isAutoMapping: false,
    autoMapSkipped: [] as AutoMapSkip[],

    openWizardNew(): void {
      this.wizardForm = {
        name: '',
        jiraProjectKey: '',
        jiraIssueType: 'Task',
        freshTicketType: '',
        freshDepartmentId: '',
        freshGroupId: '',
        freshCompanyId: '',
        freshProductId: '',
        freshWorkspaceId: '',
        // A single connection of a kind is preselected, unless it cannot be read; otherwise the user chooses.
        jiraConnectionId: this.jiraConnections.length === 1 && !this.jiraConnections[0].unreadable ? this.jiraConnections[0].id : '',
        freshConnectionId: this.freshConnections.length === 1 && !this.freshConnections[0].unreadable ? this.freshConnections[0].id : '',
        direction: 'BIDIRECTIONAL',
        conflictResolution: 'LAST_WINS',
        syncComments: true,
        technicalSignaturesEnabled: true,
        jiraUnflaggedCommentVisibility: 'INTERNAL',
        freshResolveFields: [],
        freshBypassMandatoryOnResolve: false,
        jiraTransitionFields: [],
        jiraTransitionPaths: [],
        freshClosedStatuses: [],
        onRemoteDelete: 'MARK_MISSING',
        remoteDeleteClose: { jiraStatus: '', freshStatus: '', addNote: false },
        onCommentDelete: 'IGNORE',
        syncInternalNotes: true,
        syncAttachments: true,
        syncInlineImages: true,
        syncOnlyPublicAttachments: false,
        pairingCommentEnabled: true,
        workingOnWeekends: true,
        workingHoursFrom: '',
        workingHoursTo: '',
        scheduleTimezone: '',
        workingDays: [0, 1, 2, 3, 4, 5, 6],
        holidayDates: [],
        resyncChecks: false,
        pollingIntervalSeconds: 120,
        linkedSweep: { activeEnabled: true, activeIntervalMinutes: 15, closedEnabled: true, closedIntervalMinutes: 1440 },
        titleTemplates: {},
        commentHeaderTemplates: {},
        labelTagFilter: { mode: '', patterns: [] },
        statusMappings: [
          { jiraStatus: 'To Do', freshStatus: '2', isCreationDefault: true },
          { jiraStatus: 'In Progress', freshStatus: '3', isCreationDefault: false },
          { jiraStatus: 'Done', freshStatus: '4', isCreationDefault: false }
        ],
        priorityMappings: [
          { jiraPriority: 'Low', freshPriority: 1 },
          { jiraPriority: 'Medium', freshPriority: 2 },
          { jiraPriority: 'High', freshPriority: 3 },
          { jiraPriority: 'Highest', freshPriority: 4 }
        ],
        userSync: {
          autoMapByEmail: false,
          userMappings: []
        },
        issueLinking: {
          syncRemoteLinks: true,
          freshCustomFieldForJiraLink: ''
        },
        subtaskSync: {
          enabled: false,
          jiraSubtaskTypeName: 'Sub-task',
          direction: 'BIDIRECTIONAL'
        },
        fieldMappings: [
          { jiraField: 'summary', freshField: 'subject', direction: 'BIDIRECTIONAL', syncOnCreate: true, syncOnUpdate: true },
          { jiraField: 'description', freshField: 'description', direction: 'BIDIRECTIONAL', syncOnCreate: true, syncOnUpdate: true }
        ],
        triggerFilters: {
          jiraFilters: {
            all: [{ field: 'labels', operator: 'CONTAINS', value: 'freshservice-integration' }],
            newItems: [],
            synced: []
          },
          freshFilters: {
            all: [],
            newItems: [
              { field: 'status', operator: 'CONTAINS', value: 'Pending Third-Party' }
            ],
            synced: []
          }
        }
      };
      this.resetWizardMetadata();
      this.freshClosedStatusInput = '';
      this.holidayDateInput = '';
      this.wizardChangeNote = '';
      this.wizardVisibilityOpen = false;
      this.wizardMappingView = 'table';
      this.wizardDiagramEvent = 'update';
      this.wizardDiagramSelectedId = '';
      this.wizardDiagramFocusId = '';
      this.loadWizardOrganization(null);
      this.scheduleClock = Date.now();
      this.appliedTemplateId = '';
      this.wizardDuplicate = false;
      this.wizardTemplateSnapshot = this.templateSectionsSnapshot();
      void this.loadRuleTemplates();
      this.wizardLoadedJiraConnectionId = this.wizardForm.jiraConnectionId;
      this.wizardLoadedFreshConnectionId = this.wizardForm.freshConnectionId;
      this.wizardTab = 'general';
      this.wizardOpen = true;
      void this.fetchConnections();
      this.loadWizardJiraMetadata();
      void this.loadSchemaMetadata();
      this.wizardBaseline = this.wizardSnapshot();
    },

    /** Rule sections a template overwrites; used to detect manual edits before applying one. */
    templateSectionsSnapshot(): string {
      const f = this.wizardForm;
      return JSON.stringify([f.direction, f.conflictResolution, f.syncComments, f.syncAttachments, f.syncInlineImages,
        f.technicalSignaturesEnabled, f.jiraUnflaggedCommentVisibility, f.statusMappings, f.priorityMappings,
        f.fieldMappings, f.triggerFilters, f.labelTagFilter]);
    },

    /** Fetches the rule templates once; a failure quietly hides the picker. */
    async loadRuleTemplates(): Promise<void> {
      if (this.ruleTemplatesRequested) return;
      this.ruleTemplatesRequested = true;
      try {
        const res = await api.request('/api/integrations/templates');
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        this.ruleTemplates = Array.isArray(data.templates) ? data.templates : [];
      } catch (e) {
        this.ruleTemplatesRequested = false;
        this.ruleTemplates = [];
        console.warn('Failed to load rule templates', e);
      }
    },

    /**
     * Applies a template to a new rule. An untouched form takes it at once (no await before the writes); edited
     * sections are overwritten only after a confirmation.
     */
    async applyRuleTemplate(t: RuleTemplate): Promise<void> {
      if (this.wizardForm.id || !t || !t.rule) return;
      // The issue and ticket types the template sets (undefined: kept), worked out once so the question names what is applied.
      const candidates = t.jiraIssueTypeCandidates || [];
      const known = (this.jiraIssueTypes || ([] as JiraIssueType[])).map(i => i.name);
      const issueType = !candidates.length ? undefined : known.length
        ? candidates.map(c => known.find(n => n.toLowerCase() === String(c).toLowerCase())).find(Boolean)
        : candidates[0];
      const wanted = t.freshTicketType || undefined;
      // On Freshdesk the ticket types are the account's own: apply the template's only when the connection has it.
      const ticketType = wanted && this.wizardFreshPlatform === 'freshdesk'
        ? (this.freshTicketTypes as string[]).find(n => n.toLowerCase() === wanted.toLowerCase())
        : wanted;
      if (this.templateSectionsSnapshot() !== this.wizardTemplateSnapshot) {
        const f = this.wizardForm;
        const sides: FilterSide[] = ['jiraFilters', 'freshFilters'];
        const scopes: FilterScopeName[] = ['all', 'newItems', 'synced'];
        const conditions = sides.reduce((sum, side) => sum + scopes.reduce((n, scope) => n + this.countFilterConditions(side, scope), 0), 0);
        const issueTypeChanges = !!issueType && issueType !== f.jiraIssueType;
        const ticketTypeChanges = !!ticketType && ticketType !== f.freshTicketType;
        const replacedTypes = [
          ...(issueTypeChanges ? ['the Jira issue type (' + (f.jiraIssueType || 'none') + ' → ' + issueType + ')'] : []),
          ...(ticketTypeChanges ? ['the Freshworks ticket type (' + (f.freshTicketType || 'none') + ' → ' + ticketType + ')'] : [])
        ];
        const kept = ['the rule name', 'the Jira project', ...(issueTypeChanges ? [] : ['the Jira issue type']),
          ...(ticketTypeChanges ? [] : ['the Freshworks ticket type']), 'the connections'];
        if (!await this.askConfirm({
          title: 'Apply rule template',
          message: 'Applying this template overwrites your current mappings, filters and feature settings. Continue?',
          details: [
            ...(t.name ? ['Template: ' + t.name] : []),
            'Replaced: ' + plural(f.statusMappings.length, 'status mapping') + ', ' + plural(f.priorityMappings.length, 'priority mapping') + ', '
              + plural(f.fieldMappings.length, 'field mapping') + ' and ' + plural(conditions, 'trigger filter condition'),
            'Replaced: the direction, the conflict policy, the comment, attachment and image sync settings and the labels ⟷ tags filter',
            ...(replacedTypes.length ? ['Replaced: ' + replacedTypes.join(' and ')] : []),
            'Kept: ' + kept.slice(0, -1).join(', ') + ' and ' + kept[kept.length - 1] + '; nothing is saved until you save the rule'
          ],
          confirmLabel: 'Apply template',
          tone: 'default'
        })) return;
      }
      const rule = JSON.parse(JSON.stringify(t.rule));
      for (const key of ['direction', 'conflictResolution', 'syncComments', 'syncAttachments', 'syncInlineImages',
        'technicalSignaturesEnabled', 'jiraUnflaggedCommentVisibility']) {
        if (rule[key] !== undefined) this.wizardForm[key] = rule[key];
      }
      this.wizardForm.statusMappings = (rule.statusMappings || []).map((r: StatusRow) => ({
        ...r, freshStatus: String(r.freshStatus), isCreationDefault: !!r.isCreationDefault, isCustom: false
      }));
      this.wizardForm.priorityMappings = (rule.priorityMappings || []).map((r: PriorityRow) => ({
        ...r, freshPriority: Number(r.freshPriority), isCustom: false
      }));
      this.wizardForm.fieldMappings = rule.fieldMappings || [];
      this.wizardForm.triggerFilters = this.normalizeTriggerFilters(rule.triggerFilters);
      // A template without a labels <-> tags filter turns it off: its patterns belong to the template that set them.
      this.wizardForm.labelTagFilter = rule.labelTagFilter || { mode: '', patterns: [] };
      if (ticketType) this.wizardForm.freshTicketType = ticketType;
      if (issueType) {
        this.wizardForm.jiraIssueType = issueType;
        void this.loadJiraCreateMeta();
      }
      this.appliedTemplateId = t.id;
      this.autoMapSkipped = [];
      this.wizardTemplateSnapshot = this.templateSectionsSnapshot();
    },

    /** Adds auto-mapped rows without overwriting existing ones; returns counts. */
    mergeAutoMap(result: AutoMapResult): { added: { fields: number; statuses: number; priorities: number }; skipped: AutoMapSkip[] } {
      const f = this.wizardForm;
      const lower = (v: unknown) => String(v ?? '').trim().toLowerCase();
      const skipped = [...(result.skipped || [])];
      const added = { fields: 0, statuses: 0, priorities: 0 };
      const localSkip = (side: string, field?: string, value?: string) => skipped.push({ side, field, value, reason: 'already mapped' });

      const jiraUsed = new Set(f.fieldMappings.map(r => lower(r.jiraField)));
      const freshUsed = new Set(f.fieldMappings.map(r => lower(r.freshField)));
      for (const row of result.fieldMappings || []) {
        if (jiraUsed.has(lower(row.jiraField)) || freshUsed.has(lower(row.freshField))) {
          localSkip('field', row.jiraField + ' / ' + row.freshField);
          continue;
        }
        jiraUsed.add(lower(row.jiraField));
        freshUsed.add(lower(row.freshField));
        f.fieldMappings.push({ ...row, _auto: true });
        added.fields++;
      }

      const statusUsed = new Set(f.statusMappings.map(r => lower(r.jiraStatus)));
      let hasDefault = f.statusMappings.some(r => r.isCreationDefault);
      for (const row of result.statusMappings || []) {
        if (statusUsed.has(lower(row.jiraStatus))) {
          localSkip('status', undefined, row.jiraStatus);
          continue;
        }
        statusUsed.add(lower(row.jiraStatus));
        const makeDefault = !!row.isCreationDefault && !hasDefault;
        if (makeDefault) hasDefault = true;
        f.statusMappings.push({ ...row, freshStatus: String(row.freshStatus), isCreationDefault: makeDefault, isCustom: false, _auto: true });
        added.statuses++;
      }

      const priorityUsed = new Set(f.priorityMappings.map(r => lower(r.jiraPriority)));
      for (const row of result.priorityMappings || []) {
        if (priorityUsed.has(lower(row.jiraPriority))) {
          localSkip('priority', undefined, row.jiraPriority);
          continue;
        }
        priorityUsed.add(lower(row.jiraPriority));
        f.priorityMappings.push({ ...row, freshPriority: Number(row.freshPriority), isCustom: false, _auto: true });
        added.priorities++;
      }
      return { added, skipped };
    },

    async autoMapWizard(): Promise<void> {
      if (this.isAutoMapping) return;
      const f = this.wizardForm;
      const missing: string[] = [];
      if (!f.jiraConnectionId) missing.push('Jira connection');
      if (!f.freshConnectionId) missing.push('Freshworks connection');
      if (!f.jiraProjectKey?.trim()) missing.push('Jira project key');
      if (!f.jiraIssueType?.trim()) missing.push('Jira issue type');
      if (missing.length) {
        this.notify('Auto-map needs: ' + missing.join(', '), 'error');
        return;
      }
      this.isAutoMapping = true;
      const request = {
        jiraConnectionId: f.jiraConnectionId,
        freshConnectionId: f.freshConnectionId,
        jiraProjectKey: f.jiraProjectKey!.trim(),
        jiraIssueType: f.jiraIssueType!.trim(),
        direction: f.direction,
        ...(f.freshWorkspaceId ? { freshWorkspaceId: f.freshWorkspaceId } : {})
      };
      try {
        const res = await api.request('/api/integrations/auto-map', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(request)
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.error || err.message || 'Auto-map failed');
        }
        const result = await res.json();
        // The user may have switched rule, connection, workspace or project while the request ran.
        const now = this.wizardForm;
        if (now !== f || now.jiraConnectionId !== request.jiraConnectionId || now.freshConnectionId !== request.freshConnectionId
          || (now.freshWorkspaceId || undefined) !== request.freshWorkspaceId
          || now.jiraProjectKey?.trim() !== request.jiraProjectKey || now.jiraIssueType?.trim() !== request.jiraIssueType) return;
        const { added, skipped } = this.mergeAutoMap(result);
        this.autoMapSkipped = skipped;
        this.notify(`Auto-map added ${added.fields} fields, ${added.statuses} statuses, ${added.priorities} priorities; ${skipped.length} skipped`);
      } catch (e) {
        this.notify((e as Error).message, 'error');
      } finally {
        this.isAutoMapping = false;
      }
    },

    openWizardEdit(item: IntegrationRule): void {
      this.wizardForm = JSON.parse(JSON.stringify(item));
      // Integrations created before connections existed have none assigned.
      this.wizardForm.jiraConnectionId = this.wizardForm.jiraConnectionId || '';
      this.wizardForm.freshConnectionId = this.wizardForm.freshConnectionId || '';
      if (this.wizardForm.technicalSignaturesEnabled === undefined) this.wizardForm.technicalSignaturesEnabled = true;
      if (!this.wizardForm.jiraUnflaggedCommentVisibility) this.wizardForm.jiraUnflaggedCommentVisibility = 'INTERNAL';
      if (!this.wizardForm.freshResolveFields) this.wizardForm.freshResolveFields = [];
      if (this.wizardForm.freshBypassMandatoryOnResolve === undefined) this.wizardForm.freshBypassMandatoryOnResolve = false;
      if (!this.wizardForm.jiraTransitionFields) this.wizardForm.jiraTransitionFields = [];
      this.wizardForm.jiraTransitionPaths = (this.wizardForm.jiraTransitionPaths || []).map(row => ({ ...row, via: Array.isArray(row.via) ? row.via : [] }));
      if (!this.wizardForm.freshClosedStatuses) this.wizardForm.freshClosedStatuses = [];
      if (!this.wizardForm.onRemoteDelete) this.wizardForm.onRemoteDelete = 'MARK_MISSING';
      const close = item.remoteDeleteClose;
      this.wizardForm.remoteDeleteClose = { jiraStatus: close?.jiraStatus || '', freshStatus: String(close?.freshStatus || ''), addNote: !!close?.addNote };
      if (!this.wizardForm.onCommentDelete) this.wizardForm.onCommentDelete = 'IGNORE';
      delete this.wizardForm.group;
      if (this.wizardForm.workingOnWeekends === undefined) this.wizardForm.workingOnWeekends = true;
      // The schedule controls (JFSHD-112): '' is UTC; a rule without workingDays shows the days workingOnWeekends gives it.
      this.wizardForm.scheduleTimezone = this.wizardForm.scheduleTimezone || '';
      this.wizardForm.workingDays = effectiveWorkingDays(this.wizardForm);
      this.wizardForm.holidayDates = Array.isArray(this.wizardForm.holidayDates) ? [...this.wizardForm.holidayDates].sort() : [];
      if (this.wizardForm.pollingIntervalSeconds === undefined) this.wizardForm.pollingIntervalSeconds = 120;
      if (this.wizardForm.resyncChecks === undefined) this.wizardForm.resyncChecks = false;
      this.wizardForm.linkedSweep = { activeEnabled: true, activeIntervalMinutes: 15, closedEnabled: true, closedIntervalMinutes: 1440, ...this.wizardForm.linkedSweep };
      if (!this.wizardForm.statusMappings) this.wizardForm.statusMappings = [];
      if (!this.wizardForm.priorityMappings) this.wizardForm.priorityMappings = [];
      if (!this.wizardForm.userSync) this.wizardForm.userSync = { autoMapByEmail: true, userMappings: [] };
      if (!this.wizardForm.issueLinking) this.wizardForm.issueLinking = { syncRemoteLinks: true };
      if (!this.wizardForm.subtaskSync) this.wizardForm.subtaskSync = { enabled: false, jiraSubtaskTypeName: 'Sub-task' };
      // Unset means both directions to the engine; the select shows it as such.
      if (!this.wizardForm.subtaskSync.direction) this.wizardForm.subtaskSync.direction = 'BIDIRECTIONAL';
      if (!Array.isArray(this.wizardForm.userSync.userMappings)) this.wizardForm.userSync.userMappings = [];
      // The engine reads a missing flag as on (pairing) or off (public attachments only); the checkboxes need a boolean.
      if (this.wizardForm.pairingCommentEnabled === undefined) this.wizardForm.pairingCommentEnabled = true;
      if (this.wizardForm.syncOnlyPublicAttachments === undefined) this.wizardForm.syncOnlyPublicAttachments = false;
      if (!this.wizardForm.fieldMappings) this.wizardForm.fieldMappings = [];
      this.wizardForm.triggerFilters = this.normalizeTriggerFilters(this.wizardForm.triggerFilters);
      // Unset formatting settings become the empty objects the inputs bind to; the save reads those as unset again.
      if (!this.wizardForm.titleTemplates) this.wizardForm.titleTemplates = {};
      if (!this.wizardForm.commentHeaderTemplates) this.wizardForm.commentHeaderTemplates = {};
      if (!this.wizardForm.labelTagFilter) this.wizardForm.labelTagFilter = { mode: '', patterns: [] };

      this.resetWizardMetadata();
      this.freshClosedStatusInput = '';
      this.holidayDateInput = '';
      this.wizardChangeNote = '';
      this.wizardVisibilityOpen = false;
      this.wizardMappingView = 'table';
      this.wizardDiagramEvent = 'update';
      this.wizardDiagramSelectedId = '';
      this.wizardDiagramFocusId = '';
      this.loadWizardOrganization(item.id);
      this.scheduleClock = Date.now();
      this.appliedTemplateId = '';
      this.wizardDuplicate = false;
      this.wizardLoadedJiraConnectionId = this.wizardForm.jiraConnectionId;
      this.wizardLoadedFreshConnectionId = this.wizardForm.freshConnectionId;
      this.wizardTab = 'general';
      this.wizardOpen = true;
      void this.fetchConnections();
      this.loadWizardJiraMetadata();
      void this.loadSchemaMetadata(this.wizardForm.jiraProjectKey);
      this.wizardBaseline = this.wizardSnapshot();
    },

    /** The "Field mappings" stage tab: shows the stage and loads the field lists of the form's Jira project. */
    openWizardFieldsStage(): Promise<void> {
      this.wizardTab = 'fields';
      return this.loadSchemaMetadata(this.wizardForm.jiraProjectKey);
    },

    /**
     * Opens the editor on a copy of a rule, normalised like an edit: a new rule (no id or timestamps, so the save creates
     * one) named "<name> (copy)" and disabled, with the same connections, project, mappings and filters. Ignored records
     * belong to the original rule and are not copied, and neither is the config slug: it is unique, so the copy's save
     * would be refused. The copy keeps the source rule's folder and tags.
     */
    openWizardDuplicate(item: IntegrationRule): void {
      this.openWizardEdit(item);
      delete this.wizardForm.id;
      delete this.wizardForm.createdAt;
      delete this.wizardForm.updatedAt;
      delete this.wizardForm.slug;
      this.wizardForm.name = `${item.name} (copy)`;
      this.wizardForm.enabled = false;
      this.wizardDuplicate = true;
      this.wizardBaseline = this.wizardSnapshot();
    },

    /** Drops metadata loaded for another connection so the pickers never show stale lists. */
    resetWizardMetadata(): void {
      this.jiraProjects = [];
      this.jiraProjectsTruncated = false;
      this.jiraIssueTypes = [];
      this.globalJiraIssueTypes = [];
      this.jiraStatuses = [];
      this.jiraIssueTypeStatuses = {};
      this.jiraIssueTypeStatusesKey = '';
      this.globalJiraStatuses = [];
      this.jiraPriorities = [];
      this.jiraFields = [];
      this.freshFields = [];
      this.freshTicketTypes = [];
      this.freshDepartments = [];
      this.freshGroups = [];
      this.freshCompanies = [];
      this.freshProducts = [];
      this.freshWorkspaces = [];
      this.freshListsTruncated = [];
      this.freshStatuses = [];
      this.jiraAssignableUsers = [];
      this.jiraAssignableUsersTruncated = false;
      this.freshAgents = [];
      this.autoMapSkipped = [];
      this.isAutoMapping = false;
      this.jiraCreateMeta = null;
      this.wizardRequests = { project: IDLE_REQUEST, createMeta: IDLE_REQUEST, fresh: IDLE_REQUEST };
      // A late JQL test answer of the rule opened before is dropped.
      this.jqlTest = null;
      this.jqlTestLoading = false;
      this.jqlTestSeq++;
    },

    loadWizardJiraMetadata(): void {
      void this.fetchJiraProjects();
      void this.fetchGlobalJiraIssueTypes();
      void this.fetchGlobalJiraStatuses();
      void this.fetchJiraPriorities();
    },

    onWizardJiraConnectionChange(): void {
      const previous = this.wizardLoadedJiraConnectionId;
      this.wizardLoadedJiraConnectionId = this.wizardForm.jiraConnectionId;
      this.jiraProjects = [];
      this.jiraProjectsTruncated = false;
      this.jiraIssueTypes = [];
      this.globalJiraIssueTypes = [];
      this.jiraStatuses = [];
      this.jiraIssueTypeStatuses = {};
      this.jiraIssueTypeStatusesKey = '';
      this.globalJiraStatuses = [];
      this.jiraPriorities = [];
      this.jiraFields = [];
      this.jiraAssignableUsers = [];
      this.jiraAssignableUsersTruncated = false;
      this.jiraCreateMeta = null;
      this.wizardRequests.project = this.wizardRequests.createMeta = IDLE_REQUEST;
      // Projects belong to one Jira site; assigning a first connection to a legacy rule keeps its project.
      if (previous) {
        this.wizardForm.jiraProjectKey = '';
        this.wizardForm.jiraIssueType = '';
      }
      this.loadWizardJiraMetadata();
      if (this.wizardForm.jiraProjectKey) void this.loadJiraProjectDetails(this.wizardForm.jiraProjectKey);
    },

    onWizardFreshConnectionChange(): void {
      const previous = this.wizardLoadedFreshConnectionId;
      this.wizardLoadedFreshConnectionId = this.wizardForm.freshConnectionId;
      this.freshFields = [];
      this.freshTicketTypes = [];
      this.freshDepartments = [];
      this.freshGroups = [];
      this.freshCompanies = [];
      this.freshProducts = [];
      this.freshWorkspaces = [];
      this.freshListsTruncated = [];
      this.freshStatuses = [];
      this.freshAgents = [];
      this.wizardRequests.fresh = IDLE_REQUEST;
      // Types, departments, groups, companies, products and workspaces belong to one instance; assigning a first connection to a legacy rule keeps them.
      if (previous) {
        this.wizardForm.freshTicketType = '';
        this.wizardForm.freshDepartmentId = '';
        this.wizardForm.freshGroupId = '';
        this.wizardForm.freshCompanyId = '';
        this.wizardForm.freshProductId = '';
        this.wizardForm.freshWorkspaceId = '';
      }
      void this.loadSchemaMetadata();
    },

    /** Freshservice groups, custom fields and their choices belong to one workspace: the group is cleared and the lists are read again. */
    onWizardFreshWorkspaceChange(): void {
      this.freshFields = [];
      this.freshTicketTypes = [];
      this.freshGroups = [];
      this.freshStatuses = [];
      this.wizardRequests.fresh = IDLE_REQUEST;
      // The groups' truncated note belonged to the old workspace; the other lists are the account's and keep theirs.
      this.freshListsTruncated = this.freshListsTruncated.filter((list: string) => list !== 'groups');
      this.wizardForm.freshGroupId = '';
      void this.loadSchemaMetadata();
    },
  } satisfies ThisType<App>;
}
