import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { RoutingCheckResult, RoutingCheckRule, RoutingCheckStep, RoutingHolder, RoutingOutcome } from '../dto.js';
import { plural } from './confirm.js';

const OUTCOMES: Record<RoutingOutcome, { label: string; tone: string }> = {
  LINKED: { label: 'Owns the pair', tone: 'bg-blue-500/10 text-blue-400 border border-blue-500/20' },
  CREATING: { label: 'Creating', tone: 'bg-blue-500/10 text-blue-400 border border-blue-500/20' },
  MATCH: { label: 'Matches', tone: 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20' },
  HELD: { label: 'Matches, held', tone: 'bg-amber-500/10 text-amber-400 border border-amber-500/20' },
  EXCLUDED: { label: 'Excluded after unlink', tone: 'bg-amber-500/10 text-amber-400 border border-amber-500/20' },
  UNKNOWN: { label: 'Not checked', tone: 'bg-amber-500/10 text-amber-400 border border-amber-500/20' },
  NO_MATCH: { label: 'Does not match', tone: 'bg-slate-800 text-slate-400 border border-slate-700' },
};

const STEPS: Record<RoutingCheckStep['result'], { word: string; icon: string }> = {
  PASSED: { word: 'Passed', icon: 'icon-check text-emerald-400' },
  FAILED: { word: 'Failed', icon: 'icon-x text-rose-400' },
  UNKNOWN: { word: 'Unknown', icon: 'icon-circle-question-mark text-amber-400' },
  NOT_RUN: { word: 'Not checked', icon: 'icon-circle-dashed text-slate-400' },
};

/** The left padding of a filter line by its depth; deeper groups keep the last one. */
const INDENTS = ['pl-0', 'pl-4', 'pl-8', 'pl-12'];

/** The headline of a result: what the rules together mean for the record. It never names a winner of an overlap. */
export interface RoutingHeadline {
  tone: 'warning' | 'info' | 'ok' | 'none';
  text: string;
}

const nameOf = (row: RoutingCheckRule): string => row.name || 'Unnamed integration';
const names = (rows: RoutingCheckRule[]): string => rows.map(nameOf).join(', ');

/** One pair or unfinished creation of the record, with the connection it went through. */
function holderText({ record }: RoutingCheckResult, holder: RoutingHolder): string {
  const other = (record.system === 'jira' ? 'Freshworks ticket ' : 'Jira issue ') + holder.counterpart;
  const by = 'rule ' + holder.integrationName + ' through ' + holder.connection.name;
  const text = holder.kind === 'LINK' ? 'This record is already linked to ' + other + ' by ' + by + '.'
    : holder.counterpart ? 'The counterpart ' + other + ' was created by ' + by + ' and is not linked yet.'
      : 'A creation of the counterpart by ' + by + ' is unfinished; its outcome is unknown.';
  return holder.siteUnknown ? text + ' That connection cannot be read, so this may be a record of another site.' : text;
}

/**
 * The routing check dialog: one Jira issue or Freshworks ticket against every rule on its site, read-only
 * (POST /api/integrations/routing-check), from Sync rules or with the rule editor's unsaved draft.
 */
export function routingCheckPart(api: ApiClient) {
  return {
    routingModalOpen: false,
    routingConnectionId: '',
    routingInput: '',
    routingLoading: false,
    routingResult: null as RoutingCheckResult | null,
    routingError: '',
    // The save body of the rule editor when the dialog checks the unsaved draft (taken when it opened); null otherwise.
    routingDraft: null as Record<string, unknown> | null,
    // Bumped by every open, run and connection change, so a late answer of an earlier check is dropped.
    routingSeq: 0,

    /** The connections the record can be read through: all of them, or for a draft its own ones whose side it reads. */
    get routingConnections(): App['connections'] {
      const draft = this.routingDraft;
      if (!draft) return this.connections;
      const ids = [
        draft.direction === 'FRESH_TO_JIRA' ? null : draft.jiraConnectionId,
        draft.direction === 'JIRA_TO_FRESH' ? null : draft.freshConnectionId,
      ];
      return this.connections.filter(c => ids.includes(c.id));
    },

    get routingIsJira(): boolean {
      return this.connectionById(this.routingConnectionId)?.type === 'jira';
    },

    openRoutingCheck(): void {
      this.routingDraft = null;
      this.showRoutingCheck(this.ruleConnectionFilter);
    },

    /** Opens the check above the rule editor for the form as Save would send it, without changing the form. */
    openDraftRoutingCheck(): void {
      if (!this.wizardDraftReady('check the rule')) return;
      this.routingDraft = this.wizardPayload();
      this.showRoutingCheck('');
    },

    /** Selects the connection used last, else `preferred`, else the first readable one, and opens the empty dialog. */
    showRoutingCheck(preferred: string): void {
      const ids = this.routingConnections.filter(c => !c.unreadable).map(c => c.id);
      this.routingConnectionId = [this.routingConnectionId, preferred].find(id => ids.includes(id)) ?? ids[0] ?? '';
      this.resetRoutingCheck();
      this.routingModalOpen = true;
    },

    /** Drops the input, the result and any check in flight; also on a change of the connection. */
    resetRoutingCheck(): void {
      this.routingSeq++;
      this.routingLoading = false;
      this.routingInput = '';
      this.routingResult = null;
      this.routingError = '';
    },

    async runRoutingCheck(): Promise<void> {
      if (this.routingLoading) return;
      const jira = this.routingIsJira;
      const connectionId = this.routingConnectionId;
      const typed = this.routingInput.trim();
      const value = jira ? typed : typed.replace(/^#/, '').trim();
      if (!connectionId || !value) return;
      const draft = this.routingDraft;
      const seq = ++this.routingSeq;
      // A late answer is dropped once a newer check ran or opened, or the dialog was closed (see runPreview).
      const current = () => seq === this.routingSeq && this.routingModalOpen && this.routingDraft === draft;
      this.routingLoading = true;
      this.routingResult = null;
      this.routingError = '';
      try {
        const res = await api.request('/api/integrations/routing-check', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ connectionId, ...(jira ? { jiraKey: value } : { freshTicketId: value }), ...(draft ? { rule: draft } : {}) })
        });
        const data = await res.json().catch(() => ({}));
        if (!current()) return;
        if (!res.ok) throw new Error(draft ? this.wizardRequestError(data, 'Check failed') : (data.error || 'Check failed'));
        this.routingResult = data;
      } catch (e) {
        if (current()) this.routingError = (e as Error).message;
      } finally {
        if (seq === this.routingSeq) this.routingLoading = false;
      }
    },

    routingName(row: RoutingCheckRule): string {
      return nameOf(row);
    },

    routingOutcomeLabel(outcome: RoutingOutcome): string {
      return OUTCOMES[outcome]?.label ?? outcome;
    },

    routingOutcomeClass(outcome: RoutingOutcome): string {
      return OUTCOMES[outcome]?.tone ?? '';
    },

    routingStepWord(result: RoutingCheckStep['result']): string {
      return STEPS[result]?.word ?? result;
    },

    routingStepIcon(result: RoutingCheckStep['result']): string {
      return STEPS[result]?.icon ?? '';
    },

    routingFilterLines(step: RoutingCheckStep): NonNullable<RoutingCheckStep['filters']> {
      return step.filters ?? [];
    },

    routingIndent(depth: number): string {
      return INDENTS[Math.min(depth, INDENTS.length - 1)];
    },

    get routingHeadline(): RoutingHeadline {
      const result = this.routingResult;
      if (!result) return { tone: 'none', text: '' };
      const matches = result.rules.filter(rule => rule.enabled && rule.outcome === 'MATCH');
      if (result.overlap) {
        return { tone: 'warning', text: matches.length + ' enabled rules match this record: ' + names(matches) + '. No rule takes precedence: the first job that runs creates the counterpart and links the record, and the other rules skip it. Narrow the conditions so that only one matches.' };
      }
      if (matches.length === 1) return { tone: 'ok', text: 'One enabled rule matches this record: ' + names(matches) + '.' };
      if (result.holders.length) {
        const pairs = result.holders.filter(holder => holder.kind === 'LINK').length;
        return { tone: pairs > 1 ? 'warning' : 'info', text: result.holders.map(holder => holderText(result, holder)).join(' ') };
      }
      const kept = result.rules.filter(rule => rule.enabled && (rule.outcome === 'HELD' || rule.outcome === 'EXCLUDED'));
      if (kept.length) return { tone: 'info', text: 'No enabled rule would create a counterpart. The conditions match, but the record is held or excluded, in: ' + names(kept) + '.' };
      if (result.rules.some(rule => rule.enabled && rule.outcome === 'UNKNOWN')) return { tone: 'none', text: 'No match among the enabled rules that could be checked.' };
      return { tone: 'none', text: 'No enabled rule matches this record.' };
    },

    get routingNotes(): string[] {
      const result = this.routingResult;
      if (!result) return [];
      const notes: string[] = [];
      const matched = result.rules.some(rule => rule.enabled && rule.outcome === 'MATCH');
      if (matched) notes.push(...result.holders.map(holder => holderText(result, holder)));
      const disabled = result.rules.filter(rule => !rule.enabled && rule.outcome === 'MATCH');
      if (disabled.length) {
        const one = disabled.length === 1;
        const effect = matched
          ? (one ? 'also matches' : 'also match') + ' and would add an overlap when enabled: '
          : 'would match when enabled: ';
        notes.push(plural(disabled.length, 'disabled rule') + ' ' + effect + names(disabled) + '.');
      }
      const unchecked = result.rules.filter(rule => rule.enabled && rule.outcome === 'UNKNOWN').length;
      if (unchecked) notes.push(plural(unchecked, 'enabled rule') + ' could not be checked, so ' + (matched ? 'there may be more matches.' : 'the record may still match.'));
      const { system, id, requestedId } = result.record;
      // A key typed in lower case is the same key, not a moved issue.
      if (system === 'jira' && id.toUpperCase() !== requestedId.toUpperCase()) notes.push('Jira returned ' + requestedId + ' as ' + id + ': the issue was moved.');
      if (result.maintenancePaused) notes.push((result.maintenance ? result.maintenance.detail : 'Sync is paused for maintenance') + '; no rule runs now.');
      return notes;
    },

    /** The state of a row's rule in words; a saved rule's comes from `ruleStateOf`, as everywhere. */
    routingRuleState(row: RoutingCheckRule): string {
      if (row.draft) return row.enabled ? 'Enabled when saved' : 'Disabled';
      const rule = this.integrations.find(item => item.id === row.integrationId);
      return rule ? this.ruleStateOf(rule).label : (row.enabled ? 'Enabled' : 'Disabled');
    },

    /** The editor stage that holds the first condition the row failed or could not check. */
    routingStageOf(row: RoutingCheckRule): 'general' | 'filters' {
      const step = row.steps.find(item => item.result === 'FAILED' || item.result === 'UNKNOWN');
      return step && step.check !== 'FILTERS' && step.check !== 'JQL' ? 'general' : 'filters';
    },

    routingCanOpen(row: RoutingCheckRule): boolean {
      return row.draft || this.integrations.some(item => item.id === row.integrationId);
    },

    routingOpenLabel(row: RoutingCheckRule): string {
      return this.routingStageOf(row) === 'general' ? 'Open general settings' : 'Open filters';
    },

    /**
     * Opens the rule editor at the row's stage; navigation only, nothing is saved. With the editor already open (a draft
     * check) another rule replaces its form only through `requestCloseWizard`, which asks about unsaved changes.
     */
    async openRoutingRule(row: RoutingCheckRule): Promise<void> {
      const stage = this.routingStageOf(row);
      if (row.draft) {
        this.routingModalOpen = false;
        this.wizardTab = stage;
        return;
      }
      const rule = this.integrations.find(item => item.id === row.integrationId);
      if (!rule) return;
      const open = () => {
        this.routingModalOpen = false;
        this.openWizardEdit(rule);
        // openWizardEdit starts at the first stage.
        this.wizardTab = stage;
      };
      if (this.wizardOpen) await this.requestCloseWizard(open);
      else open();
    },
  } satisfies ThisType<App>;
}
