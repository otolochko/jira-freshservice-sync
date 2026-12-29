import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { MaintenanceHold, MaintenanceResumeMode, MaintenanceWindow, MaintenanceWindowPreview, MaintenanceWindowRequest, MaintenanceWindowTimeError } from '../dto.js';
import { isValidTimeZone, localTime, utcOffset } from '../../services/sync/scheduleHelper.js';
import { plural } from './confirm.js';

const URL_BASE = '/api/settings/maintenance/windows';

/** The inline form of a window; `id` null plans a new one. */
export interface MaintenanceWindowForm {
  open: boolean;
  id: string | null;
  /** The edited window has started: its start and what it applies to are fixed, and its start is not sent. */
  started: boolean;
  /** The stored bounds of the edited window (ISO 8601 UTC), '' for a new one, and whether its end was typed over. */
  startsAt: string;
  endsAt: string;
  endEdited: boolean;
  /** '' = every rule. */
  connectionId: string;
  /** `YYYY-MM-DDTHH:mm` on the clock of `timezone`; the offsets settle a time that occurs twice. */
  start: string;
  end: string;
  startOffset: string;
  endOffset: string;
  timezone: string;
  resumeMode: MaintenanceResumeMode;
  reason: string;
  busy: boolean;
  error: string;
  errorField: '' | 'start' | 'end' | 'timezone' | 'reason';
  choices: NonNullable<MaintenanceWindowTimeError['choices']>;
  /** What the server would store and hold, and the request body it answered; null until checked and after a change. */
  preview: MaintenanceWindowPreview | null;
  checked: string;
}

const emptyForm = (): MaintenanceWindowForm => ({
  open: false, id: null, started: false, startsAt: '', endsAt: '', endEdited: false, connectionId: '', start: '', end: '', startOffset: '', endOffset: '',
  timezone: 'UTC', resumeMode: 'AUTO', reason: '', busy: false, error: '', errorField: '', choices: [], preview: null, checked: ''
});

/** `YYYY-MM-DDTHH:mm` of an instant on the clock of `zone`, as a datetime-local input holds it. */
function clockIn(at: Date, zone: string): string {
  const local = localTime(at, zone);
  return local.dateKey + 'T' + String(local.hour).padStart(2, '0') + ':' + String(local.minute).padStart(2, '0');
}

/** The state of a listed window now: the list can be older than the start of the window it shows. */
function stateNow(item: MaintenanceWindow): MaintenanceWindow['state'] {
  return item.state === 'UPCOMING' && Date.parse(item.startsAt) <= Date.now() ? 'ACTIVE' : item.state;
}

function browserTimeZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return isValidTimeZone(zone) ? zone : 'UTC';
  } catch (_e) { return 'UTC'; }
}

/**
 * The planned maintenance windows: what holds sync now (from the health report, on every tab) and the list and form of
 * the Settings tab. Which rules a window holds is the server's answer; connections are never matched here.
 */
export function maintenanceWindowsPart(api: ApiClient) {
  return {
    maintenanceWindowList: [] as MaintenanceWindow[],
    maintenanceWindowsLoaded: false,
    maintenanceWindowsError: '',
    maintenanceWindowsSeq: 0,
    maintenanceWindowForm: emptyForm(),
    /** Drops the answer of a check or a save whose form was changed, closed or replaced. */
    maintenanceWindowFormSeq: 0,
    /** The id of the window being ended, '' when none is. */
    maintenanceWindowEnding: '',

    get maintenanceWindowsInEffect(): MaintenanceWindow[] {
      return this.health?.maintenanceWindows || [];
    },

    /** Every rule is held: the manual pause, or a window in effect for every rule. */
    get syncHeld(): boolean {
      return this.maintenancePaused || this.maintenanceWindowsInEffect.some(item => item.connection === null);
    },

    /** The enabled rules the windows in effect hold, each counted once. */
    get maintenanceHeldRuleCount(): number {
      return new Set(this.maintenanceWindowsInEffect.flatMap(item => item.rules.filter(rule => rule.enabled).map(rule => rule.id))).size;
    },

    get maintenanceActive(): boolean {
      return this.syncHeld || this.maintenanceHeldRuleCount > 0;
    },

    /** The windows in effect that hold the rule. */
    ruleWindows(ruleId: string): MaintenanceWindow[] {
      return this.maintenanceWindowsInEffect.filter(item => item.connection === null || item.rules.some(rule => rule.id === ruleId));
    },

    ruleHeld(ruleId: string): boolean {
      return this.maintenancePaused || this.ruleWindows(ruleId).length > 0;
    },

    /** The status line of the Maintenance pause card: what holds sync, or that nothing does. */
    get maintenancePauseStatus(): string {
      if (this.maintenancePaused) return 'Paused' + (this.maintenanceSince ? ' since ' + this.maintenanceSince : '');
      if (this.syncHeld) return 'Not paused, but a maintenance window holds every rule';
      if (this.maintenanceActive) return 'Not paused, but maintenance windows hold ' + plural(this.maintenanceHeldRuleCount, 'rule');
      return this.health ? 'Sync is running' : '';
    },

    /** The note of an answer whose queued job waits for maintenance. */
    heldNote(hold: MaintenanceHold): string {
      return 'It waits for maintenance: ' + hold.detail;
    },

    windowTitle(item: MaintenanceWindow): string {
      const connection = item.connection;
      return 'Maintenance window for ' + (connection ? (connection.type === 'jira' ? 'Jira' : 'Freshworks') + ' connection "' + connection.name + '"' : 'every rule');
    },

    windowStateLabel(item: MaintenanceWindow): string {
      return ({ UPCOMING: 'Planned', ACTIVE: 'In effect', AWAITING_RESUME: 'Waiting for you to resume' })[item.state];
    },

    windowStateTone(item: MaintenanceWindow): string {
      if (item.state === 'AWAITING_RESUME') return 'bg-rose-500/10 text-rose-400 border-rose-500/20';
      if (item.state === 'ACTIVE') return 'bg-amber-500/10 text-amber-400 border-amber-500/20';
      return 'bg-slate-800 text-slate-300 border-slate-700';
    },

    windowTimeText(item: MaintenanceWindow): string {
      return item.startText + ' to ' + item.endText;
    },

    /** The rules of a window or a preview by name; `everyRule` for a window without a connection. */
    windowRulesText(rules: MaintenanceWindow['rules'], everyRule: boolean): string {
      if (!rules.length) return everyRule ? 'No rule is set up yet' : 'No rule uses this connection';
      return 'Holds ' + plural(rules.length, 'rule') + ': ' + rules.map(rule => rule.name + (rule.enabled ? '' : ' (off)')).join(', ');
    },

    /** The enabled rules of a window: those that go on when it ends, and those the pause or another window in effect holds too. */
    windowHeldRules(item: MaintenanceWindow): { released: number; stillHeld: number } {
      const rules = item.rules.filter(rule => rule.enabled);
      const stillHeld = rules.filter(rule => this.maintenancePaused || this.ruleWindows(rule.id).some(other => other.id !== item.id)).length;
      return { released: rules.length - stillHeld, stillHeld };
    },

    windowWaitingText(item: MaintenanceWindow): string {
      const { released, stillHeld } = this.windowHeldRules(item);
      const waiting = released + stillHeld;
      if (waiting === 0) return 'No rule waits';
      return plural(waiting, 'rule') + (waiting === 1 ? ' waits' : ' wait')
        + (stillHeld ? ', ' + (waiting === 1 ? '' : stillHeld + ' of them ') + 'also held by the maintenance pause or another window' : '');
    },

    windowMinutesLeft(item: MaintenanceWindow): number {
      return Math.max(1, Math.ceil((Date.parse(item.endsAt) - Date.now()) / 60_000));
    },

    /** How and when the window ends: about the window only, because the pause or another window can hold the same rules longer. */
    windowEndText(item: MaintenanceWindow): string {
      const auto = item.resumeMode === 'AUTO';
      if (item.state === 'AWAITING_RESUME') return 'The planned end has passed: sync waits for you to resume it';
      if (item.state === 'UPCOMING') return auto ? 'Ends by itself' : 'Waits for you to resume it after the planned end';
      if (!item.endsSoon) return auto ? 'Ends by itself' : 'After the planned end sync stays held until you resume it';
      const left = this.windowMinutesLeft(item) + ' min';
      return auto ? 'Ends by itself in ' + left : 'The planned end is in ' + left + '; sync stays held until you resume it';
    },

    /** Why a rule of this window cannot be polled now. */
    windowBlockText(item: MaintenanceWindow): string {
      const until = item.state === 'AWAITING_RESUME' ? ' waits for you to resume sync'
        : item.resumeMode === 'MANUAL' ? ' until you resume sync (planned end ' + item.endText + ')' : ' until ' + item.endText;
      return this.windowTitle(item) + until + ': ' + item.reason;
    },

    windowEndLabel(item: MaintenanceWindow): string {
      return ({ UPCOMING: 'Cancel window', ACTIVE: 'End now', AWAITING_RESUME: 'Resume sync' })[item.state];
    },

    windowDurationText(minutes: number): string {
      const hours = Math.floor(minutes / 60);
      const rest = minutes % 60;
      if (!hours) return rest + ' min';
      return rest ? hours + ' h ' + rest + ' min' : hours + ' h';
    },

    /** The texts of the checked preview, all '' without one. */
    get windowPreview(): { starts: string; ends: string; duration: string; rules: string; sameSite: string } {
      const preview = this.maintenanceWindowForm.preview;
      if (!preview) return { starts: '', ends: '', duration: '', rules: '', sameSite: '' };
      const siblings = preview.sameSite.map(connection => connection.name).join(', ');
      return {
        starts: preview.startText,
        ends: preview.endText,
        duration: this.windowDurationText(preview.durationMinutes),
        rules: this.windowRulesText(preview.rules, !this.maintenanceWindowForm.connectionId),
        sameSite: siblings ? 'Other connections to the same site are not held: ' + siblings + '. Their rules go on calling it.' : ''
      };
    },

    /** The connections the form offers; the chosen one stays listed even when it is not among the loaded connections. */
    get windowConnectionOptions(): Array<{ id: string; label: string }> {
      const options = this.connections.map(c => ({ id: c.id, label: (c.type === 'jira' ? 'Jira: ' : 'Freshworks: ') + c.name }));
      const chosen = this.maintenanceWindowForm.connectionId;
      if (chosen && !options.some(option => option.id === chosen)) {
        const known = this.maintenanceWindowList.find(item => item.connection?.id === chosen)?.connection;
        options.push({ id: chosen, label: known ? (known.type === 'jira' ? 'Jira: ' : 'Freshworks: ') + known.name : 'Unavailable connection' });
      }
      return options;
    },

    async fetchMaintenanceWindows(): Promise<void> {
      const seq = ++this.maintenanceWindowsSeq;
      try {
        const res = await api.request(URL_BASE);
        if (seq !== this.maintenanceWindowsSeq || res.status === 401) return;
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        if (seq !== this.maintenanceWindowsSeq) return;
        this.maintenanceWindowList = data.windows || [];
        this.maintenanceWindowsLoaded = true;
        this.maintenanceWindowsError = '';
      } catch (e) {
        if (seq !== this.maintenanceWindowsSeq) return;
        console.error('Failed to load maintenance windows', e);
        this.maintenanceWindowsError = 'Failed to load maintenance windows';
      }
    },

    openWindowForm(item?: MaintenanceWindow): void {
      this.maintenanceWindowFormSeq++;
      if (!item) {
        this.maintenanceWindowForm = { ...emptyForm(), open: true, timezone: browserTimeZone() };
      } else {
        const starts = new Date(item.startsAt);
        const ends = new Date(item.endsAt);
        this.maintenanceWindowForm = {
          ...emptyForm(), open: true, id: item.id, started: stateNow(item) !== 'UPCOMING', startsAt: item.startsAt, endsAt: item.endsAt,
          connectionId: item.connection?.id ?? '', timezone: item.timezone, resumeMode: item.resumeMode, reason: item.reason,
          start: clockIn(starts, item.timezone), startOffset: utcOffset(starts, item.timezone),
          end: clockIn(ends, item.timezone), endOffset: utcOffset(ends, item.timezone)
        };
      }
      void this.$nextTick?.(() => document.getElementById(this.maintenanceWindowForm.started ? 'maintenance-window-end' : 'maintenance-window-connection')?.focus());
    },

    closeWindowForm(): void {
      this.maintenanceWindowFormSeq++;
      this.maintenanceWindowForm = emptyForm();
      this.focusWindowControl('plan');
    },

    /** Focuses a control of the card by the end of its id; with `ifLost` only when the control that had the focus is gone. */
    focusWindowControl(name: string, ifLost = false): void {
      void this.$nextTick?.(() => {
        if (!ifLost || !document.activeElement || document.activeElement === document.body) document.getElementById('maintenance-window-' + name)?.focus();
      });
    },

    /** A change of a field: the checked preview, the error and the choices no longer describe the form. */
    windowFieldChanged(field: 'connectionId' | 'start' | 'end' | 'timezone' | 'resumeMode' | 'reason'): void {
      const form = this.maintenanceWindowForm;
      this.maintenanceWindowFormSeq++;
      form.busy = false;
      form.preview = null;
      form.error = '';
      form.errorField = '';
      form.choices = [];
      if (field === 'start' || field === 'timezone') form.startOffset = '';
      if (field === 'end' || field === 'timezone') form.endOffset = '';
      if (field === 'end') form.endEdited = true;
      // The bounds of a started window are instants: they are shown on the clock of the chosen zone, the end unless it was typed over.
      const zone = form.timezone.trim();
      if (field === 'timezone' && form.started && isValidTimeZone(zone)) {
        form.start = clockIn(new Date(form.startsAt), zone);
        if (!form.endEdited) {
          form.end = clockIn(new Date(form.endsAt), zone);
          form.endOffset = utcOffset(new Date(form.endsAt), zone);
        }
      }
    },

    windowRequestBody(): MaintenanceWindowRequest {
      const form = this.maintenanceWindowForm;
      return {
        connectionId: form.connectionId || null,
        ...(form.started ? {} : { start: form.start, ...(form.startOffset ? { startOffset: form.startOffset } : {}) }),
        end: form.end,
        ...(form.endOffset ? { endOffset: form.endOffset } : {}),
        timezone: form.timezone.trim(),
        resumeMode: form.resumeMode,
        reason: form.reason.trim()
      };
    },

    /** Shows a refusal in the form; a time that occurs twice comes with its two readings. */
    showWindowRefusal(data: Partial<MaintenanceWindowTimeError> & { details?: { fields?: Record<string, string[]> } }, fallback: string): void {
      const form = this.maintenanceWindowForm;
      const fields = Object.entries(data.details?.fields || {}).map(([name, messages]) => name + ': ' + messages.join(', ')).join('; ');
      form.preview = null;
      form.error = fields || data.error || fallback;
      form.errorField = data.field || '';
      form.choices = data.field ? data.choices || [] : [];
      if (data.field) this.focusWindowControl(data.field);
    },

    /** Asks what the form would store and hold; stores nothing. */
    async checkWindow(): Promise<void> {
      const form = this.maintenanceWindowForm;
      if (!form.open || form.busy) return;
      // What the server would only call an invalid request body.
      const invalid = !isValidTimeZone(form.timezone.trim()) ? { field: 'timezone' as const, error: 'Enter an IANA time zone name such as Europe/Kyiv or UTC' }
        : !form.reason.trim() ? { field: 'reason' as const, error: 'Enter a reason' } : null;
      if (invalid) {
        Object.assign(form, { preview: null, choices: [], error: invalid.error, errorField: invalid.field });
        this.focusWindowControl(invalid.field);
        return;
      }
      const seq = ++this.maintenanceWindowFormSeq;
      Object.assign(form, { busy: true, error: '', errorField: '', choices: [], preview: null });
      const body = this.windowRequestBody();
      try {
        const res = await api.request(URL_BASE + '/preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(form.id ? { ...body, id: form.id } : body)
        });
        const data = await res.json().catch(() => ({}));
        if (seq !== this.maintenanceWindowFormSeq) return;
        form.busy = false;
        if (!res.ok) { this.showWindowRefusal(data, 'Check failed (HTTP ' + res.status + ')'); return; }
        form.preview = data;
        form.checked = JSON.stringify(body);
        this.focusWindowControl('save', true);
      } catch (e) {
        if (seq !== this.maintenanceWindowFormSeq) return;
        form.busy = false;
        form.error = (e as Error).message;
      }
    },

    /** One of the two readings of a repeated local time, then checks again. */
    async chooseWindowOffset(offset: string): Promise<void> {
      const form = this.maintenanceWindowForm;
      if (form.errorField === 'start') form.startOffset = offset;
      else if (form.errorField === 'end') form.endOffset = offset;
      else return;
      await this.checkWindow();
    },

    /** Stores the form, only as it was checked. */
    async saveWindow(): Promise<void> {
      const form = this.maintenanceWindowForm;
      if (!form.open || form.busy || !form.preview) return;
      const body = JSON.stringify(this.windowRequestBody());
      if (body !== form.checked) { form.preview = null; return; }
      const seq = ++this.maintenanceWindowFormSeq;
      const id = form.id;
      form.busy = true;
      form.error = '';
      try {
        const res = await api.request(id ? URL_BASE + '/' + encodeURIComponent(id) : URL_BASE, {
          method: id ? 'PUT' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          if (seq !== this.maintenanceWindowFormSeq) return;
          form.busy = false;
          this.showWindowRefusal(data, 'Save failed (HTTP ' + res.status + ')');
          return;
        }
        if (seq === this.maintenanceWindowFormSeq) this.closeWindowForm();
        this.notify(id ? 'Maintenance window saved' : 'Maintenance window planned');
        await Promise.all([this.fetchMaintenanceWindows(), this.fetchHealth()]);
      } catch (e) {
        if (seq !== this.maintenanceWindowFormSeq) return;
        form.busy = false;
        form.error = (e as Error).message;
      }
    },

    /** Cancels a planned window, or ends one in effect, after a confirmation. */
    async endWindow(item: MaintenanceWindow): Promise<void> {
      if (this.maintenanceWindowEnding) return;
      const state = stateNow(item);
      const upcoming = state === 'UPCOMING';
      const { released, stillHeld } = this.windowHeldRules(item);
      if (!await this.askConfirm({
        title: upcoming ? 'Cancel maintenance window' : state === 'ACTIVE' ? 'End maintenance window' : 'Resume sync',
        message: this.windowTitle(item) + ', ' + this.windowTimeText(item) + ': ' + item.reason,
        details: [
          ...(upcoming ? ['This window will hold nothing']
            : released ? [plural(released, 'rule') + (released === 1 ? ' goes on, on its own operating schedule' : ' go on, each on its own operating schedule')] : stillHeld ? [] : ['No enabled rule waits for this window']),
          ...(!upcoming && stillHeld ? [plural(stillHeld, 'rule') + (stillHeld === 1 ? ' stays' : ' stay') + ' held by the maintenance pause or another window'] : []),
          'The manual pause, other maintenance windows and provider rate limits stay as they are'
        ],
        confirmLabel: this.windowEndLabel({ ...item, state }),
        cancelLabel: upcoming ? 'Keep window' : 'Cancel'
      })) return;
      this.maintenanceWindowEnding = item.id;
      try {
        const res = await api.request(URL_BASE + '/' + encodeURIComponent(item.id) + '/end', { method: 'POST' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Failed to end the maintenance window (HTTP ' + res.status + ')');
        if (this.maintenanceWindowForm.id === item.id) this.closeWindowForm();
        this.notify(data.result === 'CANCELLED' ? 'Maintenance window cancelled' : 'Maintenance window ended');
      } catch (e) {
        this.notify((e as Error).message, 'error');
      } finally { this.maintenanceWindowEnding = ''; }
      await Promise.all([this.fetchMaintenanceWindows(), this.fetchHealth()]);
      // The row or banner with the button that had the focus is gone.
      this.focusWindowControl('plan', true);
      if (this.tab === 'inbox') void this.fetchInbox();
    },
  } satisfies ThisType<App>;
}
