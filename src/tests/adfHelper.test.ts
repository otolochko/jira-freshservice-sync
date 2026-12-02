import test from 'node:test';
import assert from 'node:assert/strict';
import { adfToHtml, adfToText, descriptionToAdf, htmlToAdf, isLossyImageRendering, textToAdf, normalizeDescription } from '../services/jira/adfHelper.js';

test('description comparison ignores equivalent HTML and survives repeated ADF round trips', () => {
  const equivalent = [
    '<p><strong><em>A &amp; B</em></strong></p>',
    '<div><i><b>A &amp; B</b></i></div>',
    '<p><span style="font-weight:bold;font-style:italic">A &amp; B</span></p>',
    '<div><em><strong>A </strong><strong>&amp; B</strong></em></div>'
  ];
  const expected = normalizeDescription(equivalent[0]);
  for (const html of equivalent) assert.equal(normalizeDescription(html), expected);
  let html = equivalent[0];
  for (let i = 0; i < 10; i++) {
    html = adfToHtml(descriptionToAdf(html));
    assert.equal(normalizeDescription(html), expected);
  }
  assert.equal(normalizeDescription('<p></p>'), normalizeDescription('<p><br/></p>'));
  assert.equal(normalizeDescription(''), normalizeDescription('<div><br></div>'));
});

test('description comparison retains real text, formatting, link and structure changes', () => {
  for (const [before, after] of [
    ['<p>body</p>', '<p><strong>body</strong></p>'],
    ['<p>body</p>', '<p>edited</p>'],
    ['<p>body</p>', '<h2>body</h2>'],
    ['<ul><li>body</li></ul>', '<ol><li>body</li></ol>'],
    ['<ol start="1"><li>body</li></ol>', '<ol start="2"><li>body</li></ol>'],
    ['<p><a href="https://example.com/a">same</a></p>', '<p><a href="https://example.com/b">same</a></p>'],
    ['<pre>  code</pre>', '<pre> code</pre>'],
    ['<p><img src="https://example.com/a.png"></p>', '<p><img src="https://example.com/b.png"></p>']
  ]) assert.notEqual(normalizeDescription(before), normalizeDescription(after));
  assert.equal(normalizeDescription('<p><img src="https://example.com/a.png?token=old"></p>'), normalizeDescription('<p><img src="https://example.com/a.png?token=new"></p>'));
});

test('HTML descriptions become structured ADF with nested formatting, links and entities', () => {
  const doc = htmlToAdf('<div><h2>Details</h2><p>A &amp; B <strong>bold <em>italic</em></strong><br><a href="https://example.com/?a=1&amp;b=2">link</a></p></div>');
  assert.equal(doc.content[0].type, 'heading');
  assert.equal(doc.content[0].attrs.level, 2);
  assert.deepEqual(doc.content[1].content, [
    { type: 'text', text: 'A & B ' },
    { type: 'text', text: 'bold ', marks: [{ type: 'strong' }] },
    { type: 'text', text: 'italic', marks: [{ type: 'strong' }, { type: 'em' }] },
    { type: 'hardBreak' },
    { type: 'text', text: 'link', marks: [{ type: 'link', attrs: { href: 'https://example.com/?a=1&b=2' } }] }
  ]);
});

test('lists, tables, quotes and code survive HTML/ADF conversion', () => {
  const html = '<ol start="3"><li>One<ul><li>Nested</li></ul></li></ol><table><tr><th>Header</th><td colspan="2"><p><u>Cell</u></p></td></tr></table><blockquote><p>Quote</p></blockquote><pre><code>&lt;div&gt;\n  code &amp; text</code></pre><hr>';
  const doc = htmlToAdf(html);
  assert.equal(doc.content[0].attrs.order, 3);
  assert.equal(doc.content[0].content[0].content[1].type, 'bulletList');
  assert.equal(doc.content[1].content[0].content[0].type, 'tableHeader');
  assert.equal(doc.content[1].content[0].content[1].attrs.colspan, 2);
  assert.equal(doc.content[3].content[0].text, '<div>\n  code & text');
  const result = adfToHtml(doc);
  assert.match(result, /<ol start="3">/);
  assert.match(result, /<table><tbody><tr><th/);
  assert.match(result, /<u>Cell<\/u>/);
  assert.match(result, /<pre><code>&lt;div&gt;\n {2}code &amp; text<\/code><\/pre>/);
  assert.match(result, /<hr\/>/);
});

test('provider style marks and malformed HTML are parsed without executing active content', () => {
  const doc = htmlToAdf('<div><span style="font-weight:700; font-style:italic; text-decoration:underline">Styled</span><script>alert(1)</script><a href="javascript:alert(1)">Safe text</a><p>Unclosed');
  assert.deepEqual(doc.content[0].content[0].marks, [{ type: 'strong' }, { type: 'em' }, { type: 'underline' }]);
  assert.doesNotMatch(JSON.stringify(doc), /alert|javascript/);
  assert.match(JSON.stringify(doc), /Unclosed/);
  assert.deepEqual(htmlToAdf('<div style="font-weight:bold"><p>Inherited</p></div>').content[0].content[0].marks, [{ type: 'strong' }]);
});

test('plain descriptions and comments retain literal text; encoded tags are decoded once', () => {
  const plain = 'x < y & z > 1\nsecond line';
  assert.deepEqual(descriptionToAdf(plain), textToAdf(plain));
  assert.equal(textToAdf('<p>literal comment</p>').content[0].content[0].text, '<p>literal comment</p>');
  assert.equal(htmlToAdf('<p>&lt;strong&gt;literal&lt;/strong&gt; &nbsp; &#128512;</p>').content[0].content[0].text, '<strong>literal</strong> \u00a0 😀');
  assert.deepEqual(descriptionToAdf('').content, []);
});

test('ADF attributes cannot inject markup or unsafe link schemes into HTML', () => {
  const text = (href: string) => ({ type: 'paragraph', content: [{ type: 'text', text: 'x', marks: [{ type: 'link', attrs: { href } }] }] });
  assert.equal(adfToHtml(text('javascript:alert(1)')), '<p>x</p>');
  assert.equal(adfToHtml(text('data:text/html,<script>1</script>')), '<p>x</p>');
  assert.equal(adfToHtml(text('https://example.com/?a=1&b=2')), '<p><a href="https://example.com/?a=1&amp;b=2">x</a></p>');

  const heading = (level: unknown) => adfToHtml({ type: 'heading', attrs: { level }, content: [{ type: 'text', text: 't' }] });
  assert.equal(heading('1><script>alert(1)</script'), '<h2>t</h2>');
  assert.equal(heading(9), '<h6>t</h6>');
  assert.equal(heading(3), '<h3>t</h3>');

  const evil = '"><script>alert(1)</script>';
  for (const node of [{ type: 'media', attrs: { id: evil } }, { type: 'mediaSingle', content: [{ type: 'media', attrs: { id: evil } }] }]) {
    const html = adfToHtml(node);
    assert.ok(!html.includes('<script>'), html);
    assert.ok(html.includes('[Image: &quot;&gt;&lt;script&gt;'), html);
  }
});

test('media label prefers alt, then id, then attached; never renders <img>', () => {
  const single = (attrs: any) => adfToHtml({ type: 'mediaSingle', content: [{ type: 'media', attrs }] });
  assert.equal(single({ id: 'abc', alt: 'shot.png' }), '<p><em>[Image: shot.png]</em></p>');
  assert.equal(single({ id: 'abc' }), '<p><em>[Image: abc]</em></p>');
  assert.equal(single({ alt: '' }), '<p><em>[Image: attached]</em></p>');
  assert.equal(adfToHtml({ type: 'media', attrs: { id: 'x', alt: 'a<b.png' } }), '<em>[Image: a&lt;b.png]</em>');
  assert.equal(adfToText({ type: 'media', attrs: { id: 'x', alt: 'a.png' } }), '[Image: a.png]\n');
  assert.equal(adfToText({ type: 'media', attrs: {} }), '[Image: attached]\n');
  assert.ok(!single({ id: 'abc', alt: 'shot.png' }).includes('<img'));
});

const t = (text: string, marks?: any[]) => ({ type: 'text', text, ...(marks ? { marks } : {}) });
const p = (...content: any[]) => ({ type: 'paragraph', content });
const doc = (...content: any[]) => ({ type: 'doc', version: 1, content });
const item = (...content: any[]) => ({ type: 'listItem', content });

test('adfToText renders inline nodes: mention, emoji, status, date, hardBreak and empty text', () => {
  assert.equal(adfToText(doc(p(t('Hi '), { type: 'mention', attrs: { id: 'u1', text: '@Ann' } }))), 'Hi @Ann');
  assert.equal(adfToText(p({ type: 'mention', attrs: { id: 'u1' } })), '@u1');
  assert.equal(adfToText(p({ type: 'mention', attrs: {} })), '@unknown');
  assert.equal(adfToText(p({ type: 'emoji', attrs: { shortName: ':smile:', text: '😄' } })), '😄');
  assert.equal(adfToText(p({ type: 'emoji', attrs: { shortName: ':smile:' } })), ':smile:');
  assert.equal(adfToText(p({ type: 'status', attrs: { text: 'IN PROGRESS', color: 'blue' } })), '[IN PROGRESS]');
  assert.equal(adfToText(p({ type: 'date', attrs: { timestamp: '1700000000000' } })), '2023-11-14');
  assert.equal(adfToText(p({ type: 'date', attrs: { timestamp: 'soon' } })), 'soon');
  assert.equal(adfToText(p(t('a'), { type: 'hardBreak' }, t('b'))), 'a\nb');
  assert.equal(adfToText(p(t(''), t('x'))), 'x');
  assert.equal(adfToText(doc(p(t('plain marker [###jira-sync-hub:1]')))), 'plain marker [###jira-sync-hub:1]');
});

test('adfToText renders cards and link marks, appending only safe hrefs', () => {
  assert.equal(adfToText(p({ type: 'inlineCard', attrs: { url: 'https://x.test/a' } })), 'https://x.test/a');
  assert.equal(adfToText(doc({ type: 'blockCard', attrs: { url: 'https://x.test/b' } }, p(t('after')))), 'https://x.test/b\nafter');
  assert.equal(adfToText(p({ type: 'inlineCard', attrs: {} }, t('x'))), 'x');
  const link = (text: string, href: string) => t(text, [{ type: 'link', attrs: { href } }]);
  assert.equal(adfToText(p(link('docs', 'https://x.test'))), 'docs (https://x.test)');
  assert.equal(adfToText(p(link('https://x.test', 'https://x.test'))), 'https://x.test');
  assert.equal(adfToText(p(link('mail', 'mailto:a@x.test'))), 'mail (mailto:a@x.test)');
  assert.equal(adfToText(p(link('bad', 'javascript:alert(1)'))), 'bad');
});

test('adfToText keeps code blocks as their own block with inner newlines', () => {
  const code = { type: 'codeBlock', content: [t('if (a) {\n  b();\n}')] };
  assert.equal(adfToText(doc(p(t('before')), code, p(t('after')))), 'before\nif (a) {\n  b();\n}\nafter');
});

test('adfToText prefixes lists and indents nested lists two spaces per level', () => {
  const bullets = { type: 'bulletList', content: [item(p(t('one'))), item(p(t('two')), { type: 'orderedList', attrs: { order: 3 }, content: [item(p(t('deep'))), item(p(t('deeper')), { type: 'bulletList', content: [item(p(t('leaf')))] })] })] };
  assert.equal(adfToText(doc(bullets)), '- one\n- two\n  3. deep\n  4. deeper\n    - leaf');
  assert.equal(adfToText({ type: 'orderedList', content: [item(p(t('a'))), item(p(t('b')))] }), '1. a\n2. b');
});

test('adfToText separates quotes, panels, expands, tables and rules into lines', () => {
  assert.equal(adfToText(doc({ type: 'blockquote', content: [p(t('q1')), p(t('q2'))] }, { type: 'panel', content: [p(t('note'))] }, { type: 'expand', content: [p(t('hidden'))] })), 'q1\nq2\nnote\nhidden');
  const cell = (type: string, text: string) => ({ type, content: [p(t(text))] });
  const table = { type: 'table', content: [{ type: 'tableRow', content: [cell('tableHeader', 'A'), cell('tableHeader', 'B')] }, { type: 'tableRow', content: [cell('tableCell', '1'), cell('tableCell', '2')] }] };
  assert.equal(adfToText(doc(p(t('x')), { type: 'rule' }, table)), 'x\n---\nA | B\n1 | 2');
  assert.equal(adfToText(doc(p(t('x')), { type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'm1' } }] })), 'x\n[Image: m1]');
});

test('adfToHtml renders mention, emoji, cards, status and date with escaping', () => {
  assert.equal(adfToHtml(p({ type: 'mention', attrs: { text: '@<img src=x onerror=alert(1)>' } })), '<p>@&lt;img src=x onerror=alert(1)&gt;</p>');
  assert.equal(adfToHtml(p({ type: 'emoji', attrs: { shortName: ':a&b:' } })), '<p>:a&amp;b:</p>');
  assert.equal(adfToHtml(p({ type: 'inlineCard', attrs: { url: 'https://x.test/?a=1&b="2"' } })), '<p><a href="https://x.test/?a=1&amp;b=&quot;2&quot;">https://x.test/?a=1&amp;b=&quot;2&quot;</a></p>');
  assert.equal(adfToHtml({ type: 'blockCard', attrs: { url: 'javascript:alert(1)' } }), 'javascript:alert(1)');
  assert.equal(adfToHtml(p({ type: 'status', attrs: { text: '<b>' } })), '<p>[&lt;b&gt;]</p>');
  assert.equal(adfToHtml(p({ type: 'date', attrs: { timestamp: '1700000000000' } })), '<p>2023-11-14</p>');
});

test('adfToText renders a realistic comment exactly', () => {
  const comment = doc(
    p(t('Hi '), { type: 'mention', attrs: { id: 'u1', text: '@Ann' } }, t(', see '), t('the docs', [{ type: 'link', attrs: { href: 'https://x.test/docs' } }]), { type: 'hardBreak' }, t('thanks')),
    { type: 'bulletList', content: [item(p(t('first'))), item(p(t('second')))] },
    { type: 'codeBlock', content: [t('npm test\n  --watch')] }
  );
  assert.equal(adfToText(comment), 'Hi @Ann, see the docs (https://x.test/docs)\nthanks\n- first\n- second\nnpm test\n  --watch');
});

/** What Jira holds after a Freshworks -> Jira write without image transfer, rendered back for Freshworks. */
const jiraRendering = (freshHtml: string) => adfToHtml(descriptionToAdf(freshHtml));

test('isLossyImageRendering recognises our own "[Image: X]" text for images Freshworks still holds (JFSHD-100)', () => {
  const src = 'https://test.freshservice.com/helpdesk/attachments/42';
  const targets = [
    `<div><p>See:</p><p><img src="${src}"></p></div>`,
    `<p>See:</p><p><img src="${src}" data-id="42" alt="error screen.png"></p>`,
    `<p>Inline <img src="${src}" alt=""> text</p>`,
    `<div dir="ltr">Hello<br><img src="https://euc.freshdesk.com/inline/attachment?token=abc" data-id="9" class="fr-fic" style="width:50px"></div>`,
    `<p>See <a href="https://reports.example.com/r/1"><img src="${src}" alt="report"></a> for details.</p>`,
    `<p><strong><img src="${src}" alt="bold"></strong> and <code><img src="${src}" alt="c"></code></p>`,
    `<p><img src="${src}" alt="one"></p><p>between</p><p><img src="${src}"></p>`,
    `<ul><li><img src="${src}" alt="li"></li></ul><table><tbody><tr><td><img src="${src}"></td></tr></tbody></table><h2><img src="${src}" alt="h"></h2>`,
    `<p><em>[Image: old.png]</em></p><p><img src="${src}" alt="new"></p>`,
    `<p>A &amp; B&nbsp;\n <img src="${src}" alt="a &amp; b ]"></p>`,
    `<img src="${src}">`,
    `<p><img alt="no src"></p>`
  ];
  for (const target of targets) {
    assert.equal(isLossyImageRendering(jiraRendering(target), target), true, target);
    // The creation marker is bookkeeping on either side.
    assert.equal(isLossyImageRendering(jiraRendering(`${target}<p>syncintent${'a'.repeat(32)}</p>`), target), true, `${target} (marker in Jira)`);
    assert.equal(isLossyImageRendering(jiraRendering(target), `${target}<p>syncintent${'b'.repeat(32)}</p>`), true, `${target} (marker in Freshworks)`);
  }
  // Freshworks re-serialised the same image, or Jira still holds the text of an image swapped in Freshworks: no Jira change.
  const base = `<p>See:</p><p><img src="${src}" alt="error screen.png"></p>`;
  assert.equal(isLossyImageRendering(jiraRendering(base), `<div>See:</div><div><img src="${src}?token=x" data-height="10" alt="error screen.png"></div>`), true);
  assert.equal(isLossyImageRendering(jiraRendering(base), `<p>See:</p><p><img src="https://other.test/x.png" alt="error screen.png"></p>`), true);
});

test('isLossyImageRendering never hides a genuine Jira edit or a description without images', () => {
  const src = 'https://test.freshservice.com/helpdesk/attachments/42';
  const target = `<p>See:</p><p><img src="${src}" alt="error screen.png"></p>`;
  const lossy = jiraRendering(target);
  assert.equal(lossy, '<p>See:</p><p>[Image: error screen.png]</p>');
  const edits = [
    '<p>See:</p><p>[Image: error screen.png]</p><p>Added in Jira.</p>',
    '<p>See below:</p><p>[Image: error screen.png]</p>',
    '<p>See:</p>',
    '<p>See:</p><p>[Image: other.png]</p>',
    '<p>See:</p><p><strong>[Image: error screen.png]</strong></p>',
    '<p>See:</p><p><em>[Image: error screen.png]</em></p>',
    '<p>See:</p><p>[Image: error screen.png]</p><p></p>',
    '<p>See:</p><p>[Image: error screen.png]  more</p>'
  ];
  for (const edit of edits) assert.equal(isLossyImageRendering(edit, target), false, edit);
  // A real Jira media node renders as italic text and is handled by the alt-lookup comparison instead.
  assert.equal(isLossyImageRendering(adfToHtml(doc(p(t('See:')), { type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'm', alt: 'error screen.png' } }] })), target), false);
  // The Freshworks side changed (agent edit, image removed, alt renamed): Jira has nothing that matches.
  assert.equal(isLossyImageRendering(lossy, `<p>See now:</p><p><img src="${src}" alt="error screen.png"></p>`), false);
  assert.equal(isLossyImageRendering(lossy, '<p>See:</p>'), false);
  assert.equal(isLossyImageRendering(lossy, `<p>See:</p><p><img src="${src}" alt="renamed.png"></p>`), false);
  // Without an <img> in Freshworks, text that looks like our placeholder is the user's own content.
  assert.equal(isLossyImageRendering('<p>Body. [Image: attached]</p>', '<p>Body.</p>'), false);
  assert.equal(isLossyImageRendering('<p>[Image: old.png]</p>', '<p><em>[Image: old.png]</em></p>'), false);
  assert.equal(isLossyImageRendering('[Image: attached]', 'plain text only'), false);
  assert.equal(isLossyImageRendering('', ''), false);
});
