import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { loadSyncApp } from './helpers/dashboardHarness.js';

// Pins every request that changes something on the server, the confirmations in front of them and the
// background requests of init(), so moving the dashboard code into modules cannot change what the dashboard
// writes. Several of these requests queue Jira or Freshworks writes (manual push, link, resync, migration,
// manual sync, retry, rule save and import).

type Request = { method: string; url: string; body?: unknown };

function dashboard(options: { answer?: boolean; savedTab?: string | null; pending?: boolean } = {}) {
  const confirms: string[] = [];
  const requests: Request[] = [];
  const intervals: Array<{ fn: () => void; ms: number }> = [];
  const watched: string[] = [];
  const release: Array<() => void> = [];
  const hold = { requests: options.pending ?? false };
  const context = vm.createContext({
    localStorage: { getItem: (key: string) => (key === 'syncHub.activeTab' ? options.savedTab ?? null : null), setItem: () => {} },
    document: { hidden: false, documentElement: { classList: { contains: () => false } }, getElementById: () => null },
    window: {
      location: { origin: 'http://127.0.0.1:3000', assign: () => {}, replace: () => {} },
      addEventListener: () => {},
      scrollTo: () => {},
    },
    Headers,
    URL,
    console: { ...console, error: () => {}, warn: () => {} },
    setInterval: (fn: () => void, ms: number) => { intervals.push({ fn, ms }); return intervals.length; },
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  const app = loadSyncApp(context);
  context.apiRequest = async (url: string, init: { method?: string; body?: string } = {}) => {
    let body: unknown = init.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { /* keep the raw text */ } }
    requests.push({ method: init.method || 'GET', url, ...(body === undefined ? {} : { body }) });
    if (hold.requests) await new Promise<void>(resolve => release.push(resolve));
    // A bulk link answers one row per pair it was sent.
    const rows = url.endsWith('/links/bulk') ? (body as { pairs: object[] }).pairs.map(pair => ({ ...pair, status: 'LINKED', reason: '', jiraUrl: null, freshUrl: null })) : undefined;
    const data = { success: true, jobId: 'job-1', job: { status: 'COMPLETED' }, runs: [], count: 0, ...(rows && { basis: 'b1', rows, stopped: null }) };
    return { ok: true, status: 200, json: async () => data, text: async () => '{}', headers: { get: () => null } };
  };
  app.notify = () => {};
  // The one confirmation seam: every dashboard question goes through askConfirm (the <dialog> in the browser).
  app.askConfirm = async (request: { message: string }) => { confirms.push(request.message); return options.answer ?? true; };
  app.$refs = {};
  app.$nextTick = (fn: () => void) => fn();
  app.$watch = (name: string) => { watched.push(name); };
  app.linkPushDelay = async () => {};
  const mutations = () => requests.filter(r => r.method !== 'GET');
  return { app, context, confirms, requests, mutations, intervals, watched, release, hold };
}

/** Replaces the fetch* loaders, so a scenario records only its own requests. */
function quiet(app: any) {
  for (const name of Object.keys(app)) {
    if (/^fetch[A-Z]/.test(name) && typeof app[name] === 'function') app[name] = async () => true;
  }
  return app;
}

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

const rule = { id: 'i1', name: 'Rule', jiraProjectKey: 'SD', enabled: true, jiraConnectionId: 'j', freshConnectionId: 'f', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS' };
const link = { id: 'l 1', integrationId: 'i1', jiraIssueKey: 'SD-1', freshTicketId: 105, state: 'ACTIVE', pending: [], missingRemote: null };
const ignoredRow = { id: 'r 1', integrationId: 'i1', provider: 'JIRA', connectionId: 'j', recordId: 'SD-1', jiraIssueId: '10001', counterpart: '105', reason: 'unlinked by an operator', createdAt: '2026-12-01T10:00:00Z' };
const intent = { integrationId: 'i1', integrationName: 'Rule', ruleEnabled: true, ruleDirection: 'BIDIRECTIONAL', sourceUrl: null, createdAt: '2026-11-30T10:00:00Z', failedJobs: 0, jobs: [] };
const revision = { version: 2, kind: 'UPDATE', actor: 'session:abcd1234', summary: 'Changed: Field mappings', note: null, restoredVersion: null, createdAt: '2026-12-01 10:00:00', changes: [], restorable: true };
const wizardRule = () => ({
  name: 'Rule', jiraProjectKey: 'SD', jiraIssueType: 'Task', enabled: false, jiraConnectionId: '', freshConnectionId: '',
  statusMappings: [], priorityMappings: [], fieldMappings: [], triggerFilters: {}, freshResolveFields: [],
});

const scenarios: Record<string, (app: any) => Promise<unknown> | unknown> = {
  logout: app => app.logout(),
  'pushLink jira': app => { app.integrations = [rule]; return app.pushLink({ ...link }, 'jira'); },
  'pushLink fresh': app => { app.integrations = [rule]; return app.pushLink({ ...link }, 'fresh'); },
  resyncPair: app => { app.integrations = [rule]; return app.resyncPair({ ...link }); },
  submitLinkForm: app => {
    app.integrations = [rule];
    Object.assign(app.linkForm, { integrationId: 'i1', jiraKey: ' sd-1 ', freshTicketId: '#105', initialDirection: 'NONE', pairingArtifacts: true });
    return app.submitLinkForm();
  },
  // Eleven checked rows (JFSHD-185): one question, then one request per ten pairs.
  confirmCsvLink: app => {
    app.integrations = [rule];
    app.connections = [];
    Object.assign(app.csvLink, { integrationId: 'i1', basis: 'b1', rows: Array.from({ length: 11 }, (_, i) => (
      { row: i + 2, jiraKey: 'SD-' + (i + 1), freshTicketId: String(101 + i), outcome: 'READY', reason: '', fileProblem: false, jiraIssueId: '', jiraUrl: null, freshUrl: null })) });
    return app.confirmCsvLink();
  },
  unlinkLink: app => app.unlinkLink({ ...link }),
  'unlinkLink without suppression': app => { app.unlinkSuppress = { 'l 1': false }; return app.unlinkLink({ ...link }); },
  'retryFailedJobs all': app => app.retryFailedJobs(),
  'retryFailedJobs one': app => app.retryFailedJobs('job 1'),
  'dismissFailedJobs all': app => { app.stats.queueFailedCount = 2; return app.dismissFailedJobs(); },
  'dismissFailedJobs one': app => app.dismissFailedJobs('job 1'),
  saveRetentionSettings: app => { app.retentionForm.logsDays = '45'; return app.saveRetentionSettings(); },
  'setMaintenancePaused pause': app => app.setMaintenancePaused(true),
  'setMaintenancePaused resume': app => app.setMaintenancePaused(false),
  saveBackupSettings: app => { Object.assign(app.backupForm, { enabled: 1, intervalHours: '12', keep: '5' }); return app.saveBackupSettings(); },
  createBackup: app => app.createBackup(),
  'saveConnection new': app => {
    app.openConnectionModal('fresh');
    Object.assign(app.connectionForm, { name: ' Fresh ', domain: ' acme.freshservice.com ', serviceAgentId: '', apiKey: ' KEY ' });
    return app.saveConnection();
  },
  // A connection whose stored configuration cannot be read is replaced whole: the secret is always sent (JFSHD-142).
  'saveConnection replace unreadable': app => {
    const row = { id: 'c 1', name: 'Jira', type: 'jira', usedBy: [], unreadable: true, error: 'Jira connection "Jira" (c 1) cannot be read' };
    app.connections = [row];
    app.openConnectionModal('jira', row);
    Object.assign(app.connectionForm, { name: ' Jira ', baseUrl: ' https://acme.atlassian.net ', email: ' bot@acme.test ', apiToken: ' TOKEN ' });
    return app.saveConnection();
  },
  testConnectionById: app => app.testConnectionById({ id: 'c 1', name: 'C' }),
  deleteConnection: app => app.deleteConnection({ id: 'c 1', name: 'C' }),
  'saveNotificationSettings new': app => {
    Object.assign(app.notificationForm, { name: 'Ops', enabled: true, channel: 'SLACK', webhookUrl: 'https://hooks.example/x', notifyOnFailure: true, notifyOnPermanentFailOnly: false });
    return app.saveNotificationSettings();
  },
  'saveNotificationSettings edit': app => {
    app.notificationEditingId = 'n 1';
    Object.assign(app.notificationForm, { name: 'Ops', enabled: false, channel: 'TEAMS', webhookUrl: '', notifyOnFailure: true, notifyOnPermanentFailOnly: true });
    return app.saveNotificationSettings();
  },
  deleteNotification: app => app.deleteNotification({ id: 'n 1', name: 'Ops' }),
  testNotification: app => app.testNotification({ id: 'n 1', name: 'Ops', webhookConfigured: true }),
  discardNotifications: app => { app.notificationsUnreadable = 'Alert destinations cannot be read'; return app.discardNotifications(); },
  autoMapWizard: app => {
    app.mergeAutoMap = () => ({ added: { fields: 0, statuses: 0, priorities: 0 }, skipped: [] });
    app.wizardForm = { jiraConnectionId: 'j', freshConnectionId: 'f', jiraProjectKey: 'SD', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL' };
    return app.autoMapWizard();
  },
  saveWizardIntegration: app => { app.wizardForm = wizardRule(); return app.saveWizardIntegration(); },
  // Status matrix lists (JFSHD-107): empty rows dropped, blank intermediate statuses removed, closed codes sorted and distinct.
  'saveWizardIntegration status matrix': app => {
    app.wizardForm = {
      ...wizardRule(),
      statusMappings: [{ jiraStatus: 'Done', freshStatus: '6', direction: 'JIRA_TO_FRESH', isCreationDefault: false }],
      priorityMappings: [{ jiraPriority: 'High', freshPriority: 3, direction: '' }],
      jiraTransitionFields: [{ jiraStatus: 'Done', field: 'resolution', value: 'Done' }, { jiraStatus: ' ', field: '', value: '' }, { jiraStatus: '', field: 'labels', value: '' }],
      jiraTransitionPaths: [{ jiraStatus: 'Done', via: ['', 'In Progress'] }, { jiraStatus: ' ', via: ['', ''] }, { jiraStatus: '', via: ['Review'] }],
      freshClosedStatuses: [7, 6, 7],
    };
    return app.saveWizardIntegration();
  },
  'saveWizardIntegration duplicate': app => {
    app.openWizardDuplicate({ ...rule, jiraIssueType: 'Task', slug: 'service-desk', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' });
    return app.saveWizardIntegration();
  },
  // The config slug is sent trimmed (JFSHD-165); a blank one is null, which removes it.
  'saveWizardIntegration slug': app => { app.wizardForm = { ...wizardRule(), slug: '  it-service-desk ' }; return app.saveWizardIntegration(); },
  // The change note goes beside the rule (trimmed), never into the form (JFSHD-127).
  'saveWizardIntegration change note': app => { app.wizardForm = wizardRule(); app.wizardChangeNote = '  Map the new priority  '; return app.saveWizardIntegration(); },
  toggleIntegration: app => app.toggleIntegration({ ...rule, enabled: false }),
  // Folders and tags (JFSHD-179): organization only, each its own route; a save with organization carries it beside the rule.
  'saveRuleFolder create': app => { app.openRuleFolderDialog(); app.ruleFolderName = '  Support   Desk '; return app.saveRuleFolder(); },
  'saveRuleFolder rename': app => { app.openRuleFolderDialog({ id: 'f 1', name: 'Old' }); app.ruleFolderName = 'Support'; return app.saveRuleFolder(); },
  deleteRuleFolder: app => { app.ruleFolders = [{ id: 'f 1', name: 'Support' }]; return app.deleteRuleFolder({ id: 'f 1', name: 'Support' }); },
  saveRuleOrganization: app => {
    app.integrations = [rule];
    app.openRuleOrganize(rule);
    app.organizeFolderId = '';
    app.ruleTagEditors.organize.input = ' Prod, EU ';
    return app.saveRuleOrganization();
  },
  'saveWizardIntegration organization': app => {
    app.ruleFolders = [{ id: 'f 1', name: 'Support' }];
    app.wizardForm = wizardRule();
    app.wizardFolderId = 'f 1';
    app.ruleTagEditors.wizard.tags = ['prod'];
    app.ruleTagEditors.wizard.input = 'eu';
    return app.saveWizardIntegration();
  },
  deleteIntegration: app => app.deleteIntegration('i1'),
  // Restoring a revision of the rule history (JFSHD-127): a confirmation, then the rollback with the optional change note.
  restoreRevision: app => {
    app.ruleHistoryRule = rule;
    app.ruleHistoryCurrentVersion = 3;
    app.ruleHistoryNote = ' Back to the known good mappings ';
    return app.restoreRevision({ ...revision });
  },
  'restoreRevision without note': app => { app.ruleHistoryRule = rule; return app.restoreRevision({ ...revision }); },
  runPreview: app => { app.previewIntegration = rule; app.previewSource = 'jira'; app.previewInput = ' SD-1 '; return app.runPreview(); },
  // The rule editor's read-only checks: the draft preview (the save body, nothing saved) and the JQL filter test.
  'runPreview draft': app => {
    app.wizardForm = { ...wizardRule(), jiraConnectionId: 'j', freshConnectionId: 'f' };
    app.openDraftPreview();
    app.previewInput = ' SD-1 ';
    return app.runPreview();
  },
  testWizardJql: app => { app.wizardForm = { ...wizardRule(), jiraConnectionId: 'j', filterJiraJql: ' labels = support ' }; return app.testWizardJql(); },
  resyncIntegration: app => app.resyncIntegration('i1'),
  pollIntegrationNow: app => app.pollIntegrationNow({ ...rule }),
  runMigrationDryRun: app => { Object.assign(app.migrationForm, { integrationId: 'i1', query: 'project = SD' }); return app.runMigrationDryRun(); },
  startMigration: app => { Object.assign(app.migrationForm, { integrationId: 'i1', query: 'project = SD' }); return app.startMigration(); },
  deleteMigrationTask: app => app.deleteMigrationTask('t1'),
  clearMigrationHistory: app => app.clearMigrationHistory(),
  cancelMigration: app => app.cancelMigration('t1'),
  pauseMigration: app => app.pauseMigration('t1'),
  resumeMigration: app => app.resumeMigration('t1'),
  retryFailedMigration: app => app.retryFailedMigration('t 1'),
  // Reconcile links after a restore (JFSHD-134): a disabled rule, a confirmation, then an empty body or the window start.
  startReconcile: app => { app.integrations = [{ ...rule, enabled: false }]; app.reconcileForm.integrationId = 'i1'; return app.startReconcile(); },
  'startReconcile since': app => {
    app.integrations = [{ ...rule, id: 'i 1', enabled: false }];
    app.setTimeZone('utc');
    Object.assign(app.reconcileForm, { integrationId: 'i 1', since: '2026-12-01T09:30' });
    return app.startReconcile();
  },
  'triggerManualSync ticket': app => { app.manualSyncSource = 'fresh'; app.manualSyncKey = ' 105 '; app.manualSyncIntegrationId = 'i1'; return app.triggerManualSync(); },
  'triggerManualSync issue': app => { app.manualSyncKey = 'SD-1'; app.manualSyncIntegrationId = ''; return app.triggerManualSync(); },
  'importExternalConfig hub': app => {
    app.importRawJson = JSON.stringify({ format: 'jira-fresh-sync-hub/integrations', integrations: [{ name: 'R' }] });
    return app.importExternalConfig();
  },
  'importExternalConfig external': app => { app.importRawJson = JSON.stringify({ types: [] }); return app.importExternalConfig(); },
  'resolveInboxIntent jira': app => {
    app.setInboxResolveTarget('syncintent1', ' #105 ');
    return app.resolveInboxIntent({ integrationId: 'i1', direction: 'JIRA_TO_FRESH', sourceId: 'SD-1', marker: 'syncintent1' });
  },
  'resolveInboxIntent fresh': app => {
    app.setInboxResolveTarget('syncintent2', ' sd-1 ');
    return app.resolveInboxIntent({ integrationId: 'i1', direction: 'FRESH_TO_JIRA', sourceId: '105', marker: 'syncintent2' });
  },
  retireLink: app => app.retireLink({ ...link, state: 'MISSING_REMOTE' }),
  // Allowing re-creation of an ignored record (JFSHD-173): a confirmation, then one DELETE of the ignored row by its row id.
  removeIgnoredRecord: app => {
    app.integrations = [rule];
    app.linksView = 'ignored';
    app.ignoredIntegrationId = 'i1';
    return app.removeIgnoredRecord({ ...ignoredRow });
  },
  'rejectInboxIntent jira': app => app.rejectInboxIntent({ ...intent, direction: 'JIRA_TO_FRESH', sourceId: 'SD-1', marker: 'syncintent1' }),
  'rejectInboxIntent fresh': app => app.rejectInboxIntent({ ...intent, integrationId: 'i 1', direction: 'FRESH_TO_JIRA', sourceId: '105', marker: 'syncintent2' }),
};

const EXPECTED: Record<string, { confirms: number; requests: Array<[string, string, unknown?]> }> = {
  logout: { confirms: 0, requests: [['POST', '/api/logout']] },
  'pushLink jira': { confirms: 1, requests: [['POST', '/api/sync/manual', { jiraKey: 'SD-1', integrationId: 'i1' }]] },
  'pushLink fresh': { confirms: 1, requests: [['POST', '/api/sync/manual', { freshTicketId: 105, integrationId: 'i1' }]] },
  resyncPair: { confirms: 1, requests: [['POST', '/api/integrations/i1/links/l%201/resync']] },
  submitLinkForm: { confirms: 0, requests: [['POST', '/api/integrations/i1/links', { jiraKey: 'SD-1', freshTicketId: 105, initialDirection: 'NONE', pairingArtifacts: true }]] },
  confirmCsvLink: { confirms: 1, requests: [[1, 10], [11, 11]].map(([from, to]) => ['POST', '/api/integrations/i1/links/bulk', {
    basis: 'b1', pairs: Array.from({ length: to - from + 1 }, (_, i) => ({ jiraKey: 'SD-' + (from + i), freshTicketId: 100 + from + i })),
  }]) },
  unlinkLink: { confirms: 1, requests: [['POST', '/api/integrations/i1/links/l%201/unlink', { jiraKey: 'SD-1', freshTicketId: 105, suppressRediscovery: true }]] },
  'unlinkLink without suppression': { confirms: 1, requests: [['POST', '/api/integrations/i1/links/l%201/unlink', { jiraKey: 'SD-1', freshTicketId: 105, suppressRediscovery: false }]] },
  'retryFailedJobs all': { confirms: 0, requests: [['POST', '/api/queue/retry-all']] },
  'retryFailedJobs one': { confirms: 0, requests: [['POST', '/api/queue/job%201/retry']] },
  'dismissFailedJobs all': { confirms: 1, requests: [['DELETE', '/api/queue/failed']] },
  'dismissFailedJobs one': { confirms: 0, requests: [['DELETE', '/api/queue/job%201']] },
  saveRetentionSettings: { confirms: 0, requests: [['POST', '/api/settings/retention', { logsDays: 45 }]] },
  'setMaintenancePaused pause': { confirms: 0, requests: [['POST', '/api/settings/maintenance', { paused: true }]] },
  'setMaintenancePaused resume': { confirms: 0, requests: [['POST', '/api/settings/maintenance', { paused: false }]] },
  saveBackupSettings: { confirms: 0, requests: [['POST', '/api/settings/backup', { enabled: true, intervalHours: 12, keep: 5 }]] },
  createBackup: { confirms: 0, requests: [['POST', '/api/backups', {}]] },
  'saveConnection new': { confirms: 0, requests: [['POST', '/api/connections', { type: 'fresh', name: 'Fresh', config: { platform: 'freshservice', domain: 'acme.freshservice.com', serviceAgentId: '', dateTimezone: '', apiKey: 'KEY' } }]] },
  'saveConnection replace unreadable': { confirms: 0, requests: [['PUT', '/api/connections/c%201', { name: 'Jira', config: { baseUrl: 'https://acme.atlassian.net', email: 'bot@acme.test', serviceAccountId: '', apiGateway: false, apiToken: 'TOKEN' } }]] },
  testConnectionById: { confirms: 0, requests: [['POST', '/api/connections/c%201/test']] },
  deleteConnection: { confirms: 1, requests: [['DELETE', '/api/connections/c%201']] },
  'saveNotificationSettings new': { confirms: 0, requests: [['POST', '/api/notifications', { name: 'Ops', enabled: true, channel: 'SLACK', webhookUrl: 'https://hooks.example/x', notifyOnFailure: true, notifyOnPermanentFailOnly: false, integrationIds: [], includeSystemAlerts: true }]] },
  'saveNotificationSettings edit': { confirms: 0, requests: [['PUT', '/api/notifications/n%201', { name: 'Ops', enabled: false, channel: 'TEAMS', webhookUrl: '', notifyOnFailure: true, notifyOnPermanentFailOnly: true, integrationIds: [], includeSystemAlerts: true }]] },
  deleteNotification: { confirms: 1, requests: [['DELETE', '/api/notifications/n%201']] },
  testNotification: { confirms: 0, requests: [['POST', '/api/notifications/n%201/test']] },
  discardNotifications: { confirms: 1, requests: [['POST', '/api/notifications/discard']] },
  'saveRuleFolder create': { confirms: 0, requests: [['POST', '/api/rule-folders', { name: 'Support Desk' }]] },
  'saveRuleFolder rename': { confirms: 0, requests: [['PUT', '/api/rule-folders/f%201', { name: 'Support' }]] },
  deleteRuleFolder: { confirms: 1, requests: [['DELETE', '/api/rule-folders/f%201']] },
  saveRuleOrganization: { confirms: 0, requests: [['PUT', '/api/integrations/i1/organization', { folderId: null, tags: ['eu', 'prod'] }]] },
  'saveWizardIntegration organization': { confirms: 0, requests: [['POST', '/api/integrations', {
    name: 'Rule', jiraProjectKey: 'SD', jiraIssueType: 'Task', enabled: false, jiraConnectionId: null, freshConnectionId: null, slug: null,
    statusMappings: [], priorityMappings: [], fieldMappings: [], freshResolveFields: [], jiraTransitionFields: [], jiraTransitionPaths: [], freshClosedStatuses: [],
    triggerFilters: { jiraFilters: { all: [], newItems: [], synced: [] }, freshFilters: { all: [], newItems: [], synced: [] } },
    organization: { folderId: 'f 1', tags: ['eu', 'prod'] },
  }]] },
  autoMapWizard: { confirms: 0, requests: [['POST', '/api/integrations/auto-map', { jiraConnectionId: 'j', freshConnectionId: 'f', jiraProjectKey: 'SD', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL' }]] },
  saveWizardIntegration: { confirms: 0, requests: [['POST', '/api/integrations', { organization: { folderId: null, tags: [] }, name: 'Rule', jiraProjectKey: 'SD', jiraIssueType: 'Task', enabled: false, jiraConnectionId: null, freshConnectionId: null, slug: null, statusMappings: [], priorityMappings: [], fieldMappings: [], triggerFilters: { jiraFilters: { all: [], newItems: [], synced: [] }, freshFilters: { all: [], newItems: [], synced: [] } }, freshResolveFields: [], jiraTransitionFields: [], jiraTransitionPaths: [], freshClosedStatuses: [] }]] },
  // A partly filled row is sent so the server names what is missing; a priority row's empty direction is left out.
  'saveWizardIntegration status matrix': { confirms: 0, requests: [['POST', '/api/integrations', {
    organization: { folderId: null, tags: [] },
    name: 'Rule', jiraProjectKey: 'SD', jiraIssueType: 'Task', enabled: false, jiraConnectionId: null, freshConnectionId: null, slug: null,
    statusMappings: [{ jiraStatus: 'Done', freshStatus: '6', direction: 'JIRA_TO_FRESH', isCreationDefault: false }],
    priorityMappings: [{ jiraPriority: 'High', freshPriority: 3 }], fieldMappings: [],
    triggerFilters: { jiraFilters: { all: [], newItems: [], synced: [] }, freshFilters: { all: [], newItems: [], synced: [] } }, freshResolveFields: [],
    jiraTransitionFields: [{ jiraStatus: 'Done', field: 'resolution', value: 'Done' }, { jiraStatus: '', field: 'labels', value: '' }],
    jiraTransitionPaths: [{ jiraStatus: 'Done', via: ['In Progress'] }, { jiraStatus: '', via: ['Review'] }],
    freshClosedStatuses: [6, 7],
  }]] },
  // A copy is a new rule: no id (an id would overwrite the original), no timestamps, no slug (it is unique, so the
  // save would be refused), "(copy)" and disabled.
  'saveWizardIntegration duplicate': { confirms: 0, requests: [['POST', '/api/integrations', {
    organization: { folderId: null, tags: [] },
    name: 'Rule (copy)', jiraProjectKey: 'SD', jiraIssueType: 'Task', enabled: false, jiraConnectionId: 'j', freshConnectionId: 'f', slug: null,
    direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', technicalSignaturesEnabled: true, jiraUnflaggedCommentVisibility: 'INTERNAL',
    freshResolveFields: [], freshBypassMandatoryOnResolve: false, jiraTransitionFields: [], jiraTransitionPaths: [], freshClosedStatuses: [],
    onRemoteDelete: 'MARK_MISSING', onCommentDelete: 'IGNORE',
    workingOnWeekends: true, pollingIntervalSeconds: 120, resyncChecks: false,
    linkedSweep: { activeEnabled: true, activeIntervalMinutes: 15, closedEnabled: true, closedIntervalMinutes: 1440 },
    statusMappings: [], priorityMappings: [], userSync: { autoMapByEmail: true, userMappings: [] }, issueLinking: { syncRemoteLinks: true },
    subtaskSync: { enabled: false, jiraSubtaskTypeName: 'Sub-task', direction: 'BIDIRECTIONAL' }, fieldMappings: [],
    // Engine defaults the editor fills in for the Advanced panel (JFSHD-117); the same meaning as unset.
    pairingCommentEnabled: true, syncOnlyPublicAttachments: false,
    // Unset formatting settings (JFSHD-110) are sent as null: an absent key would keep what the server has stored.
    titleTemplates: null, commentHeaderTemplates: null, labelTagFilter: null,
    // The operating schedule (JFSHD-112): UTC, the days workingOnWeekends gave the rule, no holidays.
    scheduleTimezone: null, workingDays: null, holidayDates: [],
    triggerFilters: { jiraFilters: { all: [], newItems: [], synced: [] }, freshFilters: { all: [], newItems: [], synced: [] } },
  }]] },
  'saveWizardIntegration slug': { confirms: 0, requests: [['POST', '/api/integrations', { organization: { folderId: null, tags: [] }, name: 'Rule', jiraProjectKey: 'SD', jiraIssueType: 'Task', enabled: false, jiraConnectionId: null, freshConnectionId: null, slug: 'it-service-desk', statusMappings: [], priorityMappings: [], fieldMappings: [], triggerFilters: { jiraFilters: { all: [], newItems: [], synced: [] }, freshFilters: { all: [], newItems: [], synced: [] } }, freshResolveFields: [], jiraTransitionFields: [], jiraTransitionPaths: [], freshClosedStatuses: [] }]] },
  'saveWizardIntegration change note': { confirms: 0, requests: [['POST', '/api/integrations', { organization: { folderId: null, tags: [] }, name: 'Rule', jiraProjectKey: 'SD', jiraIssueType: 'Task', enabled: false, jiraConnectionId: null, freshConnectionId: null, slug: null, statusMappings: [], priorityMappings: [], fieldMappings: [], triggerFilters: { jiraFilters: { all: [], newItems: [], synced: [] }, freshFilters: { all: [], newItems: [], synced: [] } }, freshResolveFields: [], jiraTransitionFields: [], jiraTransitionPaths: [], freshClosedStatuses: [], changeNote: 'Map the new priority' }]] },
  toggleIntegration: { confirms: 0, requests: [['POST', '/api/integrations', { id: 'i1', name: 'Rule', jiraProjectKey: 'SD', enabled: true, jiraConnectionId: 'j', freshConnectionId: 'f', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS' }]] },
  deleteIntegration: { confirms: 1, requests: [['DELETE', '/api/integrations/i1']] },
  restoreRevision: { confirms: 1, requests: [['POST', '/api/integrations/i1/revisions/2/rollback', { changeNote: 'Back to the known good mappings' }]] },
  'restoreRevision without note': { confirms: 1, requests: [['POST', '/api/integrations/i1/revisions/2/rollback', {}]] },
  runPreview: { confirms: 0, requests: [['POST', '/api/integrations/i1/preview', { jiraKey: 'SD-1' }]] },
  'runPreview draft': { confirms: 0, requests: [['POST', '/api/integrations/preview-draft', { rule: { name: 'Rule', jiraProjectKey: 'SD', jiraIssueType: 'Task', enabled: false, jiraConnectionId: 'j', freshConnectionId: 'f', slug: null, statusMappings: [], priorityMappings: [], fieldMappings: [], triggerFilters: { jiraFilters: { all: [], newItems: [], synced: [] }, freshFilters: { all: [], newItems: [], synced: [] } }, freshResolveFields: [], jiraTransitionFields: [], jiraTransitionPaths: [], freshClosedStatuses: [] }, jiraKey: 'SD-1' }]] },
  testWizardJql: { confirms: 0, requests: [['POST', '/api/jira/jql/test', { connectionId: 'j', jql: 'labels = support', projectKey: 'SD', issueType: 'Task' }]] },
  resyncIntegration: { confirms: 1, requests: [['POST', '/api/integrations/i1/resync']] },
  pollIntegrationNow: { confirms: 1, requests: [['POST', '/api/integrations/i1/poll']] },
  runMigrationDryRun: { confirms: 0, requests: [['POST', '/api/migration/dry-run', { integrationId: 'i1', direction: 'JIRA_TO_FRESH', query: 'project = SD' }]] },
  startMigration: { confirms: 0, requests: [['POST', '/api/migration/start', { integrationId: 'i1', direction: 'JIRA_TO_FRESH', query: 'project = SD' }]] },
  deleteMigrationTask: { confirms: 1, requests: [['DELETE', '/api/migration/tasks/t1']] },
  clearMigrationHistory: { confirms: 1, requests: [['POST', '/api/migration/clear']] },
  cancelMigration: { confirms: 0, requests: [['POST', '/api/migration/cancel/t1']] },
  pauseMigration: { confirms: 0, requests: [['POST', '/api/migration/pause/t1']] },
  resumeMigration: { confirms: 0, requests: [['POST', '/api/migration/resume/t1']] },
  retryFailedMigration: { confirms: 0, requests: [['POST', '/api/migration/retry-failed/t%201']] },
  startReconcile: { confirms: 1, requests: [['POST', '/api/integrations/i1/reconcile-links', {}]] },
  'startReconcile since': { confirms: 1, requests: [['POST', '/api/integrations/i%201/reconcile-links', { since: '2026-12-01T09:30:00.000Z' }]] },
  'triggerManualSync ticket': { confirms: 0, requests: [['POST', '/api/sync/manual', { freshTicketId: 105, integrationId: 'i1' }]] },
  'triggerManualSync issue': { confirms: 0, requests: [['POST', '/api/sync/manual', { jiraKey: 'SD-1' }]] },
  'importExternalConfig hub': { confirms: 0, requests: [['POST', '/api/integrations/import', { format: 'jira-fresh-sync-hub/integrations', integrations: [{ name: 'R' }] }]] },
  'importExternalConfig external': { confirms: 0, requests: [['POST', '/api/integrations/import/external', { types: [] }]] },
  'resolveInboxIntent jira': { confirms: 0, requests: [['POST', '/api/integrations/i1/creation-intents/resolve', { direction: 'JIRA_TO_FRESH', sourceId: 'SD-1', freshTicketId: 105 }]] },
  'resolveInboxIntent fresh': { confirms: 0, requests: [['POST', '/api/integrations/i1/creation-intents/resolve', { direction: 'FRESH_TO_JIRA', sourceId: '105', jiraKey: 'SD-1' }]] },
  retireLink: { confirms: 1, requests: [['DELETE', '/api/integrations/i1/links/l%201']] },
  removeIgnoredRecord: { confirms: 1, requests: [['DELETE', '/api/integrations/i1/ignored-records/r%201']] },
  'rejectInboxIntent jira': { confirms: 1, requests: [['POST', '/api/integrations/i1/creation-intents/reject', { direction: 'JIRA_TO_FRESH', sourceId: 'SD-1', marker: 'syncintent1', createdAt: '2026-11-30T10:00:00Z', noRecordContainsMarker: true }]] },
  'rejectInboxIntent fresh': { confirms: 1, requests: [['POST', '/api/integrations/i%201/creation-intents/reject', { direction: 'FRESH_TO_JIRA', sourceId: '105', marker: 'syncintent2', createdAt: '2026-11-30T10:00:00Z', noRecordContainsMarker: true }]] },
};

test('every request that changes something on the server keeps its method, path and body', async () => {
  assert.deepEqual(Object.keys(scenarios).sort(), Object.keys(EXPECTED).sort());
  for (const [name, run] of Object.entries(scenarios)) {
    const d = dashboard();
    quiet(d.app);
    await run(d.app);
    await flush();
    const requests = d.mutations().map(r => (r.body === undefined ? [r.method, r.url] : [r.method, r.url, r.body]));
    assert.deepEqual(requests, EXPECTED[name].requests, name);
    assert.equal(d.confirms.length, EXPECTED[name].confirms, `${name}: confirmations asked`);
  }
});

test('declining a confirmation sends no change and leaves local state alone', async () => {
  const declined: Record<string, (app: any) => Promise<unknown> | unknown> = {
    'pushLink jira': scenarios['pushLink jira'],
    resyncPair: scenarios.resyncPair,
    unlinkLink: scenarios.unlinkLink,
    confirmCsvLink: scenarios.confirmCsvLink,
    retireLink: scenarios.retireLink,
    removeIgnoredRecord: scenarios.removeIgnoredRecord,
    'rejectInboxIntent jira': scenarios['rejectInboxIntent jira'],
    'rejectInboxIntent fresh': scenarios['rejectInboxIntent fresh'],
    'dismissFailedJobs all': scenarios['dismissFailedJobs all'],
    deleteConnection: scenarios.deleteConnection,
    deleteNotification: scenarios.deleteNotification,
    discardNotifications: scenarios.discardNotifications,
    deleteIntegration: scenarios.deleteIntegration,
    deleteRuleFolder: scenarios.deleteRuleFolder,
    restoreRevision: scenarios.restoreRevision,
    resyncIntegration: scenarios.resyncIntegration,
    pollIntegrationNow: scenarios.pollIntegrationNow,
    deleteMigrationTask: scenarios.deleteMigrationTask,
    clearMigrationHistory: scenarios.clearMigrationHistory,
    startReconcile: scenarios.startReconcile,
  };
  for (const [name, run] of Object.entries(declined)) {
    const d = dashboard({ answer: false });
    quiet(d.app);
    await run(d.app);
    await flush();
    assert.equal(d.confirms.length, 1, `${name}: asked once`);
    assert.deepEqual(d.mutations(), [], `${name}: nothing sent`);
  }

  // The site change of a saved connection is confirmed after the server answered the first PUT with 409.
  const site = dashboard({ answer: false });
  quiet(site.app);
  site.app.openConnectionModal('jira');
  Object.assign(site.app.connectionForm, { id: 'c1', name: 'Jira', baseUrl: 'https://acme.atlassian.net', email: 'a@b.c' });
  site.context.apiRequest = async (url: string, init: { method: string; body: string }) => {
    site.requests.push({ method: init.method, url, body: JSON.parse(init.body) });
    return { ok: false, status: 409, json: async () => ({ error: 'The site changes', requiresConfirmation: true, usedBy: [{ id: 'i1', name: 'Service desk' }] }) };
  };
  await site.app.saveConnection();
  assert.equal(site.confirms.length, 1);
  assert.deepEqual(site.mutations().map(r => [r.method, r.url]), [['PUT', '/api/connections/c1']]);
  assert.equal('confirmSiteChange' in (site.requests[0].body as object), false);

  // So is the replacement of a connection that cannot be read, when it has synchronized records (JFSHD-142).
  const replace = dashboard({ answer: false });
  quiet(replace.app);
  replace.context.apiRequest = async (url: string, init: { method: string; body: string }) => {
    replace.requests.push({ method: init.method, url, body: JSON.parse(init.body) });
    return { ok: false, status: 409, json: async () => ({ error: 'The configuration cannot be compared', requiresConfirmation: true, usedBy: [] }) };
  };
  await scenarios['saveConnection replace unreadable'](replace.app);
  assert.equal(replace.confirms.length, 1);
  assert.deepEqual(replace.mutations().map(r => [r.method, r.url]), [['PUT', '/api/connections/c%201']]);
  assert.equal('confirmSiteChange' in (replace.requests[0].body as object), false);

  // Three confirmations guard local edits only.
  const template = dashboard({ answer: false });
  template.app.wizardForm = { ...wizardRule(), statusMappings: [{ jiraStatus: 'Done', freshStatus: '4' }] };
  template.app.wizardTemplateSnapshot = 'an older form';
  const before = JSON.stringify(template.app.wizardForm);
  await template.app.applyRuleTemplate({ id: 't1', rule: { direction: 'JIRA_TO_FRESH', statusMappings: [] } });
  assert.equal(template.confirms.length, 1);
  assert.equal(JSON.stringify(template.app.wizardForm), before);
  assert.equal(template.app.appliedTemplateId, '');

  const mappings = dashboard({ answer: false });
  mappings.app.wizardForm = { ...wizardRule(), fieldMappings: [{ jiraField: 'summary', freshField: 'subject' }] };
  await mappings.app.clearFieldMappings();
  assert.equal(mappings.confirms.length, 1);
  assert.equal(mappings.app.wizardForm.fieldMappings.length, 1);

  const discard = dashboard({ answer: false });
  quiet(discard.app);
  discard.app.openWizardEdit({ ...rule, jiraIssueType: 'Task' });
  discard.app.wizardForm.name = 'Renamed';
  await discard.app.requestCloseWizard(() => { discard.app.tab = 'connections'; });
  assert.equal(discard.confirms.length, 1);
  assert.equal(discard.app.wizardOpen, true);
  assert.equal(discard.app.wizardForm.name, 'Renamed');
  assert.equal(discard.app.tab, 'dashboard');
  assert.deepEqual(discard.mutations(), []);
});

const WATCHED = ['connectionModalOpen', 'csvLinkOpen', 'fieldSettingsModalOpen', 'importModalOpen', 'logQuery', 'logSearch', 'migrationDetailsModalOpen', 'previewModalOpen',
  'routingModalOpen', 'sidebarCollapsed', 'tab', 'wizardOpen'];

test('init() only reads, starts one 4-second poll (plus the Queue page refresh on that tab) and registers each watcher once, for every saved tab', async () => {
  for (const tab of ['dashboard', 'inbox', 'links', 'queue', 'integrations', 'connections', 'migration', 'alerts', 'settings', 'logs']) {
    const d = dashboard({ savedTab: tab });
    await d.app.init();
    await flush();
    assert.equal(d.app.tab, tab);
    assert.ok(d.requests.length > 0, `${tab}: init loads data`);
    assert.deepEqual(d.mutations(), [], `${tab}: init sends only GET requests`);
    // The Queue page refreshes its own list every 10 s while it is shown.
    assert.deepEqual(d.intervals.map(i => i.ms), tab === 'queue' ? [10000, 4000] : [4000], `${tab}: one polling interval (and the Queue page refresh)`);
    assert.deepEqual([...d.watched].sort(), WATCHED, `${tab}: each watcher once`);

    const loaded = d.requests.length;
    for (let tick = 0; tick < 4; tick++) d.intervals[0].fn();
    await flush();
    assert.ok(d.requests.length > loaded, `${tab}: the poll loads data`);
    assert.deepEqual(d.mutations(), [], `${tab}: the poll sends only GET requests`);
  }
});

test('a second click while a request runs sends nothing more', async () => {
  const guarded: Record<string, (app: any) => Promise<unknown> | unknown> = {
    logout: scenarios.logout,
    'pushLink jira': scenarios['pushLink jira'],
    resyncPair: scenarios.resyncPair,
    submitLinkForm: scenarios.submitLinkForm,
    unlinkLink: scenarios.unlinkLink,
    confirmCsvLink: scenarios.confirmCsvLink,
    retireLink: scenarios.retireLink,
    removeIgnoredRecord: scenarios.removeIgnoredRecord,
    'resolveInboxIntent jira': scenarios['resolveInboxIntent jira'],
    'rejectInboxIntent jira': scenarios['rejectInboxIntent jira'],
    'retryFailedJobs all': scenarios['retryFailedJobs all'],
    'dismissFailedJobs one': scenarios['dismissFailedJobs one'],
    'saveNotificationSettings new': scenarios['saveNotificationSettings new'],
    discardNotifications: scenarios.discardNotifications,
    autoMapWizard: scenarios.autoMapWizard,
    'setMaintenancePaused pause': scenarios['setMaintenancePaused pause'],
    pollIntegrationNow: scenarios.pollIntegrationNow,
    restoreRevision: scenarios.restoreRevision,
    startReconcile: scenarios.startReconcile,
    cancelMigration: scenarios.cancelMigration,
    pauseMigration: scenarios.pauseMigration,
    resumeMigration: scenarios.resumeMigration,
    retryFailedMigration: scenarios.retryFailedMigration,
  };
  for (const [name, run] of Object.entries(guarded)) {
    const d = dashboard({ pending: true });
    quiet(d.app);
    const first = run(d.app);
    await flush();
    const second = run(d.app);
    await flush();
    assert.equal(d.mutations().length, 1, `${name}: one request while the first runs`);
    d.hold.requests = false;
    while (d.release.length) d.release.shift()!();
    await Promise.all([first, second]);
  }
});
