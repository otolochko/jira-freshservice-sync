import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import Database from 'better-sqlite3';
import { CASES, runCase } from './bench-cases.mjs';
import { canReuse, linkAt, seedDatabases } from './bench-seed.mjs';
import { parseBenchArgs, renderMarkdown, runInChild, withWorkCopy } from './bench.mjs';

const LINKS = 400;
let dir;
let files;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-bench-'));
  files = seedDatabases(dir, LINKS);
});

after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('every case runs against the compiled code', async t => {
  for (const testCase of CASES) {
    await t.test(testCase.name, async () => {
      const run = file => runCase(testCase, { file, links: LINKS, maxSamples: 1, budgetMs: 1 });
      const result = testCase.writes ? await withWorkCopy(files[testCase.state], run) : await run(files[testCase.state]);
      assert.equal(result.samples, 1);
      for (const field of ['medianMs', 'p95Ms', 'maxMs', 'openMs', 'baseRssMb', 'peakRssMb', ...(/^(polling|discovery|sweep)/.test(testCase.name) ? ['stallMs'] : [])]) {
        assert.ok(Number.isFinite(result[field]), field);
      }
    });
  }
  assert.deepEqual(fs.readdirSync(dir).filter(name => !Object.values(files).includes(path.join(dir, name))), [], 'copies are removed');
});

test('every rule gets the same kind of links', () => {
  const db = new Database(files.steady, { readonly: true });
  try {
    const rows = db.prepare('SELECT jira_issue_key AS key, length(metadata) AS size FROM sync_links').all();
    const long = rows.filter(row => row.size > 8000).map(row => row.key.split('-')[0]);
    // The largest rule owns half of the links, so also about half of those with a long description.
    const share = long.filter(project => project === linkAt(0).jiraKey.split('-')[0]).length / long.length;
    assert.ok(share > 0.4 && share < 0.6, `share ${share}`);
    const failed = db.prepare("SELECT COUNT(DISTINCT integration_id) AS rules FROM queue_jobs WHERE status = 'FAILED'").get();
    assert.ok(failed.rules > 2, `failed jobs of ${failed.rules} rules`);
  } finally {
    db.close();
  }
});

test('only databases of the last hours are reused', t => {
  assert.equal(canReuse(files), true);
  assert.equal(canReuse({ ...files, backlog: `${files.backlog}.missing` }), false);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 13 * 3_600_000 });
  assert.equal(canReuse(files), false);
});

test('a case runs in its own process', async () => {
  const options = { file: files.steady, links: LINKS, maxSamples: 1, budgetMs: 1 };
  const result = await runInChild('GET /api/stats', options);
  assert.equal(result.status, 'ok', result.error);
  assert.ok(Number.isFinite(result.medianMs));

  const failed = await runInChild('no such case', options);
  assert.equal(failed.status, 'error');
  assert.match(failed.error, /TypeError/);
});

test('a failed case shows its status in the report', () => {
  const ok = { name: 'a', group: 'Polling', links: 10_000, status: 'ok', medianMs: 0.05, p95Ms: 4210.4, stallMs: 1.23, peakRssMb: 80.4 };
  const markdown = renderMarkdown({
    startedAt: 'now', environment: { node: 'v22' },
    sizes: [10_000, 1_000_000].map(links => ({ links, seedMs: null, steadyBytes: 0, backlogBytes: 0 })),
    results: [ok, { name: 'a', group: 'Polling', links: 1_000_000, status: 'out of memory' }],
  });
  assert.ok(markdown.includes('| a | 0.05 | 4,210 | 1.2 | out of memory | out of memory | out of memory |'), markdown);
  assert.ok(markdown.includes('| a | 80 | out of memory |'), markdown);
});

test('the command line is parsed', () => {
  assert.deepEqual(parseBenchArgs([]).sizes, [10_000, 100_000, 1_000_000]);
  const options = parseBenchArgs(['--links', '2000', '--only', 'claim', '--reuse']);
  assert.deepEqual([options.sizes, options.only('idle claim'), options.only('GET /api/stats'), options.reuse], [[2000], true, false, true]);
  assert.equal(parseBenchArgs(['--only', 'GET /api/inbox?view=groups']).only('GET /api/inbox?view=groups'), true, 'a name as it is');
  assert.throws(() => parseBenchArgs(['--links', '10k']), /--links/);
});
