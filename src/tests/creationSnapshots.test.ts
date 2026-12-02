import test from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { adfToHtml, descriptionToAdf, normalizeDescription } from '../services/jira/adfHelper.js';
import { recordJiraWrite } from '../services/sync/linkSnapshots.js';
import { saveConnectedIntegration } from './helpers/connections.js';
import type { IntegrationRule, JiraIssue } from '../types/index.js';

test('JIRA_TO_FRESH creation populates freshSnapshot.customFields using poll extraction shape and leaves freshChecksum undefined', async () => {
  const db = new AppDatabase(':memory:');
  try {
    const rule: any = {
      id: 'rule',
      name: 'Rule',
      enabled: true,
      jiraProjectKey: 'P',
      jiraIssueType: 'Task',
      direction: 'BIDIRECTIONAL',
      conflictResolution: 'LAST_WINS',
      statusMappings: [],
      priorityMappings: [],
      userSync: { autoMapByEmail: false, userMappings: [] },
      fieldMappings: [
        { jiraField: 'customfield_1.value', freshField: 'custom_fields.cf_env', direction: 'BIDIRECTIONAL' },
        { jiraField: 'customfield_2.value', freshField: 'category', direction: 'BIDIRECTIONAL' },
        { jiraField: 'description', freshField: 'description', direction: 'BIDIRECTIONAL' }
      ],
      issueLinking: { syncRemoteLinks: false },
      subtaskSync: { enabled: false },
      syncComments: false,
      syncInternalNotes: false,
      syncAttachments: false,
      syncInlineImages: false,
      pairingCommentEnabled: false
    };
    const ids = saveConnectedIntegration(db, rule);

    const issue: JiraIssue = {
      id: '10',
      key: 'P-1',
      fields: {
        project: { key: 'P' },
        issuetype: { name: 'Task' },
        summary: 'Prod issue',
        description: descriptionToAdf('<p>Body text</p>'),
        status: { name: 'Open' },
        priority: { name: 'Medium' },
        assignee: null,
        customfield_1: { id: '1', value: 'Prod' },
        customfield_2: { id: '2', value: 'Hardware' },
        updated: '2026-01-01T00:00:00.000Z'
      }
    };

    let ticket: any;
    let freshUpdates = 0;
    let jiraUpdates = 0;
    const fresh: any = {
      createTicket: async (params: any) => {
        ticket = {
          id: 42,
          subject: params.subject,
          description: params.description,
          status: params.status ?? 2,
          priority: params.priority ?? 2,
          responder_id: null,
          category: params.standardFields?.category,
          custom_fields: { ...params.customFields },
          updated_at: '2026-01-01T00:00:01.000Z'
        };
        return structuredClone(ticket);
      },
      getTicket: async () => structuredClone(ticket),
      updateTicket: async (_id: number, payload: any) => {
        freshUpdates++;
        if (payload.description !== undefined) ticket.description = payload.description;
        return structuredClone(ticket);
      }
    };
    const jira: any = {
      getIssue: async () => structuredClone(issue),
      validateFieldsAgainstEditMeta: async (_key: string, fields: any) => ({ validFields: fields, droppedFields: [] }),
      updateIssue: async () => { jiraUpdates++; }
    };

    const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
    engine.getClients = () => ({ jiraClient: jira, freshClient: fresh, ...ids });

    await engine.handleJiraEvent({ integrationId: rule.id, issue: structuredClone(issue) });
    assert.equal(freshUpdates, 1); // creation marker cleanup only

    const link = db.getSyncLinkByJiraKey(ids.jiraConnectionId, 'P-1')!;
    assert.equal(link.freshChecksum ?? undefined, undefined);
    assert.ok(link.jiraChecksum);
    assert.deepEqual(link.metadata?.freshSnapshot?.customFields, {
      'custom_fields.cf_env': 'Prod',
      category: 'Hardware',
      description: normalizeDescription('<p>Body text</p>')
    });

    // Polling Freshworks next establishes freshChecksum without any Jira writes.
    await engine.handleFreshEvent({ integrationId: rule.id, ticket: structuredClone(ticket) });
    await engine.handleJiraEvent({ integrationId: rule.id, issue: structuredClone(issue) });
    assert.equal(jiraUpdates, 0);
    assert.equal(freshUpdates, 1);
  } finally {
    db.close();
  }
});

test('FRESH_TO_JIRA creation reads back Jira-expanded fields/priority/status, leaves jiraChecksum undefined, and avoids echo', async () => {
  const db = new AppDatabase(':memory:');
  try {
    const rule: any = {
      id: 'rule',
      name: 'Rule',
      enabled: true,
      jiraProjectKey: 'P',
      jiraIssueType: 'Task',
      direction: 'BIDIRECTIONAL',
      conflictResolution: 'LAST_WINS',
      statusMappings: [{ jiraStatus: 'In Progress', freshStatus: 3 }],
      priorityMappings: [],
      userSync: { autoMapByEmail: false, userMappings: [] },
      fieldMappings: [
        { freshField: 'custom_fields.priority_ref', jiraField: 'fields.priority', direction: 'FRESH_TO_JIRA' },
        { freshField: 'custom_fields.tags_list', jiraField: 'customfield_100', direction: 'BIDIRECTIONAL' }
      ],
      issueLinking: { syncRemoteLinks: false },
      subtaskSync: { enabled: false },
      syncComments: false,
      syncInternalNotes: false,
      syncAttachments: false,
      syncInlineImages: false,
      pairingCommentEnabled: false
    };
    const ids = saveConnectedIntegration(db, rule);

    const ticket: any = {
      id: 77,
      subject: 'Expanded ticket',
      description: '<p>Ticket details</p>',
      status: 3,
      priority: 2,
      responder_id: null,
      custom_fields: {
        priority_ref: 'Highest (ID: 1)',
        tags_list: [{ value: 'Alpha' }, { value: 'Beta' }]
      },
      updated_at: '2026-01-01T00:00:00.000Z'
    };

    let issue: any;
    let jiraUpdates = 0;
    let freshUpdates = 0;
    const jira: any = {
      createIssue: async (params: any) => {
        issue = {
          id: '501',
          key: 'P-50',
          fields: {
            project: { key: 'P' },
            issuetype: { name: 'Task' },
            summary: params.summary,
            description: descriptionToAdf(params.description),
            status: { name: 'Open' },
            // Jira stores expanded priority and option objects with id/self
            priority: { id: '1', name: 'Highest' },
            assignee: null,
            customfield_100: [
              { id: '10', self: 'https://jira.invalid/opt/10', value: 'Alpha' },
              { id: '11', self: 'https://jira.invalid/opt/11', value: 'Beta' }
            ],
            updated: '2026-01-01T00:00:01.000Z'
          }
        };
        return { id: '501', key: 'P-50' };
      },
      getIssue: async () => structuredClone(issue),
      transitionIssueToStatus: async (_key: string, status: string) => {
        issue.fields.status = { name: status };
        issue.fields.updated = '2026-01-01T00:00:02.000Z';
        return true;
      },
      validateFieldsAgainstEditMeta: async (_key: string, fields: any) => ({ validFields: fields, droppedFields: [] }),
      updateIssue: async (_key: string, fields: any, description?: any) => {
        jiraUpdates++;
        if (fields.description !== undefined) issue.fields.description = fields.description;
        else if (description !== undefined) issue.fields.description = descriptionToAdf(description);
      }
    };
    const fresh: any = {
      getTicket: async () => structuredClone(ticket),
      updateTicket: async () => { freshUpdates++; }
    };

    const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
    engine.getClients = () => ({ jiraClient: jira, freshClient: fresh, ...ids });

    await engine.handleFreshEvent({ integrationId: rule.id, ticket: structuredClone(ticket) });
    assert.equal(jiraUpdates, 1); // creation marker cleanup only

    const link = db.getSyncLinkByFreshId(ids.freshConnectionId, 77)!;
    assert.equal(link.jiraChecksum ?? undefined, undefined);
    assert.ok(link.freshChecksum);
    assert.equal(link.metadata?.jiraSnapshot?.priority, 'Highest');
    assert.equal(link.metadata?.jiraSnapshot?.status, 'In Progress');
    assert.deepEqual(link.metadata?.jiraSnapshot?.customFields?.customfield_100, [
      { id: '10', self: 'https://jira.invalid/opt/10', value: 'Alpha' },
      { id: '11', self: 'https://jira.invalid/opt/11', value: 'Beta' }
    ]);

    // Round-trip polls must produce zero echoes in both directions.
    await engine.handleJiraEvent({ integrationId: rule.id, issue: structuredClone(issue) });
    await engine.handleFreshEvent({ integrationId: rule.id, ticket: structuredClone(ticket) });
    assert.equal(freshUpdates, 0);
    assert.equal(jiraUpdates, 1);
  } finally {
    db.close();
  }
});

test('recordJiraWrite handles null priority as empty string and matches expanded Jira arrays', () => {
  const rule = {
    fieldMappings: [
      { freshField: 'cf_tags', jiraField: 'customfield_10', direction: 'BIDIRECTIONAL' },
      { freshField: 'cf_labels', jiraField: 'labels', direction: 'BIDIRECTIONAL' }
    ]
  } as IntegrationRule;

  const link: any = {
    id: 'l1',
    integrationId: 'r1',
    jiraIssueId: '1',
    jiraIssueKey: 'P-1',
    freshTicketId: 1,
    lastSyncedAt: '',
    metadata: { jiraSnapshot: { summary: 'S', description: adfToHtml(null), status: 'Open', priority: 'Medium', customFields: {} } }
  };

  const expandedTags = [
    { id: '1', self: 'https://jira.invalid/1', value: 'A' },
    { id: '2', self: 'https://jira.invalid/2', value: 'B' }
  ];

  recordJiraWrite(
    link,
    rule,
    {
      priority: null,
      customfield_10: [{ value: 'A' }, { value: 'B' }],
      labels: ['one']
    },
    undefined,
    undefined,
    {
      key: 'P-1',
      fields: {
        priority: null,
        customfield_10: expandedTags,
        labels: ['one', 'two'] // concurrent edit added 'two' -> must NOT match
      }
    }
  );

  assert.equal(link.metadata.jiraSnapshot.priority, '');
  assert.deepEqual(link.metadata.jiraSnapshot.customFields.customfield_10, expandedTags);
  assert.deepEqual(link.metadata.jiraSnapshot.customFields.labels, ['one']);
});

test('FRESH_TO_JIRA normal creation does not absorb a concurrent Jira summary edit between createIssue and readBackJiraIssue into jiraSnapshot', async () => {
  const db = new AppDatabase(':memory:');
  try {
    const rule: any = {
      id: 'rule',
      name: 'Rule',
      enabled: true,
      jiraProjectKey: 'P',
      jiraIssueType: 'Task',
      direction: 'BIDIRECTIONAL',
      conflictResolution: 'LAST_WINS',
      statusMappings: [],
      priorityMappings: [],
      userSync: { autoMapByEmail: false, userMappings: [] },
      fieldMappings: [],
      issueLinking: { syncRemoteLinks: false },
      subtaskSync: { enabled: false },
      syncComments: false,
      syncInternalNotes: false,
      syncAttachments: false,
      syncInlineImages: false,
      pairingCommentEnabled: false
    };
    const ids = saveConnectedIntegration(db, rule);

    const ticket: any = {
      id: 88,
      subject: 'Initial subject',
      description: '<p>Body</p>',
      status: 2,
      priority: 2,
      responder_id: null,
      updated_at: '2026-01-01T00:00:00.000Z'
    };

    let issue: any;
    let getIssueCalls = 0;
    const jira: any = {
      createIssue: async (params: any) => {
        issue = {
          id: '601',
          key: 'P-60',
          fields: {
            project: { key: 'P' },
            issuetype: { name: 'Task' },
            summary: params.summary,
            description: descriptionToAdf(params.description),
            status: { name: 'Open' },
            priority: { name: 'Medium' },
            assignee: null,
            updated: '2026-01-01T00:00:01.000Z'
          }
        };
        return { id: '601', key: 'P-60' };
      },
      getIssue: async () => {
        getIssueCalls++;
        if (getIssueCalls === 1) {
          // Simulate a user editing the Jira issue between createIssue and finalReadBack
          issue.fields.summary = 'Edited concurrently in Jira';
          issue.fields.updated = '2026-01-01T00:00:02.000Z';
        }
        return structuredClone(issue);
      },
      validateFieldsAgainstEditMeta: async (_key: string, fields: any) => ({ validFields: fields, droppedFields: [] }),
      transitionIssueToStatus: async () => true,
      updateIssue: async (_key: string, fields: any, description?: any) => {
        if (fields.description !== undefined) issue.fields.description = structuredClone(fields.description);
        else if (description !== undefined) issue.fields.description = descriptionToAdf(description);
      }
    };
    const fresh: any = {
      getTicket: async () => structuredClone(ticket),
      updateTicket: async (_id: number, payload: any) => {
        if (payload.subject !== undefined) ticket.subject = payload.subject;
        ticket.updated_at = '2026-01-01T00:00:03.000Z';
        return structuredClone(ticket);
      }
    };

    const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
    engine.getClients = () => ({ jiraClient: jira, freshClient: fresh, ...ids });

    await engine.handleFreshEvent({ integrationId: rule.id, ticket: structuredClone(ticket) });

    const link = db.getSyncLinkByFreshId(ids.freshConnectionId, 88)!;
    assert.equal(link.metadata?.jiraSnapshot?.summary, 'Initial subject');
    assert.equal(link.jiraChecksum ?? undefined, undefined);

    // Next JIRA_TO_FRESH poll must detect the concurrent Jira summary edit and sync it to Freshworks.
    await engine.handleJiraEvent({ integrationId: rule.id, issue: structuredClone(issue) });
    assert.equal(ticket.subject, 'Edited concurrently in Jira');
  } finally {
    db.close();
  }
});

test('FRESH_TO_JIRA normal creation records Jira project-default assignee in jiraSnapshot so later non-field Jira activity does not block Freshworks updates', async () => {
  const db = new AppDatabase(':memory:');
  try {
    const rule: any = {
      id: 'rule',
      name: 'Rule',
      enabled: true,
      jiraProjectKey: 'P',
      jiraIssueType: 'Task',
      direction: 'BIDIRECTIONAL',
      conflictResolution: 'LAST_WINS',
      statusMappings: [],
      priorityMappings: [],
      userSync: { autoMapByEmail: false, userMappings: [] },
      fieldMappings: [],
      issueLinking: { syncRemoteLinks: false },
      subtaskSync: { enabled: false },
      syncComments: false,
      syncInternalNotes: false,
      syncAttachments: false,
      syncInlineImages: false,
      pairingCommentEnabled: false
    };
    const ids = saveConnectedIntegration(db, rule);

    const ticket: any = {
      id: 99,
      subject: 'Initial subject',
      description: '<p>Body</p>',
      status: 2,
      priority: 2,
      responder_id: null,
      updated_at: '2026-01-01T00:00:00.000Z'
    };

    let issue: any;
    const jira: any = {
      createIssue: async (params: any) => {
        issue = {
          id: '701',
          key: 'P-70',
          fields: {
            project: { key: 'P' },
            issuetype: { name: 'Task' },
            summary: params.summary,
            description: descriptionToAdf(params.description),
            status: { name: 'Open' },
            priority: { name: 'Medium' },
            // Jira project assigns a default assignee automatically
            assignee: { accountId: 'proj-lead' },
            updated: '2026-01-01T00:00:01.000Z'
          }
        };
        return { id: '701', key: 'P-70' };
      },
      getIssue: async () => structuredClone(issue),
      transitionIssueToStatus: async (_key: string, status: string) => {
        issue.fields.status = { name: status };
        return true;
      },
      validateFieldsAgainstEditMeta: async (_key: string, fields: any) => ({ validFields: fields, droppedFields: [] }),
      updateIssue: async (_key: string, fields: any, description?: any) => {
        if (fields.summary !== undefined) issue.fields.summary = fields.summary;
        if (fields.description !== undefined) issue.fields.description = structuredClone(fields.description);
        else if (description !== undefined) issue.fields.description = descriptionToAdf(description);
        issue.fields.updated = '2026-01-01T00:00:05.000Z';
      }
    };
    const fresh: any = {
      getTicket: async () => structuredClone(ticket),
      updateTicket: async () => structuredClone(ticket)
    };

    const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
    engine.getClients = () => ({ jiraClient: jira, freshClient: fresh, ...ids });

    await engine.handleFreshEvent({ integrationId: rule.id, ticket: structuredClone(ticket) });
    const link = db.getSyncLinkByFreshId(ids.freshConnectionId, 99)!;
    assert.equal(link.metadata?.jiraSnapshot?.assignee, 'proj-lead');

    // Non-field Jira activity (e.g. comment) bumps updated_at after Freshworks edit without changing fields.
    ticket.subject = 'Updated in Freshworks';
    ticket.updated_at = '2026-01-01T00:00:02.000Z';
    issue.fields.updated = '2026-01-01T00:00:03.000Z';

    await engine.handleFreshEvent({ integrationId: rule.id, ticket: structuredClone(ticket) });
    assert.equal(issue.fields.summary, 'Updated in Freshworks');
  } finally {
    db.close();
  }
});
