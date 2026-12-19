import type { RuleChange } from '../../types/index.js';

/**
 * Folders and tags of the Sync rules page (JFSHD-179): organization only. They are stored beside a rule (never on the
 * rule object, never in its revisions), the sync never reads them, and they are not Jira labels or Freshworks tags.
 */
export const FOLDER_NAME_MAX_LENGTH = 64;
export const RULE_TAG_MAX_LENGTH = 32;
export const MAX_RULE_TAGS = 20;

// eslint-disable-next-line no-control-regex -- intentionally matches control characters
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/** Trimmed, Unicode NFC, every run of white space as one space. */
const collapse = (value: string): string => value.normalize('NFC').replace(/\s+/g, ' ').trim();

/** A folder name as stored: trimmed, runs of white space as one space; the letter case is kept. */
export function normalizeFolderName(value: string): string {
  return collapse(value);
}

/**
 * What makes two folder names the same folder: names are unique without regard to letter case (`rule_folders.name_key`).
 * NFC again after lower-casing, which can leave a decomposed form (`T\u0308` lower-cases to `t\u0308`, which composes to `ẗ`).
 */
export function folderNameKey(name: string): string {
  return normalizeFolderName(name).toLowerCase().normalize('NFC');
}

/** Why a normalized folder name cannot be stored; null when it can. */
export function folderNameProblem(name: string): string | null {
  if (!name) return 'Folder name must not be blank';
  if (name.length > FOLDER_NAME_MAX_LENGTH) return `Folder name must be at most ${FOLDER_NAME_MAX_LENGTH} characters`;
  if (CONTROL_CHARACTERS.test(name)) return 'Folder name must not contain control characters';
  return null;
}

/** A rule tag as stored: trimmed, runs of white space as one space, lower case (`Prod` and `prod` are one tag). */
export function normalizeRuleTag(value: string): string {
  return collapse(value).toLowerCase().normalize('NFC');
}

/** Why a normalized rule tag cannot be stored; null when it can. A comma is refused: the dashboard splits input on it. */
export function ruleTagProblem(tag: string): string | null {
  if (!tag) return 'Rule tags must not be blank';
  if (tag.length > RULE_TAG_MAX_LENGTH) return `Rule tags must be at most ${RULE_TAG_MAX_LENGTH} characters`;
  if (tag.includes(',') || CONTROL_CHARACTERS.test(tag)) return 'Rule tags must not contain commas or control characters';
  return null;
}

/** The tags of a rule as stored: normalized, each once, sorted by code point (the same order on every instance). */
export function normalizeRuleTags(values: readonly string[]): string[] {
  return [...new Set(values.map(normalizeRuleTag))].sort();
}

/** A rule's folder (by name) and tags, the form changes and export files compare. */
export interface NamedRuleOrganization {
  folder: string | null;
  tags: string[];
}

/**
 * The folder and tag changes between two organizations of a rule, as the rule history lists changes (`RuleChange`).
 * Folders are compared by name without regard to letter case, as they are matched.
 */
export function organizationChanges(before: NamedRuleOrganization, after: NamedRuleOrganization): RuleChange[] {
  const changes: RuleChange[] = [];
  const key = (folder: string | null) => folder ? folderNameKey(folder) : null;
  if (key(before.folder) !== key(after.folder)) {
    changes.push({ field: 'organization.folder', label: 'Folder', before: before.folder, after: after.folder });
  }
  const added = after.tags.filter(tag => !before.tags.includes(tag));
  const removed = before.tags.filter(tag => !after.tags.includes(tag));
  if (added.length || removed.length) {
    changes.push({ field: 'organization.tags', label: 'Rule tags', before: before.tags, after: after.tags, added, removed });
  }
  return changes;
}
