import { DomUtils, parseDocument } from 'htmlparser2';
import { adfToText } from '../jira/adfHelper.js';
import { classifyFreshField } from './fieldMapping.js';

/**
 * Pairing evidence on the remote records (JFSHD-134, link reconcile after a restore): the pairing comment and note that
 * `postPairingArtifacts` writes from `InlineImageService.createPairingComment`, and the cross-reference fields that
 * `writeLinkArtifacts` writes. Pure functions: no provider call, no database.
 */

/**
 * The whole trimmed text of a pairing comment or note: `Paired with <partner> - <url>` and the token
 * `[###jira-sync-hub:<ruleId>|<linkId>]`. Greedy `(.+)` keeps a rule id that contains `|`; the link id is a UUID.
 */
export const PAIRING_TEMPLATE =
  /^Paired with (#\d+|[A-Za-z][A-Za-z0-9_]*-\d+) - \S+\s+\[###jira-sync-hub:(.+)\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\]$/;

const JIRA_KEY = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;

/** A pairing token read from one pairing comment or note; `partner` is the record that text names. */
export interface PairingToken<P> {
  ruleId: string;
  linkId: string;
  partner: P;
}

/** The pairing tokens of one record and whether a bot-authored text looked like one but did not match the template. */
export interface PairingTokens<P> {
  tokens: Array<PairingToken<P>>;
  unparsed: boolean;
}

/**
 * Parses one bot-authored text. The template must match the whole trimmed text; partner and token come from that one
 * match. A text that carries a comment-copy or side-effect marker is never a pairing comment (its file names and header
 * lines are user text). Any other text with a `[###jira-sync-hub:` token that does not match is `'unparsed'` (format
 * drift: the record must be reviewed); anything else is `null`.
 */
export function parsePairingText(text: string): { partner: string; ruleId: string; linkId: string } | 'unparsed' | null {
  const trimmed = text.trim();
  const match = PAIRING_TEMPLATE.exec(trimmed);
  if (match) return { partner: match[1], ruleId: match[2], linkId: match[3] };
  if (/\[###jira-sync-hub:(?:comment|effect)\|/.test(trimmed)) return null;
  return trimmed.includes('[###jira-sync-hub:') ? 'unparsed' : null;
}

/**
 * Tokens of the Jira comments authored by the bot (`serviceAccountId`), read as `adfToText(body)`. A pairing comment on
 * Jira names a Freshworks ticket (`#<id>`); one naming a Jira key is `unparsed`. Comments of anyone else are ignored.
 */
export function jiraPairingTokens(comments: readonly unknown[], serviceAccountId: string): PairingTokens<number> {
  const result: PairingTokens<number> = { tokens: [], unparsed: false };
  for (const comment of comments as Array<{ author?: { accountId?: unknown }; body?: unknown } | null>) {
    if (!serviceAccountId || comment?.author?.accountId !== serviceAccountId) continue;
    const parsed = parsePairingText(adfToText(comment.body));
    if (parsed === null) continue;
    const ticketId = parsed === 'unparsed' ? NaN : Number(parsed.partner.match(/^#(\d+)$/)?.[1]);
    if (parsed === 'unparsed' || !Number.isSafeInteger(ticketId) || ticketId <= 0) {
      result.unparsed = true;
      continue;
    }
    result.tokens.push({ ruleId: parsed.ruleId, linkId: parsed.linkId, partner: ticketId });
  }
  return result;
}

/** HTML entities of a plain text decoded (`<` is kept as text, never read as a tag). */
function decodeEntities(text: string): string {
  return DomUtils.textContent(parseDocument(text.replace(/</g, '&lt;'), { decodeEntities: true }));
}

/** Text of a note's HTML body: `<br>` and the end of a block are line breaks, tags are dropped, entities decoded. */
function htmlText(html: string): string {
  const broken = html.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(?:p|div|li|h[1-6]|blockquote|pre|tr)\s*>/gi, '$&\n');
  return DomUtils.textContent(parseDocument(broken, { decodeEntities: true }));
}

/**
 * The texts of a Freshworks conversation a pairing note is matched against: `body_text` (entities decoded), then the
 * HTML `body` as text. Both come from the same note; either may carry the line breaks the template needs.
 */
export function freshConversationTexts(conv: { body?: unknown; body_text?: unknown }): string[] {
  const texts: string[] = [];
  if (typeof conv.body_text === 'string' && conv.body_text.trim()) texts.push(decodeEntities(conv.body_text));
  if (typeof conv.body === 'string' && conv.body.trim()) texts.push(htmlText(conv.body));
  return texts;
}

/**
 * Tokens of the private Freshworks notes authored by the bot agent (`serviceAgentId`). A pairing note names a Jira key
 * (returned upper-cased); one naming a ticket is `unparsed`. Public replies and notes of anyone else are ignored.
 */
export function freshPairingTokens(conversations: readonly unknown[], serviceAgentId: number): PairingTokens<string> {
  const result: PairingTokens<string> = { tokens: [], unparsed: false };
  if (!Number.isSafeInteger(serviceAgentId) || serviceAgentId <= 0) return result;
  for (const conv of conversations as Array<{ private?: unknown; user_id?: unknown; body?: unknown; body_text?: unknown } | null>) {
    if (!conv || conv.private !== true || Number(conv.user_id) !== serviceAgentId) continue;
    let token: PairingToken<string> | undefined;
    let unparsed = false;
    for (const text of freshConversationTexts(conv)) {
      const parsed = parsePairingText(text);
      if (parsed === 'unparsed' || (parsed && !JIRA_KEY.test(parsed.partner))) unparsed = true;
      else if (parsed) { token = { ruleId: parsed.ruleId, linkId: parsed.linkId, partner: parsed.partner.toUpperCase() }; break; }
    }
    if (token) result.tokens.push(token);
    else if (unparsed) result.unparsed = true;
  }
  return result;
}

/**
 * The Freshworks ticket id the issue's `jiraCustomFieldForTicketId` names: a positive safe integer, given as a number or
 * a numeric string (as `writeLinkArtifacts` writes it). Null when the field is not configured or holds anything else.
 */
export function jiraTicketIdClaim(fields: Record<string, unknown> | undefined, fieldId: string | undefined): number | null {
  if (!fieldId?.trim()) return null;
  const value = fields?.[fieldId];
  const id = typeof value === 'number' ? value : typeof value === 'string' && /^\s*\d+\s*$/.test(value) ? Number(value.trim()) : NaN;
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * The Jira key the ticket's `freshCustomFieldForIssueKey` names (read from `custom_fields` under the same key
 * `writeLinkArtifacts` compares), upper-cased. Null when the field is not configured or holds no Jira key.
 */
export function freshIssueKeyClaim(ticket: { custom_fields?: Record<string, unknown> | null } | undefined, field: string | undefined): string | null {
  if (!field?.trim()) return null;
  const value = ticket?.custom_fields?.[classifyFreshField(field).key];
  return typeof value === 'string' && JIRA_KEY.test(value.trim()) ? value.trim().toUpperCase() : null;
}
