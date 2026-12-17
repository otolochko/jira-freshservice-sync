import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { assertAttachmentSize, downloadAttachment, isAttachmentTooLarge, pinnedLookup, publicAddress, resolvePublicAddress } from '../services/http/attachmentDownloader.js';
import { InlineImageService } from '../services/sync/inlineImageService.js';

const common = { baseUrl: 'https://tenant.freshservice.com', provider: 'fresh' as const, freshPlatform: 'freshservice' as const, authorization: 'Basic secret' };
function fixture(responses: Array<{ status: number; location?: string; body?: Buffer; encoding?: string }>, addresses: Array<{ address: string; family: 4 | 6 }> = [{ address: '8.8.8.8', family: 4 }]) {
  const calls: Array<{ url: string; auth?: string; address?: string }> = [];
  const dependencies = {
    resolve: async () => addresses,
    request: async (url: URL, auth: string | undefined, address: { address: string } | undefined) => {
      calls.push({ url: url.origin, auth, address: address?.address });
      const response = responses.shift();
      if (!response) throw new Error('unexpected request');
      return { ...response, body: response.body ?? Buffer.from('ok') };
    }
  };
  return { calls, dependencies };
}

test('credentials stay on configured origin across a redirect to signed CDN', async () => {
  const f = fixture([{ status: 302, location: 'https://eucattachment.freshservice.com/file?token=secret' }, { status: 200 }]);
  assert.equal((await downloadAttachment({ ...common, url: '/api/v2/attachments/1', dependencies: f.dependencies })).toString(), 'ok');
  assert.deepEqual(f.calls, [{ url: common.baseUrl, auth: 'Basic secret', address: undefined }, { url: 'https://eucattachment.freshservice.com', auth: undefined, address: '8.8.8.8' }]);
});

test('regional Freshservice and Freshdesk attachment hosts are allowed without credentials', async () => {
  for (const [provider, host] of [
    ['fresh', 'acme.euc-attachments.freshservice.com'],
    ['fresh', 'acme.euc-attachments.freshdesk.com']
  ] as const) {
    const f = fixture([{ status: 200 }]);
    await downloadAttachment({ ...common, provider, url: `https://${host}/file?signature=secret`, dependencies: f.dependencies });
    assert.equal(f.calls[0].url, `https://${host}`);
    assert.equal(f.calls[0].auth, undefined);
    assert.equal(f.calls[0].address, '8.8.8.8');
  }
});

test('redirects and external URLs reject unapproved, private, malformed, or non-HTTPS targets', async () => {
  for (const url of ['https://evil.example/file', 'https://eucattachment.freshservice.com.evil.example/', 'https://acme.euc-attachments.freshservice.com.evil.example/', 'http://eucattachment.freshservice.com/', 'https://eucattachment.freshservice.com:444/', 'https://user:password@eucattachment.freshservice.com/', 'file:///etc/passwd']) {
    const f = fixture([{ status: 302, location: url }]);
    await assert.rejects(downloadAttachment({ ...common, url: '/api/v2/attachments/1', dependencies: f.dependencies }));
    assert.equal(f.calls.length, 1);
  }
  for (const ip of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '192.168.1.1', '::ffff:127.0.0.1', 'fe80::1', '::1']) {
    const family = ip.includes(':') ? 6 as const : 4 as const;
    const f = fixture([], [{ address: ip, family }]);
    await assert.rejects(downloadAttachment({ ...common, url: 'https://acme.euc-attachments.freshservice.com/file', dependencies: f.dependencies }));
    assert.equal(f.calls.length, 0);
  }
  const mixed = fixture([], [{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }]);
  await assert.rejects(downloadAttachment({ ...common, url: 'https://eucattachment.freshservice.com/file', dependencies: mixed.dependencies }));
});

test('an external redirect cannot direct authenticated requests back to the provider origin', async () => {
  const f = fixture([{ status: 302, location: 'https://tenant.freshservice.com/api/v2/something' }]);
  await assert.rejects(downloadAttachment({ ...common, url: 'https://eucattachment.freshservice.com/file', dependencies: f.dependencies }));
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].auth, undefined);
});

test('Jira CDN is credential-free and each redirect is revalidated', async () => {
  const f = fixture([{ status: 302, location: 'https://api.media.atlassian.com/file' }, { status: 302, location: 'https://evil.example/' }]);
  await assert.rejects(downloadAttachment({ ...common, provider: 'jira', baseUrl: 'https://tenant.atlassian.net', url: '/rest/api/3/attachment/content/1', dependencies: f.dependencies }));
  assert.deepEqual(f.calls.map(c => c.auth), ['Basic secret', undefined]);
});

test('documented Freshservice S3 bucket paths are allowed without credentials, not arbitrary buckets', async () => {
  const f = fixture([{ status: 200 }]);
  await downloadAttachment({ ...common, url: 'https://s3.amazonaws.com/cdn.freshservice.com/data/helpdesk/attachments/production/a', dependencies: f.dependencies });
  assert.equal(f.calls[0].auth, undefined);
  const other = fixture([]);
  await assert.rejects(downloadAttachment({ ...common, url: 'https://s3.amazonaws.com/attacker/data/helpdesk/attachments/a', dependencies: other.dependencies }));
  assert.equal(other.calls.length, 0);
  for (const path of ['/cdn.freshservice.com/data/helpdesk/attachments/%2e%2e/other', '/cdn.freshservice.com/data/helpdesk/attachments/a%2fb', '/cdn.freshservice.com/data/helpdesk/attachments/a%252fb', '/cdn.freshservice.com/data/helpdesk/attachments/a%5cb']) {
    await assert.rejects(downloadAttachment({ ...common, url: `https://s3.amazonaws.com${path}`, dependencies: other.dependencies }));
  }
});

test('Freshdesk path-style regional S3 attachment URLs are allowed without credentials', async () => {
  const signed = '?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=c&X-Amz-Date=d&X-Amz-Expires=300&X-Amz-SignedHeaders=host&X-Amz-Signature=s';
  for (const url of [
    `https://s3.eu-central-1.amazonaws.com/euc-cdn.freshdesk.com/data/helpdesk/attachments/production/1/original/a.png${signed}`,
    'https://s3.amazonaws.com/cdn.freshdesk.com/data/helpdesk/attachments/production/1/original/a.png',
    'https://s3.us-east-1.amazonaws.com/cdn.freshservice.com/data/helpdesk/attachments/production/1/a',
    'https://s3.ap-southeast-2.amazonaws.com/aus-cdn.freshservice.com/data/helpdesk/attachments/production/1/a'
  ]) {
    const f = fixture([{ status: 200 }]);
    await downloadAttachment({ ...common, provider: 'fresh', freshPlatform: 'freshdesk', baseUrl: 'https://tenant.freshdesk.com', url, dependencies: f.dependencies });
    assert.equal(f.calls[0].url, new URL(url).origin, url);
    assert.equal(f.calls[0].auth, undefined, url);
    assert.equal(f.calls[0].address, '8.8.8.8', url);
  }
});

test('S3 attachment allowlist rejects other buckets, hosts, encodings, schemes and ports', async () => {
  const p = '/data/helpdesk/attachments/a';
  for (const url of [
    `https://s3.eu-central-1.amazonaws.com/attacker${p}`,
    `https://s3.eu-central-1.amazonaws.com/euc-cdn.freshdesk.com.evil${p}`,
    `https://s3.eu-central-1.amazonaws.com/evil-cdn.freshdesk.com.attacker${p}`,
    `https://s3.eu-central-1.amazonaws.com/evil-cdn.freshdesk.com${p}`,
    `https://s3.eu-central-1.amazonaws.com/attacker-cdn.freshservice.com${p}`,
    `https://s3.eu-central-1.amazonaws.com/euc-cdn.freshdesk.com/other/data/helpdesk/attachments/a`,
    'https://s3.eu-central-1.amazonaws.com/euc-cdn.freshdesk.com/a',
    `https://euc-cdn.freshdesk.com.s3.eu-central-1.amazonaws.com${p}`,
    `https://s3.eu-central-1.amazonaws.com.evil.example/euc-cdn.freshdesk.com${p}`,
    `https://s3.evil.amazonaws.com/euc-cdn.freshdesk.com${p}`,
    `https://s3.dualstack.eu-central-1.amazonaws.com/euc-cdn.freshdesk.com${p}`,
    `https://evil.s3.eu-central-1.amazonaws.com/euc-cdn.freshdesk.com${p}`,
    `https://s3.eu-central-1.amazonaws.com/euc-cdn.freshdesk.com/data/helpdesk/attachments/%2e%2e/x`,
    `https://s3.eu-central-1.amazonaws.com/euc-cdn.freshdesk.com/data/helpdesk/attachments/a%2fb`,
    `https://s3.eu-central-1.amazonaws.com/euc-cdn.freshdesk.com/data/helpdesk/attachments/a%5cb`,
    `https://s3.eu-central-1.amazonaws.com/euc-cdn.freshdesk.com/data/helpdesk/attachments/a%252fb`,
    `https://s3.eu-central-1.amazonaws.com%2f@evil.example/euc-cdn.freshdesk.com${p}`,
    `http://s3.eu-central-1.amazonaws.com/euc-cdn.freshdesk.com${p}`,
    `https://s3.eu-central-1.amazonaws.com:444/euc-cdn.freshdesk.com${p}`
  ]) {
    const f = fixture([]);
    await assert.rejects(downloadAttachment({ ...common, url, dependencies: f.dependencies }), /rejected|Invalid/, url);
    assert.equal(f.calls.length, 0, url);
  }
});

test('pinned lookup returns the correct Node callback shape for one or all addresses', () => {
  const lookup = pinnedLookup({ address: '8.8.8.8', family: 4 });
  lookup('cdn.example', { all: true }, (...args: any[]) => assert.deepEqual(args, [null, [{ address: '8.8.8.8', family: 4 }]]));
  lookup('cdn.example', { all: false }, (...args: any[]) => assert.deepEqual(args, [null, '8.8.8.8', 4]));
});

test('size, compression, redirect loops and HTTP errors fail closed without leaking URLs', async () => {
  for (const response of [{ status: 200, body: Buffer.alloc(25 * 1024 * 1024 + 1) }, { status: 200, encoding: 'gzip' }, { status: 403 }]) {
    const f = fixture([response]);
    await assert.rejects(downloadAttachment({ ...common, url: '/api/v2/attachments/1', dependencies: f.dependencies }), (e: Error) => !e.message.includes('secret'));
  }
  const f = fixture(Array.from({ length: 6 }, () => ({ status: 302, location: '/api/v2/attachments/1' })));
  await assert.rejects(downloadAttachment({ ...common, url: '/api/v2/attachments/1', dependencies: f.dependencies }), /redirect/i);
  assert.equal(f.calls.length, 6);
});

test('a body over the cap reports the size limit, a transport failure does not', async () => {
  const over = fixture([{ status: 200, body: Buffer.alloc(25 * 1024 * 1024 + 1) }]);
  await assert.rejects(downloadAttachment({ ...common, url: '/api/v2/attachments/1', dependencies: over.dependencies }), /^Error: Attachment exceeds size limit \(25 MB\)$/);
  const reset = { resolve: async () => [{ address: '8.8.8.8', family: 4 as const }], request: async () => { throw new Error('socket hang up'); } };
  await assert.rejects(downloadAttachment({ ...common, url: '/api/v2/attachments/1', dependencies: reset }), /^Error: Attachment download failed$/);
});

test('isAttachmentTooLarge separates a size refusal from every other failure', () => {
  const http = (status: number, data?: unknown) => Object.assign(new Error(`HTTP ${status}`), { response: { status, data } });
  const sizeBody = { description: 'Validation failed', errors: [{ field: 'attachments', message: 'Total attachment(s) size is 41 MB, it should not exceed 40 MB', code: 'invalid_size' }] };
  assert.equal(isAttachmentTooLarge(new Error('Attachment exceeds size limit (25 MB)')), true);
  assert.equal(isAttachmentTooLarge(http(413, '<html>413 Request Entity Too Large</html>')), true);
  assert.equal(isAttachmentTooLarge(http(400, sizeBody)), true);
  assert.equal(isAttachmentTooLarge(http(400, { errors: [{ code: 'invalid_value' }, { code: 'invalid_size' }] })), true);
  assert.equal(isAttachmentTooLarge(http(400, { errors: [{ field: 'body', code: 'invalid_value' }] })), false);
  assert.equal(isAttachmentTooLarge(http(400, { errors: [] })), false);
  assert.equal(isAttachmentTooLarge(http(400, 'invalid_size')), false);
  assert.equal(isAttachmentTooLarge(http(400)), false);
  assert.equal(isAttachmentTooLarge(http(422, sizeBody)), false);
  assert.equal(isAttachmentTooLarge(http(500, sizeBody)), false);
  assert.equal(isAttachmentTooLarge(new Error('Attachment download failed')), false);
  for (const value of [undefined, null, 'Attachment exceeds size limit (25 MB)', {}]) assert.equal(isAttachmentTooLarge(value), false);
});

test('assertAttachmentSize rejects only a size above the cap', () => {
  const cap = 25 * 1024 * 1024;
  for (const size of [cap, 0, 1, undefined, null, 'text', NaN]) assert.doesNotThrow(() => assertAttachmentSize(size));
  assert.throws(() => assertAttachmentSize(cap + 1), (error: Error) => error.message === 'Attachment exceeds size limit (25 MB)' && isAttachmentTooLarge(error));
  assert.throws(() => assertAttachmentSize(String(cap + 1)), /Attachment exceeds size limit \(25 MB\)/);
});

test('inline image download and upload failures propagate without fallback or success', async () => {
  const service = new InlineImageService();
  let uploads = 0;
  const fresh: any = { downloadAttachment: async () => { throw new Error('download failed'); } };
  const jira: any = { addAttachment: async () => { uploads++; throw new Error('upload failed'); } };
  const html = '<p>text<img src="https://example.invalid/?token=secret"></p>';
  await assert.rejects(service.processFreshHtmlImagesForJira(html, 'P-1', jira, fresh), /download failed/);
  assert.equal(uploads, 0);
  fresh.downloadAttachment = async () => Buffer.from('x');
  await assert.rejects(service.processFreshHtmlImagesForJira(html, 'P-1', jira, fresh), /upload failed/);
  assert.equal(uploads, 1);
});

test('Freshservice permits only the canonical attachment endpoint on its origin', async () => {
  for (const url of ['/file', '/helpdesk/attachments/42', '/api/v2/agents', '/api/v2/tickets/1',
    '/api/v2/itil_attachments/42', '/api/v2/attachments/0', '/api/v2/attachments/01',
    '/api/v2/attachments/42/', '/api/v2/attachments/42?x=1', '/api/v2/attachments/42?',
    '/api/v2/attachments/42#', '/API/v2/attachments/42', '/%61pi/v2/attachments/42',
    '//tenant.freshservice.com/api/v2/attachments/42', '/api//v2/attachments/42',
    '/x/../api/v2/attachments/42', '/%2e/api/v2/attachments/42',
    '/api/v2/attachments/%34%32', '/api/v2/attachments/%2534%2532',
    'https://tenant.freshservice.com/x/../api/v2/attachments/42']) {
    const f = fixture([]);
    await assert.rejects(downloadAttachment({ ...common, url, dependencies: f.dependencies }), /Attachment URL rejected/, url);
    assert.equal(f.calls.length, 0, url);
    const redirect = fixture([{ status: 302, location: url }]);
    await assert.rejects(downloadAttachment({ ...common, url: '/api/v2/attachments/1', dependencies: redirect.dependencies }), /Attachment URL rejected/, url);
    assert.equal(redirect.calls.length, 1, url);
  }
  for (const url of ['/api/v2/attachments/42', 'https://tenant.freshservice.com/api/v2/attachments/42']) {
    const f = fixture([{ status: 200 }]);
    assert.equal((await downloadAttachment({ ...common, url, dependencies: f.dependencies })).toString(), 'ok');
    assert.equal(f.calls[0].auth, 'Basic secret');
  }
});

test('Freshdesk and unspecified Freshworks platform deny credentialed downloads', async () => {
  for (const freshPlatform of ['freshdesk', undefined] as const) {
    const f = fixture([]);
    await assert.rejects(downloadAttachment({ ...common, freshPlatform, url: '/api/v2/attachments/42', dependencies: f.dependencies }), /Attachment URL rejected/);
    assert.equal(f.calls.length, 0);
  }
});

test('documented Freshdesk CDN host is allowed without credentials', async () => {
  const f = fixture([{ status: 200 }]);
  await downloadAttachment({ ...common, freshPlatform: 'freshdesk', url: 'https://cdn.freshdesk.com/file?signature=secret', dependencies: f.dependencies });
  assert.equal(f.calls[0].auth, undefined);
  const other = fixture([]);
  await assert.rejects(downloadAttachment({ ...common, url: 'https://evil.cdn.freshdesk.com/file', dependencies: other.dependencies }));
  assert.equal(other.calls.length, 0);
});

test('Freshdesk attachments-region host is scoped to the configured tenant and uses no credentials', async () => {
  const options = { ...common, baseUrl: 'https://tenant.freshdesk.com', freshPlatform: 'freshdesk' as const };
  const f = fixture([{ status: 200 }]);
  const host = 'tenant.attachments-euc1.freshdesk.com';
  await downloadAttachment({ ...options, url: `https://${host}/asset.png?signature=secret`, dependencies: f.dependencies });
  assert.deepEqual(f.calls, [{ url: `https://${host}`, auth: undefined, address: '8.8.8.8' }]);

  for (const unapproved of ['other.attachments-euc1.freshdesk.com', `${host}.example.net`]) {
    const blocked = fixture([]);
    await assert.rejects(downloadAttachment({ ...options, url: `https://${unapproved}/asset.png`, dependencies: blocked.dependencies }), /Attachment host rejected/);
    assert.equal(blocked.calls.length, 0);
  }
});

test('allowCredentialed: false blocks same-origin tenant URLs while permitting approved CDN hosts without auth', async () => {
  for (const url of ['/api/v2/attachments/42', 'https://tenant.freshservice.com/api/v2/attachments/42', 'https://tenant.freshservice.com/helpdesk/attachments/42']) {
    const f = fixture([]);
    await assert.rejects(downloadAttachment({ ...common, url, allowCredentialed: false, dependencies: f.dependencies }), /Attachment URL rejected/, url);
    assert.equal(f.calls.length, 0, url);
  }
  const cdn = fixture([{ status: 200 }]);
  assert.equal((await downloadAttachment({
    ...common,
    url: 'https://eucattachment.freshservice.com/inline/attachment?token=xyz',
    allowCredentialed: false,
    dependencies: cdn.dependencies
  })).toString(), 'ok');
  assert.equal(cdn.calls[0].auth, undefined);

  const redirect = fixture([{ status: 302, location: 'https://tenant.freshservice.com/api/v2/attachments/42' }]);
  await assert.rejects(downloadAttachment({
    ...common,
    url: 'https://eucattachment.freshservice.com/inline/attachment?token=xyz',
    allowCredentialed: false,
    dependencies: redirect.dependencies
  }), /redirect|rejected/i);
  assert.equal(redirect.calls.length, 1);
});

test('Jira permits only documented attachment endpoints on its origin and blocks traversal', async () => {
  const baseUrl = 'https://tenant.atlassian.net';
  for (const url of [
    '/attachment/1', '/rest/api/3/myself', '/rest/api/3/issue/P-1',
    '/rest/api/3/attachment/content/0', '/rest/api/3/attachment/content/01',
    '/rest/api/3/attachment/content/1/extra', '/rest/api/3/attachment/content/1?x=1',
    '/rest/api/3/attachment/content/1#frag', '/REST/api/3/attachment/content/1',
    '/x/../rest/api/3/attachment/content/1', '/%2e/rest/api/3/attachment/content/1',
    '/rest/api/3//attachment/content/1', '//tenant.atlassian.net/rest/api/3/attachment/content/1',
    '/secure/attachment/42/', '/secure/attachment/42/.', '/secure/attachment/42/..',
    '/secure/attachment/42/%2e%2e', '/secure/attachment/42/a%2fb', '/secure/attachment/42/a/b',
    '/wiki/download/attachments/42/', '/wiki/download/other/42/file.png'
  ]) {
    const f = fixture([]);
    await assert.rejects(downloadAttachment({ ...common, provider: 'jira', baseUrl, url, dependencies: f.dependencies }), /Attachment URL rejected/, url);
    assert.equal(f.calls.length, 0, url);
    const redirect = fixture([{ status: 302, location: url }]);
    await assert.rejects(downloadAttachment({ ...common, provider: 'jira', baseUrl, url: '/rest/api/3/attachment/content/1', dependencies: redirect.dependencies }), /Attachment URL rejected/, url);
    assert.equal(redirect.calls.length, 1, url);
  }
  for (const url of [
    '/rest/api/3/attachment/content/1',
    'https://tenant.atlassian.net/rest/api/3/attachment/content/42',
    '/rest/api/2/attachment/content/42',
    '/rest/api/latest/attachment/content/42',
    '/secure/attachment/42/report.pdf',
    '/secure/attachment/42/Screen%20Shot%20(1).png',
    '/wiki/download/attachments/42/diagram.png',
    '/wiki/download/thumbnails/42/diagram.png'
  ]) {
    const f = fixture([{ status: 200 }]);
    assert.equal((await downloadAttachment({ ...common, provider: 'jira', baseUrl, url, dependencies: f.dependencies })).toString(), 'ok', url);
    assert.equal(f.calls[0].auth, 'Basic secret', url);
  }
  const dc = fixture([{ status: 200 }]);
  assert.equal((await downloadAttachment({
    ...common,
    provider: 'jira',
    baseUrl: 'https://jira.example.com/jira',
    url: 'https://jira.example.com/jira/secure/attachment/42/report.pdf',
    dependencies: dc.dependencies
  })).toString(), 'ok');
});

test('on the shared Atlassian API gateway the credential reaches only this tenant prefix', async () => {
  const baseUrl = 'https://api.atlassian.com/ex/jira/cloud-1';
  const content = `${baseUrl}/rest/api/3/attachment/content/42`;
  const f = fixture([{ status: 303, location: 'https://api.media.atlassian.com/file/x/binary?token=t' }, { status: 200 }]);
  assert.equal((await downloadAttachment({ ...common, provider: 'jira', baseUrl, url: content, dependencies: f.dependencies })).toString(), 'ok');
  assert.deepEqual(f.calls, [
    { url: 'https://api.atlassian.com', auth: 'Basic secret', address: undefined },
    { url: 'https://api.media.atlassian.com', auth: undefined, address: '8.8.8.8' }
  ]);
  for (const url of [
    '/rest/api/3/attachment/content/42',
    'https://api.atlassian.com/rest/api/3/attachment/content/42',
    'https://api.atlassian.com/ex/jira/other/rest/api/3/attachment/content/42',
    'https://api.atlassian.com/ex/jira/cloud-12/rest/api/3/attachment/content/42',
    'https://api.atlassian.com/ex/jira/cloud-1/../other/rest/api/3/attachment/content/42'
  ]) {
    const rejected = fixture([]);
    await assert.rejects(downloadAttachment({ ...common, provider: 'jira', baseUrl, url, dependencies: rejected.dependencies }), /Attachment URL rejected/, url);
    assert.equal(rejected.calls.length, 0, url);
  }
  const site = fixture([]);
  await assert.rejects(downloadAttachment({ ...common, provider: 'jira', baseUrl, url: 'https://tenant.atlassian.net/rest/api/3/attachment/content/42', dependencies: site.dependencies }), /Attachment host rejected/);
  assert.equal(site.calls.length, 0);
});

test('publicAddress and resolvePublicAddress validate DNS results', async () => {
  assert.equal(publicAddress({ address: '93.184.216.34', family: 4 }), true);
  assert.equal(publicAddress({ address: '2606:4700:4700::1111', family: 6 }), true);
  assert.equal(publicAddress({ address: '127.0.0.1', family: 4 }), false);
  assert.equal(publicAddress({ address: '::1', family: 6 }), false);
  assert.equal(publicAddress({ address: '::ffff:127.0.0.1', family: 6 }), false);
  assert.equal(publicAddress({ address: '93.184.216.34', family: 6 }), false);

  assert.deepEqual(
    await resolvePublicAddress('hooks.example', { resolve: async () => [{ address: '93.184.216.34', family: 4 }] }),
    { address: '93.184.216.34', family: 4 }
  );
  await assert.rejects(resolvePublicAddress('empty.example', { resolve: async () => [] }), /rejected/);
  await assert.rejects(resolvePublicAddress('mixed.example', { resolve: async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.1', family: 4 }] }), /rejected/);
  await assert.rejects(resolvePublicAddress('fail.example', { resolve: async () => { throw new Error('ENOTFOUND'); } }), /resolution failed/);
  await assert.rejects(resolvePublicAddress('slow.example', { resolve: () => new Promise(() => {}), timeoutMs: 5 }), /timed out/);
});


test('downloadAttachment exercises real defaultDependencies.request over loopback HTTP for 200, 302 redirect, 404, encoded, and oversized responses', async t => {
  const seenRequests: Array<{ url: string; auth?: string; acceptEncoding?: string }> = [];
  const server = http.createServer((req, res) => {
    seenRequests.push({
      url: req.url || '',
      auth: req.headers.authorization,
      acceptEncoding: req.headers['accept-encoding'] as string | undefined
    });

    if (req.url === '/rest/api/3/attachment/content/1') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.from('loopback-binary'));
      return;
    }
    if (req.url === '/rest/api/3/attachment/content/2') {
      res.writeHead(302, { Location: '/secure/attachment/2/image.png' });
      res.end();
      return;
    }
    if (req.url === '/secure/attachment/2/image.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(Buffer.from('redirected-image'));
      return;
    }
    if (req.url === '/rest/api/3/attachment/content/404') {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    if (req.url === '/rest/api/3/attachment/content/3') {
      res.writeHead(200, { 'Content-Encoding': 'gzip' });
      res.end(Buffer.from('gzip-bytes'));
      return;
    }
    if (req.url === '/rest/api/3/attachment/content/4') {
      const oversize = 25 * 1024 * 1024 + 1;
      res.writeHead(200, { 'Content-Length': String(oversize) });
      res.end(Buffer.alloc(oversize));
      return;
    }
    res.writeHead(500);
    res.end();
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });

  const { port } = server.address() as AddressInfo;
  const baseOpts = {
    baseUrl: `http://127.0.0.1:${port}`,
    provider: 'jira' as const,
    authorization: 'Basic loopback-secret'
  };

  // 1. Direct 200 OK
  const direct = await downloadAttachment({ ...baseOpts, url: '/rest/api/3/attachment/content/1' });
  assert.equal(direct.toString(), 'loopback-binary');
  assert.deepEqual(seenRequests[0], {
    url: '/rest/api/3/attachment/content/1',
    auth: 'Basic loopback-secret',
    acceptEncoding: 'identity'
  });

  // 2. 302 redirect followed manually across same-origin allowed endpoints
  const redirected = await downloadAttachment({ ...baseOpts, url: '/rest/api/3/attachment/content/2' });
  assert.equal(redirected.toString(), 'redirected-image');
  assert.deepEqual(seenRequests.slice(1, 3).map(r => r.url), [
    '/rest/api/3/attachment/content/2',
    '/secure/attachment/2/image.png'
  ]);
  assert.equal(seenRequests[2].auth, 'Basic loopback-secret');

  // 3. 404 status handled via validateStatus: () => true
  await assert.rejects(
    downloadAttachment({ ...baseOpts, url: '/rest/api/3/attachment/content/404' }),
    /Attachment download failed \(HTTP 404\)/
  );

  // 4. Encoded response rejected (decompress: false preserves Content-Encoding)
  await assert.rejects(
    downloadAttachment({ ...baseOpts, url: '/rest/api/3/attachment/content/3' }),
    /Encoded attachment response rejected/
  );

  // 5. Oversized response rejected by axios maxContentLength, reported as a size error and not as a transport failure
  await assert.rejects(
    downloadAttachment({ ...baseOpts, url: '/rest/api/3/attachment/content/4' }),
    (error: Error) => /Attachment exceeds size limit \(25 MB\)/.test(error.message) && isAttachmentTooLarge(error)
  );
});

test('downloadAttachment rejects malformed URLs, DNS failures, and transport request errors', async () => {
  await assert.rejects(
    downloadAttachment({ ...common, provider: 'jira', baseUrl: 'https://tenant.atlassian.net', url: '/rest/api/3/attachment/content/1\\bad' }),
    /Invalid attachment URL/
  );
  await assert.rejects(
    downloadAttachment({ ...common, baseUrl: 'not-a-valid-url', url: '/api/v2/attachments/1' }),
    /Invalid attachment URL/
  );

  await assert.rejects(
    downloadAttachment({
      ...common,
      url: 'https://eucattachment.freshservice.com/file',
      dependencies: {
        resolve: async () => { throw new Error('ENOTFOUND'); },
        request: async () => ({ status: 200, body: Buffer.from('x') })
      }
    }),
    /Attachment DNS resolution failed/
  );

  await assert.rejects(
    downloadAttachment({
      ...common,
      url: '/api/v2/attachments/1',
      dependencies: {
        resolve: async () => [{ address: '8.8.8.8', family: 4 }],
        request: async () => { throw new Error('socket hang up'); }
      }
    }),
    /Attachment download failed/
  );
});

const inlineBase = { ...common, baseUrl: 'https://tenant.freshdesk.com', freshPlatform: 'freshdesk' as const };
const inlineChain = () => [
  { status: 302, location: 'https://tenant.freshdesk.com/inline/attachment?token=t' },
  { status: 302, location: 'https://tenant.attachments-euc1.freshdesk.com/data/helpdesk/attachments/production/1/original/a.png?Expires=1&Signature=s' },
  { status: 200 }
];

test('Freshdesk inline token URL bounces through the tenant origin without credentials', async () => {
  for (const allowCredentialed of [false, undefined, true]) {
    const f = fixture(inlineChain());
    const body = await downloadAttachment({ ...inlineBase, allowCredentialed, url: 'https://eucattachment.freshdesk.com/inline/attachment?token=t', dependencies: f.dependencies });
    assert.equal(body.toString(), 'ok');
    assert.deepEqual(f.calls, [
      { url: 'https://eucattachment.freshdesk.com', auth: undefined, address: '8.8.8.8' },
      { url: 'https://tenant.freshdesk.com', auth: undefined, address: '8.8.8.8' },
      { url: 'https://tenant.attachments-euc1.freshdesk.com', auth: undefined, address: '8.8.8.8' }
    ]);
  }
});

test('Freshservice inline token URL redirects straight to the signed attachment host without credentials', async () => {
  // Chain seen live for an image pasted into a description and into a private note (JFSHD-193).
  const f = fixture([
    { status: 302, location: 'https://tenant.euc-attachments.freshservice.com/data/helpdesk/attachments/production/1/original/a.png?Expires=1&Signature=s&Key-Pair-Id=k' },
    { status: 200 }
  ]);
  const body = await downloadAttachment({ ...common, baseUrl: 'https://tenant.freshservice.com', freshPlatform: 'freshservice', allowCredentialed: false,
    url: 'https://eucattachment.freshservice.com/inline/attachment?token=t', dependencies: f.dependencies });
  assert.equal(body.toString(), 'ok');
  assert.deepEqual(f.calls, [
    { url: 'https://eucattachment.freshservice.com', auth: undefined, address: '8.8.8.8' },
    { url: 'https://tenant.euc-attachments.freshservice.com', auth: undefined, address: '8.8.8.8' }
  ]);
});

test('Freshdesk inline token exception is limited to the exact path on Freshworks SaaS origins', async () => {
  for (const url of ['/inline/attachment/x', '/inline/attachments', '/inline/../api/v2/tickets', '/inline/%2e%2e/x', '//inline/attachment', '/inline/%61ttachment', '/inline/./attachment', 'http://tenant.freshdesk.com/inline/attachment', 'https://tenant.freshdesk.com:444/inline/attachment']) {
    const f = fixture([{ status: 200 }]);
    await assert.rejects(downloadAttachment({ ...inlineBase, url, dependencies: f.dependencies }), url);
    assert.equal(f.calls.length, 0, url);
  }
  const jira = fixture([{ status: 200 }]);
  await assert.rejects(downloadAttachment({ ...inlineBase, provider: 'jira', url: '/inline/attachment?token=t', dependencies: jira.dependencies }));
  assert.equal(jira.calls.length, 0);
  const onPrem = fixture([{ status: 200 }]);
  await assert.rejects(downloadAttachment({ ...inlineBase, baseUrl: 'https://helpdesk.example.com', url: 'https://helpdesk.example.com/inline/attachment?token=t', allowCredentialed: false, dependencies: onPrem.dependencies }));
  assert.equal(onPrem.calls.length, 0);
  const priv = fixture([{ status: 200 }], [{ address: '10.0.0.5', family: 4 }]);
  await assert.rejects(downloadAttachment({ ...inlineBase, url: '/inline/attachment?token=t', allowCredentialed: false, dependencies: priv.dependencies }));
  assert.equal(priv.calls.length, 0);
});

test('after the Freshdesk inline hop other same-origin paths are still rejected', async () => {
  for (const next of ['/api/v2/attachments/1', '/helpdesk/attachments/1']) {
    const f = fixture([
      { status: 302, location: 'https://tenant.freshdesk.com/inline/attachment?token=t' },
      { status: 302, location: next }
    ]);
    await assert.rejects(downloadAttachment({ ...inlineBase, url: 'https://eucattachment.freshdesk.com/inline/attachment?token=t', dependencies: f.dependencies }));
    assert.equal(f.calls.length, 2);
    assert.ok(f.calls.every(c => c.auth === undefined));
  }
});
