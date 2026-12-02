import test from 'node:test';
import assert from 'node:assert/strict';
import { liveReportXml, offlineReportXml, importResults } from './aio-report.mjs';

test('live results preserve failures and skips without exporting provider details', () => {
  const xml = liveReportXml({ freshPlatform: 'freshdesk', finishedAt: '2026-01-01', requiredChecksPassed: false,
    checks: { passed: { status: 'passed' }, failed: { status: 'failed', error: { message: 'private URL' } }, skipped: { status: 'skipped', reason: 'private data' } } });
  assert.match(xml, /name="failed"><failure/);
  assert.match(xml, /name="skipped"><skipped/);
  assert.match(xml, /name="overall_run"><failure/);
  assert.doesNotMatch(xml, /private/);
  assert.throws(() => liveReportXml({ freshPlatform: 'freshdesk', checks: {} }), /completed live report/);
  assert.throws(() => liveReportXml({ freshPlatform: 'freshdesk', finishedAt: 'now', checks: { check: { status: 'running' } } }), /completed checks/);
});

test('offline XML is wrapped and uses platform-specific keys', () => {
  const xml = offlineReportXml('<?xml version="1.0"?><testsuites><testcase classname="test" name="example"/></testsuites>', 'freshdesk');
  assert.match(xml, /<testsuite name="jira-freshdesk">/);
  assert.match(xml, /classname="jira.freshdesk"/);
});

test('AIO import verifies the complete response and never follows redirects', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let request;
  globalThis.fetch = async (url, options) => { request = { url, options }; return { ok: true, json: async () => ({ status: 'SUCCESS', successCount: 3, errorCount: 0 }) }; };
  const input = { baseUrl: 'https://example.com/aio-tcms/api/v1', token: 'token', project: 'DEMO', cycle: 'DEMO-CY-1', xml: '<testsuites/>' };
  assert.equal(await importResults(input), 3);
  assert.equal(request.options.redirect, 'error');
  assert.equal(request.options.body.get('createNewRun'), 'true');
  assert.match(request.url, /DEMO-CY-1\/import\/results\?type=JUnit$/);
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ status: 'SUCCESS_WITH_ERROR', successCount: 2, errorCount: 1 }) });
  await assert.rejects(importResults(input), /incomplete/);
  await assert.rejects(importResults({ ...input, baseUrl: 'http://example.com/aio-tcms/api/v1' }), /HTTPS/);
});
