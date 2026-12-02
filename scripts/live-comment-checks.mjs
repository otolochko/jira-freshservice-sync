import { randomUUID } from 'node:crypto';

/** A sanitized verification failure suitable for live-test reports. */
export class CommentCheckError extends Error {
  constructor(code) {
    super(code);
    this.name = 'CommentCheckError';
    this.code = code;
  }
}

/** Credentials must resolve to separate provider identities before creating any fixture. */
export async function verifyCommentAuthors({ jiraAuthor, freshAuthor, jiraBot, freshBot, jiraBotId, freshBotId }) {
  const [jiraAuthorResult, freshAuthorResult, jiraBotResult, freshBotResult] = await Promise.all([
    jiraAuthor.testConnection(), freshAuthor.testConnection(), jiraBot.testConnection(), freshBot.testConnection()
  ]);
  const jiraAuthorId = jiraAuthorResult.user?.accountId;
  const freshAuthorId = Number(freshAuthorResult.agent?.id);
  if (!jiraAuthorResult.success || !jiraAuthorId) throw new CommentCheckError('JIRA_COMMENT_AUTHOR_UNVERIFIED');
  if (!freshAuthorResult.success || !Number.isSafeInteger(freshAuthorId) || freshAuthorId <= 0) {
    throw new CommentCheckError('FRESH_COMMENT_AUTHOR_UNVERIFIED');
  }
  if (!jiraBotResult.success || !jiraBotId || jiraBotResult.user?.accountId !== jiraBotId ||
      !freshBotResult.success || !Number.isSafeInteger(Number(freshBotId)) || Number(freshBotId) <= 0 ||
      Number(freshBotResult.agent?.id) !== Number(freshBotId)) {
    throw new CommentCheckError('COMMENT_BOT_IDENTITY_MISMATCH');
  }
  if (jiraAuthorId === jiraBotId) throw new CommentCheckError('JIRA_COMMENT_AUTHOR_IS_SYNC_BOT');
  if (freshAuthorId === Number(freshBotId)) throw new CommentCheckError('FRESH_COMMENT_AUTHOR_IS_SYNC_BOT');
  return { jiraAuthorId, freshAuthorId, jiraBotId, freshBotId };
}

/** Exercise both directions and visibilities with independently authored comments. */
export async function runCommentScenario({ prefix, jiraAuthorId, freshAuthorId, jiraBotId, freshBotId, addJira, addFresh, readJira, readFresh, syncJira, syncFresh, wait, record }) {
  const cases = [
    { name: 'jira_public', source: 'jira', visibility: 'public' },
    { name: 'jira_private', source: 'jira', visibility: 'private' },
    { name: 'fresh_public', source: 'fresh', visibility: 'public' },
    { name: 'fresh_private', source: 'fresh', visibility: 'private' },
  ];
  const report = (name, status, code) => record(Object.freeze({ case: name, status, ...(code ? { code } : {}) }));
  const check = (rows, body, authorId, visibility, allowUnflagged) => {
    const matches = rows.filter(row => typeof row.text === 'string' && row.text.includes(body));
    if (matches.length > 1) throw new CommentCheckError('COMMENT_DUPLICATE');
    if (!matches.length) return false;
    const row = matches[0];
    if (authorId == null || authorId === '' || row.authorId == null || String(row.authorId) !== String(authorId)) {
      throw new CommentCheckError('COMMENT_AUTHOR_MISMATCH');
    }
    if (row.visibility !== visibility && !(allowUnflagged && row.visibility === 'unflagged')) {
      throw new CommentCheckError('COMMENT_VISIBILITY_MISMATCH');
    }
    return true;
  };
  const poll = async (predicate, code) => {
    try {
      const result = await wait(predicate);
      if (result === false) throw new CommentCheckError(code);
    } catch (error) {
      if (error instanceof CommentCheckError) throw error;
      throw new CommentCheckError(code);
    }
  };
  for (const item of cases) {
    const isJira = item.source === 'jira';
    const body = `${prefix} ${item.name} ${randomUUID()}`;
    const sourceRead = isJira ? readJira : readFresh;
    const targetRead = isJira ? readFresh : readJira;
    const sourceAuthor = isJira ? jiraAuthorId : freshAuthorId;
    const targetAuthor = isJira ? freshBotId : jiraBotId;
    const allowUnflagged = !isJira && item.visibility === 'public';
    report(item.name, 'running');
    try {
      await (isJira ? addJira : addFresh)(body, item.visibility === 'private');
      await poll(async () => check(await sourceRead(), body, sourceAuthor, item.visibility, false), 'COMMENT_SOURCE_TIMEOUT');
      await (isJira ? syncJira : syncFresh)();
      await poll(async () => check(await targetRead(), body, targetAuthor, item.visibility, allowUnflagged), 'COMMENT_DESTINATION_TIMEOUT');
      await syncJira();
      await syncFresh();
      await poll(async () => {
        const source = check(await sourceRead(), body, sourceAuthor, item.visibility, false);
        const target = check(await targetRead(), body, targetAuthor, item.visibility, allowUnflagged);
        return source && target;
      }, 'COMMENT_REPLAY_TIMEOUT');
      report(item.name, 'passed');
    } catch (error) {
      const code = error instanceof CommentCheckError ? error.code : 'COMMENT_OPERATION_FAILED';
      report(item.name, 'failed', code);
      throw new CommentCheckError(code);
    }
  }
}
