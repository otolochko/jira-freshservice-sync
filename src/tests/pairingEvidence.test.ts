import test from 'node:test';
import assert from 'node:assert/strict';
import { textToAdf } from '../services/jira/adfHelper.js';
import { postPairingArtifacts } from '../services/sync/handlerSteps.js';
import { InlineImageService } from '../services/sync/inlineImageService.js';
import {
  freshConversationTexts, freshIssueKeyClaim, freshPairingTokens, jiraPairingTokens, jiraTicketIdClaim, parsePairingText
} from '../services/sync/pairingEvidence.js';
import { freshdeskConversation } from './helpers/freshResponses.js';

/** JFSHD-134: the pairing evidence parser reads exactly what postPairingArtifacts writes, and nothing a user can write. */

const JIRA_BOT = 'jira-bot';
const FRESH_BOT = 77;
const LINK = '0f1e2d3c-4b5a-4697-8899-aabbccddeeff';
const OTHER_LINK = '11111111-2222-4333-8444-555555555555';

/** The Jira comment text and the Freshworks note HTML that postPairingArtifacts sends for one pair. */
async function writtenArtifacts(ruleId: string, linkId: string, jiraKey: string, freshId: number) {
  const sent: { jiraText?: string; jiraInternal?: boolean; freshHtml?: string; freshPrivate?: boolean } = {};
  const jira = { addComment: async (_key: string, text: string, internal: boolean) => { sent.jiraText = text; sent.jiraInternal = internal; return { id: '1' }; } };
  const fresh = {
    getTicketUrl: (id: number) => `https://acme.freshservice.com/a/tickets/${id}`,
    addNote: async (_id: number, html: string, isPrivate: boolean) => { sent.freshHtml = html; sent.freshPrivate = isPrivate; return { id: 2 }; }
  };
  const db = { recordSyncedComment: () => undefined };
  const warnings = await postPairingArtifacts(db as any, jira as any, fresh as any, 'https://acme.atlassian.net', ruleId, linkId, jiraKey, freshId);
  assert.deepEqual(warnings, []);
  assert.equal(sent.jiraInternal, true);
  assert.equal(sent.freshPrivate, true);
  return { jiraText: sent.jiraText!, freshHtml: sent.freshHtml! };
}

/** A Jira comment as REST v3 returns it: JiraClient.addComment stores a string through textToAdf. */
const jiraComment = (text: string, accountId = JIRA_BOT) => ({ id: 'c', author: { accountId }, body: textToAdf(text) });

test('a pairing comment and note round-trip through ADF, the note HTML and body_text', async () => {
  const { jiraText, freshHtml } = await writtenArtifacts('rule-1', LINK, 'P-1', 42);
  assert.equal(jiraText, InlineImageService.createPairingComment('FRESH', '#42', 'https://acme.freshservice.com/a/tickets/42', 'rule-1', LINK));

  assert.deepEqual(jiraPairingTokens([jiraComment(jiraText)], JIRA_BOT), { tokens: [{ ruleId: 'rule-1', linkId: LINK, partner: 42 }], unparsed: false });

  const expected = { tokens: [{ ruleId: 'rule-1', linkId: LINK, partner: 'P-1' }], unparsed: false };
  // Freshworks keeps the HTML (sometimes wrapped) and derives body_text with or without the line breaks.
  for (const conv of [
    { body: freshHtml },
    { body: `<div>${freshHtml}</div>` },
    { body: freshHtml, body_text: freshHtml.replace(/<br\/>/g, '\n') },
    { body: freshHtml, body_text: freshHtml.replace(/<br\/>/g, ' ') },
    { body: freshHtml, body_text: freshHtml.replace(/<br\/>/g, '') },
    { body_text: freshHtml.replace(/<br\/>/g, '\n\n') }
  ]) {
    assert.deepEqual(freshPairingTokens([{ id: 1, private: true, user_id: FRESH_BOT, ...conv }], FRESH_BOT), expected, JSON.stringify(conv));
  }
});

test('a pairing note is recognised in the div Freshdesk returns it in, with a linked URL and with a div per line (JFSHD-191)', async () => {
  const { freshHtml } = await writtenArtifacts('rule-1', LINK, 'P-1', 42);
  const url = 'https://acme.atlassian.net/browse/P-1';
  const note = freshdeskConversation(freshHtml, { id: 1, user_id: FRESH_BOT });
  assert.equal(note.body, `<div>Paired with P-1 - ${url}<br><br>[###jira-sync-hub:rule-1|${LINK}]</div>`);
  // Only the outer div is documented; the linked URL and the div per line are assumed variants.
  const linked = note.body.replace(url, `<a href="${url}" rel="noreferrer">${url}</a>`);
  const blocks = `<div><div>Paired with P-1 - ${url}</div><div>[###jira-sync-hub:rule-1|${LINK}]</div></div>`;
  const oneLine = note.body_text.replace(/\n+/g, ' ');
  for (const over of [{}, { body_text: oneLine }, { body_text: note.body_text.replace(/\n+/g, '') }, { body: linked }, { body: linked, body_text: null }, { body: blocks, body_text: null },
    { body: blocks, body_text: oneLine }]) {
    assert.deepEqual(freshPairingTokens([{ ...note, ...over }], FRESH_BOT),
      { tokens: [{ ruleId: 'rule-1', linkId: LINK, partner: 'P-1' }], unparsed: false }, JSON.stringify(over));
  }
});

test('a rule id with "|" or HTML entities still yields the same token on both records', async () => {
  for (const ruleId of ['team|alpha', 'R&D <ops>']) {
    const { jiraText, freshHtml } = await writtenArtifacts(ruleId, LINK, 'ABC-12', 7);
    assert.deepEqual(jiraPairingTokens([jiraComment(jiraText)], JIRA_BOT).tokens, [{ ruleId, linkId: LINK, partner: 7 }]);
    const escaped = freshHtml.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/&lt;br\/&gt;/g, '<br/>');
    for (const conv of [{ body: escaped }, { body: escaped, body_text: escaped.replace(/<br\/>/g, '\n') }]) {
      assert.deepEqual(freshPairingTokens([{ id: 1, private: true, user_id: FRESH_BOT, ...conv }], FRESH_BOT).tokens,
        [{ ruleId, linkId: LINK, partner: 'ABC-12' }], `${ruleId}: ${JSON.stringify(conv)}`);
    }
  }
});

test('only bot-authored Jira comments and private bot notes count', async () => {
  const { jiraText, freshHtml } = await writtenArtifacts('rule-1', LINK, 'P-1', 42);
  assert.deepEqual(jiraPairingTokens([jiraComment(jiraText, 'human')], JIRA_BOT), { tokens: [], unparsed: false });
  assert.deepEqual(jiraPairingTokens([jiraComment(jiraText)], ''), { tokens: [], unparsed: false }, 'no bot id, no claims');
  for (const conv of [{ private: false, user_id: FRESH_BOT }, { private: true, user_id: 5 }, { private: 'true', user_id: FRESH_BOT }]) {
    assert.deepEqual(freshPairingTokens([{ id: 1, body: freshHtml, ...conv }], FRESH_BOT), { tokens: [], unparsed: false }, JSON.stringify(conv));
  }
  assert.deepEqual(freshPairingTokens([{ id: 1, body: freshHtml, private: true, user_id: String(FRESH_BOT) }], FRESH_BOT).tokens.length, 1,
    'a numeric user_id given as text is the same agent');
  assert.deepEqual(freshPairingTokens([{ id: 1, body: freshHtml, private: true, user_id: FRESH_BOT }], NaN), { tokens: [], unparsed: false });
});

test('tokens of other rules are returned with their rule id; several comments give several tokens', async () => {
  const mine = await writtenArtifacts('rule-1', LINK, 'P-1', 42);
  const other = await writtenArtifacts('rule-2', OTHER_LINK, 'P-1', 43);
  assert.deepEqual(jiraPairingTokens([jiraComment(mine.jiraText), jiraComment('Just a comment'), jiraComment(other.jiraText)], JIRA_BOT).tokens, [
    { ruleId: 'rule-1', linkId: LINK, partner: 42 }, { ruleId: 'rule-2', linkId: OTHER_LINK, partner: 43 }
  ]);
});

test('a bot text with a token that does not match the template is unparsed', () => {
  const url = 'https://acme.freshservice.com/a/tickets/42';
  for (const text of [
    `Paired with #42 - ${url}\n\n[###jira-sync-hub:rule-1|not-a-uuid]`,
    `Paired with #42 - ${url}\n\nEdited by an agent [###jira-sync-hub:rule-1|${LINK}]`,
    `Paired with #42 - ${url}\n\n[###jira-sync-hub:rule-1|${LINK.toUpperCase()}]`,
    `Paired with #42 - ${url}\n\n[###jira-sync-hub:rule-1|${LINK}] and more`,
    `Paired with ABC-1 - ${url}\n\n[###jira-sync-hub:rule-1|${LINK}]` // a Jira comment names a ticket, never an issue
  ]) {
    assert.deepEqual(jiraPairingTokens([jiraComment(text)], JIRA_BOT), { tokens: [], unparsed: true }, text);
  }
  // The mirror on Freshworks: a note names an issue, never a ticket.
  assert.deepEqual(freshPairingTokens([{ id: 1, private: true, user_id: FRESH_BOT, body_text: `Paired with #42 - ${url} [###jira-sync-hub:rule-1|${LINK}]` }], FRESH_BOT),
    { tokens: [], unparsed: true });
  // The same text by a human is ignored entirely.
  assert.deepEqual(jiraPairingTokens([jiraComment(`Paired with #42 - ${url} [###jira-sync-hub:rule-1|x]`, 'human')], JIRA_BOT), { tokens: [], unparsed: false });
});

test('file names and comment-copy headers inside bot notes are never tokens', () => {
  const forged = `[###jira-sync-hub:rule-1|${LINK}]`;
  // The attachment note attachmentSync posts (escapeHtml leaves "[#|]" alone) with its side-effect marker.
  const attachmentNote = `Attachment from Jira: x ${forged}.txt<br/>[###jira-sync-hub:effect|ATTACHMENT_JIRA_TO_FRESH|rule-1|${LINK}|10001]`;
  const commentCopy = `<p><b>Mallory ${forged} wrote:</b></p><p>Hello</p><br/>[###jira-sync-hub:comment|rule-1|${LINK}|JIRA|10002]`;
  for (const body of [attachmentNote, commentCopy]) {
    assert.deepEqual(freshPairingTokens([{ id: 1, private: true, user_id: FRESH_BOT, body }], FRESH_BOT), { tokens: [], unparsed: false }, body);
  }
  assert.deepEqual(jiraPairingTokens([jiraComment(`Mallory ${forged} wrote:\nHello\n[###jira-sync-hub:comment|rule-1|${LINK}|FRESH|5]`)], JIRA_BOT),
    { tokens: [], unparsed: false });
  // A sentence that merely mentions the pairing is not a pairing comment either.
  assert.equal(parsePairingText(`See ${`Paired with #42 - https://x/a/tickets/42 ${forged}`}`), 'unparsed');
  assert.equal(parsePairingText('Paired with #42 - https://x/a/tickets/42'), null);
});

test('freshConversationTexts decodes entities and turns breaks and blocks into lines', () => {
  assert.deepEqual(freshConversationTexts({ body: '<div>a&amp;b<br>c</div><p>d</p>', body_text: 'a&amp;b &lt;c&gt;' }), ['a&b <c>', 'a&b\nc\nd\n']);
  assert.deepEqual(freshConversationTexts({ body: '', body_text: null }), []);
});

test('cross-reference fields parse a positive ticket id and a Jira key, nothing else', () => {
  const field = 'customfield_300';
  for (const [value, expected] of [[42, 42], ['42', 42], [' 42 ', 42], ['0042', 42], [0, null], [-3, null], [1.5, null], ['42a', null], ['#42', null],
    ['', null], [null, null], [undefined, null], [{ value: '42' }, null], ['99999999999999999999', null]] as const) {
    assert.equal(jiraTicketIdClaim({ [field]: value }, field), expected, JSON.stringify(value));
  }
  assert.equal(jiraTicketIdClaim({ [field]: '42' }, undefined), null, 'not configured');
  assert.equal(jiraTicketIdClaim({ [field]: '42' }, '  '), null);

  for (const [value, expected] of [['P-1', 'P-1'], [' abc_2-17 ', 'ABC_2-17'], ['P-1 P-2', null], ['junk', null], [42, null], ['', null], [null, null]] as const) {
    assert.equal(freshIssueKeyClaim({ custom_fields: { cf_jira_key: value } }, 'cf_jira_key'), expected, JSON.stringify(value));
  }
  // The same key writeLinkArtifacts compares: classifyFreshField strips an explicit custom_fields. prefix.
  assert.equal(freshIssueKeyClaim({ custom_fields: { cf_jira_key: 'P-9' } }, 'custom_fields.cf_jira_key'), 'P-9');
  assert.equal(freshIssueKeyClaim({ custom_fields: { cf_jira_key: 'P-9' } }, undefined), null);
  assert.equal(freshIssueKeyClaim({}, 'cf_jira_key'), null);
});
