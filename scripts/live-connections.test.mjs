import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { listConnections, selectConnection, loadConnection, selectSandboxCommentAuthors } from './live-connections.mjs';

const connections = [
  { id: 'j1', type: 'jira', name: 'Prod Jira', rawConfig: '{}' },
  { id: 'f1', type: 'fresh', name: 'Freshservice', rawConfig: '{}' },
  { id: 'j2', type: 'jira', name: 'Staging Jira', rawConfig: '{}' },
  { id: 'f2', type: 'fresh', name: 'Freshdesk', rawConfig: '{}' },
];

test('defaults to the first connection of the requested type', () => {
  assert.equal(selectConnection(connections, 'jira').id, 'j1');
  assert.equal(selectConnection(connections, 'fresh', '  ').id, 'f1');
});

test('selects by id or by name', () => {
  assert.equal(selectConnection(connections, 'jira', 'j2').id, 'j2');
  assert.equal(selectConnection(connections, 'fresh', 'Freshdesk').id, 'f2');
});

test('rejects a missing type, an unknown selector, a wrong type and an ambiguous name', () => {
  assert.throws(() => selectConnection([], 'jira'), /No Jira connection exists/);
  assert.throws(() => selectConnection(connections, 'jira', 'nope'), /No Jira connection with id or name "nope"; available: "Prod Jira", "Staging Jira"/);
  assert.throws(() => selectConnection(connections, 'jira', 'f1'), /"Freshservice" is a Freshworks connection, not a Jira one/);
  const twins = [...connections, { id: 'j3', type: 'jira', name: 'Prod Jira', rawConfig: '{}' }];
  assert.throws(() => selectConnection(twins, 'jira', 'Prod Jira'), /Several Jira connections are named "Prod Jira"/);
});

test('sandbox selects named comment authors independently of the oldest connections', () => {
  const jira = { id: 'ja', type: 'jira', name: 'Jira Comment Author' };
  const fresh = { id: 'fa', type: 'fresh', name: 'Freshservice Comment Author' };
  assert.equal(selectSandboxCommentAuthors(connections, {}), null);
  assert.deepEqual(selectSandboxCommentAuthors([...connections, jira, fresh], {}), { jira, fresh });
  assert.equal(selectSandboxCommentAuthors([...connections, jira, fresh], {}, 'freshdesk'), null);
  assert.throws(() => selectSandboxCommentAuthors([...connections, jira], {}), /No Freshworks connection with id or name "Freshservice Comment Author"/);
  assert.deepEqual(selectSandboxCommentAuthors(connections, {
    LIVE_JIRA_COMMENT_CONNECTION: 'j2', LIVE_FRESH_COMMENT_CONNECTION: 'Freshdesk'
  }), { jira: connections[2], fresh: connections[3] });
  const desk = { id: 'da', type: 'fresh', name: 'Freshdesk Comment Author' };
  assert.deepEqual(selectSandboxCommentAuthors([...connections, jira, fresh, desk], {}, 'freshdesk'), { jira, fresh: desk });
});

test('lists connections oldest first from the connections table and decodes the selected config', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE connections (id TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT NOT NULL, config TEXT NOT NULL, created_at DATETIME, updated_at DATETIME)');
  const insert = db.prepare('INSERT INTO connections (id, type, name, config, created_at) VALUES (?, ?, ?, ?, ?)');
  insert.run('b', 'jira', 'Second', '{"baseUrl":"https://b.atlassian.net"}', '2026-01-02 00:00:00');
  insert.run('a', 'jira', 'First', 'enc:v1:x', '2026-01-01 00:00:00');
  const listed = listConnections(db);
  assert.deepEqual(listed.map(connection => connection.id), ['a', 'b']);
  const first = loadConnection(selectConnection(listed, 'jira'), value => value === 'enc:v1:x' ? '{"baseUrl":"https://a.atlassian.net"}' : value);
  assert.equal(first.name, 'First');
  assert.equal(first.config.baseUrl, 'https://a.atlassian.net');
  db.close();
});

test('a database without the connections table gets an actionable error', () => {
  const db = new Database(':memory:');
  assert.throws(() => listConnections(db), /no connections table; start the current server version/);
  db.close();
});
