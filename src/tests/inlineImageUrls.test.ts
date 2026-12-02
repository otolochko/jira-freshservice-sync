import test from 'node:test';
import assert from 'node:assert/strict';
import { InlineImageService, type InlineImageRegistry } from '../services/sync/inlineImageService.js';
import { embedInlineMedia, imagesAsPlaceholders } from '../services/sync/inlineMediaEmbedding.js';
import { downloadAttachment } from '../services/http/attachmentDownloader.js';
import { htmlToAdf } from '../services/jira/adfHelper.js';

test('inline image attributes decode HTML entities while preserving signed URL escapes', async () => {
  const service = new InlineImageService();
  const downloaded: string[] = [];
  const uploaded: string[] = [];
  const fresh = { downloadAttachment: async (url: string) => { downloaded.push(url); return Buffer.from('image'); } };
  const jira = { addAttachment: async (_key: string, filename: string) => { uploaded.push(filename); } };
  const html = '<p>Before</p><img src="https://example.test/a?sig=x%2Fy&amp;part=1&#38;quote=&quot;q&quot;" data-id="a&#x2D;b&amp;c"><p>After</p>';
  const result = await service.processFreshHtmlImagesForJira(html, 'P-1', jira as any, fresh as any);
  assert.deepEqual(downloaded, ['https://example.test/a?sig=x%2Fy&part=1&quote="q"']);
  assert.deepEqual(uploaded, ['inline_a-b_c_1.png']);
  assert.equal(result.downloadedCount, 1);
  assert.match(result.transformedHtml, /Before.*\[Image: inline_a-b_c_1.png\].*After/);
  assert.match(result.transformedText, /\[Image: inline_a-b_c_1\.png\]/);
});

test('unsafe inline URL is rejected by the secure downloader before any request or upload', async () => {
  const service = new InlineImageService();
  let requests = 0, uploads = 0;
  const fresh = { downloadAttachment: (url: string, options?: { allowCredentialed?: boolean }) => downloadAttachment({
    url, baseUrl: 'https://tenant.freshservice.com', provider: 'fresh', freshPlatform: 'freshservice', authorization: 'secret',
    allowCredentialed: options?.allowCredentialed,
    dependencies: { resolve: async () => { requests++; return []; }, request: async () => { requests++; throw new Error('unexpected'); } }
  }) };
  const jira = { addAttachment: async () => { uploads++; } };
  await assert.rejects(service.processFreshHtmlImagesForJira('<img src="javascript:alert(1)">', 'P-1', jira as any, fresh as any), /rejected/);
  await assert.rejects(service.processFreshHtmlImagesForJira('<img src="https://tenant.freshservice.com/api/v2/attachments/99">', 'P-1', jira as any, fresh as any), /rejected/);
  await assert.rejects(service.processFreshHtmlImagesForJira('<img src="https://tenant.freshservice.com/helpdesk/attachments/99">', 'P-1', jira as any, fresh as any), /rejected/);
  assert.equal(requests, 0);
  assert.equal(uploads, 0);
});

function secureFixture(request: (...a: any[]) => Promise<any> = async () => { throw new Error('unexpected'); }) {
  const service = new InlineImageService();
  const counts = { requests: 0, uploads: 0 };
  const fresh = { downloadAttachment: (url: string, options?: { allowCredentialed?: boolean }) => downloadAttachment({
    url, baseUrl: 'https://tenant.freshservice.com', provider: 'fresh', freshPlatform: 'freshservice', authorization: 'secret',
    allowCredentialed: options?.allowCredentialed,
    dependencies: { resolve: async () => { counts.requests++; return [{ address: '93.184.216.34', family: 4 as const }]; }, request: async (...a: any[]) => { counts.requests++; return request(...a); } } as any
  }) };
  const jira = { addAttachment: async () => { counts.uploads++; return [{ id: '501' }]; } };
  return { service, counts, fresh, jira };
}

test('omitRejected degrades policy-rejected unverified images to a placeholder without any request or upload', async () => {
  const f = secureFixture();
  f.fresh.downloadAttachment = (url: string) => downloadAttachment({
    url, baseUrl: 'https://tenant.freshservice.com', provider: 'fresh', freshPlatform: 'freshservice', authorization: 'secret', allowCredentialed: false,
    dependencies: { resolve: async () => { f.counts.requests++; return []; }, request: async () => { f.counts.requests++; throw new Error('unexpected'); } }
  });
  for (const src of ['https://www.acme-corp.com/logo.png', 'https://tenant.freshservice.com/helpdesk/attachments/99', 'https://tenant.freshservice.com/api/v2/attachments/99']) {
    const result = await f.service.processFreshHtmlImagesForJira(`<p>Hi</p><img src="${src}">`, 'P-1', f.jira as any, f.fresh as any, undefined, undefined, { omitRejected: true });
    assert.match(result.transformedHtml, /\[Image omitted\]/);
    assert.doesNotMatch(result.transformedHtml, /<img/);
    assert.deepEqual(result.media, []);
    assert.equal(result.downloadedCount, 0);
  }
  assert.equal(f.counts.requests, 0);
  assert.equal(f.counts.uploads, 0);
});

test('omitRejected also covers an invalid URL and a rejected redirect, the other two policy rejections', async () => {
  const invalid = secureFixture();
  const first = await invalid.service.processFreshHtmlImagesForJira('<img src="https://www.acme-corp.com\\logo.png">', 'P-1', invalid.jira as any, invalid.fresh as any, undefined, undefined, { omitRejected: true });
  assert.match(first.transformedHtml, /\[Image omitted\]/);
  assert.equal(invalid.counts.requests, 0);
  await assert.rejects(downloadAttachment({ url: 'https://www.acme-corp.com\\logo.png', baseUrl: 'https://tenant.freshservice.com', provider: 'fresh', authorization: 'secret' }), /^Error: Invalid attachment URL$/);

  // An allowed host that answers with a redirect to nowhere: no content is accepted.
  const redirect = secureFixture(async () => ({ status: 302, headers: {}, body: Buffer.alloc(0) }));
  const src = 'https://eucattachment.freshservice.com/inline/attachment?token=x';
  await assert.rejects(redirect.fresh.downloadAttachment(src, { allowCredentialed: false }), /^Error: Attachment redirect rejected$/);
  const second = await redirect.service.processFreshHtmlImagesForJira(`<img src="${src}">`, 'P-1', redirect.jira as any, redirect.fresh as any, undefined, undefined, { omitRejected: true });
  assert.match(second.transformedHtml, /\[Image omitted\]/);
  assert.equal(second.downloadedCount, 0);
  assert.equal(redirect.counts.uploads, 0);
});

test('omitRejected keeps allowed images in mixed HTML', async () => {
  const f = secureFixture(async () => ({ status: 200, headers: {}, body: Buffer.from('\x89PNG\r\n\x1a\nrest') }));
  const result = await f.service.processFreshHtmlImagesForJira(
    '<img src="https://www.acme-corp.com/logo.png"><img src="https://eucattachment.freshservice.com/inline/attachment?token=x">',
    'P-1', f.jira as any, f.fresh as any, undefined, undefined, { omitRejected: true });
  assert.match(result.transformedHtml, /\[Image omitted\]/);
  assert.match(result.transformedHtml, /\[Image: inline_\d+_2\.\w+\]/);
  assert.equal(result.media.length, 1);
  assert.equal(result.downloadedCount, 1);
  assert.equal(f.counts.uploads, 1);
});

test('omitRejected still fails on non-policy download errors and on images with verified metadata', async () => {
  const f = secureFixture(async () => { throw new Error('socket hang up'); });
  await assert.rejects(f.service.processFreshHtmlImagesForJira(
    '<img src="https://eucattachment.freshservice.com/inline/attachment?token=x">', 'P-1', f.jira as any, f.fresh as any, undefined, undefined, { omitRejected: true }), /Attachment download failed/);
  await assert.rejects(f.service.processFreshHtmlImagesForJira(
    '<img data-id="77">', 'P-1', f.jira as any, f.fresh as any, undefined, [{ id: 77, attachment_url: 'https://www.acme-corp.com/x.png' }], { omitRejected: true }), /Attachment host rejected/);
  assert.equal(f.counts.uploads, 0);
});

test('failed image download propagates and does not report or upload success', async () => {
  const service = new InlineImageService();
  let uploads = 0;
  const failure = new Error('download failed');
  const fresh = { downloadAttachment: async () => { throw failure; } };
  const jira = { addAttachment: async () => { uploads++; } };
  await assert.rejects(service.processFreshHtmlImagesForJira('<img src="https://tenant.freshservice.com/a?x=1&amp;y=2">', 'P-1', jira as any, fresh as any), error => error === failure);
  assert.equal(uploads, 0);
});

test('inline placeholder interpolation escapes HTML special chars in filenames and alt attributes', async () => {
  const specialName = 'a&b"<c>.png';
  const service = new InlineImageService();
  const registry: InlineImageRegistry = {
    find: () => specialName,
    attachmentId: () => '900',
    record: () => {}
  };
  const fresh: any = { downloadAttachment: async () => Buffer.from('img') };
  const jira: any = {};
  const result = await service.processFreshHtmlImagesForJira(
    '<p>See <img src="https://cdn.example.test/i.png" data-id="77"></p>',
    'P-1',
    jira,
    fresh,
    registry,
    [{ id: 77, attachment_url: 'https://cdn.example.test/i.png' }]
  );
  assert.match(result.transformedHtml, /<em>\[Image: a&amp;b&quot;&lt;c&gt;\.png\]<\/em>/);
  const embedded = embedInlineMedia(htmlToAdf(result.transformedHtml), new Map([[specialName, 'uuid-special']]));
  const media = embedded.content.find((n: any) => n.type === 'mediaSingle');
  assert.equal(media?.content?.[0]?.attrs?.id, 'uuid-special');
  assert.equal(media?.content?.[0]?.attrs?.alt, specialName);

  assert.equal(
    imagesAsPlaceholders('<p><img src="https://x/1.png" alt="a<b>&c.png"></p>'),
    '<p><em>[Image: a&lt;b&gt;&amp;c.png]</em></p>'
  );
  assert.equal(
    imagesAsPlaceholders('<p><img src="https://x/1.png" alt="a&amp;b&quot;&lt;c&gt;.png"></p>'),
    '<p><em>[Image: a&amp;b&quot;&lt;c&gt;.png]</em></p>'
  );
  assert.equal(
    imagesAsPlaceholders('<p><img src="https://x/1.png?token=abc" data-id="42"></p>', { byDataId: { '42': specialName } }),
    '<p><em>[Image: a&amp;b&quot;&lt;c&gt;.png]</em></p>'
  );
});

test('Freshdesk editor markup around a placeholder still embeds the media; extra text keeps the placeholder', () => {
  const ids = new Map([['a.png', 'uuid-a']]);
  const editor = '<div>\n<div><span dir="ltr">Public</span></div>\n<div>\n<span dir="ltr"><em>[Image: a.png]</em></span><br>\n</div>\n</div>';
  const embedded = embedInlineMedia(htmlToAdf(editor), ids);
  assert.equal(embedded.content.filter((n: any) => n.type === 'mediaSingle').length, 1);
  assert.equal(embedded.content.find((n: any) => n.type === 'mediaSingle').content[0].attrs.id, 'uuid-a');
  const mixed = embedInlineMedia(htmlToAdf('<p>see <em>[Image: a.png]</em></p>'), ids);
  assert.equal(mixed.content.some((n: any) => n.type === 'mediaSingle'), false);
  const bold = embedInlineMedia(htmlToAdf('<p> <strong>x</strong><em>[Image: a.png]</em></p>'), ids);
  assert.equal(bold.content.some((n: any) => n.type === 'mediaSingle'), false);
});
