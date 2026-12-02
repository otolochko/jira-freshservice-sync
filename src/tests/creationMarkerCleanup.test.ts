import test from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { saveConnectedIntegration } from './helpers/connections.js';
import { adfToText, descriptionToAdf, normalizeDescription, stripCreationMarkersAdf, stripCreationMarkersHtml } from '../services/jira/adfHelper.js';

const MARKER = `syncintent${'a'.repeat(32)}`;

test('stripCreationMarkersHtml removes marker paragraphs, wrapped markers, plain-text lines and stray tokens', () => {
  assert.equal(stripCreationMarkersHtml(`<p>body</p><p>${MARKER}</p>`), '<p>body</p>');
  assert.equal(stripCreationMarkersHtml(`<p>body</p><p> ${MARKER}\n</p>`), '<p>body</p>');
  assert.equal(stripCreationMarkersHtml(`<p>body</p><div class="x">${MARKER}</div>`), '<p>body</p>');
  assert.equal(stripCreationMarkersHtml(`body\n${MARKER}`), 'body');
  assert.equal(stripCreationMarkersHtml(`body\n\n${MARKER}`), 'body');
  assert.equal(stripCreationMarkersHtml(`<p>keep ${MARKER} inline</p>`), '<p>keep inline</p>');
  assert.equal(stripCreationMarkersHtml('<p>no marker</p>'), '<p>no marker</p>');
  assert.equal(stripCreationMarkersHtml(`${MARKER}`), '');
});

test('stripCreationMarkersAdf drops marker-only paragraphs, keeps formatting and pre-existing empty paragraphs', () => {
  const doc = {
    type: 'doc', version: 1, content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'bold', marks: [{ type: 'strong' }] }] },
      { type: 'paragraph', content: [] },
      { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'item' }] }] }] },
      { type: 'paragraph', content: [{ type: 'text', text: MARKER }] },
      { type: 'paragraph', content: [{ type: 'text', text: `tail ${MARKER}` }] }
    ]
  };
  const before = structuredClone(doc);
  const result = stripCreationMarkersAdf(doc);
  assert.deepEqual(doc, before, 'input is not mutated');
  assert.deepEqual(result, {
    type: 'doc', version: 1, content: [
      before.content[0], before.content[1], before.content[2],
      { type: 'paragraph', content: [{ type: 'text', text: 'tail ' }] }
    ]
  });
  assert.equal(stripCreationMarkersAdf(descriptionToAdf(`<p>x</p><p>${MARKER}</p>`)).content.length, 1);
});

test('normalizeDescription ignores creation markers in HTML and plain text', () => {
  for (const body of ['<p>body</p>', 'body', 'a\n\nb', '', '<p>x</p><p>y</p>', '<div>body</div>']) {
    for (const marked of [`${body}<p>${MARKER}</p>`, `${body}\n${MARKER}`, `${body}\n\n${MARKER}`, `${body}<div>${MARKER}</div>`, `${body} ${MARKER}`]) {
      assert.equal(normalizeDescription(marked), normalizeDescription(body), JSON.stringify(marked));
    }
  }
});

// A stateful fake of both providers plus an in-memory link store.
function fixture(opts: { conflictResolution?: string; failCleanup?: { fresh?: boolean; jira?: boolean }; failStatus?: number } = {}) {
  const intents = new AppDatabase(':memory:');
  const rule: any = { id: 'rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL',
    conflictResolution: opts.conflictResolution ?? 'LAST_WINS', fieldMappings: [] };
  const ids = saveConnectedIntegration(intents, { ...rule, name: 'Rule' });
  let link: any = null;
  const fail = { ...opts.failCleanup };
  const freshWrites: any[] = [], jiraWrites: any[] = [];
  const remote = {
    fresh: { id: 7, subject: 'ticket', description: '', status: 2, priority: 2, responder_id: null as any, updated_at: '2026-01-01T00:00:00Z' } as any,
    jira: { summary: 'issue', description: null as any, updated: '2026-01-01T00:00:00Z' } as any
  };
  const db: any = { getCreationIntent: intents.getCreationIntent.bind(intents), beginCreationIntent: intents.beginCreationIntent.bind(intents),
    setCreationIntentResult: intents.setCreationIntentResult.bind(intents), setCreationIntentRejected: intents.setCreationIntentRejected.bind(intents),
    getCreationIntentByMarker: intents.getCreationIntentByMarker.bind(intents),
    getFreshConnectionConfig: () => ({}), getJiraConnectionConfig: () => ({ baseUrl: 'https://jira.invalid' }), isRecordIgnored: () => false, getAllIntegrations: () => [rule], getIntegration: () => rule,
    getSyncLinkByFreshId: () => link && structuredClone(link), rekeyMovedJiraIssue: () => null, getSyncLinkByJiraKey: () => link && structuredClone(link),
    saveSyncLink: (value: any) => { link = structuredClone(value); }, addLog: () => {}, recordSyncedComment: () => {}, enqueuePollingEntities: () => {} };
  const jira: any = {
    createIssue: async (params: any) => { remote.jira.description = descriptionToAdf(params.description); remote.jira.summary = params.summary; return { id: '1', key: 'P-1' }; },
    getIssue: async () => ({ id: '1', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: remote.jira.summary,
      description: structuredClone(remote.jira.description), status: { name: 'Open' }, priority: { name: 'Medium' }, assignee: null, updated: remote.jira.updated } }),
    updateIssue: async (key: string, fields: any, descriptionText?: string) => {
      if (fail.jira) throw Object.assign(new Error('jira unavailable'), { response: { status: opts.failStatus ?? 503 } });
      jiraWrites.push({ key, fields: structuredClone(fields), descriptionText });
      if (fields.description) remote.jira.description = structuredClone(fields.description);
      if (descriptionText !== undefined) remote.jira.description = descriptionToAdf(descriptionText);
      remote.jira.updated = '2026-01-03T00:00:00Z';
    },
    transitionIssueToStatus: async () => true, addComment: async () => ({ id: 'c1' }), createRemoteLink: async () => {},
    validateFieldsAgainstEditMeta: async (_: string, fields: any) => ({ validFields: fields, droppedFields: [] }) };
  const fresh: any = { getTicketUrl: (id: number) => `https://fresh.invalid/${id}`, addNote: async () => ({ id: 1 }),
    createTicket: async (params: any) => { Object.assign(remote.fresh, { subject: params.subject, description: params.description }); return structuredClone(remote.fresh); },
    getTicket: async () => structuredClone(remote.fresh),
    updateTicket: async (id: number, fields: any) => {
      if (fail.fresh) throw Object.assign(new Error('fresh unavailable'), { response: { status: opts.failStatus ?? 503 } });
      freshWrites.push({ id, fields: structuredClone(fields) });
      if (fields.description !== undefined) remote.fresh.description = fields.description;
      if (fields.subject !== undefined) remote.fresh.subject = fields.subject;
      remote.fresh.updated_at = '2026-01-02T00:00:00Z';
      return structuredClone(remote.fresh);
    } };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.getClients = () => ({ jiraClient: jira, freshClient: fresh, ...ids });
  const issueEvent = async () => ({ issue: await jira.getIssue('P-1') });
  return { intents, ids, engine, remote, link: () => link, freshWrites, jiraWrites, fail, rule,
    jiraEvent: async (overrides: any = {}) => { const e = await issueEvent(); Object.assign(e.issue.fields, overrides); return engine.handleJiraEvent(e); },
    freshEvent: () => engine.handleFreshEvent({ ticket: structuredClone(remote.fresh) }) };
}

const jiraIssue = (description: string, extra: any = {}) => ({ issue: { id: '1', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' },
  summary: 'issue', description: descriptionToAdf(description), status: { name: 'Open' }, priority: { name: 'Medium' }, assignee: null, updated: '2026-01-01T00:00:00Z', ...extra } } });

test('Jira to Freshworks create: the marker is cleaned from the ticket and the flag cleared', async () => {
  const f = fixture();
  try {
    assert.equal(await f.engine.handleJiraEvent(jiraIssue('<p>Hello <strong>there</strong></p>')), true);
    const marker = f.intents.getCreationIntent('JIRA_TO_FRESH', 'P-1', f.ids.jiraConnectionId)!.marker;
    assert.equal(f.freshWrites.length, 1);
    assert.ok(!f.freshWrites[0].fields.description.includes('syncintent'));
    assert.ok(f.freshWrites[0].fields.description.includes('<strong>there</strong>'));
    assert.ok(!f.remote.fresh.description.includes(marker));
    assert.equal(f.link().metadata.pendingMarkerCleanup, undefined);
  } finally { f.intents.close(); }
});

test('Jira to Freshworks: the cleanup write does not echo back to Jira nor suppress a later Jira edit (LAST_WINS)', async () => {
  const f = fixture();
  try {
    await f.engine.handleJiraEvent(jiraIssue('<p>Hello</p>'));
    assert.equal(f.freshWrites.length, 1);
    // The Freshworks ticket now has a newer timestamp than anything in Jira.
    assert.ok(Date.parse(f.remote.fresh.updated_at) > Date.parse('2026-01-01T00:00:00Z'));
    await f.freshEvent();
    assert.equal(f.jiraWrites.length, 0, 'polling the cleaned ticket writes nothing to Jira');
    await f.engine.handleJiraEvent(jiraIssue('<p>Hello</p>', { summary: 'renamed', updated: '2026-01-01T01:00:00Z' }));
    assert.equal(f.freshWrites.at(-1)!.fields.subject, 'renamed');
  } finally { f.intents.close(); }
});

test('Freshworks to Jira create: ADF cleanup keeps formatting and clears the flag', async () => {
  const f = fixture();
  try {
    f.remote.fresh.description = '<p>Hello <strong>there</strong></p><ul><li>one</li></ul>';
    assert.equal(await f.freshEvent(), true);
    assert.equal(f.jiraWrites.length, 1);
    const write = f.jiraWrites[0];
    assert.equal(write.descriptionText, undefined, 'ADF is passed in the fields map');
    assert.ok(!adfToText(write.fields.description).includes('syncintent'));
    assert.deepEqual(write.fields.description, descriptionToAdf('<p>Hello <strong>there</strong></p><ul><li>one</li></ul>'));
    assert.equal(f.link().metadata.pendingMarkerCleanup, undefined);
    // Polling Jira afterwards writes nothing to Freshworks.
    const writes = f.freshWrites.length;
    await f.jiraEvent();
    assert.ok(f.freshWrites.slice(writes).every(w => w.fields.description === undefined), "no description echoed to Freshworks");
  } finally { f.intents.close(); }
});

for (const [direction, target] of [['JIRA_TO_FRESH', 'FRESH'], ['FRESH_TO_JIRA', 'JIRA']] as const) {
  for (const retrier of ['jira', 'fresh'] as const) {
    test(`${direction}: failed cleanup keeps the flag, does not fail the job, and a ${retrier} run retries it`, async () => {
      const f = fixture({ failCleanup: { fresh: target === 'FRESH', jira: target === 'JIRA' } });
      const originalWarn = console.warn;
      console.warn = () => {};
      try {
        if (direction === 'JIRA_TO_FRESH') assert.equal(await f.engine.handleJiraEvent(jiraIssue('<p>Hello</p>')), true);
        else { f.remote.fresh.description = '<p>Hello</p>'; assert.equal(await f.freshEvent(), true); }
        const marker = f.intents.getCreationIntent(direction, direction === 'JIRA_TO_FRESH' ? 'P-1' : '7', direction === 'JIRA_TO_FRESH' ? f.ids.jiraConnectionId : f.ids.freshConnectionId)!.marker;
        assert.deepEqual(f.link().metadata.pendingMarkerCleanup, { target, marker });
        const remoteHas = () => target === 'FRESH' ? f.remote.fresh.description.includes(marker) : adfToText(f.remote.jira.description).includes(marker);
        assert.ok(remoteHas());

        f.fail.fresh = f.fail.jira = false;
        if (retrier === 'jira') await f.jiraEvent(); else await f.freshEvent();
        assert.equal(f.link().metadata.pendingMarkerCleanup, undefined);
        assert.ok(!remoteHas());
      } finally { console.warn = originalWarn; f.intents.close(); }
    });
  }
}

test('a definitively rejected cleanup gives up instead of retrying on every run', async () => {
  const f = fixture({ failCleanup: { fresh: true }, failStatus: 400 });
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(await f.engine.handleJiraEvent(jiraIssue('<p>Hello</p>')), true);
    assert.equal(f.link().metadata.pendingMarkerCleanup, undefined);
  } finally { console.warn = originalWarn; f.intents.close(); }
});

test('recovered creation also records the pending marker cleanup (both directions)', async () => {
  for (const direction of ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] as const) {
    const f = fixture({ failCleanup: { fresh: true, jira: true } });
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      const sourceId = direction === 'JIRA_TO_FRESH' ? 'P-1' : '7';
      const sourceConnectionId = direction === 'JIRA_TO_FRESH' ? f.ids.jiraConnectionId : f.ids.freshConnectionId;
      const intent = f.intents.beginCreationIntent(direction, sourceId, 'rule', sourceConnectionId);
      f.intents.setCreationIntentResult(direction, sourceId, direction === 'JIRA_TO_FRESH' ? { id: 7 } : { id: '1', key: 'P-1' }, sourceConnectionId);
      // The target the lost-response create left behind still carries the marker.
      if (direction === 'JIRA_TO_FRESH') {
        f.remote.fresh.description = `<p>Hello</p><p>${intent.marker}</p>`;
        await f.engine.handleJiraEvent(jiraIssue('<p>Hello</p>'));
      } else {
        f.remote.fresh.description = '<p>Hello</p>';
        f.remote.jira.description = descriptionToAdf(`<p>Hello</p><p>${intent.marker}</p>`);
        await f.freshEvent();
      }
      assert.equal(f.link().metadata.pendingCreationRecovery, direction);
      assert.deepEqual(f.link().metadata.pendingMarkerCleanup, { target: direction === 'JIRA_TO_FRESH' ? 'FRESH' : 'JIRA', marker: intent.marker });
    } finally { console.warn = originalWarn; f.intents.close(); }
  }
});

test('a later target edit that still carries the marker never syncs the marker back to the source', async () => {
  const f = fixture();
  try {
    await f.engine.handleJiraEvent(jiraIssue('<p>Hello</p>'));
    const marker = f.intents.getCreationIntent('JIRA_TO_FRESH', 'P-1', f.ids.jiraConnectionId)!.marker;
    f.remote.fresh.description = `<p>Edited by agent</p><p>${marker}</p>`;
    f.remote.fresh.updated_at = '2026-01-05T00:00:00Z';
    await f.freshEvent();
    assert.equal(f.jiraWrites.length, 1);
    assert.equal(adfToText(f.jiraWrites[0].descriptionText === undefined ? f.jiraWrites[0].fields.description : descriptionToAdf(f.jiraWrites[0].descriptionText)).includes('syncintent'), false);
    assert.ok(f.jiraWrites[0].descriptionText?.includes('Edited by agent'));
  } finally { f.intents.close(); }
});

test('a Jira target edit that still carries the marker never syncs the marker to Freshworks', async () => {
  const f = fixture();
  try {
    f.remote.fresh.description = '<p>Hello</p>';
    await f.freshEvent();
    const marker = f.intents.getCreationIntent('FRESH_TO_JIRA', '7', f.ids.freshConnectionId)!.marker;
    f.remote.jira.description = descriptionToAdf(`<p>Edited in Jira</p><p>${marker}</p>`);
    f.remote.jira.updated = '2026-01-06T00:00:00Z';
    const before = f.freshWrites.length;
    await f.jiraEvent();
    const written = f.freshWrites.slice(before);
    assert.equal(written.length, 1);
    assert.ok(written[0].fields.description.includes('Edited in Jira'));
    assert.ok(!written[0].fields.description.includes('syncintent'));
  } finally { f.intents.close(); }
});

test('an unlinked target carrying a creation marker is still deferred', async () => {
  const f = fixture();
  try {
    const jiraIntent = f.intents.beginCreationIntent('JIRA_TO_FRESH', 'OTHER-1', 'rule', f.ids.jiraConnectionId);
    await assert.rejects(f.engine.handleFreshEvent({ ticket: { id: 42, subject: 'target', description: `body\n${jiraIntent.marker}`, status: 2, priority: 2, responder_id: null } }), /Unlinked target/);
    const freshIntent = f.intents.beginCreationIntent('FRESH_TO_JIRA', '99', 'rule', f.ids.freshConnectionId);
    await assert.rejects(f.engine.handleJiraEvent(jiraIssue(`<p>body</p><p>${freshIntent.marker}</p>`, { summary: 'target' })), /Unlinked target/);
    assert.equal(f.link(), null);
  } finally { f.intents.close(); }
});
