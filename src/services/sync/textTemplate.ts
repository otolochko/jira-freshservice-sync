/** `{{name}}` placeholders in rule-defined text: rendering, listing, and stripping an affix a template added. */
import type { IntegrationRule } from '../../types/index.js';

/** Values a template is rendered with; an undefined value leaves its placeholder verbatim. */
export type TemplateValues = Record<string, string | number | undefined>;

const PLACEHOLDER = /\{\{(\w+)\}\}/g;

/** Longest Jira summary Jira accepts. */
export const JIRA_SUMMARY_MAX_LENGTH = 255;

/**
 * Replaces every `{{name}}` with `values[name]` in one pass. A placeholder without a value is left verbatim, and
 * a substituted value is never expanded again (a title containing `{{jiraKey}}` stays as it is).
 */
export function renderTemplate(template: string, values: TemplateValues): string {
  return template.replace(PLACEHOLDER, (match, name: string) => {
    const value = Object.hasOwn(values, name) ? values[name] : undefined;
    return value === undefined ? match : String(value);
  });
}

/** Names of the placeholders in `template`, in order, one entry per occurrence. */
export function templatePlaceholders(template: string): string[] {
  return [...template.matchAll(PLACEHOLDER)].map(match => match[1]);
}

/** The template text before and after its only `{{titleKey}}`; null when the placeholder is not there exactly once. */
function splitAtTitle(template: string, titleKey: string): { prefix: string; suffix: string } | null {
  const matches = [...template.matchAll(PLACEHOLDER)].filter(match => match[1] === titleKey);
  if (matches.length !== 1) return null;
  const start = matches[0].index!;
  return { prefix: template.slice(0, start), suffix: template.slice(start + matches[0][0].length) };
}

/**
 * Removes the affix `template` added around a title. `values` fill the other placeholders (the record's own ids);
 * when `value` starts with the rendered prefix and ends with the rendered suffix (providers may trim the outer
 * whitespace), the trimmed part between them is returned. Otherwise, when nothing would remain (a title must not be
 * written empty), or when the template does not hold `{{titleKey}}` exactly once, `value` is returned unchanged. The
 * affix is removed once, never repeatedly.
 */
export function stripRenderedTemplate(template: string, value: string, values: TemplateValues, titleKey: string): string {
  const parts = splitAtTitle(template, titleKey);
  if (!parts) return value;
  const prefix = renderTemplate(parts.prefix, values).trimStart();
  const suffix = renderTemplate(parts.suffix, values).trimEnd();
  if (value.length < prefix.length + suffix.length || !value.startsWith(prefix) || !value.endsWith(suffix)) return value;
  return value.slice(prefix.length, value.length - suffix.length).trim() || value;
}

/** `text` cut to at most `max` UTF-16 units without splitting a surrogate pair. */
function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = Math.max(0, max);
  const code = text.charCodeAt(cut - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? cut - 1 : cut);
}

/**
 * Subject of a Freshworks ticket created from a Jira issue: the rule's `titleTemplates.freshSubject` rendered with
 * `{{summary}}` and `{{jiraKey}}` and trimmed, or `summary` unchanged when the rule has no such template.
 */
export function renderFreshSubjectOnCreate(rule: Pick<IntegrationRule, 'titleTemplates'>, summary: string, jiraKey: string): string {
  const template = rule.titleTemplates?.freshSubject;
  return template ? renderTemplate(template, { summary, jiraKey }).trim() : summary;
}

/**
 * Summary of a Jira issue created from a Freshworks ticket: the rule's `titleTemplates.jiraSummary` rendered with
 * `{{subject}}` and `{{freshId}}` and trimmed, at most 255 characters (the subject part is shortened, the affix
 * kept), or `subject` unchanged when the rule has no such template.
 */
export function renderJiraSummaryOnCreate(rule: Pick<IntegrationRule, 'titleTemplates'>, subject: string, freshId: number | string): string {
  const template = rule.titleTemplates?.jiraSummary;
  if (!template) return subject;
  const rendered = renderTemplate(template, { subject, freshId }).trim();
  const parts = splitAtTitle(template, 'subject');
  if (rendered.length <= JIRA_SUMMARY_MAX_LENGTH || !parts) return truncate(rendered, JIRA_SUMMARY_MAX_LENGTH);
  const prefix = renderTemplate(parts.prefix, { freshId }).trimStart();
  const suffix = renderTemplate(parts.suffix, { freshId }).trimEnd();
  const title = truncate(subject.trim(), JIRA_SUMMARY_MAX_LENGTH - prefix.length - suffix.length);
  return truncate((prefix + title + suffix).trim(), JIRA_SUMMARY_MAX_LENGTH);
}

/**
 * A linked ticket's Freshworks subject without the affix `titleTemplates.freshSubject` added when it was created
 * for `jiraKey` (this pair's own Jira key). A non-string value, or one without that exact affix, is returned as is.
 */
export function stripFreshSubject<T>(rule: Pick<IntegrationRule, 'titleTemplates'>, subject: T, jiraKey: string): T {
  const template = rule.titleTemplates?.freshSubject;
  if (!template || typeof subject !== 'string') return subject;
  return stripRenderedTemplate(template, subject, { jiraKey }, 'summary') as T;
}

/**
 * A linked issue's Jira summary without the affix `titleTemplates.jiraSummary` added when it was created for
 * `freshId` (this pair's own ticket id). A non-string value, or one without that exact affix, is returned as is.
 */
export function stripJiraSummary<T>(rule: Pick<IntegrationRule, 'titleTemplates'>, summary: T, freshId: number | string): T {
  const template = rule.titleTemplates?.jiraSummary;
  if (!template || typeof summary !== 'string') return summary;
  return stripRenderedTemplate(template, summary, { freshId }, 'subject') as T;
}
