import test from 'node:test';
import assert from 'node:assert/strict';
import {
  renderFreshSubjectOnCreate, renderJiraSummaryOnCreate, renderTemplate, stripFreshSubject, stripJiraSummary, stripRenderedTemplate,
  templatePlaceholders
} from '../services/sync/textTemplate.js';

test('renderTemplate substitutes in one pass, never re-expands values and leaves unknown or valueless placeholders verbatim', () => {
  assert.equal(renderTemplate('[{{jiraKey}}] {{summary}}', { jiraKey: 'SD-1', summary: 'Printer down' }), '[SD-1] Printer down');
  assert.equal(renderTemplate('{{summary}}', { summary: 'see {{jiraKey}}', jiraKey: 'SD-1' }), 'see {{jiraKey}}');
  assert.equal(renderTemplate('{{other}} {{ jiraKey }} {{jiraKey}}', { jiraKey: 'SD-1' }), '{{other}} {{ jiraKey }} SD-1');
  assert.equal(renderTemplate('#{{freshId}}', { freshId: 42 }), '#42');
  assert.equal(renderTemplate('#{{freshId}}', { freshId: undefined }), '#{{freshId}}');
  // A replacement pattern in a value is plain text.
  assert.equal(renderTemplate('{{summary}}', { summary: '$& $1 $$' }), '$& $1 $$');
  assert.equal(renderTemplate('{{toString}}', {}), '{{toString}}');
  assert.equal(renderTemplate('{{{jiraKey}}}', { jiraKey: 'SD-1' }), '{SD-1}');
});

test('templatePlaceholders lists every occurrence in order', () => {
  assert.deepEqual(templatePlaceholders('{{a}} x {{b}} {{a}} {{ c }} {c}'), ['a', 'b', 'a']);
  assert.deepEqual(templatePlaceholders('plain'), []);
});

test('stripRenderedTemplate removes the affix built with this record id only, once, anchored at both ends', () => {
  const template = '[{{jiraKey}}] {{summary}} (sync)';
  assert.equal(stripRenderedTemplate(template, '[SD-1] Printer down (sync)', { jiraKey: 'SD-1' }, 'summary'), 'Printer down');
  // Another record's id, a moved affix or a missing suffix leave the value as it is.
  assert.equal(stripRenderedTemplate(template, '[SD-2] Printer down (sync)', { jiraKey: 'SD-1' }, 'summary'), '[SD-2] Printer down (sync)');
  assert.equal(stripRenderedTemplate(template, 'Printer down [SD-1] (sync)', { jiraKey: 'SD-1' }, 'summary'), 'Printer down [SD-1] (sync)');
  assert.equal(stripRenderedTemplate(template, '[SD-1] Printer down', { jiraKey: 'SD-1' }, 'summary'), '[SD-1] Printer down');
  // Stripped once: a doubled prefix keeps the inner copy.
  assert.equal(stripRenderedTemplate('[{{jiraKey}}] {{summary}}', '[SD-1] [SD-1] Printer', { jiraKey: 'SD-1' }, 'summary'), '[SD-1] Printer');
  // Provider whitespace trimming around the affix is tolerated and the result is trimmed.
  assert.equal(stripRenderedTemplate('  [{{jiraKey}}] {{summary}}  ', '[SD-1]  Printer ', { jiraKey: 'SD-1' }, 'summary'), 'Printer');
  assert.equal(stripRenderedTemplate('{{summary}} - {{jiraKey}}', 'Printer - SD-1', { jiraKey: 'SD-1' }, 'summary'), 'Printer');
  // Prefix and suffix may not overlap.
  assert.equal(stripRenderedTemplate('ab{{summary}}ba', 'aba', {}, 'summary'), 'aba');
  // A title that is only the affix stays as it is: an empty title must not be written.
  assert.equal(stripRenderedTemplate('[{{jiraKey}}]{{summary}}', '[SD-1]', { jiraKey: 'SD-1' }, 'summary'), '[SD-1]');
  assert.equal(stripRenderedTemplate('[{{jiraKey}}]{{summary}}', '[SD-1]  ', { jiraKey: 'SD-1' }, 'summary'), '[SD-1]  ');
  // Without the title placeholder exactly once nothing is stripped.
  assert.equal(stripRenderedTemplate('[{{jiraKey}}]', '[SD-1]', { jiraKey: 'SD-1' }, 'summary'), '[SD-1]');
  assert.equal(stripRenderedTemplate('{{summary}}{{summary}}', 'xx', {}, 'summary'), 'xx');
  // A regular expression character in the affix is literal text.
  assert.equal(stripRenderedTemplate('(.*) {{summary}}', 'ab Printer', {}, 'summary'), 'ab Printer');
  assert.equal(stripRenderedTemplate('(.*) {{summary}}', '(.*) Printer', {}, 'summary'), 'Printer');
});

test('create-time title helpers render the rule template and leave the title unchanged without one', () => {
  const rule = { titleTemplates: { freshSubject: ' [{{jiraKey}}] {{summary}} ', jiraSummary: '[FS-#{{freshId}}] {{subject}}' } };
  assert.equal(renderFreshSubjectOnCreate(rule, 'Printer {{jiraKey}}', 'SD-1'), '[SD-1] Printer {{jiraKey}}');
  assert.equal(renderJiraSummaryOnCreate(rule, 'VPN broken', 42), '[FS-#42] VPN broken');
  assert.equal(renderFreshSubjectOnCreate({}, ' Printer ', 'SD-1'), ' Printer ');
  assert.equal(renderJiraSummaryOnCreate({ titleTemplates: { freshSubject: '{{summary}}' } }, 'VPN', 42), 'VPN');
});

test('the Jira summary is capped at 255 characters by shortening the subject, keeping the affix', () => {
  const rule = { titleTemplates: { jiraSummary: '[FS-#{{freshId}}] {{subject}} (fs)' } };
  const summary = renderJiraSummaryOnCreate(rule, 'x'.repeat(300), 1234);
  assert.equal(summary.length, 255);
  assert.ok(summary.startsWith('[FS-#1234] xxx') && summary.endsWith('x (fs)'), summary);
  assert.equal(renderJiraSummaryOnCreate(rule, 'y'.repeat(255 - '[FS-#1234]  (fs)'.length), 1234).length, 255);
  // A surrogate pair at the cut is not split.
  const emoji = renderJiraSummaryOnCreate({ titleTemplates: { jiraSummary: '{{subject}}' } }, 'a' + '😀'.repeat(200), 1);
  assert.equal(emoji.length, 255);
  assert.ok(!/[\ud800-\udbff]$/.test(emoji));
  const odd = renderJiraSummaryOnCreate({ titleTemplates: { jiraSummary: '{{subject}}' } }, '😀'.repeat(200), 1);
  assert.equal(odd.length, 254);
  // The capped summary strips back to the shortened subject.
  assert.equal(stripJiraSummary(rule, summary, 1234), 'x'.repeat(255 - '[FS-#1234]  (fs)'.length));
});

test('title strip helpers use the pair id and pass non-string or untemplated values through', () => {
  const rule = { titleTemplates: { freshSubject: '[{{jiraKey}}] {{summary}}', jiraSummary: '[FS-#{{freshId}}] {{subject}}' } };
  assert.equal(stripFreshSubject(rule, '[SD-1] Printer', 'SD-1'), 'Printer');
  assert.equal(stripFreshSubject(rule, '[SD-1] Printer', 'SD-10'), '[SD-1] Printer');
  assert.equal(stripJiraSummary(rule, '[FS-#42] VPN', 42), 'VPN');
  assert.equal(stripJiraSummary(rule, '[FS-#42] VPN', '4'), '[FS-#42] VPN');
  assert.equal(stripJiraSummary(rule, undefined, 42), undefined);
  assert.equal(stripFreshSubject({}, '[SD-1] Printer', 'SD-1'), '[SD-1] Printer');
  // Round trip: what the create renders, the update strip gives back.
  assert.equal(stripFreshSubject(rule, renderFreshSubjectOnCreate(rule, 'Printer', 'SD-7'), 'SD-7'), 'Printer');
});
