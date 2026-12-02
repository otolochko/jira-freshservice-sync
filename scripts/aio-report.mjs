import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import dotenv from 'dotenv';

const xmlEscape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');

/** Convert a live runner report to JUnit without transmitting provider identifiers or error payloads. */
export function liveReportXml(report) {
  if (!['freshdesk', 'freshservice'].includes(report.freshPlatform) || !report.finishedAt || !report.checks || typeof report.checks !== 'object') {
    throw new Error('A completed live report with a Freshworks platform and checks is required');
  }
  const checks = Object.entries(report.checks);
  if (!checks.length || checks.some(([, check]) => !['passed', 'failed', 'skipped'].includes(check.status))) {
    throw new Error('The live report must contain completed checks');
  }
  const cases = checks.map(([name, check]) => {
    const result = check.status === 'failed' ? '<failure message="Live check failed; see local report"/>'
      : check.status === 'skipped' ? '<skipped message="Live check skipped; see local report"/>' : '';
    return `<testcase classname="jira.${report.freshPlatform}.live" name="${xmlEscape(name)}">${result}</testcase>`;
  });
  const overallFailed = report.error || report.interrupted || report.requiredChecksPassed === false || checks.some(([, check]) => check.status === 'failed');
  const overallResult = overallFailed ? '<failure message="Live run incomplete or checks failed; see local report"/>' : '';
  cases.push(`<testcase classname="jira.${report.freshPlatform}.live" name="overall_run">${overallResult}</testcase>`);
  return `<?xml version="1.0" encoding="utf-8"?><testsuites><testsuite name="live-${report.freshPlatform}">${cases.join('')}</testsuite></testsuites>`;
}

/** Preserve the test names used by the initial AIO import and place them under a JUnit suite. */
export function offlineReportXml(xml, platform) {
  if (!['freshdesk', 'freshservice'].includes(platform) || !xml.includes('<testsuites>') || !xml.includes('<testcase ')) {
    throw new Error('Invalid offline JUnit report or platform');
  }
  return xml.replace('<testsuites>', `<testsuites><testsuite name="jira-${platform}">`)
    .replace('</testsuites>', '</testsuite></testsuites>')
    .replaceAll('classname="test"', `classname="jira.${platform}"`);
}

export async function importResults({ baseUrl, token, project, cycle, xml }) {
  const url = new URL(baseUrl);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname.replace(/\/+$/, '') !== '/aio-tcms/api/v1') {
    throw new Error('AIO_API_URL must be an HTTPS AIO Tests API v1 base URL');
  }
  if (!/^[A-Z][A-Z0-9_]*$/.test(project) || !/^[A-Za-z0-9_-]+$/.test(cycle)) throw new Error('Invalid project or cycle key');
  const form = new globalThis.FormData();
  form.set('file', new globalThis.Blob([xml], { type: 'text/xml' }), 'results.xml');
  form.set('createNewRun', 'true');
  form.set('addCaseToCycle', 'true');
  form.set('createCase', 'true');
  const response = await fetch(`${url.href.replace(/\/+$/, '')}/project/${encodeURIComponent(project)}/testcycle/${encodeURIComponent(cycle)}/import/results?type=JUnit`, {
    method: 'POST', headers: { Authorization: `AioAuth ${token}` }, body: form, signal: AbortSignal.timeout(60000), redirect: 'error'
  });
  if (!response.ok) throw new Error(`AIO import failed with HTTP ${response.status}`);
  const result = await response.json();
  if (result.status !== 'SUCCESS' || result.errorCount !== 0 || !Number.isInteger(result.successCount) || result.successCount < 1) {
    throw new Error(`AIO import incomplete (status ${result.status}, successes ${result.successCount}, errors ${result.errorCount})`);
  }
  return result.successCount;
}

async function main() {
  const [mode, argument, cycle] = process.argv.slice(2);
  if (!['offline', 'live'].includes(mode) || !argument || !cycle || process.argv.length !== 5) {
    throw new Error('Usage: node scripts/aio-report.mjs offline <freshdesk|freshservice> <cycle-key> OR live <run.json> <cycle-key>');
  }
  const local = fs.existsSync('.env.live-test') ? dotenv.parse(fs.readFileSync('.env.live-test')) : {};
  const token = process.env.AIO_TESTS_API_TOKEN || local.AIO_TESTS_API_TOKEN;
  const baseUrl = process.env.AIO_API_URL || local.AIO_API_URL;
  const project = process.env.AIO_PROJECT_KEY || local.AIO_PROJECT_KEY;
  if (!token || !baseUrl || !project) throw new Error('Set AIO_TESTS_API_TOKEN, AIO_API_URL and AIO_PROJECT_KEY');
  let xml, testStatus = 0;
  if (mode === 'offline') {
    if (!['freshdesk', 'freshservice'].includes(argument)) throw new Error('Unknown Freshworks platform');
    const file = `src/tests/jira${argument === 'freshdesk' ? 'Freshdesk' : 'Freshservice'}.test.ts`;
    const run = spawnSync(process.execPath, ['--import', 'tsx', '--test', '--test-reporter=junit', file], { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
    if (run.error || run.status === null) throw new Error('Unable to run offline tests');
    testStatus = run.status;
    xml = offlineReportXml(run.stdout, argument);
  } else {
    xml = liveReportXml(JSON.parse(fs.readFileSync(argument, 'utf8')));
  }
  const count = await importResults({ baseUrl, token, project, cycle, xml });
  console.log(`Imported ${count} results into ${cycle}`);
  if (testStatus) process.exitCode = testStatus;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
