import test from 'node:test';
import assert from 'node:assert/strict';
import { runCommentScenario, verifyCommentAuthors } from './live-comment-checks.mjs';

test('preflight authenticates separate authors and rejects bot identities and identity-less authentication', async () => {
  const jira = accountId => ({ testConnection: async () => ({ success: true, user: { accountId } }) });
  const fresh = id => ({ testConnection: async () => ({ success: true, agent: id ? { id } : undefined }) });
  const options = { jiraAuthor: jira('author'), freshAuthor: fresh(1), jiraBot: jira('bot'), freshBot: fresh(2), jiraBotId: 'bot', freshBotId: 2 };
  assert.deepEqual(await verifyCommentAuthors(options), { jiraAuthorId: 'author', freshAuthorId: 1, jiraBotId: 'bot', freshBotId: 2 });
  await assert.rejects(verifyCommentAuthors({ ...options, jiraAuthor: jira('bot') }), { code: 'JIRA_COMMENT_AUTHOR_IS_SYNC_BOT' });
  await assert.rejects(verifyCommentAuthors({ ...options, freshAuthor: fresh('2') }), { code: 'FRESH_COMMENT_AUTHOR_IS_SYNC_BOT' });
  await assert.rejects(verifyCommentAuthors({ ...options, freshAuthor: fresh() }), { code: 'FRESH_COMMENT_AUTHOR_UNVERIFIED' });
  await assert.rejects(verifyCommentAuthors({ ...options, jiraBotId: 'incorrect' }), { code: 'COMMENT_BOT_IDENTITY_MISMATCH' });
});

function fixture(mutate = () => {}) {
  const jira = [], fresh = [], progress = [];
  const copy = (source, target, bot, jiraTarget) => {
    for (const row of source) {
      if (row.authorId.endsWith('-bot') || target.some(other => other.text.includes(row.text))) continue;
      const result = { id: String(target.length), authorId: bot, text: row.text, visibility: jiraTarget && row.visibility === 'public' ? 'unflagged' : row.visibility };
      mutate(result, target, row);
      target.push(result);
    }
  };
  return {
    jira, fresh, progress,
    options: {
      prefix: 'live', jiraAuthorId: 'jira-human', freshAuthorId: 'fresh-human', jiraBotId: 'jira-bot', freshBotId: 'fresh-bot',
      addJira: async (text, privateFlag) => jira.push({ id: String(jira.length), authorId: 'jira-human', text, visibility: privateFlag ? 'private' : 'public' }),
      addFresh: async (text, privateFlag) => fresh.push({ id: String(fresh.length), authorId: 'fresh-human', text, visibility: privateFlag ? 'private' : 'public' }),
      readJira: async () => jira, readFresh: async () => fresh,
      syncJira: async () => copy(jira, fresh, 'fresh-bot', false),
      syncFresh: async () => copy(fresh, jira, 'jira-bot', true),
      wait: async predicate => { if (!await predicate()) throw new Error('timeout'); },
      record: entry => progress.push(entry),
    },
  };
}

test('verifies four cases and immutable sanitized progress', async () => {
  const f = fixture();
  await runCommentScenario(f.options);
  assert.equal(f.progress.filter(item => item.status === 'passed').length, 4);
  assert.equal(f.jira.length, 4);
  assert.equal(f.fresh.length, 4);
  assert.ok(f.progress.every(Object.isFrozen));
  assert.doesNotMatch(JSON.stringify(f.progress), /human|bot|live/);
});

for (const [name, mutate, code] of [
  ['wrong privacy', row => { row.visibility = 'private'; }, 'COMMENT_VISIBILITY_MISMATCH'],
  ['wrong author', row => { row.authorId = 'other'; }, 'COMMENT_AUTHOR_MISMATCH'],
  ['duplicate', (row, target) => { target.push({ ...row }); }, 'COMMENT_DUPLICATE'],
]) {
  test(`rejects ${name} immediately with a sanitized code`, async () => {
    const f = fixture(mutate);
    await assert.rejects(runCommentScenario(f.options), error => error.code === code && error.message === code);
    assert.deepEqual(f.progress.at(-1), { case: 'jira_public', status: 'failed', code });
  });
}

test('source requires explicit public visibility', async () => {
  const f = fixture();
  const add = f.options.addJira;
  f.options.addJira = async (...args) => { await add(...args); f.jira.at(-1).visibility = 'unflagged'; };
  await assert.rejects(runCommentScenario(f.options), { code: 'COMMENT_VISIBILITY_MISMATCH' });
});

test('reports missing propagation with a stable code', async () => {
  const f = fixture();
  f.options.syncJira = async () => {};
  await assert.rejects(runCommentScenario(f.options), { code: 'COMMENT_DESTINATION_TIMEOUT' });
});

test('detects a copy echoed back to its original record during reverse replay', async () => {
  const f = fixture();
  const reverse = f.options.syncFresh;
  f.options.syncFresh = async () => {
    await reverse();
    f.jira.push({ ...f.fresh[0], id: 'echo', authorId: 'jira-bot' });
  };
  await assert.rejects(runCommentScenario(f.options), { code: 'COMMENT_DUPLICATE' });
  assert.deepEqual(f.progress.at(-1), { case: 'jira_public', status: 'failed', code: 'COMMENT_DUPLICATE' });
});
