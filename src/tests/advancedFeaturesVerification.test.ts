import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { InlineImageService } from '../services/sync/inlineImageService.js';
import { matchesTriggerFilters } from '../services/sync/triggerFilters.js';
import { AppDatabase } from '../db/database.js';
import { adfToHtml, adfToText } from '../services/jira/adfHelper.js';
import { importExternalConfig } from '../services/migration/externalConfigImporter.js';
import { TriggerFilterCondition, IntegrationRule } from '../types/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

test('InlineImageService and ADF helpers', async () => {

  // ===========================================================================
  // 1. Test InlineImageService & ADF Helpers
  // ===========================================================================
  const inlineImageService = new InlineImageService();

  // Test isPairingComment
  assert.strictEqual(
    InlineImageService.isPairingComment('Paired with #123\n\n[###jira-sync-hub:int-1|link-1]'),
    true,
    'Should detect jira-sync-hub pairing token'
  );
  assert.strictEqual(
    InlineImageService.isPairingComment('Created from External Sync\n[###external-sync:sync-id]'),
    true,
    'Should detect external sync pairing token'
  );
  assert.strictEqual(
    InlineImageService.isPairingComment('Regular user comment without tokens'),
    false,
    'Should not detect regular comment as pairing token'
  );

  // Test createPairingComment
  const pairingComment = InlineImageService.createPairingComment(
    'FRESH',
    '#132442',
    'https://company.freshservice.com/helpdesk/tickets/132442',
    'integration-xyz',
    'link-abc'
  );
  assert.ok(pairingComment.includes('Paired with #132442'), 'Should contain target ID');
  assert.ok(pairingComment.includes('[###jira-sync-hub:integration-xyz|link-abc]'), 'Should contain token');

  // Test Freshworks HTML image extraction & transformation
  const uploadedAttachments: { key: string; filename: string; buffer: Buffer }[] = [];
  const downloadedUrls: string[] = [];

  const mockJiraClient: any = {
    addAttachment: async (key: string, filename: string, buffer: Buffer) => {
      uploadedAttachments.push({ key, filename, buffer });
      return [{ id: '10042', filename }];
    }
  };

  const mockFreshClient: any = {
    downloadAttachment: async (url: string) => {
      downloadedUrls.push(url);
      return Buffer.from('mock-png-binary-content');
    }
  };

  const freshHtml = `
    <div>
      <p>Please check the screenshot below:</p>
      <img src="https://eucattachment.freshservice.com/inline/attachment?token=xyz" data-id="52082940555" alt="error_screenshot">
      <p>Thanks!</p>
    </div>
  `;

  const processResult = await inlineImageService.processFreshHtmlImagesForJira(
    freshHtml,
    'DEMO-12554',
    mockJiraClient,
    mockFreshClient
  );

  assert.strictEqual(processResult.downloadedCount, 1, 'Should have downloaded 1 image');
  assert.strictEqual(downloadedUrls.length, 1, 'FreshClient should have downloaded 1 URL');
  assert.strictEqual(downloadedUrls[0], 'https://eucattachment.freshservice.com/inline/attachment?token=xyz');

  assert.strictEqual(uploadedAttachments.length, 1, 'JiraClient should have received 1 attachment');
  assert.strictEqual(uploadedAttachments[0].key, 'DEMO-12554');
  assert.strictEqual(uploadedAttachments[0].filename, 'inline_52082940555_1.png');

  assert.ok(
    processResult.transformedHtml.includes('<p><em>[Image: inline_52082940555_1.png]</em></p>'),
    'Transformed HTML should replace <img> with [Image: inline_...] placeholder'
  );
  assert.ok(
    processResult.transformedText.includes('[Image: inline_52082940555_1.png]') && !/[<>]/.test(processResult.transformedText) && !processResult.transformedText.includes('!inline'),
    'Transformed text should be plain text with an [Image: filename] placeholder'
  );

  // Test ADF mediaSingle rendering
  const adfNode = {
    type: 'doc',
    version: 1,
    content: [
      {
        type: 'paragraph',
        content: [{ type: 'text', text: 'Issue screenshot:' }]
      },
      {
        type: 'mediaSingle',
        content: [
          {
            type: 'media',
            attrs: { id: 'att-9988', type: 'file' }
          }
        ]
      }
    ]
  };

  const adfHtmlOutput = adfToHtml(adfNode);
  assert.ok(
    adfHtmlOutput.includes('<p><em>[Image: att-9988]</em></p>') && !adfHtmlOutput.includes('<img') && !adfHtmlOutput.includes('cid:'),
    'adfToHtml should render mediaSingle as a text placeholder without <img>/cid:'
  );

  const adfTextOutput = adfToText(adfNode);
  assert.ok(
    adfTextOutput.includes('[Image: att-9988]'),
    'adfToText should render mediaSingle as [Image: id]'
  );
});

test('Trigger filters evaluation', async (t) => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());

  // Jira trigger filter test
  const jiraFilters: TriggerFilterCondition[] = [
    {
      field: 'labels',
      operator: 'CONTAINS',
      value: 'freshservice-integration'
    }
  ];

  const matchingJiraIssue = {
    key: 'DEMO-100',
    fields: {
      summary: 'Test Issue',
      labels: ['Customer:Acme', 'freshservice-integration', 'urgent']
    }
  };

  const nonMatchingJiraIssue = {
    key: 'DEMO-101',
    fields: {
      summary: 'Another Issue',
      labels: ['internal-only']
    }
  };

  const emptyLabelsJiraIssue = {
    key: 'DEMO-102',
    fields: {
      summary: 'No Labels'
    }
  };

  assert.strictEqual(
    matchesTriggerFilters(matchingJiraIssue, jiraFilters),
    true,
    'Jira issue with label freshservice-integration should match'
  );
  assert.strictEqual(
    matchesTriggerFilters(nonMatchingJiraIssue, jiraFilters),
    false,
    'Jira issue without matching label should skip'
  );
  assert.strictEqual(
    matchesTriggerFilters(emptyLabelsJiraIssue, jiraFilters),
    false,
    'Jira issue with missing labels should skip'
  );

  // Freshworks trigger filter test with status mappings cross-reference
  const mockIntegrationRule: IntegrationRule = {
    id: 'test-rule-1',
    name: 'Test Rule',
    enabled: true,
    jiraProjectKey: 'DEMO',
    jiraIssueType: 'Incident',
    direction: 'BIDIRECTIONAL',
    conflictResolution: 'LAST_WINS',
    statusMappings: [
      { jiraStatus: 'Open', freshStatus: 2 },
      { jiraStatus: 'Pending Third-Party', freshStatus: 6 }
    ],
    priorityMappings: [],
    userSync: { autoMapByEmail: true, userMappings: [] },
    fieldMappings: [],
    issueLinking: { syncRemoteLinks: true },
    subtaskSync: { enabled: false },
    syncComments: true,
    syncAttachments: true,
    syncInternalNotes: true,
    syncInlineImages: true,
    pairingCommentEnabled: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  const freshFilters: TriggerFilterCondition[] = [
    {
      field: 'status',
      operator: 'CONTAINS',
      value: 'Pending Third-Party'
    },
    {
      field: 'thirdparty_vendor',
      operator: 'CONTAINS',
      value: 'Acme Vendor'
    }
  ];

  const matchingFreshTicket = {
    id: 132442,
    status: 6,
    custom_fields: {
      thirdparty_vendor: 'Acme Vendor'
    }
  };

  const wrongStatusFreshTicket = {
    id: 132443,
    status: 3,
    custom_fields: {
      thirdparty_vendor: 'Acme Vendor'
    }
  };

  const wrongVendorFreshTicket = {
    id: 132444,
    status: 6,
    custom_fields: {
      thirdparty_vendor: 'Partner Vendor'
    }
  };

  assert.strictEqual(
    matchesTriggerFilters(matchingFreshTicket, freshFilters, mockIntegrationRule),
    true,
    'Fresh ticket with status 6 (Pending Third-Party) and Acme Vendor should match'
  );
  assert.strictEqual(
    matchesTriggerFilters(wrongStatusFreshTicket, freshFilters, mockIntegrationRule),
    false,
    'Fresh ticket with status 3 should skip'
  );
  assert.strictEqual(
    matchesTriggerFilters(wrongVendorFreshTicket, freshFilters, mockIntegrationRule),
    false,
    'Fresh ticket with different vendor should skip'
  );

  // Test EQUALS, NOT_EQUALS, STARTS_WITH operators
  const operatorTicket = {
    department: 'Support IT',
    priority: 'Urgent'
  };

  assert.strictEqual(
    matchesTriggerFilters(operatorTicket, [{ field: 'department', operator: 'EQUALS', value: 'Support IT' }]),
    true,
    'EQUALS exact match should pass'
  );
  assert.strictEqual(
    matchesTriggerFilters(operatorTicket, [{ field: 'department', operator: 'STARTS_WITH', value: 'Support' }]),
    true,
    'STARTS_WITH prefix match should pass'
  );
  assert.strictEqual(
    matchesTriggerFilters(operatorTicket, [{ field: 'priority', operator: 'NOT_EQUALS', value: 'Low' }]),
    true,
    'NOT_EQUALS different value should pass'
  );
  assert.strictEqual(
    matchesTriggerFilters(operatorTicket, [{ field: 'priority', operator: 'NOT_EQUALS', value: 'Urgent' }]),
    false,
    'NOT_EQUALS same value should fail'
  );

  // statusMappings must only cross-reference status fields, not non-status fields like priority=2.
  const nonStatusTicket = { id: 132445, status: 6, priority: 2 };
  assert.strictEqual(
    matchesTriggerFilters(nonStatusTicket, [{ field: 'priority', operator: 'EQUALS', value: 'Open' }], mockIntegrationRule),
    false,
    'priority=2 must not match status mapping Open'
  );
  assert.strictEqual(
    matchesTriggerFilters({ id: 132446, custom_fields: { status: 2 } } as any, [{ field: 'custom_fields.status', operator: 'EQUALS', value: 'Open' }], mockIntegrationRule),
    true,
    'custom_fields.status=2 should still cross-reference statusMappings'
  );

  // ADF document fields convert via adfToText rather than JSON.stringify
  const adfIssue: any = {
    key: 'DEMO-200',
    fields: {
      description: {
        type: 'doc',
        version: 1,
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Database outage in EU' }] }]
      }
    }
  };
  assert.strictEqual(
    matchesTriggerFilters(adfIssue, [{ field: 'description', operator: 'CONTAINS', value: 'Database outage' }]),
    true,
    'ADF description should match its extracted text'
  );
  assert.strictEqual(
    matchesTriggerFilters(adfIssue, [{ field: 'description', operator: 'CONTAINS', value: 'paragraph' }]),
    false,
    'ADF description must not match raw JSON node types'
  );
});

test('External config importer trigger filters and database persistence', async (t) => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const demoPath = [
    path.resolve(process.cwd(), 'src/fixtures/external_config_demo.json'),
    path.resolve(__dirname, '../fixtures/external_config_demo.json'),
    path.resolve(__dirname, '../../src/fixtures/external_config_demo.json')
  ].find(p => fs.existsSync(p));
  assert.ok(demoPath, 'Demo config JSON fixture not found in src/fixtures');

  const demoJson = JSON.parse(fs.readFileSync(demoPath, 'utf8'));
  const importedRules = importExternalConfig(demoJson);

  assert.strictEqual(importedRules.length, 2, 'Should have imported 2 rules');
  const [rule0, rule1] = importedRules;

  // Assert rule pairing comments enabled
  assert.strictEqual(rule0.pairingCommentEnabled, true, 'Rule 0 pairingCommentEnabled should be true');
  assert.strictEqual(rule1.pairingCommentEnabled, true, 'Rule 1 pairingCommentEnabled should be true');

  // Assert triggerFilters parsed
  assert.ok(rule0.triggerFilters, 'Rule 0 triggerFilters must be defined');
  const jiraFiltersRaw = rule0.triggerFilters?.jiraFilters as any;
  const freshFiltersRaw = rule0.triggerFilters?.freshFilters as any;

  const jiraFilterList: TriggerFilterCondition[] = Array.isArray(jiraFiltersRaw)
    ? jiraFiltersRaw
    : (jiraFiltersRaw?.all || []);
  const freshFilterList: TriggerFilterCondition[] = Array.isArray(freshFiltersRaw)
    ? freshFiltersRaw
    : [
        ...(freshFiltersRaw?.all || []),
        ...(freshFiltersRaw?.newItems || []),
        ...(freshFiltersRaw?.synced || [])
      ];

  assert.ok(jiraFilterList.length >= 1, 'Should have at least 1 Jira trigger filter');
  const labelFilter = jiraFilterList.find(f => f.field === 'labels');
  assert.ok(labelFilter, 'Jira filter should include labels field');
  assert.strictEqual(labelFilter?.operator, 'CONTAINS');
  assert.strictEqual(labelFilter?.value, 'freshservice-integration');

  assert.ok(freshFilterList.length >= 2, 'Should have at least 2 Freshworks trigger filters');
  const statusFilter = freshFilterList.find(f => f.field === 'status');
  assert.ok(statusFilter, 'Freshworks filter should include status');
  assert.strictEqual(statusFilter?.operator, 'CONTAINS');
  assert.strictEqual(statusFilter?.value, 'Pending Third-Party');

  const vendorFilter = freshFilterList.find(f => f.field === 'thirdparty_vendor');
  assert.ok(vendorFilter, 'Freshworks filter should include thirdparty_vendor');
  assert.strictEqual(vendorFilter?.operator, 'CONTAINS');
  assert.strictEqual(vendorFilter?.value, 'Acme Vendor');

  // ===========================================================================
  // 4. Test Database Schema & Persistence
  // ===========================================================================
  db.saveIntegration(rule0);
  const loadedRule = db.getIntegration(rule0.id);

  assert.ok(loadedRule, 'Loaded rule should exist in DB');
  assert.strictEqual(loadedRule?.pairingCommentEnabled, true, 'DB should persist pairingCommentEnabled');
  assert.deepStrictEqual(
    loadedRule?.triggerFilters?.jiraFilters,
    rule0.triggerFilters?.jiraFilters,
    'DB should persist jiraFilters'
  );
  assert.deepStrictEqual(
    loadedRule?.triggerFilters?.freshFilters,
    rule0.triggerFilters?.freshFilters,
    'DB should persist freshFilters'
  );
});
