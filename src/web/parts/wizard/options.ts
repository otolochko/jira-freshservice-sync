import type { App } from '../../app.js';
import type { FreshStatus, IdName, RuleTemplate } from './types.js';

/** A choice of an interval select. */
export interface IntervalOption {
  value: number;
  label: string;
}

/** The header each side writes when its comment header is Default (src/services/sync/commentSync.ts). */
const DEFAULT_COMMENT_HEADERS = { freshNote: '[Jira | {{author}}]:', jiraComment: '[Freshworks | {{author}}]:' } as const;

/** Choices of the rule editor: Freshworks routing options, polling and linked-sweep intervals. */
export function wizardOptionsPart() {
  return {
    get wizardFreshPlatform(): string { return this.connectionById(this.wizardForm.freshConnectionId)?.config?.platform || ''; },
    /** The rule templates to offer: all while the connection's platform is unknown, else those that suit it. */
    get wizardRuleTemplates(): RuleTemplate[] {
      const platform = this.wizardFreshPlatform;
      return !platform ? this.ruleTemplates : this.ruleTemplates.filter((t: RuleTemplate) => !t.platforms || (t.platforms as string[]).includes(platform));
    },
    get wizardFreshTicketTypeOptions(): string[] {
      // Hardcoded fallback is Freshservice-only; Freshdesk types differ per instance.
      const fallback = this.wizardFreshPlatform === 'freshservice' ? ['Incident', 'Service Request'] : [];
      const options: string[] = this.freshTicketTypes.length > 0 ? [...this.freshTicketTypes] : fallback;
      const current = String(this.wizardForm.freshTicketType ?? '').trim();
      if (current && !options.some(o => o.toLowerCase() === current.toLowerCase())) {
        options.push(this.wizardForm.freshTicketType as string);
      }
      return options;
    },
    get wizardFreshName(): string {
      const platform = this.wizardFreshPlatform;
      return platform === 'freshdesk' ? 'Freshdesk' : (platform === 'freshservice' ? 'Freshservice' : 'Freshworks');
    },
    /** True when metadata is loaded and the saved ticket type is not one of the instance's types. */
    get wizardFreshTicketTypeUnavailable(): boolean {
      const current = String(this.wizardForm.freshTicketType ?? '').trim().toLowerCase();
      return this.freshTicketTypes.length > 0 && current !== '' && !this.freshTicketTypes.some((t: string) => String(t).toLowerCase() === current);
    },
    get wizardFreshDepartmentOptions(): IdName[] {
      return this.withCurrentIdOption(this.freshDepartments, this.wizardForm.freshDepartmentId);
    },
    get wizardFreshCompanyOptions(): IdName[] {
      return this.withCurrentIdOption(this.freshCompanies, this.wizardForm.freshCompanyId);
    },
    get wizardFreshProductOptions(): IdName[] {
      return this.withCurrentIdOption(this.freshProducts, this.wizardForm.freshProductId);
    },
    get wizardFreshWorkspaceOptions(): IdName[] {
      return this.withCurrentIdOption(this.freshWorkspaces, this.wizardForm.freshWorkspaceId);
    },
    /** What a rule without a workspace reads: `Primary workspace (IT)`, without the name until it is loaded. */
    get wizardFreshPrimaryWorkspaceLabel(): string {
      const primary = this.freshWorkspaces.find(w => w.primary === true);
      return 'Primary workspace' + (primary ? ' (' + primary.name + ')' : '');
    },
    /** The comment header choice of one side: DEFAULT (unset), NONE (false) or CUSTOM (a template). */
    commentHeaderMode(side: 'freshNote' | 'jiraComment'): 'DEFAULT' | 'NONE' | 'CUSTOM' {
      const value = this.wizardForm.commentHeaderTemplates[side];
      return value === undefined ? 'DEFAULT' : value === false ? 'NONE' : 'CUSTOM';
    },
    /** Sets the comment header choice of one side; Custom starts from the default header, so it is edited rather than typed. */
    setCommentHeaderMode(side: 'freshNote' | 'jiraComment', mode: string): void {
      const headers = this.wizardForm.commentHeaderTemplates;
      if (mode === 'NONE') headers[side] = false;
      else if (mode === 'CUSTOM') { if (typeof headers[side] !== 'string') headers[side] = DEFAULT_COMMENT_HEADERS[side]; }
      else delete headers[side];
    },
    pollingIntervalPresets: [30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 21600, 43200, 86400],

    /** Formats whole seconds as "1 hour 30 minutes" (no days unit). */
    formatPollingInterval(seconds: number): string {
      const total = Math.floor(Number(seconds));
      const parts: string[] = [];
      const unit = (n: number, name: string) => `${n} ${name}${n === 1 ? '' : 's'}`;
      const h = Math.floor(total / 3600);
      const m = Math.floor((total % 3600) / 60);
      const s = total % 60;
      if (h) parts.push(unit(h, 'hour'));
      if (m) parts.push(unit(m, 'minute'));
      if (s) parts.push(unit(s, 'second'));
      return parts.join(' ');
    },

    /** Preset intervals plus the rule's current value when it is a valid non-preset one. */
    // Linked-record sweep intervals in minutes. 0 in the active list stands for resyncChecks (every polling cycle).
    activeSweepPresets: [15, 30, 60, 120, 360, 720, 1440],
    closedSweepPresets: [15, 60, 360, 720, 1440, 4320, 10080],

    formatSweepInterval(minutes: number): string {
      return minutes > 1440 && minutes % 1440 === 0 ? (minutes / 1440) + ' days' : this.formatPollingInterval(minutes * 60);
    },

    sweepIntervalOptions(presets: number[], current: number, fallback: number): IntervalOption[] {
      const options = presets.map(value => ({
        value,
        label: value === fallback ? `${this.formatSweepInterval(value)} (default)` : this.formatSweepInterval(value)
      }));
      if (Number.isInteger(current) && current >= 1 && current <= 10080 && !presets.includes(current)) {
        const custom = { value: current, label: `${this.formatSweepInterval(current)} (custom)` };
        const idx = options.findIndex(o => o.value > current);
        options.splice(idx === -1 ? options.length : idx, 0, custom);
      }
      return options;
    },

    get activeSweepOptions(): IntervalOption[] {
      return [{ value: 0, label: 'Every check' },
        ...this.sweepIntervalOptions(this.activeSweepPresets, Number(this.wizardForm?.linkedSweep?.activeIntervalMinutes), 15)];
    },

    get closedSweepOptions(): IntervalOption[] {
      return this.sweepIntervalOptions(this.closedSweepPresets, Number(this.wizardForm?.linkedSweep?.closedIntervalMinutes), 1440);
    },

    get activeSweepChoice(): number {
      return this.wizardForm?.resyncChecks ? 0 : Number(this.wizardForm?.linkedSweep?.activeIntervalMinutes);
    },

    set activeSweepChoice(value: number) {
      this.wizardForm.resyncChecks = Number(value) === 0;
      if (Number(value) > 0) this.wizardForm.linkedSweep.activeIntervalMinutes = Number(value);
    },

    get pollingIntervalOptions(): IntervalOption[] {
      const options = this.pollingIntervalPresets.map(value => ({
        value,
        label: value === 120 ? `${this.formatPollingInterval(value)} (default)` : this.formatPollingInterval(value)
      }));
      const current = Number(this.wizardForm?.pollingIntervalSeconds);
      if (Number.isInteger(current) && current >= 30 && current <= 86400 && !this.pollingIntervalPresets.includes(current)) {
        const custom = { value: current, label: `${this.formatPollingInterval(current)} (custom)` };
        const idx = options.findIndex(o => o.value > current);
        options.splice(idx === -1 ? options.length : idx, 0, custom);
      }
      return options;
    },

    /**
     * The checkboxes of "Custom statuses counted as closed": the connection's custom statuses (code 6 and up) and every
     * saved code that is not among them, so it can be unchecked; sorted by code.
     */
    get wizardFreshClosedStatusOptions(): FreshStatus[] {
      const loaded = this.freshStatuses.length > 0;
      const options = this.freshStatuses.filter(s => s.id >= 6);
      for (const value of this.wizardForm.freshClosedStatuses || []) {
        const code = Number(value);
        if (Number.isInteger(code) && !options.some(o => o.id === code)) options.push({ id: code, name: 'Status ' + code + (loaded ? ' (not found)' : '') });
      }
      return options.sort((a, b) => a.id - b.id);
    },
    get wizardFreshGroupOptions(): IdName[] {
      return this.withCurrentIdOption(this.freshGroups, this.wizardForm.freshGroupId);
    },
    /** Copies an id/name list and appends the saved id when it is not in the list, so it is never lost. */
    withCurrentIdOption(list: IdName[], value: unknown): IdName[] {
      const options = [...list];
      if (value !== '' && value !== null && value !== undefined && !options.some(o => o.id === Number(value))) {
        options.push({ id: Number(value), name: 'ID ' + value + ' (not found)' });
      }
      return options;
    },
    /** `:selected` of a numeric option: its value equals the stored choice read as a number (`Number(stored)`). */
    optionMatchesNumber(value: unknown, stored: unknown): boolean {
      return value === Number(stored);
    },
    /** `:selected` of an option whose stored choice may be a number or a string: both compared as text. */
    optionMatchesText(value: unknown, stored: unknown): boolean {
      return String(value) === String(stored);
    },
    /** `@change` of the labels ⟷ tags filter mode: turning the filter on starts with one blank pattern to fill in. */
    onLabelTagFilterModeChange(mode: string): void {
      if (mode && !this.wizardForm.labelTagFilter.patterns.length) this.wizardForm.labelTagFilter.patterns.push('');
    },
  } satisfies ThisType<App>;
}
