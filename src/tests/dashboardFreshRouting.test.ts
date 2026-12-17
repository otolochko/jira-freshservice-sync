import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { dashboardHtml as html, loadSyncApp } from './helpers/dashboardHarness.js';

function dashboard() {
  const context = vm.createContext({
    sessionStorage: { getItem: () => '' },
    localStorage: { getItem: () => 'connections', setItem: () => {} },
    document: { documentElement: { classList: { contains: () => false } } },
    window: { addEventListener: () => {} },
    console,
    setInterval: () => {},
  });
  const app = loadSyncApp(context);
  const messages: string[] = [];
  app.notify = (message: string) => messages.push(message);
  app.fetchConnections = async () => {};
  return { app, context, messages };
}

const response = (data: unknown, ok = true) => ({ ok, json: async () => data });
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

const emptyLists = { freshTicketTypes: [], freshDepartments: [], freshGroups: [], freshCompanies: [], freshProducts: [] };
const existingLists = {
  freshTicketTypes: ['Incident'],
  freshDepartments: [{ id: 11, name: 'IT' }],
  freshGroups: [{ id: 21, name: 'Support' }],
  freshCompanies: [{ id: 31, name: 'Acme' }],
  freshProducts: [{ id: 41, name: 'Example' }],
};

function routingLists(app: ReturnType<typeof dashboard>['app']) {
  return plain({
    freshTicketTypes: app.freshTicketTypes,
    freshDepartments: app.freshDepartments,
    freshGroups: app.freshGroups,
    freshCompanies: app.freshCompanies,
    freshProducts: app.freshProducts,
  });
}

test('the Freshworks routing metadata lists start empty', () => {
  const { app } = dashboard();
  assert.deepEqual(routingLists(app), emptyLists);
});

test('Freshworks metadata normalizes ticket types, departments and groups for the selected connection', async () => {
  const { app, context } = dashboard();
  app.wizardForm.freshConnectionId = 'fresh-a';
  const urls: string[] = [];
  context.apiRequest = async (url: string) => {
    urls.push(url);
    return response({
      fields: [
        { name: 'other_type', choices: ['Ignored'] },
        {
          name: 'ticket_type',
          choices: [
            '  Question  ',
            { id: 1, value: ' Incident ', label: 'Ignored label', name: 'Ignored name' },
            { id: 2, value: null, label: ' Service Request ', name: 'Ignored name' },
            { id: 3, name: ' Problem ' },
            { id: 4, value: 'Question' },
            'Incident',
            '  ',
            { id: 5, value: '', label: 'Ignored empty value' },
            { id: 6 },
          ],
        },
      ],
      agents: [],
      departments: [
        { id: '11', name: 'IT' },
        { id: '012', name: '' },
        { id: 13, name: 123 },
        { id: 0, name: 'Zero' },
        { id: -1, name: 'Negative' },
        { id: '1.5', name: 'Fractional' },
        { id: 'invalid', name: 'Non-numeric' },
      ],
      groups: [
        { id: '21', name: 'Support' },
        { id: 22 },
        { id: 0 },
        { id: -1 },
        { id: 1.5 },
        { id: 'invalid' },
      ],
      companies: [{ id: '31', name: 'Acme' }, { id: 0, name: 'Zero' }],
      products: [{ id: 41, name: 'Example' }],
    });
  };

  await app.loadSchemaMetadata();

  assert.deepEqual(urls, ['/api/fresh/metadata?connectionId=fresh-a']);
  assert.deepEqual(routingLists(app), {
    freshTicketTypes: ['Question', 'Incident', 'Service Request', 'Problem'],
    freshDepartments: [{ id: 11, name: 'IT' }, { id: 12, name: 'ID 012' }, { id: 13, name: '123' }],
    freshGroups: [{ id: 21, name: 'Support' }, { id: 22, name: 'ID 22' }],
    freshCompanies: [{ id: 31, name: 'Acme' }],
    freshProducts: [{ id: 41, name: 'Example' }],
  });
});

for (const { description, fields } of [
  { description: 'fields are missing', fields: {} },
  { description: 'fields are not an array', fields: { fields: { name: 'ticket_type', choices: ['Ignored'] } } },
  { description: 'no field is named ticket_type', fields: { fields: [{ name: 'type', choices: ['Ignored'] }] } },
]) {
  test(`Freshworks metadata loads departments and groups and clears ticket types when ${description}`, async () => {
    const { app, context } = dashboard();
    app.wizardForm.freshConnectionId = 'fresh-a';
    app.freshTicketTypes = ['Old type'];
    context.apiRequest = async () => response({
      ...fields,
      agents: [],
      departments: [{ id: '11', name: 'IT' }],
      groups: [{ id: '21', name: 'Support' }],
      companies: existingLists.freshCompanies,
      products: existingLists.freshProducts,
    });

    await app.loadSchemaMetadata();

    assert.deepEqual(routingLists(app), { ...existingLists, freshTicketTypes: [] });
  });
}

test('a response from a previous Freshworks connection leaves all routing lists intact', async () => {
  const { app, context } = dashboard();
  app.wizardForm.freshConnectionId = 'old-fresh';
  const urls: string[] = [];
  let releaseOldResponse!: () => void;
  const oldResponsePending = new Promise<void>((resolve) => { releaseOldResponse = resolve; });
  context.apiRequest = async (url: string) => {
    urls.push(url);
    if (url === '/api/fresh/metadata?connectionId=old-fresh') {
      await oldResponsePending;
      return response({
        fields: [{ name: 'ticket_type', choices: ['Old type'] }],
        agents: [],
        departments: [{ id: 12, name: 'Old department' }],
        groups: [{ id: 22, name: 'Old group' }],
      });
    }
    return response({
      fields: [{ name: 'ticket_type', choices: existingLists.freshTicketTypes }],
      agents: [],
      departments: existingLists.freshDepartments,
      groups: existingLists.freshGroups,
      companies: existingLists.freshCompanies,
      products: existingLists.freshProducts,
    });
  };

  const oldLoad = app.loadSchemaMetadata();
  app.wizardForm.freshConnectionId = 'new-fresh';
  await app.loadSchemaMetadata();
  releaseOldResponse();
  await oldLoad;

  assert.deepEqual(urls, ['/api/fresh/metadata?connectionId=old-fresh', '/api/fresh/metadata?connectionId=new-fresh']);
  assert.deepEqual(routingLists(app), existingLists);
});

test('resetWizardMetadata clears all three Freshworks routing lists', () => {
  const { app } = dashboard();
  Object.assign(app, structuredClone(existingLists));

  app.resetWizardMetadata();

  assert.deepEqual(routingLists(app), emptyLists);
});

test('changing the Freshworks connection clears routing lists even if reload fails and preserves saved selections', async () => {
  const { app, context } = dashboard();
  Object.assign(app, structuredClone(existingLists));
  const saved = { freshTicketType: 'Question', freshDepartmentId: 12, freshGroupId: 22 };
  Object.assign(app.wizardForm, saved, { freshConnectionId: 'new-fresh' });
  const urls: string[] = [];
  context.apiRequest = async (url: string) => {
    urls.push(url);
    return response({}, false);
  };

  await app.onWizardFreshConnectionChange();

  assert.deepEqual(urls, ['/api/fresh/metadata?connectionId=new-fresh']);
  assert.deepEqual(routingLists(app), emptyLists);
  const { freshTicketType, freshDepartmentId, freshGroupId } = app.wizardForm;
  assert.deepEqual({ freshTicketType, freshDepartmentId, freshGroupId }, saved);
});

test('ticket type options use the defaults when metadata is empty and compare saved types case-insensitively', () => {
  const { app } = dashboard();
  app.connections = [{ id: 'fresh-b', type: 'fresh', name: 'B', config: { platform: 'freshservice' } }];
  app.wizardForm.freshConnectionId = 'fresh-b';
  for (const saved of ['', '   ', 'incident', ' Incident ']) {
    app.wizardForm.freshTicketType = saved;
    assert.deepEqual(plain(app.wizardFreshTicketTypeOptions), ['Incident', 'Service Request'], JSON.stringify(saved));
  }
  app.wizardForm.freshTicketType = 'Question';
  assert.deepEqual(plain(app.wizardFreshTicketTypeOptions), ['Incident', 'Service Request', 'Question']);
  assert.deepEqual(plain(app.freshTicketTypes), []);
});

test('ticket type options use provider choices and append the saved type as-is without mutating metadata', () => {
  const { app } = dashboard();
  app.freshTicketTypes = ['Question', 'Problem'];

  app.wizardForm.freshTicketType = ' question ';
  assert.deepEqual(plain(app.wizardFreshTicketTypeOptions), ['Question', 'Problem']);

  app.wizardForm.freshTicketType = '  Feature Request  ';
  const options = plain(app.wizardFreshTicketTypeOptions);
  assert.deepEqual(plain(app.freshTicketTypes), ['Question', 'Problem']);
  assert.deepEqual(options, ['Question', 'Problem', '  Feature Request  ']);
});

for (const { label, list, field, getter } of [
  { label: 'department', list: 'freshDepartments', field: 'freshDepartmentId', getter: 'wizardFreshDepartmentOptions' },
  { label: 'group', list: 'freshGroups', field: 'freshGroupId', getter: 'wizardFreshGroupOptions' },
  { label: 'company', list: 'freshCompanies', field: 'freshCompanyId', getter: 'wizardFreshCompanyOptions' },
  { label: 'product', list: 'freshProducts', field: 'freshProductId', getter: 'wizardFreshProductOptions' },
]) {
  test(`${label} options copy the metadata and include a saved ID only when it is missing`, () => {
    const { app } = dashboard();
    app[list] = [{ id: 11, name: 'Operations' }];
    for (const saved of ['', null, undefined, 11, '11']) {
      app.wizardForm[field] = saved;
      const options = app[getter];
      assert.notStrictEqual(options, app[list]);
      assert.deepEqual(plain(options), [{ id: 11, name: 'Operations' }], `saved value ${String(saved)}`);
    }

    app.wizardForm[field] = '012';
    assert.deepEqual(plain(app[getter]), [{ id: 11, name: 'Operations' }, { id: 12, name: 'ID 012 (not found)' }]);
    assert.deepEqual(plain(app[list]), [{ id: 11, name: 'Operations' }]);
  });
}

test('Freshworks ticket type, department, group, company and product are optional selects', () => {
  assert.doesNotMatch(html, /<datalist\b[^>]*\sid\s*=\s*(["'])freshTicketTypeOptions\1/i);
  const selects = [...html.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select\s*>/gi)];
  for (const { attribute, field } of [
    { attribute: 'x-model', field: 'freshTicketType' },
    { attribute: 'x-model\\.number', field: 'freshDepartmentId' },
    { attribute: 'x-model\\.number', field: 'freshGroupId' },
    { attribute: 'x-model\\.number', field: 'freshCompanyId' },
    { attribute: 'x-model\\.number', field: 'freshProductId' },
  ]) {
    const binding = new RegExp(`\\s${attribute}\\s*=\\s*(["'])wizardForm\\.${field}\\1`);
    const select = selects.find(([, attributes]) => binding.test(attributes));
    assert.ok(select, `${field} is bound to a select`);
    assert.match(select[2], /<option\b[^>]*\svalue\s*=\s*(["'])\1/, `${field} offers an empty value`);
  }
});

function withFreshConnection(app: ReturnType<typeof dashboard>['app'], platform?: string) {
  app.connections = [
    { id: 'fresh-a', type: 'fresh', name: 'A', config: { platform: 'freshdesk', domain: 'a.freshdesk.com' } },
    { id: 'fresh-b', type: 'fresh', name: 'B', config: { platform: 'freshservice', domain: 'b.freshservice.com' } },
  ];
  app.wizardForm.freshConnectionId = platform === 'freshdesk' ? 'fresh-a' : platform === 'freshservice' ? 'fresh-b' : '';
}

test('wizardFreshName follows the platform of the selected Freshworks connection', () => {
  const { app } = dashboard();
  withFreshConnection(app, 'freshdesk');
  assert.equal(app.wizardFreshName, 'Freshdesk');
  withFreshConnection(app, 'freshservice');
  assert.equal(app.wizardFreshName, 'Freshservice');
  withFreshConnection(app);
  assert.equal(app.wizardFreshName, 'Freshworks');
});

test('ticket type options use the Freshservice fallback only for Freshservice connections', () => {
  const { app } = dashboard();
  withFreshConnection(app, 'freshdesk');
  assert.deepEqual(plain(app.wizardFreshTicketTypeOptions), []);
  withFreshConnection(app);
  assert.deepEqual(plain(app.wizardFreshTicketTypeOptions), []);
  withFreshConnection(app, 'freshservice');
  assert.deepEqual(plain(app.wizardFreshTicketTypeOptions), ['Incident', 'Service Request']);
});

test('Freshdesk loads Incident and Service Request from its type field', async () => {
  const { app, context } = dashboard();
  withFreshConnection(app, 'freshdesk');
  context.apiRequest = async () => response({ fields: [{ name: 'type', choices: ['Incident', 'Service Request', 'Custom request'] }] });

  await app.loadSchemaMetadata();

  assert.deepEqual(plain(app.wizardFreshTicketTypeOptions), ['Incident', 'Service Request', 'Custom request']);
});

test('a saved ticket type missing from the loaded Freshdesk types is kept but flagged unavailable', () => {
  const { app } = dashboard();
  withFreshConnection(app, 'freshdesk');
  app.freshTicketTypes = ['Question', 'Incident', 'Problem'];
  app.wizardForm.freshTicketType = 'Service Request';
  assert.deepEqual(plain(app.wizardFreshTicketTypeOptions), ['Question', 'Incident', 'Problem', 'Service Request']);
  assert.equal(app.wizardFreshTicketTypeUnavailable, true);
  app.wizardForm.freshTicketType = ' incident ';
  assert.equal(app.wizardFreshTicketTypeUnavailable, false);
  app.wizardForm.freshTicketType = '';
  assert.equal(app.wizardFreshTicketTypeUnavailable, false);
  app.freshTicketTypes = [];
  app.wizardForm.freshTicketType = 'Service Request';
  assert.equal(app.wizardFreshTicketTypeUnavailable, false);
});

test('switching the Freshworks connection clears type, department, group, company and product; a first assignment keeps them', () => {
  const { app } = dashboard();
  app.loadSchemaMetadata = async () => {};
  withFreshConnection(app, 'freshdesk');
  app.wizardLoadedFreshConnectionId = 'fresh-a';
  Object.assign(app.wizardForm, { freshTicketType: 'Incident', freshDepartmentId: 11, freshGroupId: 21, freshCompanyId: 31, freshProductId: 41 });
  app.wizardForm.freshConnectionId = 'fresh-b';
  app.onWizardFreshConnectionChange();
  assert.equal(app.wizardForm.freshTicketType, '');
  assert.equal(app.wizardForm.freshDepartmentId, '');
  assert.equal(app.wizardForm.freshGroupId, '');
  assert.equal(app.wizardForm.freshCompanyId, '');
  assert.equal(app.wizardForm.freshProductId, '');
  assert.equal(app.wizardLoadedFreshConnectionId, 'fresh-b');

  app.wizardLoadedFreshConnectionId = '';
  Object.assign(app.wizardForm, { freshTicketType: 'Incident', freshDepartmentId: 11, freshGroupId: 21, freshCompanyId: 31, freshProductId: 41 });
  app.wizardForm.freshConnectionId = 'fresh-a';
  app.onWizardFreshConnectionChange();
  assert.equal(app.wizardForm.freshTicketType, 'Incident');
  assert.equal(app.wizardForm.freshDepartmentId, 11);
  assert.equal(app.wizardForm.freshGroupId, 21);
  assert.equal(app.wizardForm.freshCompanyId, 31);
  assert.equal(app.wizardForm.freshProductId, 41);
});

test('Freshworks statuses load from the metadata of the selected connection; a stale response, a reset or a connection change leaves none (JFSHD-107)', async () => {
  const { app, context } = dashboard();
  app.wizardForm.freshConnectionId = 'old-fresh';
  let releaseOld!: () => void;
  const oldPending = new Promise<void>((resolve) => { releaseOld = resolve; });
  context.apiRequest = async (url: string) => {
    if (url === '/api/fresh/metadata?connectionId=old-fresh') {
      await oldPending;
      return response({ fields: [], statuses: [{ id: 7, name: 'Old custom' }] });
    }
    return response({
      fields: [],
      statuses: [{ id: 2, name: 'Open' }, { id: '6', name: 'Waiting on Customer' }, { id: 9000, name: '' }, { id: 0, name: 'Zero' }, { id: 'x', name: 'Bad' }, null],
    });
  };
  const oldLoad = app.loadSchemaMetadata();
  app.wizardForm.freshConnectionId = 'new-fresh';
  await app.loadSchemaMetadata();
  releaseOld();
  await oldLoad;
  assert.deepEqual(plain(app.freshStatuses), [{ id: 2, name: 'Open' }, { id: 6, name: 'Waiting on Customer' }, { id: 9000, name: 'Status 9000' }]);

  context.apiRequest = async () => response({ fields: [] });
  await app.loadSchemaMetadata();
  assert.deepEqual(plain(app.freshStatuses), [], 'a response without statuses: the defaults apply');

  app.freshStatuses = [{ id: 6, name: 'Waiting on Customer' }];
  app.resetWizardMetadata();
  assert.deepEqual(plain(app.freshStatuses), []);

  app.freshStatuses = [{ id: 6, name: 'Waiting on Customer' }];
  context.apiRequest = async () => response({}, false);
  await app.onWizardFreshConnectionChange();
  assert.deepEqual(plain(app.freshStatuses), []);
});

test('the rule editor keeps the truncated catalogues of the connection it loaded and drops them on a reset', async () => {
  const { app, context } = dashboard();
  app.wizardForm.freshConnectionId = 'fresh-a';
  app.wizardForm.jiraConnectionId = 'jira-a';
  context.apiRequest = async (url: string) => url.startsWith('/api/jira/projects')
    ? response({ projects: [{ id: '1', key: 'P', name: 'Project' }], truncated: true })
    : url.startsWith('/api/fresh/metadata')
      ? response({ fields: [], departments: [], groups: [{ id: 21, name: 'Support' }], truncated: ['groups', 7] })
      : response({}, false);

  await app.fetchJiraProjects();
  await app.loadSchemaMetadata();
  assert.equal(app.jiraProjectsTruncated, true);
  assert.deepEqual(plain(app.freshListsTruncated), ['groups']);
  assert.match(html, /x-show="jiraProjectsTruncated"/);
  assert.match(html, /x-show="freshListsTruncated\.includes\('groups'\)"/);
  assert.match(html, /x-show="freshListsTruncated\.includes\('departments'\)"/);
  assert.match(html, /x-show="freshListsTruncated\.includes\('companies'\)"/);

  app.resetWizardMetadata();
  assert.equal(app.jiraProjectsTruncated, false);
  assert.deepEqual(plain(app.freshListsTruncated), []);
});

const SUBTASK_SYNC = { enabled: true, jiraSubtaskTypeName: 'Sub-task', direction: 'BIDIRECTIONAL' };

test('on a Freshdesk connection the payload sends sub-task sync off and no department, and leaves the form alone', () => {
  const { app } = dashboard();
  withFreshConnection(app, 'freshdesk');
  app.wizardForm.subtaskSync = { ...SUBTASK_SYNC };
  app.wizardForm.freshDepartmentId = 11;
  const payload = plain(app.wizardPayload());
  assert.deepEqual(payload.subtaskSync, { ...SUBTASK_SYNC, enabled: false });
  assert.equal(payload.freshDepartmentId, '');
  assert.deepEqual(plain(app.wizardForm.subtaskSync), SUBTASK_SYNC);
  assert.equal(app.wizardForm.freshDepartmentId, 11);
});

test('on a Freshservice connection, or with none chosen, the payload keeps sub-task sync and the department', () => {
  const { app } = dashboard();
  for (const platform of ['freshservice', undefined]) {
    withFreshConnection(app, platform);
    app.wizardForm.subtaskSync = { ...SUBTASK_SYNC };
    app.wizardForm.freshDepartmentId = 11;
    const payload = plain(app.wizardPayload());
    assert.deepEqual(payload.subtaskSync, SUBTASK_SYNC);
    assert.equal(payload.freshDepartmentId, 11);
  }
});

test('a Freshservice connection sends no company or product and leaves the form alone; Freshdesk, or none chosen, sends both', () => {
  const { app } = dashboard();
  for (const [platform, sent] of [['freshservice', ['', '']], ['freshdesk', [31, 41]], [undefined, [31, 41]]] as const) {
    withFreshConnection(app, platform);
    Object.assign(app.wizardForm, { freshCompanyId: 31, freshProductId: 41 });
    const payload = plain(app.wizardPayload());
    assert.deepEqual([payload.freshCompanyId, payload.freshProductId], sent, String(platform));
    assert.deepEqual([app.wizardForm.freshCompanyId, app.wizardForm.freshProductId], [31, 41]);
  }
});

test('the company picker is shown only on Freshdesk, the product picker only when the account lists one or the rule stores one', () => {
  const shown = (field: string) => new RegExp(`<div x-show="([^"]*)">\\s*<label[^>]*>(?:(?!</label>)[\\s\\S])*</label>\\s*<select[^>]*x-model\\.number="wizardForm\\.${field}"`).exec(html)?.[1].replaceAll('&amp;', '&');
  const visible = (field: string, app: ReturnType<typeof dashboard>['app']) =>
    Boolean(vm.runInNewContext(shown(field)!, { wizardFreshPlatform: app.wizardFreshPlatform, wizardFreshProductOptions: app.wizardFreshProductOptions }));
  const { app } = dashboard();
  for (const [platform, company, product] of [['freshdesk', true, true], ['freshservice', false, false], [undefined, false, false]] as const) {
    withFreshConnection(app, platform);
    app.freshProducts = [{ id: 41, name: 'Example' }];
    assert.deepEqual([visible('freshCompanyId', app), visible('freshProductId', app)], [company, product], String(platform));
  }
  withFreshConnection(app, 'freshdesk');
  app.freshProducts = [];
  app.wizardForm.freshProductId = '';
  assert.equal(visible('freshProductId', app), false);
  app.wizardForm.freshProductId = 41;
  assert.equal(visible('freshProductId', app), true, 'a stored product can be cleared');
});

test('the sub-task card and its details are shown only off Freshdesk', () => {
  const card = html.match(/<label\b[^>]*>\s*<input type="checkbox" x-model="wizardForm\.subtaskSync\.enabled"/);
  assert.ok(card, 'sub-task card found');
  assert.match(card[0], /x-show="wizardFreshPlatform !== 'freshdesk'"/);
  assert.match(html, /<div x-show="wizardForm\.subtaskSync\.enabled &amp;&amp; wizardFreshPlatform !== 'freshdesk'"/);
});
