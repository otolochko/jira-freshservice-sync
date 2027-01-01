import test from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase, QUEUE_PRIORITY } from '../db/database.js';

/** The plans of the statements a call runs, taken from the statements themselves: a changed query cannot leave the test behind. */
function plansOf(db: AppDatabase, call: () => unknown): string[] {
  const raw = (db as any).db;
  const prepare = raw.prepare;
  const plans: string[] = [];
  raw.prepare = (sql: string) => {
    const statement = prepare.call(raw, sql);
    for (const method of ['all', 'get', 'run']) {
      const run = statement[method].bind(statement);
      statement[method] = (...params: unknown[]) => {
        plans.push(prepare.call(raw, `EXPLAIN QUERY PLAN ${sql}`).all(...params).map((row: { detail: string }) => row.detail).join(' | '));
        return run(...params);
      };
    }
    return statement;
  };
  try { call(); } finally { delete raw.prepare; }
  return plans;
}

// SQLite runs on the event loop: what a dashboard asks for again and again must not read the row of every link or job, or
// sort them all (JFSHD-225). A count may walk an index that covers it.
test('the health report, the links list and the rules list read through their indexes', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const page = { limit: 50, offset: 100 };

  const [, all] = plansOf(db, () => db.listSyncLinks(page));
  assert.equal(all, 'SCAN sync_links USING INDEX idx_sync_links_recent');
  const [count, ofRule] = plansOf(db, () => db.listSyncLinks({ ...page, integrationId: 'r' }));
  assert.match(count, /USING COVERING INDEX idx_sync_links_integration/);
  assert.equal(ofRule, 'SEARCH sync_links USING INDEX idx_sync_links_integration_recent (integration_id=?)');
  const [newest] = plansOf(db, () => db.listNewestSyncLinks('r', 'j', 'f', 200));
  assert.equal(newest, 'SEARCH sync_links USING INDEX idx_sync_links_integration_recent (integration_id=?)');

  assert.deepEqual(plansOf(db, () => db.listFlaggedSyncLinks()), ['SCAN sync_links USING INDEX idx_sync_links_flagged']);
  assert.deepEqual(plansOf(db, () => db.getQueueJobGroups()), ['SCAN queue_jobs USING COVERING INDEX idx_queue_status_type']);
  assert.deepEqual(plansOf(db, () => db.countWorkByIntegration()),
    ['SCAN sync_links USING COVERING INDEX idx_sync_links_integration', 'SEARCH queue_jobs USING COVERING INDEX idx_queue_fair (status=?)']);
  assert.match(plansOf(db, () => db.countOpenJobsByIntegration(['r']))[0], /^SEARCH queue_jobs USING COVERING INDEX idx_queue_fair \(status=\?\)/);
});

test('a read of every link scans the table instead of walking an index through the whole file', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const filter = () => true;
  assert.deepEqual(plansOf(db, () => db.listSyncLinks({ limit: 50, offset: 0, filter })), ['SCAN sync_links | USE TEMP B-TREE FOR ORDER BY']);
  assert.deepEqual(plansOf(db, () => db.listSyncLinks({ limit: 50, offset: 0, filter, integrationId: 'r' })),
    ['SEARCH sync_links USING INDEX idx_sync_links_integration (integration_id=?) | USE TEMP B-TREE FOR ORDER BY']);
  // A sweep queues the pairs of a rule in the order of this read: as they were linked.
  assert.deepEqual(plansOf(db, () => db.getSyncLinksByIntegration('r')), ['SEARCH sync_links USING INDEX idx_sync_links_integration (integration_id=?)']);
});

test('a claim finds the tiers, the rules and the jobs with index probes only', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  db.enqueuePollingEntities('r', 'JIRA_TO_FRESH', ['P-1']);
  const plans = plansOf(db, () => assert.ok(db.claimNextJob({ running: [], lastClaimed: new Map() })));
  const reads = plans.flatMap(plan => plan.split(' | ')).filter(step => /queue_jobs|TEMP B-TREE/.test(step));
  assert.deepEqual(reads.map(step => step.replace(/^SEARCH queue_jobs USING (COVERING )?INDEX idx_queue_fair /, '')), [
    '(status=?)', '(status=? AND priority>?)', // The first tier and the next one.
    '(status=? AND priority=?)', '(status=? AND priority=? AND integration_id>?)', // The same for the rules of a tier.
    // The oldest due job without a rule and of a rule.
    ...Array(2).fill('(status=? AND priority=? AND integration_id=? AND scheduled_at<?)'),
    'SEARCH queue_jobs USING INDEX sqlite_autoindex_queue_jobs_1 (id=?)' // The write that claims it.
  ]);
});

test('a waiting job is found and raised by its key, however many jobs wait', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  db.enqueuePollingEntities('r', 'JIRA_TO_FRESH', ['P-1'], { priority: QUEUE_PRIORITY.SWEEP });
  const plans = plansOf(db, () => assert.equal(db.enqueuePollingEntities('r', 'JIRA_TO_FRESH', ['P-1'])[0].action, 'raised'));
  assert.deepEqual(plans, Array(2).fill('SEARCH queue_jobs USING INDEX idx_queue_dedup (dedup_key=? AND status=?)'));
});

test('links are listed newest sync first, equal times by id and never-synced ones last, by every reader alike', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  db.saveIntegration({ id: 'r', name: 'R', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [] } as any);
  const times: Array<[string, string | null]> = [['never-b', null], ['tie-b', '2026-01-02 00:00:00'], ['old', '2026-01-01 00:00:00'], ['never-a', null], ['new', '2026-01-03 00:00:00'], ['tie-a', '2026-01-02 00:00:00']];
  times.forEach(([id, at], i) => {
    db.saveSyncLink({ id, integrationId: 'r', jiraIssueId: String(i), jiraIssueKey: `P-${i}`, freshTicketId: i + 1, lastSyncedAt: '' });
    (db as any).db.prepare('UPDATE sync_links SET last_synced_at = ? WHERE id = ?').run(at, id);
  });
  const expected = ['new', 'tie-a', 'tie-b', 'old', 'never-a', 'never-b'];
  const page = { limit: 50, offset: 0 };
  const readers = {
    all: db.listSyncLinks(page), rule: db.listSyncLinks({ ...page, integrationId: 'r' }), search: db.listSyncLinks({ ...page, q: 'p-' }),
    filter: db.listSyncLinks({ ...page, filter: () => true }), newest: db.listNewestSyncLinks('r', '', '', 50)
  };
  for (const [name, { links, total }] of Object.entries(readers)) assert.deepEqual([total, links.map(link => link.id)], [6, expected], name);
  assert.deepEqual(db.listSyncLinks({ limit: 2, offset: 3 }).links.map(link => link.id), ['old', 'never-a'], 'a later page');

  db.saveSyncLink({ id: 'p-10', integrationId: 'r', jiraIssueId: '10', jiraIssueKey: 'P-10', freshTicketId: 10, lastSyncedAt: '' });
  const matches = db.listSyncLinks({ ...page, q: 'p-1', filter: () => true }).links;
  assert.deepEqual(matches.map(link => link.jiraIssueKey), ['P-1', 'P-10'], 'an exact match comes before a newer pair, with a filter too');
});
