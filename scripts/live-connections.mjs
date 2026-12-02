/** Connection lookup for the live test: reads the `connections` table and selects one Jira and one Freshworks connection. */

const LABELS = { jira: 'Jira', fresh: 'Freshworks' };

/** All connections, oldest first, with the stored (possibly encrypted) config. Throws a clear error for a database without the table. */
export function listConnections(sqlite) {
  let rows;
  try {
    rows = sqlite.prepare('SELECT id, type, name, config, created_at FROM connections ORDER BY created_at, rowid').all();
  } catch (error) {
    if (/no such table: connections/i.test(error?.message)) {
      throw new Error('The selected database has no connections table; start the current server version once so it can migrate the database', { cause: error });
    }
    throw error;
  }
  return rows.map(row => ({ id: row.id, type: row.type, name: row.name, rawConfig: row.config, createdAt: row.created_at }));
}

/**
 * Picks the connection of `type` named by `selector` (an id or a name), or the oldest one when no selector is given.
 * The error messages name connections only; they never contain credentials.
 */
export function selectConnection(connections, type, selector) {
  const label = LABELS[type];
  const ofType = connections.filter(connection => connection.type === type);
  if (ofType.length === 0) {
    throw new Error(`No ${label} connection exists in the selected database; create one on the dashboard's Connections tab`);
  }
  const wanted = typeof selector === 'string' ? selector.trim() : '';
  if (!wanted) return ofType[0];
  const byId = connections.find(connection => connection.id === wanted);
  if (byId) {
    if (byId.type !== type) throw new Error(`Connection "${byId.name}" is a ${LABELS[byId.type]} connection, not a ${label} one`);
    return byId;
  }
  const byName = ofType.filter(connection => connection.name === wanted);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) throw new Error(`Several ${label} connections are named "${wanted}"; select one by id`);
  throw new Error(`No ${label} connection with id or name "${wanted}"; available: ${ofType.map(connection => `"${connection.name}"`).join(', ')}`);
}

/** The selected connection with its config parsed; `decode` turns the stored value into JSON text (it decrypts when needed). */
export function loadConnection(connection, decode) {
  return { ...connection, config: JSON.parse(decode(connection.rawConfig)) };
}

/** Sandbox installations without comment authors can still run the other live checks. */
export function selectSandboxCommentAuthors(connections, env, freshPlatform) {
  const jiraDefault = 'Jira Comment Author';
  const freshDefault = freshPlatform === 'freshdesk' ? 'Freshdesk Comment Author' : 'Freshservice Comment Author';
  const jiraSelector = env.LIVE_JIRA_COMMENT_CONNECTION?.trim();
  const freshSelector = env.LIVE_FRESH_COMMENT_CONNECTION?.trim();
  if (!jiraSelector && !freshSelector) {
    const hasJiraAuthor = connections.some(c => c.type === 'jira' && c.name === jiraDefault);
    const hasFreshAuthor = connections.some(c => c.type === 'fresh' && c.name === freshDefault);
    const otherFreshDefault = freshPlatform === 'freshdesk' ? 'Freshservice Comment Author' : 'Freshdesk Comment Author';
    const hasOtherFreshAuthor = connections.some(c => c.type === 'fresh' && c.name === otherFreshDefault);
    // The shared Jira author may belong to a pair configured for the other Freshworks product.
    if (!hasFreshAuthor && (!hasJiraAuthor || hasOtherFreshAuthor)) return null;
  }
  return {
    jira: selectConnection(connections, 'jira', jiraSelector || jiraDefault),
    fresh: selectConnection(connections, 'fresh', freshSelector || freshDefault)
  };
}
