import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { IntegrationRule, RuleFolder, RuleOrganization } from '../dto.js';
import {
  folderNameProblem, MAX_RULE_TAGS, normalizeFolderName, normalizeRuleTag, normalizeRuleTags, ruleTagProblem,
} from '../../services/config/ruleOrganization.js';
import { plural } from './confirm.js';

/** The two places a tag editor appears: the "Folder and tags" dialog of a rule and the General stage of the rule editor. */
export type RuleTagTarget = 'organize' | 'wizard';

/** One tag editor: the chips, the text typed after them and why the last input was refused. */
export interface RuleTagEditor {
  tags: string[];
  input: string;
  error: string;
}

/** One choice of the folder bar: all rules (`''`), rules without a folder (`'none'`) or a folder, with its rule count. */
export interface RuleFolderTab {
  id: string;
  label: string;
  count: number;
}

/** A tag in use and the number of rules that carry it. */
export interface RuleTagChoice {
  tag: string;
  count: number;
}

const NO_ORGANIZATION: RuleOrganization = { folderId: null, tags: [] };

/** Folders for display: by name, numbers as numbers, letter case ignored. */
const byName = (a: RuleFolder, b: RuleFolder): number => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });

/** The error text of a failed request: the server's `error`, else the fallback. */
async function errorOf(res: { json(): Promise<unknown> }, fallback: string): Promise<string> {
  const body = await res.json().catch(() => ({})) as { error?: string } | null;
  return body?.error || fallback;
}

/**
 * Folders and tags of the Sync rules page (JFSHD-179): organization only. They are kept beside the rules (never on a rule
 * object, so the rule row a toggle posts back never carries them), never read by the sync and never sent to Jira or
 * Freshworks. The folder bar, the folder dialog, the "Folder and tags" dialog and the tag editor of both dialogs and of
 * the rule editor live here; the filters are in topology.ts.
 */
export function ruleOrganizationPart(api: ApiClient) {
  return {
    /** Every folder, sorted for display (GET /api/integrations `folders`). */
    ruleFolders: [] as RuleFolder[],
    /** Folder and tags by rule id (GET /api/integrations `organization`), for every row. */
    ruleOrganization: {} as Record<string, RuleOrganization>,
    /** The folder dialog: 'create' or 'rename' (of `ruleFolderId`), the typed name and the server's refusal. */
    ruleFolderMode: 'create' as 'create' | 'rename',
    ruleFolderId: '',
    ruleFolderName: '',
    ruleFolderError: '',
    ruleFolderBusy: false,
    /** The "Folder and tags" dialog: the rule, its folder id ('' is No folder) and the server's refusal. */
    organizeRuleId: '',
    organizeFolderId: '',
    organizeError: '',
    organizeBusy: false,
    /** The tag editors of the dialog and of the rule editor; the rule editor's folder is `wizardFolderId`. */
    ruleTagEditors: {
      organize: { tags: [], input: '', error: '' },
      wizard: { tags: [], input: '', error: '' },
    } as Record<RuleTagTarget, RuleTagEditor>,

    /**
     * Keeps the folders and the organization of a GET /api/integrations answer, and resets a filter that matches nothing
     * any more. A folder chosen in an open editor or "Folder and tags" dialog that is gone becomes No folder, which is
     * what its select then shows, so the next save sends what the user sees (never the deleted folder's id).
     */
    applyRuleOrganization(folders: RuleFolder[] | undefined, organization: Record<string, RuleOrganization> | undefined): void {
      this.ruleFolders = [...(folders || [])].sort(byName);
      this.ruleOrganization = organization || {};
      const gone = (id: string) => id !== '' && !this.ruleFolders.some(f => f.id === id);
      if (this.ruleFolderFilter !== 'none' && gone(this.ruleFolderFilter)) this.ruleFolderFilter = '';
      if (gone(this.wizardFolderId)) this.wizardFolderId = '';
      if (gone(this.organizeFolderId)) this.organizeFolderId = '';
      if (this.ruleTagFilter && !this.ruleTagChoices.some(c => c.tag === this.ruleTagFilter)) this.ruleTagFilter = '';
    },

    /** The folder and tags of a rule; none for a rule the answer did not list. */
    ruleOrganizationOf(ruleId: string): RuleOrganization {
      return this.ruleOrganization[ruleId] || NO_ORGANIZATION;
    },

    /** The name of a folder; '' for No folder and for an id that names none. */
    folderNameOf(folderId: string | null | undefined): string {
      return this.ruleFolders.find(f => f.id === folderId)?.name ?? '';
    },

    /** The folder name shown on a rule card; '' when the rule has none. */
    ruleFolderLabel(rule: IntegrationRule): string {
      return this.folderNameOf(this.ruleOrganizationOf(rule.id).folderId);
    },

    /** The folder bar: All rules, No folder and each folder, counted over every readable rule whatever the other filters say. */
    get ruleFolderTabs(): RuleFolderTab[] {
      const counts: Record<string, number> = {};
      let none = 0;
      for (const rule of this.integrations) {
        const folderId = this.ruleOrganizationOf(rule.id).folderId;
        if (folderId && this.ruleFolders.some(f => f.id === folderId)) counts[folderId] = (counts[folderId] || 0) + 1;
        else none++;
      }
      return [
        { id: '', label: 'All rules', count: this.integrations.length },
        { id: 'none', label: 'No folder', count: none },
        ...this.ruleFolders.map(f => ({ id: f.id, label: f.name, count: counts[f.id] || 0 })),
      ];
    },

    /** The selected folder when the folder filter names a real one; null for All rules, No folder and a folder that is gone. */
    get selectedRuleFolder(): RuleFolder | null {
      return this.ruleFolders.find(f => f.id === this.ruleFolderFilter) ?? null;
    },

    /** Every tag in use by a readable rule with its rule count, by tag. */
    get ruleTagChoices(): RuleTagChoice[] {
      const counts = new Map<string, number>();
      for (const rule of this.integrations) {
        for (const tag of this.ruleOrganizationOf(rule.id).tags) counts.set(tag, (counts.get(tag) || 0) + 1);
      }
      return [...counts].map(([tag, count]) => ({ tag, count })).sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));
    },

    // ----- Folder dialog (create and rename) -----

    /** Opens the folder dialog to create a folder, or to rename the one given. */
    openRuleFolderDialog(folder?: RuleFolder | null): void {
      this.ruleFolderMode = folder ? 'rename' : 'create';
      this.ruleFolderId = folder ? folder.id : '';
      this.ruleFolderName = folder ? folder.name : '';
      this.ruleFolderError = '';
      const dialog = this.$refs?.ruleFolderDialog;
      if (dialog && !dialog.open) dialog.showModal();
    },

    /** Submit of the folder dialog: creates or renames, then closes, reloads the rules and says so. The server's refusal stays in the dialog. */
    async saveRuleFolder(): Promise<void> {
      if (this.ruleFolderBusy) return;
      const name = normalizeFolderName(this.ruleFolderName);
      const problem = folderNameProblem(name);
      if (problem) { this.ruleFolderError = problem; return; }
      const rename = this.ruleFolderMode === 'rename';
      this.ruleFolderError = '';
      this.ruleFolderBusy = true;
      try {
        const res = await api.request(rename ? '/api/rule-folders/' + encodeURIComponent(this.ruleFolderId) : '/api/rule-folders', {
          method: rename ? 'PUT' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name })
        });
        if (!res.ok) throw new Error(await errorOf(res, rename ? 'Failed to rename the folder' : 'Failed to create the folder'));
        this.$refs?.ruleFolderDialog?.close();
        this.notify(rename ? 'Folder renamed to "' + name + '"' : 'Folder "' + name + '" created');
        await this.fetchIntegrations();
      } catch (e) {
        this.ruleFolderError = (e as Error).message;
      } finally {
        this.ruleFolderBusy = false;
      }
    },

    /** Delete folder: confirmed with the number of rules that move to No folder; the rules themselves stay as they are. */
    async deleteRuleFolder(folder: RuleFolder): Promise<void> {
      // Reloaded first, so the count is the one of the moment the question opens (a failed reload keeps the older count).
      await this.fetchIntegrations();
      if (!this.ruleFolders.some(f => f.id === folder.id)) {
        this.notify('Folder "' + folder.name + '" no longer exists', 'error');
        return;
      }
      // Every row moves, unreadable ones too (the server's `rulesMoved`), while the folder bar counts readable rules only.
      const inFolder = Object.keys(this.ruleOrganization).filter(id => this.ruleOrganization[id].folderId === folder.id);
      const moved = inFolder.length;
      const unreadable = inFolder.filter(id => this.invalidIntegrations.some(row => row.id === id)).length;
      if (!await this.askConfirm({
        title: 'Delete folder "' + folder.name + '"',
        message: moved === 0 ? 'No rule is in this folder.' : plural(moved, 'rule') + ' in this folder will move to No folder.',
        details: [
          ...(unreadable ? ['Includes ' + plural(unreadable, 'unreadable rule') + ', which the folder bar does not count'] : []),
          'Their settings, tags, links, history and on/off state stay as they are',
          'Nothing changes in Jira or Freshworks'
        ],
        confirmLabel: 'Delete folder',
        tone: 'danger'
      })) return;
      try {
        const res = await api.request('/api/rule-folders/' + encodeURIComponent(folder.id), { method: 'DELETE' });
        if (!res.ok) throw new Error(await errorOf(res, 'Failed to delete the folder'));
        const data = await res.json().catch(() => ({})) as { rulesMoved?: number };
        if (this.ruleFolderFilter === folder.id) this.ruleFolderFilter = '';
        this.notify('Folder "' + folder.name + '" deleted; ' + plural(data.rulesMoved ?? 0, 'rule') + ' moved to No folder');
      } catch (e) {
        this.notify((e as Error).message, 'error');
      }
      await this.fetchIntegrations();
    },

    // ----- Folder and tags of one rule -----

    /** Opens the "Folder and tags" dialog on a rule's current folder and tags. */
    openRuleOrganize(rule: IntegrationRule): void {
      const current = this.ruleOrganizationOf(rule.id);
      this.organizeRuleId = rule.id;
      this.organizeFolderId = this.folderNameOf(current.folderId) ? current.folderId ?? '' : '';
      this.organizeError = '';
      this.resetRuleTagEditor('organize', current.tags);
      const dialog = this.$refs?.ruleOrganizeDialog;
      if (dialog && !dialog.open) dialog.showModal();
    },

    /** Submit of the "Folder and tags" dialog: a tag still being typed is added first; the server's refusal stays in the dialog. */
    async saveRuleOrganization(): Promise<void> {
      if (this.organizeBusy || !this.organizeRuleId) return;
      if (!this.commitRuleTagInput('organize')) return;
      this.organizeError = '';
      this.organizeBusy = true;
      try {
        const res = await api.request('/api/integrations/' + encodeURIComponent(this.organizeRuleId) + '/organization', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ folderId: this.organizeFolderId || null, tags: this.ruleTagEditors.organize.tags })
        });
        if (!res.ok) throw new Error(await errorOf(res, 'Failed to save the folder and tags'));
        this.$refs?.ruleOrganizeDialog?.close();
        this.notify('Folder and tags saved for ' + this.getIntegrationName(this.organizeRuleId));
        await this.fetchIntegrations();
      } catch (e) {
        this.organizeError = (e as Error).message;
      } finally {
        this.organizeBusy = false;
      }
    },

    // ----- The tag editor (the dialog and the rule editor share it; `target` names the one) -----

    /** Sets an editor to the given tags with nothing typed and no error. */
    resetRuleTagEditor(target: RuleTagTarget, tags: readonly string[]): void {
      this.ruleTagEditors[target] = { tags: normalizeRuleTags(tags), input: '', error: '' };
    },

    /**
     * Adds the tags in `text` (split on commas) to an editor: each normalized like the server does, blank pieces and
     * tags already there ignored. All or nothing: a tag the server would refuse, or one more than MAX_RULE_TAGS, adds
     * none and says why in the editor's error. True when `text` was added (or held nothing to add).
     */
    addRuleTags(target: RuleTagTarget, text: string): boolean {
      const editor = this.ruleTagEditors[target];
      const next = [...editor.tags];
      for (const piece of text.split(',').map(normalizeRuleTag).filter(tag => tag !== '')) {
        const problem = ruleTagProblem(piece);
        if (problem) { editor.error = problem; return false; }
        if (next.includes(piece)) continue;
        if (next.length >= MAX_RULE_TAGS) { editor.error = 'A rule can have at most ' + MAX_RULE_TAGS + ' tags'; return false; }
        next.push(piece);
      }
      editor.tags = normalizeRuleTags(next);
      editor.error = '';
      return true;
    },

    /** Enter in the tag input, and Save: adds what is typed and clears the input; false (the input stays) when it was refused. */
    commitRuleTagInput(target: RuleTagTarget): boolean {
      const editor = this.ruleTagEditors[target];
      if (!this.addRuleTags(target, editor.input)) return false;
      editor.input = '';
      return true;
    },

    /** Input in the tag input: a comma adds what was typed before the last one; the text after it stays in the input. */
    onRuleTagInput(target: RuleTagTarget): void {
      const editor = this.ruleTagEditors[target];
      editor.error = '';
      const comma = editor.input.lastIndexOf(',');
      if (comma < 0) return;
      const rest = editor.input.slice(comma + 1);
      if (this.addRuleTags(target, editor.input.slice(0, comma))) editor.input = rest;
    },

    removeRuleTag(target: RuleTagTarget, tag: string): void {
      const editor = this.ruleTagEditors[target];
      editor.tags = editor.tags.filter(t => t !== tag);
      editor.error = '';
    },

    /** The folder and tags the rule editor saves with the rule (`organization` of POST /api/integrations). */
    wizardOrganization(): RuleOrganization {
      return { folderId: this.wizardFolderId || null, tags: [...this.ruleTagEditors.wizard.tags] };
    },

    /** Sets the rule editor's folder and tags: those of a rule, or for a new rule (`null`) the folder of the filter when it is a real folder. */
    loadWizardOrganization(ruleId: string | null): void {
      const current = ruleId ? this.ruleOrganizationOf(ruleId) : NO_ORGANIZATION;
      const folderId = ruleId ? current.folderId : this.selectedRuleFolder?.id;
      this.wizardFolderId = this.folderNameOf(folderId) ? folderId ?? '' : '';
      this.resetRuleTagEditor('wizard', current.tags);
    },
  } satisfies ThisType<App>;
}
