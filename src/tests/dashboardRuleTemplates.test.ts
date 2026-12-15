import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { dashboardHtml as html, loadSyncApp } from './helpers/dashboardHarness.js';
import { RULE_TEMPLATES } from '../services/setup/ruleTemplates.js';

function dashboard() {
  const context = vm.createContext({
    sessionStorage: { getItem: () => '' },
    localStorage: { getItem: () => '', setItem: () => {} },
    document: { documentElement: { classList: { contains: () => false } } },
    window: { addEventListener: () => {} },
    console,
    setInterval: () => {},
  });
  const app = loadSyncApp(context);
  const messages: Array<{ message: string; type?: string }> = [];
  app.notify = (message: string, type?: string) => messages.push({ message, type });
  return { app, messages, context };
}

const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

test('template picker is shown for new rules only (not for a copy of a rule) and the endpoints are used', async () => {
  assert.match(html, /x-show="!wizardForm\.id &amp;&amp; !wizardDuplicate &amp;&amp; wizardRuleTemplates\.length > 0"/);
  assert.match(html, /@click="applyRuleTemplate\(t\)"/);
  assert.equal((html.match(/@click="autoMapWizard\(\)"/g) || []).length, 3, 'Auto-map button on statuses, priorities and fields tabs');

  const { app, context } = dashboard();
  const requests: Array<{ url: string; method: string; body?: unknown }> = [];
  context.apiRequest = async (url: string, options: { method?: string; body?: string } = {}) => {
    requests.push({ url, method: options.method || 'GET', ...(options.body ? { body: JSON.parse(options.body) } : {}) });
    const data = url === '/api/integrations/templates'
      ? { templates: [{ id: 't1', name: 'Template' }] }
      : { fieldMappings: [], statusMappings: [], priorityMappings: [], skipped: [] };
    return { ok: true, status: 200, json: async () => data };
  };
  await app.loadRuleTemplates();
  await app.loadRuleTemplates();
  assert.deepEqual(plain(app.ruleTemplates), [{ id: 't1', name: 'Template' }]);
  assert.equal(typeof app.applyRuleTemplate, 'function');

  app.mergeAutoMap = () => ({ added: { fields: 0, statuses: 0, priorities: 0 }, skipped: [] });
  app.wizardForm = { jiraConnectionId: 'j', freshConnectionId: 'f', jiraProjectKey: ' ABC ', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL' };
  await app.autoMapWizard();
  assert.deepEqual(requests, [
    { url: '/api/integrations/templates', method: 'GET' },
    { url: '/api/integrations/auto-map', method: 'POST', body: { jiraConnectionId: 'j', freshConnectionId: 'f', jiraProjectKey: 'ABC', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL' } },
  ]);
});

test('applyRuleTemplate overwrites rule sections but keeps identity fields', () => {
  const { app } = dashboard();
  app.wizardForm = { name: 'Mine', slug: 'mine', jiraProjectKey: 'ABC', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL',
    statusMappings: [], priorityMappings: [], fieldMappings: [], triggerFilters: {} };
  app.wizardTemplateSnapshot = app.templateSectionsSnapshot();
  app.jiraIssueTypes = [{ id: '1', name: 'incident' }];
  app.applyRuleTemplate({
    id: 'it', name: 'IT', freshTicketType: 'Incident', jiraIssueTypeCandidates: ['Incident', 'Bug'],
    rule: { direction: 'JIRA_TO_FRESH', statusMappings: [{ jiraStatus: 'Done', freshStatus: 4, isCreationDefault: true }],
      priorityMappings: [{ jiraPriority: 'High', freshPriority: 3 }], fieldMappings: [{ jiraField: 'summary', freshField: 'subject' }],
      triggerFilters: { jiraFilters: [{ field: 'labels', operator: 'CONTAINS', value: 'x' }] } },
  });
  assert.equal(app.wizardForm.name, 'Mine');
  assert.equal(app.wizardForm.slug, 'mine');
  assert.equal(app.wizardForm.jiraProjectKey, 'ABC');
  assert.equal(app.wizardForm.direction, 'JIRA_TO_FRESH');
  assert.equal(app.wizardForm.freshTicketType, 'Incident');
  assert.equal(app.wizardForm.jiraIssueType, 'incident');
  assert.equal(app.wizardForm.statusMappings[0].freshStatus, '4');
  assert.equal(app.wizardForm.statusMappings[0].isCustom, false);
  assert.equal(app.wizardForm.triggerFilters.jiraFilters.all.length, 1);
  assert.equal(app.appliedTemplateId, 'it');
});

test('applyRuleTemplate asks before overwriting edited sections', async () => {
  const { app } = dashboard();
  let asked = 0;
  app.askConfirm = async () => { asked++; return false; };
  app.wizardForm = { direction: 'BIDIRECTIONAL', statusMappings: [], priorityMappings: [], fieldMappings: [], triggerFilters: {} };
  app.wizardTemplateSnapshot = app.templateSectionsSnapshot();
  const template = { id: 't', name: 'T', rule: { direction: 'JIRA_TO_FRESH' } };
  void app.applyRuleTemplate(template);
  assert.equal(asked, 0, 'untouched form applies without asking');
  assert.equal(app.wizardForm.direction, 'JIRA_TO_FRESH', 'an untouched form takes the template at once');
  app.wizardForm.direction = 'BIDIRECTIONAL';
  app.wizardForm.fieldMappings.push({ jiraField: 'a', freshField: 'b' });
  await app.applyRuleTemplate(template);
  assert.equal(asked, 1);
  assert.equal(app.wizardForm.direction, 'BIDIRECTIONAL', 'declined confirm leaves the form unchanged');
});

test('applyRuleTemplate counts what a confirmed template overwrites, then applies it', async () => {
  const { app } = dashboard();
  const asked: any[] = [];
  app.askConfirm = async (request: unknown) => { asked.push(request); return true; };
  app.wizardForm = {
    direction: 'BIDIRECTIONAL', fieldMappings: [{ jiraField: 'a', freshField: 'b' }, { jiraField: 'c', freshField: 'd' }],
    statusMappings: [{ jiraStatus: 'Done', freshStatus: '4' }], priorityMappings: [],
    triggerFilters: { jiraFilters: { all: [{ field: 'labels', operator: 'CONTAINS', value: 'x' }, { match: 'ANY', conditions: [{ field: 'a', operator: 'CONTAINS', value: 'b' }] }], newItems: [], synced: [] } },
  };
  app.wizardTemplateSnapshot = 'an older form';
  await app.applyRuleTemplate({ id: 't', name: 'IT service desk', rule: { direction: 'JIRA_TO_FRESH' } });
  assert.equal(asked.length, 1);
  assert.equal(asked[0].message, 'Applying this template overwrites your current mappings, filters and feature settings. Continue?');
  assert.deepEqual(plain([asked[0].title, asked[0].confirmLabel, asked[0].tone]), ['Apply rule template', 'Apply template', 'default']);
  assert.deepEqual(plain(asked[0].details), [
    'Template: IT service desk',
    'Replaced: 1 status mapping, 0 priority mappings, 2 field mappings and 2 trigger filter conditions',
    'Replaced: the direction, the conflict policy, the comment, attachment and image sync settings and the labels ⟷ tags filter',
    'Kept: the rule name, the Jira project, the Jira issue type, the Freshworks ticket type and the connections; nothing is saved until you save the rule',
  ]);
  assert.equal(app.wizardForm.direction, 'JIRA_TO_FRESH');
  assert.equal(app.appliedTemplateId, 't');
});

test('the template question names the issue and ticket types it replaces and lists the unchanged ones as kept', async () => {
  const { app } = dashboard();
  const asked: any[] = [];
  app.askConfirm = async (request: unknown) => { asked.push(request); return true; };
  const form = () => ({ jiraIssueType: 'Story', freshTicketType: 'Problem', direction: 'BIDIRECTIONAL',
    statusMappings: [{ jiraStatus: 'Done', freshStatus: '4' }], priorityMappings: [], fieldMappings: [], triggerFilters: {} });
  const template = { id: 'b', name: 'Bug escalation', freshTicketType: 'Incident', jiraIssueTypeCandidates: ['Bug', 'Task'], rule: { direction: 'JIRA_TO_FRESH' } };
  app.wizardForm = form();
  app.wizardTemplateSnapshot = 'an older form';
  app.jiraIssueTypes = [{ id: '1', name: 'Story' }, { id: '2', name: 'bug' }];
  await app.applyRuleTemplate(template);
  assert.deepEqual(plain(asked[0].details.slice(2)), [
    'Replaced: the direction, the conflict policy, the comment, attachment and image sync settings and the labels ⟷ tags filter',
    'Replaced: the Jira issue type (Story → bug) and the Freshworks ticket type (Problem → Incident)',
    'Kept: the rule name, the Jira project and the connections; nothing is saved until you save the rule',
  ]);
  assert.deepEqual([app.wizardForm.jiraIssueType, app.wizardForm.freshTicketType], ['bug', 'Incident'], 'what the question named is applied');

  // No candidate the project offers, and a ticket type that is already the template's: both are kept.
  app.wizardForm = { ...form(), freshTicketType: 'Incident' };
  app.wizardTemplateSnapshot = 'an older form';
  app.jiraIssueTypes = [{ id: '1', name: 'Story' }];
  await app.applyRuleTemplate(template);
  assert.deepEqual(plain(asked[1].details.slice(2)), [
    'Replaced: the direction, the conflict policy, the comment, attachment and image sync settings and the labels ⟷ tags filter',
    'Kept: the rule name, the Jira project, the Jira issue type, the Freshworks ticket type and the connections; nothing is saved until you save the rule',
  ]);
  assert.deepEqual([app.wizardForm.jiraIssueType, app.wizardForm.freshTicketType], ['Story', 'Incident']);
});

test('the bug escalation template maps labels <-> tags and keeps its routing tag and label on their own side; a template without a filter turns it off', async () => {
  const bug = RULE_TEMPLATES.find(t => t.id === 'bug-escalation')!;
  assert.deepEqual(bug.rule.labelTagFilter, { mode: 'DENY', patterns: ['jira-escalation', 'freshworks-escalation'] });
  // It also maps labels <-> tags, so the filter has an effect and the editor shows no warning for it.
  assert.ok(bug.rule.fieldMappings?.some(m => m.jiraField === 'labels' && m.freshField === 'tags' && m.direction === 'BIDIRECTIONAL'));
  assert.ok(RULE_TEMPLATES.filter(t => t.id !== 'bug-escalation').every(t => t.rule.labelTagFilter === undefined));

  const { app } = dashboard();
  app.openWizardNew();
  void app.applyRuleTemplate(plain(bug));
  assert.deepEqual(plain(app.wizardForm.labelTagFilter), { mode: 'DENY', patterns: ['jira-escalation', 'freshworks-escalation'] });
  assert.deepEqual(plain(app.wizardPayload().labelTagFilter), { mode: 'DENY', patterns: ['jira-escalation', 'freshworks-escalation'] });
  // The filter is part of what a template overwrites, so editing it makes the next template ask first.
  app.wizardForm.labelTagFilter.patterns.push('vip');
  let asked = 0;
  app.askConfirm = async () => { asked++; return true; };
  await app.applyRuleTemplate(plain(RULE_TEMPLATES[0]));
  assert.equal(asked, 1);
  assert.deepEqual(plain(app.wizardForm.labelTagFilter), { mode: '', patterns: [] });
});

test('mergeAutoMap skips rows that are already mapped and keeps a single default', () => {
  const { app } = dashboard();
  app.wizardForm = {
    fieldMappings: [{ jiraField: 'Summary', freshField: 'subject' }],
    statusMappings: [{ jiraStatus: 'To Do', freshStatus: '2', isCreationDefault: true }],
    priorityMappings: [{ jiraPriority: 'high', freshPriority: 3 }],
  };
  const { added, skipped } = app.mergeAutoMap({
    fieldMappings: [
      { jiraField: 'summary', freshField: 'other', reason: 'r' },
      { jiraField: 'labels', freshField: 'tags', reason: 'r' },
    ],
    statusMappings: [
      { jiraStatus: 'TO DO', freshStatus: 2, isCreationDefault: false },
      { jiraStatus: 'Done', freshStatus: 4, isCreationDefault: true, reason: 'r' },
    ],
    priorityMappings: [
      { jiraPriority: 'High', freshPriority: 3 },
      { jiraPriority: 'Low', freshPriority: 1, reason: 'r' },
    ],
    skipped: [{ side: 'field', field: 'x', reason: 'no match' }],
  });
  assert.deepEqual(plain(added), { fields: 1, statuses: 1, priorities: 1 });
  assert.equal(skipped.length, 4);
  assert.equal(app.wizardForm.fieldMappings[1]._auto, true);
  assert.equal(app.wizardForm.fieldMappings[1].reason, 'r');
  assert.equal(app.wizardForm.statusMappings[1].isCreationDefault, false, 'existing default is kept');
  assert.equal(app.wizardForm.statusMappings[1].freshStatus, '4');
  assert.equal(app.wizardForm.priorityMappings[1]._auto, true);
});

test('a template keeps the direction of its status and priority rows and leaves the transition and closed-status lists alone (JFSHD-107)', () => {
  const { app } = dashboard();
  const kept = {
    jiraTransitionFields: [{ jiraStatus: 'Done', field: 'resolution', value: 'Done' }],
    jiraTransitionPaths: [{ jiraStatus: 'Done', via: ['In Progress'] }],
    freshClosedStatuses: [6],
  };
  app.wizardForm = { direction: 'BIDIRECTIONAL', statusMappings: [], priorityMappings: [], fieldMappings: [], triggerFilters: {}, ...structuredClone(kept) };
  app.wizardTemplateSnapshot = app.templateSectionsSnapshot();
  app.applyRuleTemplate({ id: 't', rule: {
    statusMappings: [{ jiraStatus: 'Waiting', freshStatus: 6, direction: 'FRESH_TO_JIRA' }],
    priorityMappings: [{ jiraPriority: 'High', freshPriority: 3, direction: 'JIRA_TO_FRESH' }],
  } });
  assert.deepEqual(plain(app.wizardForm.statusMappings), [{ jiraStatus: 'Waiting', freshStatus: '6', direction: 'FRESH_TO_JIRA', isCreationDefault: false, isCustom: false }]);
  assert.deepEqual(plain(app.wizardForm.priorityMappings), [{ jiraPriority: 'High', freshPriority: 3, direction: 'JIRA_TO_FRESH', isCustom: false }]);
  for (const key of Object.keys(kept) as Array<keyof typeof kept>) assert.deepEqual(plain(app.wizardForm[key]), kept[key], key);
});

test('an auto-mapped custom Freshworks status code is kept and offered in its row', () => {
  const { app } = dashboard();
  app.wizardForm = { fieldMappings: [], statusMappings: [], priorityMappings: [] };
  app.freshStatuses = [{ id: 2, name: 'Open' }, { id: 6, name: 'Waiting on Customer' }];
  app.mergeAutoMap({ statusMappings: [{ jiraStatus: 'Waiting on Customer', freshStatus: 6, reason: 'Status name matches' }] });
  const row = app.wizardForm.statusMappings[0];
  assert.equal(row.freshStatus, '6');
  assert.ok(app.getAvailableFreshStatuses(row.freshStatus).some((s: { id: number; name: string }) => s.id === 6 && s.name === 'Waiting on Customer'));
});

test('autoMapWizard names missing prerequisites and does not call the API', async () => {
  const { app, messages } = dashboard();
  app.wizardForm = { jiraConnectionId: '', freshConnectionId: 'f', jiraProjectKey: '', jiraIssueType: 'Task' };
  await app.autoMapWizard();
  assert.equal(messages[0].type, 'error');
  assert.match(messages[0].message, /Jira connection/);
  assert.match(messages[0].message, /Jira project key/);
  assert.equal(app.isAutoMapping, false);
});

test('save strips _auto and reason from the POSTed mappings without mutating the form', async () => {
  const { app, context } = dashboard();
  const bodies: any[] = [];
  context.apiRequest = async (url: string, options: { method?: string; body?: string } = {}) => {
    if (options.method === 'POST') bodies.push({ url, body: JSON.parse(options.body!) });
    return { ok: true, status: 200, json: async () => ({}) };
  };
  app.fetchIntegrations = async () => {};
  app.fetchConnections = async () => {};
  app.fetchStats = async () => {};
  const row = (extra: Record<string, unknown>) => ({ _auto: true, reason: 'name match', ...extra });
  app.wizardForm = {
    name: 'Rule', jiraProjectKey: 'ABC', jiraIssueType: 'Task', enabled: false, jiraConnectionId: '', freshConnectionId: '',
    statusMappings: [row({ jiraStatus: 'Done', freshStatus: 4 })],
    priorityMappings: [row({ jiraPriority: 'High', freshPriority: 3 })],
    fieldMappings: [row({ jiraField: 'summary', freshField: 'subject' })],
    triggerFilters: {}, freshResolveFields: [],
  };
  await app.saveWizardIntegration();
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].url, '/api/integrations');
  assert.deepEqual(bodies[0].body.statusMappings, [{ jiraStatus: 'Done', freshStatus: 4 }]);
  assert.deepEqual(bodies[0].body.priorityMappings, [{ jiraPriority: 'High', freshPriority: 3 }]);
  assert.deepEqual(bodies[0].body.fieldMappings, [{ jiraField: 'summary', freshField: 'subject' }]);
  for (const key of ['statusMappings', 'priorityMappings', 'fieldMappings']) {
    assert.equal(app.wizardForm[key][0]._auto, true, `${key} keeps _auto in the form`);
    assert.equal(app.wizardForm[key][0].reason, 'name match', `${key} keeps reason in the form`);
  }
});

test('the template list offers the templates of the chosen connection platform', () => {
  assert.match(html, /x-show="!wizardForm\.id &amp;&amp; !wizardDuplicate &amp;&amp; wizardRuleTemplates\.length > 0"/);
  assert.match(html, /x-for="t in wizardRuleTemplates"/);
  const { app } = dashboard();
  const all = [{ id: 'sr', platforms: ['freshservice'] }, { id: 'inc' }, { id: 'both', platforms: ['freshservice', 'freshdesk'] }];
  app.ruleTemplates = all;
  app.wizardForm = { freshConnectionId: '' };
  app.connections = [{ id: 'fs', config: { platform: 'freshservice' } }, { id: 'fd', config: { platform: 'freshdesk' } }];
  assert.deepEqual(plain(app.wizardRuleTemplates).map((t: { id: string }) => t.id), ['sr', 'inc', 'both'], 'no connection: all');
  app.wizardForm = { freshConnectionId: 'fs' };
  assert.deepEqual(plain(app.wizardRuleTemplates).map((t: { id: string }) => t.id), ['sr', 'inc', 'both']);
  app.wizardForm = { freshConnectionId: 'fd' };
  assert.deepEqual(plain(app.wizardRuleTemplates).map((t: { id: string }) => t.id), ['inc', 'both']);
});

test('a template ticket type is applied on Freshdesk only when the connection has it, with the catalogue spelling', () => {
  const apply = (platform: string, types: string[]) => {
    const { app } = dashboard();
    app.connections = [{ id: 'c', config: { platform } }];
    app.wizardForm = { freshConnectionId: 'c', freshTicketType: 'Question', direction: 'BIDIRECTIONAL',
      statusMappings: [], priorityMappings: [], fieldMappings: [], triggerFilters: {} };
    app.wizardTemplateSnapshot = app.templateSectionsSnapshot();
    app.freshTicketTypes = types;
    void app.applyRuleTemplate({ id: 'itsm-incident', name: 'IT', freshTicketType: 'Incident', rule: { direction: 'JIRA_TO_FRESH' } });
    return app.wizardForm.freshTicketType;
  };
  assert.equal(apply('freshdesk', ['Question', 'incident']), 'incident');
  assert.equal(apply('freshdesk', ['Question']), 'Question');
  assert.equal(apply('freshdesk', []), 'Question');
  assert.equal(apply('freshservice', []), 'Incident');
  assert.equal(apply('freshservice', ['Question']), 'Incident');
});
