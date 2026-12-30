import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Locator, Route } from 'playwright-core';
import { seedSmokeDatabase, stubProviderMetadata } from './smokeFixtures.js';
import { exactName, expectClosed, expectOpen, ServerProcess, SmokePage } from './smokeHarness.js';

/**
 * Dashboard smoke suite in a real Chrome (`npm run test:browser`; the CI job `browser`). It covers the parts of the
 * manual dashboard browser check in docs/testing-playbook.md that need no real Jira or Freshworks: the server runs over
 * a seeded temporary database with sync paused for maintenance, and the rule editor's provider metadata is answered
 * in the browser. Every step fails on a console error or warning, an uncaught error, a CSP violation, an unexpected
 * HTTP error, a native dialog or a non-GET request no user action sent.
 */

const ENCRYPTION_KEY = 'smoke-suite-encryption-key-0123456789';
const TOKEN = 'smoke-suite-management-token-0123456789abcdef';
const RUN_TIMEOUT = { timeout: 300_000 };

/** The tabs in sidebar order, with a text each shows from the seeded database. */
const TABS: Array<[title: string, seeded: string]> = [
  ['Overview', 'Needs attention'],
  ['Inbox', 'SD-2 / #102'],
  ['Sync rules', 'Hardware requests'],
  ['Synced issues', 'SD-3'],
  ['Queue', 'SD-5'],
  ['Bulk migration', 'project = SD'],
  ['Activity logs', 'Smoke log entry 4'],
  ['Notifications', 'Smoke webhook'],
  ['Connections', 'Smoke Freshservice'],
  ['Settings', 'Paused since'],
];

const seedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-smoke-seed-'));
const seedFile = path.join(seedDir, 'sync.db');
seedSmokeDatabase(seedFile, ENCRYPTION_KEY);
test.after(() => fs.rmSync(seedDir, { recursive: true, force: true }));

/** Starts a server and a page on it; both are closed after the test. */
async function open(t: TestContext, env: Record<string, string>, colorScheme: 'light' | 'dark') {
  const server = await ServerProcess.start(seedFile, env);
  t.after(() => server.dispose());
  const smoke = await SmokePage.open(server.base, { colorScheme });
  t.after(() => smoke.close());
  await stubProviderMetadata(smoke.context);
  return smoke;
}

/** Polls `condition` until it holds; fails with `what` after `timeoutMs`. */
async function until(condition: () => boolean | Promise<boolean>, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

function dashboard(smoke: SmokePage) {
  const { page } = smoke;
  const main = page.locator('main');
  const sidebar = page.locator('#app-sidebar');
  const nav = page.locator('nav[aria-label="Main navigation"]');
  const dialog = (id: string) => page.locator(`dialog#${id}`);
  const confirm = dialog('confirm-dialog');

  async function gotoTab(title: string, seeded?: string): Promise<void> {
    await nav.getByRole('button', { name: new RegExp(`^${title}(,|$)`) }).click();
    await main.locator('h1').filter({ hasText: exactName(title) }).waitFor();
    if (seeded) await main.getByText(seeded).filter({ visible: true }).first().waitFor();
  }

  /** The theme class of <html>: 'light', 'dark', or both or neither when broken. */
  async function theme(): Promise<string> {
    return page.locator('html').evaluate(html => ['light', 'dark'].filter(name => html.classList.contains(name)).join(' '));
  }

  async function switchTheme(to: 'light' | 'dark'): Promise<void> {
    await sidebar.getByRole('button', { name: `Switch to ${to} theme` }).click();
    await until(async () => (await theme()) === to, `the ${to} theme`);
  }

  /** The visible buttons of the page shown with this accessible name (icon glyphs ignored for a string). */
  function button(name: string | RegExp): Locator {
    return main.getByRole('button', { name: typeof name === 'string' ? exactName(name) : name }).filter({ visible: true });
  }

  /** Answers the open confirmation with `how` and checks that it closed. */
  async function decline(how: 'Escape' | 'backdrop' | 'Cancel', cancelLabel = 'Cancel'): Promise<void> {
    await expectOpen(confirm, 'confirmation');
    if (how === 'Escape') await page.keyboard.press('Escape');
    else if (how === 'backdrop') await page.mouse.click(4, 4);
    else await confirm.getByRole('button', { name: exactName(cancelLabel) }).click();
    await expectClosed(confirm, `confirmation (${how})`);
  }

  /** Whether `locator` is the element at its own centre, i.e. not covered by another layer. */
  async function onTop(locator: Locator): Promise<boolean> {
    return locator.evaluate(el => {
      const box = el.getBoundingClientRect();
      const hit = el.ownerDocument.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return !!hit && (hit === el || el.contains(hit));
    });
  }

  return { page, main, sidebar, nav, dialog, confirm, gotoTab, theme, switchTheme, button, decline, onTop };
}

test('dashboard smoke without a token (ALLOW_INSECURE_LOCAL) over the seeded database', RUN_TIMEOUT, async t => {
  const smoke = await open(t, { ALLOW_INSECURE_LOCAL: 'true', SETTINGS_ENCRYPTION_KEY: ENCRYPTION_KEY }, 'dark');
  const d = dashboard(smoke);
  const { page, main } = d;

  await smoke.step(t, 'the first load sends one session request and each initial request once, then polls stats every 4 s', async () => {
    await page.goto(smoke.base + '/');
    const load = smoke.loads;
    const stats = () => smoke.requestsOfLoad(load).filter(r => r.path === '/api/stats');
    await until(() => stats().length >= 2, 'the second /api/stats request');
    const [first, second] = stats();
    const initial = smoke.requestsOfLoad(load).filter(r => r.at < first.at + 2_000).map(r => `${r.method} ${r.path}`);
    assert.deepEqual(initial.filter((r, i) => initial.indexOf(r) !== i), [], 'no initial request is sent twice');
    assert.equal(smoke.requestsOfLoad(load).filter(r => r.path === '/api/session').length, 1);
    assert.ok(initial.includes('GET /api/integrations') && initial.includes('GET /api/health/details'), initial.join(', '));
    const gap = second.at - first.at;
    assert.ok(gap >= 3_900 && gap < 8_000, `second stats request after ${gap} ms`);
    assert.equal(await d.theme(), 'dark');
  });

  await smoke.step(t, 'every tab renders its seeded data in the dark and the light theme', async () => {
    for (const theme of ['dark', 'light'] as const) {
      if ((await d.theme()) !== theme) await d.switchTheme(theme);
      for (const [title, seeded] of TABS) await d.gotoTab(title, seeded);
    }
  });

  await smoke.step(t, 'the Queue row of the waiting job says that the maintenance pause holds it', async () => {
    await d.gotoTab('Queue', 'SD-5');
    const row = main.locator('#queue-page tbody tr').filter({ hasText: 'SD-5' });
    await row.getByText('Maintenance', { exact: true }).filter({ visible: true }).first().waitFor();
    await row.getByText('Waits until sync is resumed in Settings').waitFor();
    await row.getByText('Not known').waitFor();
  });

  await smoke.step(t, 'the failed jobs of the Queue scroll inside their table, not the page, and show the attempt limit used', async () => {
    const statuses = main.getByRole('group', { name: 'Job status' });
    try {
      for (const width of [1280, 768, 390]) {
        await page.setViewportSize({ width, height: 900 });
        if (width === 1280) await statuses.getByRole('button', { name: /^Failed/ }).click();
        const row = main.locator('#queue-page tbody tr').filter({ hasText: 'SD-4' });
        await row.getByText('12/12', { exact: true }).waitFor();
        const overflow = await page.locator('html').evaluate(html => html.scrollWidth - html.clientWidth);
        assert.equal(overflow, 0, `the page does not scroll sideways at ${width} px`);
      }
    } finally {
      await page.setViewportSize({ width: 1280, height: 900 });
      await statuses.getByRole('button', { name: /^Pending/ }).click();
    }
  });

  await smoke.step(t, 'every tab opens from the collapsed rail', async () => {
    await d.sidebar.getByRole('button', { name: 'Collapse sidebar' }).click();
    await d.sidebar.getByRole('button', { name: 'Expand sidebar' }).waitFor();
    for (const [title, seeded] of TABS) await d.gotoTab(title, seeded);
  });

  await smoke.step(t, 'at 390 px the bottom bar and More reach every page', async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    try {
      const bar = page.locator('nav[aria-label="Mobile navigation"]');
      const buttons = bar.locator(':scope > button');
      await bar.waitFor();
      assert.equal(await buttons.count(), 5, 'five bottom buttons');
      for (const [title, seeded] of TABS.slice(0, 4)) {
        await buttons.and(page.getByRole('button', { name: new RegExp(`^${title}(,|$)`) })).click();
        await main.locator('h1').filter({ hasText: exactName(title) }).waitFor();
        await main.getByText(seeded).filter({ visible: true }).first().waitFor();
      }
      const more = page.locator('#mobile-more');
      for (const [title, seeded] of TABS.slice(4)) {
        await bar.getByRole('button', { name: exactName('More') }).click();
        await more.waitFor();
        await more.getByRole('button', { name: exactName(title) }).click();
        await more.waitFor({ state: 'hidden' });
        await main.locator('h1').filter({ hasText: exactName(title) }).waitFor();
        await main.getByText(seeded).filter({ visible: true }).first().waitFor();
      }
    } finally {
      await page.setViewportSize({ width: 1280, height: 900 });
    }
  });

  await smoke.step(t, 'Manual sync opened from the header and from a key in the palette sends nothing when cancelled', async () => {
    await d.gotoTab('Overview');
    const manual = page.locator('dialog[aria-labelledby="manual-sync-title"]');
    await main.locator('header').getByRole('button', { name: 'Manual sync' }).click();
    await expectOpen(manual, 'Manual sync');
    await manual.getByRole('button', { name: exactName('Cancel') }).click();
    await expectClosed(manual, 'Manual sync');

    await main.locator('h1').click();
    await page.keyboard.press('Control+K');
    const palette = d.dialog('palette-dialog');
    await expectOpen(palette, 'command palette');
    await palette.getByRole('combobox').pressSequentially('SD-1', { delay: 20 });
    await palette.getByRole('option', { name: /Manual sync SD-1/ }).click();
    await expectClosed(palette, 'command palette');
    await expectOpen(manual, 'Manual sync from the palette');
    assert.equal(await manual.locator('input[type="text"]').first().inputValue(), 'SD-1');
    await manual.getByRole('button', { name: exactName('Cancel') }).click();
    await expectClosed(manual, 'Manual sync');
  });

  await smoke.step(t, 'the rule, connection, import, history, preview, settings check, CSV linking and migration dialogs open and close', async () => {
    const rules = () => main.locator('ul[aria-label="Integration rules"] > li');
    const cases: Array<[tab: string, opener: () => Locator, id: string, close: string]> = [
      ['Sync rules', () => main.getByRole('button', { name: 'Import configuration' }), 'import-dialog', 'Close dialog'],
      ['Sync rules', () => rules().first().getByRole('button', { name: /^History of / }), 'rule-history-dialog', 'Close history'],
      ['Sync rules', () => rules().first().getByRole('button', { name: /^Preview / }), 'preview-dialog', 'Close preview'],
      ['Sync rules', () => rules().first().getByRole('button', { name: /^Check settings of / }), 'metadata-check-dialog', 'Close settings check'],
      ['Connections', () => main.getByRole('button', { name: /^Edit connection / }).first(), 'connection-dialog', 'Close dialog'],
      ['Connections', () => main.getByRole('button', { name: 'Add Jira connection' }), 'connection-dialog', 'Close dialog'],
      ['Bulk migration', () => main.getByRole('button', { name: exactName('Details') }).first(), 'migration-details-dialog', 'Close dialog'],
      ['Synced issues', () => main.getByRole('button', { name: /Link pairs from CSV/ }), 'csv-link-dialog', 'Close CSV linking'],
    ];
    for (const [tab, opener, id, close] of cases) {
      await d.gotoTab(tab);
      await opener().click();
      await expectOpen(d.dialog(id), id);
      await smoke.settle();
      await d.dialog(id).getByRole('button', { name: close }).first().click();
      await expectClosed(d.dialog(id), id);
    }
    // A click on the backdrop closes a dialog too.
    await d.gotoTab('Sync rules');
    await main.getByRole('button', { name: 'Import configuration' }).click();
    await expectOpen(d.dialog('import-dialog'), 'import dialog');
    await page.mouse.click(4, 4);
    await expectClosed(d.dialog('import-dialog'), 'import dialog (backdrop)');
    // The health popover
    await d.sidebar.locator('button[popovertarget="health-popover"]').click();
    await page.locator('#health-popover').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('#health-popover').waitFor({ state: 'hidden' });
  });

  await smoke.step(t, 'Many records of the rule preview: a stubbed run shows its rows, also at 390 px', async () => {
    const answer = (url: URL) => url.pathname.startsWith('/api/integrations/preview-bulk');
    const long = 'a-very-long-value-without-any-space-that-must-wrap-inside-the-table-cell-of-the-preview';
    const override = async (route: Route) => {
      const body = route.request().url().endsWith('/records')
        ? { records: Array.from({ length: 25 }, (_, i) => ({ id: 'SD-' + (i + 1) })), total: 1240, complete: false }
        : { stopped: null, rows: (route.request().postDataJSON().records as string[]).map(id => ({ id, title: 'Printer on the third floor ' + long, action: 'UPDATE', target: '101',
          changes: [{ field: 'subject', current: long, proposed: long }], valuesShortened: false,
          conflict: { field: 'subject', policy: 'LAST_WINS', keeps: 'TARGET' },
          missingMappings: [{ field: 'status', value: long, effect: 'left unchanged' }], reasons: [], errors: [], requests: { jira: 2, fresh: 3 } })) };
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    };
    const dialog = d.dialog('preview-dialog');
    await smoke.context.route(answer, override);
    try {
      await d.gotoTab('Sync rules', 'Hardware requests');
      await main.locator('ul[aria-label="Integration rules"] > li').first().getByRole('button', { name: /^Preview / }).click();
      await expectOpen(dialog, 'preview');
      await dialog.getByRole('radio', { name: 'Many records' }).click();
      assert.equal(await dialog.getByLabel('Records', { exact: true }).inputValue(), 'LINKED');
      assert.equal(await dialog.getByLabel('At most').inputValue(), '50');
      await dialog.getByLabel('Records', { exact: true }).selectOption('QUERY');
      await dialog.getByLabel('JQL query').waitFor();
      await dialog.getByLabel('Records', { exact: true }).selectOption('LINKED');
      await dialog.getByLabel('JQL query').waitFor({ state: 'hidden' });
      await dialog.getByLabel('At most').selectOption('25');
      await smoke.userAction([], async () => {
        await dialog.getByRole('button', { name: exactName('Run') }).click();
        await dialog.getByText('Previewed 25 of 1,240 records: the most recently synced pairs.').waitFor();
      });
      await dialog.getByText('About 2,480 Jira and 3,720 Freshworks for all 1,240 at the same rate.').waitFor();
      const row = dialog.getByRole('button', { name: /SD-1 / });
      assert.equal(await row.getAttribute('aria-expanded'), 'false');
      await row.click();
      assert.equal(await row.getAttribute('aria-expanded'), 'true');
      await dialog.getByRole('region', { name: 'Field changes of SD-1' }).waitFor();
      const tile = dialog.getByRole('button', { name: /Conflicts/ });
      await tile.click();
      assert.equal(await tile.getAttribute('aria-pressed'), 'true');

      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 844 });
        // Wide tables scroll in their own region; nothing else scrolls sideways.
        const overflow = await dialog.evaluate(el => Math.max(el.scrollWidth - el.clientWidth,
          ...Array.from(el.querySelectorAll('div:not([role="region"]), ul, li, form')).map((node: any) => node.clientWidth ? node.scrollWidth - node.clientWidth : 0)));
        assert.ok(overflow <= 1, `the preview scrolls sideways by ${overflow}px at ${width} px`);
      }
      await page.setViewportSize({ width: 1280, height: 900 });
      await dialog.getByRole('button', { name: 'Close preview' }).click();
      await expectClosed(dialog, 'preview');

    } finally {
      await page.setViewportSize({ width: 1280, height: 900 });
      await smoke.context.unroute(answer, override);
    }
  });

  await smoke.step(t, 'Link pairs from CSV: a stubbed check and link of a chosen file, also at 390 px, and Esc with results asks', async () => {
    const answer = (url: URL) => url.pathname.startsWith('/api/integrations/rule-1/links/bulk');
    const long = 'a-very-long-value-without-any-space-that-must-wrap-inside-the-table-cell-of-the-file';
    const override = async (route: Route) => {
      const check = route.request().url().endsWith('/check');
      const pairs = route.request().postDataJSON().pairs as Array<{ jiraKey: string; freshTicketId: number }>;
      const rows = pairs.map(pair => ({ ...pair, status: !check ? 'LINKED' : pair.jiraKey === 'SD-33' ? 'CONFLICT' : 'READY',
        reason: pair.jiraKey === 'SD-33' ? `Freshworks ticket #133 is already linked by the rule "${long}"` : '',
        jiraUrl: 'https://smoke-jira.invalid/browse/' + pair.jiraKey, freshUrl: 'https://smoke-fresh.invalid/a/tickets/' + pair.freshTicketId }));
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ basis: 'smoke', rows, stopped: null }) });
    };
    const file = ['jira_key,fresh_ticket_id', 'SD-31,131', 'SD-32,132', 'SD-33,133', `${long},${long}`].join('\r\n');
    const dialog = d.dialog('csv-link-dialog');
    const rows = dialog.getByRole('region', { name: 'Rows of the file' }).locator('tbody tr');
    const writes = [/^POST \/api\/integrations\/rule-1\/links\/bulk(\/check)?$/];
    await smoke.context.route(answer, override);
    try {
      await d.gotoTab('Synced issues', 'SD-1');
      await main.getByRole('button', { name: /Link pairs from CSV/ }).click();
      await expectOpen(dialog, 'CSV linking');
      await dialog.getByLabel('Integration rule').selectOption({ label: 'Service desk incidents (SD)' });
      await dialog.getByText('This rule is on.').waitFor();
      await dialog.getByLabel('CSV file').focus();
      assert.equal(await dialog.getByLabel('CSV file').evaluate(el => el === el.ownerDocument.activeElement), true, 'the file input takes the focus');
      await dialog.getByLabel('CSV file').setInputFiles({ name: 'pairs.csv', mimeType: 'text/csv', buffer: Buffer.from(file) });
      await dialog.getByText('File: pairs.csv').waitFor();
      await dialog.getByText('3 rows are not checked yet').waitFor();
      await smoke.userAction(writes, async () => {
        await dialog.getByRole('button', { name: exactName('Check 3 rows') }).click();
        await dialog.getByText('2 pairs are ready to link').waitFor();
      });
      assert.equal(await rows.count(), 4);
      assert.equal(await rows.first().getByRole('link', { name: 'SD-31' }).getAttribute('href'), 'https://smoke-jira.invalid/browse/SD-31');
      const tile = dialog.getByRole('button', { name: /Invalid row/ });
      await tile.click();
      assert.equal(await tile.getAttribute('aria-pressed'), 'true');
      await until(async () => (await rows.count()) === 1, 'only the invalid row');
      await tile.click();
      await until(async () => (await rows.count()) === 4, 'every row again');

      await smoke.userAction(writes, async () => {
        await dialog.getByRole('button', { name: exactName('Link 2 pairs') }).click();
        await expectOpen(d.confirm, 'the link question');
        await d.confirm.getByRole('button', { name: exactName('Link 2 pairs') }).click();
        await dialog.getByText('2 pairs linked').waitFor();
      });

      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 844 });
        // The table scrolls in its own region; nothing else scrolls sideways.
        const overflow = await dialog.evaluate(el => Math.max(el.scrollWidth - el.clientWidth,
          ...Array.from(el.querySelectorAll('div:not([role="region"]), p, form')).map((node: any) => node.clientWidth ? node.scrollWidth - node.clientWidth : 0)));
        assert.ok(overflow <= 1, `the CSV dialog scrolls sideways by ${overflow}px at ${width} px`);
        assert.equal(await page.locator('html').evaluate(html => html.scrollWidth - html.clientWidth), 0, `the page does not scroll sideways at ${width} px`);
      }
      await page.setViewportSize({ width: 1280, height: 900 });

      await page.keyboard.press('Escape');
      await d.decline('Cancel', 'Keep open');
      await expectOpen(dialog, 'CSV linking after Keep open');
      await dialog.getByText('2 pairs linked').waitFor();
      await dialog.getByRole('button', { name: 'Close CSV linking' }).click();
      await expectOpen(d.confirm, 'the discard question');
      await d.confirm.getByRole('button', { name: exactName('Discard and close') }).click();
      await expectClosed(dialog, 'CSV linking');
    } finally {
      await page.setViewportSize({ width: 1280, height: 900 });
      await smoke.context.unroute(answer, override);
    }
  });

  await smoke.step(t, 'Synced issues: search, the link form, and unlink, resync and push questions answered no send nothing', async () => {
    await d.gotoTab('Synced issues', 'SD-1');
    const rows = (key: string) => main.locator('tr').filter({ hasText: key }).filter({ visible: true });
    await main.locator('#links-search').fill('SD-3');
    await until(async () => (await rows('SD-1').count()) === 0 && (await rows('SD-3').count()) === 1, 'the search result');
    await main.locator('#links-search').fill('');
    await rows('SD-1').first().waitFor();

    await main.getByRole('button', { name: /Link existing pair/ }).click();
    await main.locator('#link-form').waitFor();
    assert.equal(await main.locator('#link-form-jira').isEnabled(), true, 'the link form is enabled before its first use');
    await main.locator('#link-form').getByRole('button', { name: exactName('Cancel') }).click();
    await main.locator('#link-form').waitFor({ state: 'hidden' });

    /** Expands the pair (one at a time) and waits for its actions. */
    const expand = async (key: string) => {
      await rows(key).first().getByRole('button', { name: 'Show sync status of this pair' }).click();
      await rows(key).first().getByRole('button', { name: 'Hide sync status of this pair' }).waitFor();
      await d.button('Unlink').first().waitFor();
      await smoke.settle();
    };
    // Resync this pair is not offered for a pair in review or with a missing record.
    for (const key of ['SD-2', 'SD-3']) {
      await expand(key);
      assert.equal(await d.button('Resync this pair').count(), 0, `no Resync this pair for ${key}`);
    }
    await expand('SD-1');
    await d.button('Resync this pair').click();
    await d.decline('Cancel');
    await d.button('Unlink').click();
    await d.decline('Escape');
    await d.button('Push Jira to Freshworks').click();
    await d.decline('backdrop');
    await d.button('Push Freshworks to Jira').click();
    await d.decline('Cancel');
  });

  await smoke.step(t, 'Synced issues: the Ignored records view lists both sides, filters, and a cancelled Allow re-creation sends nothing', async () => {
    await d.gotoTab('Synced issues', 'SD-1');
    const view = (name: string) => main.getByRole('radiogroup', { name: 'Synced issues view' }).getByRole('radio', { name });
    // A row is named by its own record: the Allow re-creation button carries it in its label.
    const region = main.getByRole('region', { name: 'Ignored records' });
    const rows = (record: string) => region.locator('tr').filter({ has: page.getByRole('button', { name: 'Allow re-creation of ' + record }) }).filter({ visible: true });
    await view('Ignored records').click();
    await main.locator('#ignored-rule').selectOption({ label: 'Service desk incidents (SD)' });
    await rows('SD-7').first().waitFor();
    await rows('#107').first().waitFor();
    await main.getByText('2 ignored records').filter({ visible: true }).first().waitFor();

    // The Jira row's former pair is #107, so the search keeps both rows; the Freshworks side keeps one.
    await main.locator('#ignored-search').fill('SD-9');
    await until(async () => (await rows('SD-7').count()) === 0 && (await rows('#107').count()) === 0, 'no row for another key');
    await region.getByText('No ignored record matches “SD-9”').filter({ visible: true }).first().waitFor();
    await main.locator('#ignored-search').fill('107');
    await until(async () => (await rows('SD-7').count()) === 1 && (await rows('#107').count()) === 1, 'both rows after the search');
    const side = main.getByRole('radiogroup', { name: 'Ignored records side' });
    await side.getByRole('radio', { name: 'Freshworks' }).click();
    await until(async () => (await rows('SD-7').count()) === 0 && (await rows('#107').count()) === 1, 'only the Freshworks row');
    await side.getByRole('radio', { name: 'All' }).click();
    await main.locator('#ignored-search').fill('');
    await until(async () => (await rows('SD-7').count()) === 1 && (await rows('#107').count()) === 1, 'both rows again');

    await d.button('Allow re-creation of #107').click();
    await d.decline('Cancel');
    await until(async () => (await rows('SD-7').count()) === 1 && (await rows('#107').count()) === 1, 'both rows after the cancel');

    await d.button('Link existing pair SD-7 and #107').click();
    await main.locator('#link-form').waitFor();
    assert.equal(await main.locator('#link-form-jira').inputValue(), 'SD-7');
    assert.equal(await main.locator('#link-form-fresh').inputValue(), '107');
    await main.locator('#link-form').getByRole('button', { name: exactName('Cancel') }).click();
    await main.locator('#link-form').waitFor({ state: 'hidden' });

    await main.locator('#ignored-rule').selectOption({ label: 'Platform operations (OPS)' });
    await rows('#107').first().waitFor();
    assert.equal(await rows('SD-7').count(), 0, 'the rule-1 rows are not listed under rule-3');
    await region.getByText('OPS-7').filter({ visible: true }).first().waitFor();
    await view('Pairs').click();
    await main.locator('tr').filter({ hasText: 'SD-1' }).filter({ visible: true }).first().waitFor();
  });

  await smoke.step(t, 'Inbox: Needs attention leads there, and a cancelled Unlink or Retire pair sends nothing', async () => {
    await d.gotoTab('Overview');
    await d.button(/^Open inbox/).click();
    await main.locator('h1').filter({ hasText: exactName('Inbox') }).waitFor();
    await main.getByText('SD-3 / #103').filter({ visible: true }).first().waitFor();
    await d.button('Unlink').first().click();
    await d.decline('Escape');
    await d.button('Retire pair').click();
    await d.decline('Cancel');
  });

  await smoke.step(t, 'Settings to review: the Inbox row, the dialog, the editor at a finding stage, Check now, also at 390 px', async () => {
    await d.gotoTab('Inbox');
    const section = main.locator('section[aria-labelledby="inbox-metadata-heading"]');
    await section.getByText('Status row 2 (Done ⟷ 5)').waitFor();
    await section.getByText('Not checked completely: Jira field options, Freshworks agents').waitFor();
    await section.locator('summary').filter({ hasText: '1 more' }).click();
    await section.getByText('Remove the condition').waitFor();

    const dialog = d.dialog('metadata-check-dialog');
    const before = smoke.requests.length;
    await section.getByRole('button', { name: 'Check settings of Service desk incidents' }).click();
    await expectOpen(dialog, 'settings check');
    await dialog.getByText(/^Last read .+; its findings are from then$/).filter({ visible: true }).waitFor();
    assert.equal(await dialog.getByText('Check access on the Connections page shows what the account may read').filter({ visible: true }).count(), 1);
    assert.deepEqual(smoke.requests.slice(before).filter(r => r.path.includes('metadata-check')).map(r => `${r.method} ${r.path}`),
      ['GET /api/integrations/rule-1/metadata-check'], 'opening only reads');

    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      const overflow = await dialog.evaluate(el => Math.max(...[el, ...el.querySelectorAll('div, ul, li')].map(node => node.scrollWidth - node.clientWidth)));
      assert.ok(overflow <= 1, `the settings check scrolls sideways by ${overflow}px at ${width} px`);
      const inPage = await section.evaluate(el => el.scrollWidth - el.clientWidth);
      assert.ok(inPage <= 1, `the Inbox section overflows by ${inPage}px at ${width} px`);
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.keyboard.press('Escape');
    await expectClosed(dialog, 'settings check (Escape)');

    // A finding opens the rule editor at its stage; the untouched rule closes without a question.
    const wizard = d.dialog('wizard-dialog');
    await section.getByRole('button', { name: 'Check settings of Service desk incidents' }).click();
    await dialog.getByRole('button', { name: /^Open status matrix for / }).click();
    await expectClosed(dialog, 'settings check');
    await expectOpen(wizard, 'rule editor');
    await wizard.locator('button[aria-current="step"]').filter({ hasText: 'Status matrix' }).waitFor();
    await smoke.settle();
    await wizard.getByRole('button', { name: 'Close wizard' }).click();
    await expectClosed(wizard, 'rule editor');

    await section.getByRole('button', { name: 'Edit rule Service desk incidents' }).click();
    await expectOpen(wizard, 'rule editor from the Inbox');
    await wizard.locator('button[aria-current="step"]').filter({ hasText: 'Status matrix' }).waitFor();
    await smoke.settle();
    await wizard.getByRole('button', { name: 'Close wizard' }).click();
    await expectClosed(wizard, 'rule editor');

    // The real server runs the check against the .invalid hosts: nothing answers, so the stored findings stay.
    await section.getByRole('button', { name: 'Check settings of Service desk incidents' }).click();
    await expectOpen(dialog, 'settings check');
    const run = dialog.getByRole('button', { name: exactName('Check now') });
    await run.focus();
    const writes = await smoke.userAction([/^POST \/api\/integrations\/rule-1\/metadata-check$/], async () => {
      await page.keyboard.press('Enter');
      await dialog.getByText('The provider did not answer in time, or the network failed.').filter({ visible: true }).first().waitFor({ timeout: 60_000 });
    });
    assert.equal(writes.length, 1);
    assert.ok(await run.evaluate(el => el === el.ownerDocument.activeElement), 'the focus stays on Check now');
    await dialog.getByRole('button', { name: exactName('Close') }).click();
    await expectClosed(dialog, 'settings check');
  });

  await smoke.step(t, 'Inbox: failed jobs by cause, one group opened and closed, then back to the list', async () => {
    const jobs = main.locator('section[aria-labelledby="inbox-jobs-heading"]');
    await jobs.getByRole('button', { name: exactName('By cause') }).click();
    await jobs.getByText('1 failed job in 1 group').waitFor();
    await jobs.getByText('1 job · 1 record').waitFor();
    await jobs.getByRole('button', { name: exactName('Show jobs') }).click();
    await jobs.getByText('SD-4', { exact: true }).filter({ visible: true }).first().waitFor();
    await jobs.getByRole('button', { name: exactName('Log') }).waitFor();
    await jobs.getByRole('button', { name: /All groups/ }).click();
    await jobs.getByRole('button', { name: exactName('Show jobs') }).waitFor();
    await jobs.getByRole('button', { name: exactName('List') }).click();
    await jobs.getByText('SD-4', { exact: true }).filter({ visible: true }).first().waitFor();
    await jobs.getByText('Attempts 12/12', { exact: true }).filter({ visible: true }).waitFor();
  });

  await smoke.step(t, 'a copy button inside a dialog works without navigator.clipboard, as on plain HTTP', async () => {
    const dialog = d.dialog('migration-details-dialog');
    await smoke.context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: smoke.base });
    try {
      await d.gotoTab('Bulk migration');
      await main.getByRole('button', { name: exactName('Details') }).first().click();
      await expectOpen(dialog, 'migration details');
      await page.evaluate(`Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })`);
      const copy = dialog.getByRole('button', { name: 'Copy Query' });
      const toast = dialog.getByRole('status').filter({ hasText: 'Query copied!' });
      try {
        await copy.click();
        await toast.waitFor();
      } finally {
        await page.evaluate('delete navigator.clipboard');
      }
      assert.equal(await page.evaluate('navigator.clipboard.readText()'), 'project = SD');
      assert.ok(await copy.evaluate(el => el === el.ownerDocument.activeElement), 'the button keeps the focus');
      // The next dialog has a status of its own.
      await toast.getByRole('button', { name: 'Dismiss' }).click();
      await toast.waitFor({ state: 'detached' });
      await dialog.getByRole('button', { name: 'Close dialog' }).first().click();
      await expectClosed(dialog, 'migration details');
    } finally {
      await smoke.context.clearPermissions();
      await d.gotoTab('Inbox');
    }
  });

  await smoke.step(t, 'Inbox: the diagnostic summary of a failed job is copied as shown, or selected when the clipboard refuses or by hand', async () => {
    const jobs = main.locator('section[aria-labelledby="inbox-jobs-heading"]');
    const dialog = d.dialog('diagnostic-dialog');
    await smoke.context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: smoke.base });
    try {
      await jobs.getByRole('button', { name: exactName('Copy diagnostic summary') }).click();
      await expectOpen(dialog, 'diagnostic summary');
      const text = dialog.getByRole('textbox', { name: 'Diagnostic summary text' });
      await until(async () => (await text.inputValue()).includes('Sync Hub diagnostic summary'), 'the summary');
      const shown = await text.inputValue();
      assert.doesNotMatch(shown, /smoke|SD-\d|Service desk|from Freshservice|\.invalid/i, 'no seeded name, record key or error text');
      assert.ok(await text.evaluate(el => el === el.ownerDocument.activeElement), 'the text has the focus');

      const copy = dialog.getByRole('button', { name: exactName('Copy') });
      await copy.click();
      await dialog.getByRole('status').filter({ hasText: 'Copied' }).waitFor();
      assert.equal(await page.evaluate('navigator.clipboard.readText()'), shown);

      await page.evaluate(`navigator.clipboard.writeText = () => Promise.reject(new Error('refused'))`);
      try {
        await copy.click();
        await dialog.getByRole('alert').filter({ hasText: 'The browser did not allow copying' }).waitFor();
        assert.deepEqual(await text.evaluate((el: any) => [el === el.ownerDocument.activeElement, el.selectionStart, el.selectionEnd]),
          [true, 0, shown.length], 'the whole text is selected');
      } finally {
        await page.evaluate('delete navigator.clipboard.writeText');
      }
      // Selecting by hand: a drag that starts in the text and ends on the backdrop is not a backdrop click.
      const box = (await text.boundingBox())!;
      await page.mouse.move(box.x + 20, box.y + 20);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width + 150, box.y + box.height - 20, { steps: 4 });
      await page.mouse.up();
      await expectOpen(dialog, 'diagnostic summary after a drag out of its text');
      await page.mouse.click(4, 4);
      await expectClosed(dialog, 'diagnostic summary (backdrop)');
    } finally {
      await smoke.context.clearPermissions();
    }
  });

  await smoke.step(t, 'Settings: a maintenance window is planned through Check, listed and cancelled; one in effect has a banner that ends it', async () => {
    await d.gotoTab('Settings');
    const card = main.locator('div.glass-card').filter({ has: page.locator('#maintenance-windows-title') });
    const none = card.getByText('No maintenance window is planned.');
    const item = (reason: string) => card.getByRole('listitem').filter({ hasText: reason });
    const check = [/^POST \/api\/settings\/maintenance\/windows\/preview$/];
    const create = [/^POST \/api\/settings\/maintenance\/windows$/];
    const end = [/^POST \/api\/settings\/maintenance\/windows\/[^/]+\/end$/];
    /** Fills the form for a window in UTC and checks it. */
    async function checked(start: Date, finish: Date, reason: string): Promise<void> {
      await card.getByRole('button', { name: exactName('Plan a window') }).click();
      await card.getByLabel('Time zone').fill('UTC');
      await card.getByLabel('Start', { exact: true }).fill(start.toISOString().slice(0, 16));
      await card.getByLabel('End', { exact: true }).fill(finish.toISOString().slice(0, 16));
      await card.getByLabel('Reason').fill(reason);
      assert.ok(await card.getByRole('button', { name: exactName('Plan window') }).isDisabled(), 'nothing is saved unchecked');
      await smoke.userAction(check, async () => {
        await card.getByRole('button', { name: exactName('Check') }).click();
        await card.getByText('2 h 30 min').waitFor();
      });
    }
    async function planned(): Promise<void> {
      await smoke.userAction(create, async () => {
        await card.getByRole('button', { name: exactName('Plan window') }).click();
        await card.getByRole('button', { name: exactName('Plan a window') }).waitFor();
      });
    }

    await none.waitFor();
    const tomorrow = Date.now() + 86_400_000;
    await checked(new Date(tomorrow), new Date(tomorrow + 150 * 60_000), 'Smoke upgrade');
    await planned();
    await item('Smoke upgrade').getByText('Planned', { exact: true }).waitFor();
    await item('Smoke upgrade').getByRole('button', { name: exactName('Cancel') }).click();
    await expectOpen(d.confirm, 'the cancel question');
    await smoke.userAction(end, async () => {
      await d.confirm.getByRole('button', { name: exactName('Cancel window') }).click();
      await none.waitFor();
    });

    const now = Date.now();
    await checked(new Date(now), new Date(now + 150 * 60_000), 'Smoke maintenance in effect');
    await planned();
    const banner = main.getByRole('status').filter({ hasText: 'Smoke maintenance in effect' }).filter({ hasText: 'Ends by itself' });
    await banner.waitFor();
    await item('Smoke maintenance in effect').getByText('In effect', { exact: true }).waitFor();
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await item('Smoke maintenance in effect').getByRole('button', { name: /^Edit/ }).click();
      await card.getByRole('button', { name: exactName('Save changes') }).waitFor();
      assert.ok(await card.getByLabel('Start', { exact: true }).isDisabled(), 'a started window keeps its start');
      assert.equal(await page.locator('html').evaluate(html => html.scrollWidth - html.clientWidth), 0, 'the page does not scroll sideways at 390 px');
      await card.getByRole('button', { name: exactName('Close') }).click();
    } finally {
      await page.setViewportSize({ width: 1280, height: 900 });
    }
    await banner.getByRole('button', { name: exactName('End now') }).click();
    await expectOpen(d.confirm, 'the end question');
    await smoke.userAction(end, async () => {
      await d.confirm.getByRole('button', { name: exactName('End now') }).click();
      await none.waitFor();
      await banner.waitFor({ state: 'detached' });
    });
  });

  await smoke.step(t, 'the rule editor: every stage of an existing and a new rule, field settings, and questions and errors above it', async () => {
    const wizard = d.dialog('wizard-dialog');
    const stages = wizard.getByRole('button', { name: /^\d+\.\s/ });
    const walkStages = async () => {
      const count = await stages.count();
      assert.ok(count >= 4, `${count} wizard stages`);
      for (let i = 0; i < count; i++) {
        await stages.nth(i).click();
        await wizard.locator('[aria-current="step"]').filter({ hasText: (await stages.nth(i).innerText()).trim() }).waitFor();
        await smoke.settle();
      }
    };

    await d.gotoTab('Sync rules');
    await main.locator('ul[aria-label="Integration rules"] > li').first().getByRole('button', { name: exactName('Edit') }).click();
    await expectOpen(wizard, 'rule editor');
    await smoke.settle();
    await walkStages();

    // Field settings of the mapped field, then Clear mappings: its question opens above the editor and a no keeps the row.
    const fieldStage = stages.filter({ hasText: /Field/ }).first();
    await fieldStage.click();
    const gear = wizard.getByTitle('Configure field lifecycle, defaults and value mappings').first();
    await gear.click();
    await expectOpen(d.dialog('field-settings-dialog'), 'field settings');
    await d.dialog('field-settings-dialog').getByRole('button', { name: 'Close field settings' }).click();
    await expectClosed(d.dialog('field-settings-dialog'), 'field settings');
    await wizard.getByRole('button', { name: exactName('Clear mappings') }).click();
    await expectOpen(d.confirm, 'Clear mappings question');
    assert.ok(await d.onTop(d.confirm.getByRole('button', { name: exactName('Cancel') })), 'the question is above the editor');
    await d.decline('Cancel');
    await gear.waitFor();
    // Nothing was changed (loading the metadata and opening the field settings change nothing): the X closes at once.
    await wizard.getByRole('button', { name: 'Close wizard' }).click();
    await expectClosed(wizard, 'unchanged rule editor');
    assert.equal(await d.confirm.isVisible(), false, 'closing an unchanged rule asks nothing');

    await main.getByRole('button', { name: exactName('New rule') }).first().click();
    await expectOpen(wizard, 'new rule editor');
    await smoke.settle();
    await walkStages();
    // The editor's own check refuses the save (no request); its error toast is above the editor, not under its backdrop.
    await wizard.getByRole('button', { name: /Save/ }).click();
    const error = page.getByRole('alert').filter({ hasText: 'Please specify Jira Project Key' });
    await error.waitFor();
    assert.ok(await d.onTop(error), 'the error toast is above the editor');
    // An edited form asks before it closes (Esc), a no keeps editing; the X then discards after a yes. Nothing is saved.
    const name = wizard.locator('input').first();
    await stages.first().click();
    await name.fill('Smoke draft');
    await page.keyboard.press('Escape');
    await expectOpen(d.confirm, 'Discard unsaved changes question');
    await d.decline('Cancel', 'Keep editing');
    assert.ok(await wizard.isVisible(), 'the editor stays open after Keep editing');
    await wizard.getByRole('button', { name: 'Close wizard' }).click();
    await expectOpen(d.confirm, 'Discard unsaved changes question');
    await d.confirm.getByRole('button', { name: exactName('Discard changes') }).click();
    await expectClosed(wizard, 'new rule editor');
  });

  await smoke.step(t, 'the rule editor warning summary: by keyboard and mouse it leads to the row or control at fault, also on a phone', async () => {
    const wizard = d.dialog('wizard-dialog');
    const stages = wizard.getByRole('button', { name: /^\d+\.\s/ });
    const counter = wizard.locator('[popovertarget="wizard-warnings"]');
    const summary = wizard.getByRole('dialog', { name: 'Warnings and checks' });
    const row = wizard.locator('#wizard-status-row-2');
    const name = wizard.locator('input').first();

    // The warnings lead the counter's text; the checks not run or running can follow.
    const count = async () => Number(/^(\d+) warnings?\b/.exec((await counter.innerText()).trim())?.[1] ?? 0);
    const goTo = (text: string | RegExp) => summary.getByRole('button').filter({ hasText: text });
    /** The stage is shown, the summary is closed and the element has the focus, with a ring, inside the viewport. */
    async function arrived(stage: string, id: string): Promise<void> {
      await wizard.locator('[aria-current="step"]').filter({ hasText: stage }).waitFor();
      await summary.waitFor({ state: 'hidden' });
      await until(() => page.locator(`#${id}`).evaluate(el => el === el.ownerDocument.activeElement), `the focus on #${id}`);
      assert.ok(await page.locator(`#${id}`).evaluate(el => el.matches(':focus-visible')), `#${id} shows its focus ring`);
      const box = (await page.locator(`#${id}`).boundingBox())!;
      const viewport = page.viewportSize()!;
      assert.ok(box.y >= 0 && box.y + box.height <= viewport.height, `#${id} is inside the viewport: ${JSON.stringify(box)}`);
    }

    await d.gotoTab('Sync rules');
    await main.locator('ul[aria-label="Integration rules"] > li').filter({ hasText: 'Service desk incidents' })
      .getByRole('button', { name: exactName('Edit') }).click();
    await expectOpen(wizard, 'rule editor');
    await smoke.settle();
    await name.fill('Summary smoke');

    // A second "To Do" row in the status matrix is never used.
    await stages.filter({ hasText: 'Status matrix' }).click();
    const before = await count();
    await wizard.getByRole('button', { name: exactName('Add Row') }).filter({ visible: true }).first().click();
    await row.locator('select').first().selectOption('To Do');
    await until(async () => (await count()) === before + 1, 'one warning more');
    await stages.filter({ hasText: 'General' }).click();

    // Keyboard: Enter opens the summary; Esc closes only it and returns to its button.
    await counter.focus();
    await page.keyboard.press('Enter');
    await summary.waitFor();
    await page.keyboard.press('Escape');
    await summary.waitFor({ state: 'hidden' });
    assert.ok(await wizard.isVisible(), 'the editor stays open');
    assert.equal(await d.confirm.isVisible(), false, 'Esc on the summary does not close the edited rule');
    assert.ok(await counter.evaluate(el => el === el.ownerDocument.activeElement), 'the focus is back on the counter');
    // Enter, Tab and Enter: the first warning is the duplicated row.
    await page.keyboard.press('Enter');
    await summary.waitFor();
    await page.keyboard.press('Tab');
    assert.match(await page.locator(':focus').innerText(), /Status row 3 \(To Do ⟷ 2\)/);
    await page.keyboard.press('Enter');
    await arrived('Status matrix', 'wizard-status-row-2');

    // The labels filter sits in a section of the Features stage that is collapsed; a mouse click opens it.
    await stages.filter({ hasText: 'Features' }).click();
    const formatting = wizard.locator('details').filter({ has: page.locator('#wizard-label-tag-filter-mode') });
    await formatting.locator('summary').click();
    await wizard.locator('#wizard-label-tag-filter-mode').selectOption('DENY');
    await formatting.locator('summary').click();
    assert.equal(await formatting.getAttribute('open'), null, 'the section is collapsed');
    await stages.filter({ hasText: 'General' }).click();
    await counter.click();
    await goTo('Labels ⟷ tags filter').click();
    await arrived('Features', 'wizard-label-tag-filter-mode');
    assert.notEqual(await formatting.getAttribute('open'), null, 'the section was opened');

    // A mouse click also leads to a row, with a visible ring.
    await stages.filter({ hasText: 'General' }).click();
    await counter.click();
    await goTo('Status row 3').click();
    await arrived('Status matrix', 'wizard-status-row-2');
    await stages.filter({ hasText: 'General' }).click();
    assert.equal(await name.inputValue(), 'Summary smoke', 'the unsaved name is kept');

    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await smoke.settle();
      const save = (await wizard.getByRole('button', { name: /^Save/ }).boundingBox())!;
      const editor = (await wizard.locator(':scope > div').first().boundingBox())!;
      assert.ok(save.x + save.width <= editor.x + editor.width, `Save is inside the editor: ${JSON.stringify([save, editor])}`);
      await counter.click();
      await summary.waitFor();
      await smoke.settle();
      const box = (await summary.boundingBox())!;
      assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= 390 && box.y + box.height <= 844, `the summary fits: ${JSON.stringify(box)}`);
      assert.ok(await d.onTop(summary), 'the summary is above the editor');
      await goTo('Status row 3').click();
      await arrived('Status matrix', 'wizard-status-row-2');
    } finally {
      await page.setViewportSize({ width: 1280, height: 900 });
    }

    const withDuplicate = await count();
    await row.getByRole('button', { name: 'Remove status mapping row' }).click();
    await until(async () => (await count()) === withDuplicate - 1, 'one warning less');
    await counter.click();
    await summary.waitFor();
    assert.equal(await goTo('Status row 3').count(), 0, 'the removed row is no longer listed');
    await page.keyboard.press('Escape');
    await summary.waitFor({ state: 'hidden' });

    await wizard.getByRole('button', { name: 'Close wizard' }).click();
    await expectOpen(d.confirm, 'Discard unsaved changes question');
    await d.confirm.getByRole('button', { name: exactName('Discard changes') }).click();
    await expectClosed(wizard, 'edited rule editor');
  });

  await smoke.step(t, 'the rule editor lists the checks that could not run, and Retry asks for one list again without leaving the summary', async () => {
    const wizard = d.dialog('wizard-dialog');
    const counter = wizard.locator('[popovertarget="wizard-warnings"]');
    const summary = wizard.getByRole('dialog', { name: 'Warnings and checks' });
    const retryFresh = summary.getByRole('button', { name: 'Retry: Freshworks statuses without a row, Dates without a time zone' });
    const retryFields = summary.getByRole('button', { name: 'Retry: Required Jira fields' });
    const focusInSummary = () => summary.evaluate(el => el.contains(el.ownerDocument.activeElement));

    // The Freshworks lists are refused and the create screen is rate limited; every other request is answered as before.
    const refused: Record<string, object> = {
      '/api/fresh/metadata': { error: 'HTTP 403 Authentication/Permission Denied: You are not authorized to perform this action.' },
      '/api/jira/createmeta': { error: 'HTTP 429 Rate Limit Exceeded: Too Many Requests.', retryAfterSec: 60 },
    };
    const sent: Record<string, number> = { '/api/fresh/metadata': 0, '/api/jira/createmeta': 0 };
    let answer = () => {};
    let held: Promise<void> | null = null;
    const overridden = (url: URL) => url.pathname in sent;
    const override = async (route: Route) => {
      const { pathname } = new URL(route.request().url());
      sent[pathname]++;
      if (refused[pathname]) return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify(refused[pathname]) });
      await held;
      return route.fallback();
    };
    await smoke.context.route(overridden, override);
    try {
      await smoke.expecting(Object.keys(sent).map(path => ({ method: 'GET', path: new RegExp(`^${path}$`), status: 500 })), async () => {
        await d.gotoTab('Sync rules');
        await main.locator('ul[aria-label="Integration rules"] > li').filter({ hasText: 'Service desk incidents' })
          .getByRole('button', { name: exactName('Edit') }).click();
        await expectOpen(wizard, 'rule editor');
        await smoke.settle();
        assert.match(await counter.innerText(), /· 3 checks not run$/);
        await counter.click();
        await summary.waitFor();
        const text = await summary.innerText();
        assert.match(text, /Not checked: Freshworks statuses without a row, Dates without a time zone\s+HTTP 403 Authentication\/Permission Denied/);
        assert.match(text, /Not checked: Required Jira fields\s+Jira limits requests \(HTTP 429\)\. Try again after /);

        // Before the end of the rate limit Retry sends nothing and says why.
        const before = { ...sent };
        await retryFields.click();
        const toast = page.getByRole('alert').filter({ hasText: 'Jira limits requests (HTTP 429)' });
        await toast.waitFor();
        await smoke.settle();
        assert.ok(await d.onTop(toast), 'the toast is not hidden by the summary or the editor');
        assert.deepEqual(sent, before, 'nothing is sent');
        assert.ok(await summary.isVisible(), 'the summary stays open');

        // A double click sends one request; the summary stays open and the button keeps the focus.
        // At this width the footer has no room for a longer counter: it would wrap and move the summary away from the pointer.
        await page.setViewportSize({ width: 920, height: 900 });
        await smoke.settle();
        if (!(await summary.isVisible())) await counter.click();
        await summary.waitFor();
        const place = await summary.boundingBox();
        delete refused['/api/fresh/metadata'];
        held = new Promise<void>(resolve => { answer = resolve; });
        await retryFresh.dblclick();
        await until(async () => (await retryFresh.getAttribute('aria-disabled')) === 'true', 'the Retry running');
        assert.deepEqual(await summary.boundingBox(), place, 'the summary does not move');
        assert.match(await counter.innerText(), /· 3 checks not run$/);
        assert.equal(await summary.getByRole('status').textContent(), 'Checking again…');
        assert.ok(await summary.isVisible(), 'the summary stays open while the list is asked for');
        assert.ok(await retryFresh.evaluate(el => el === el.ownerDocument.activeElement), 'the focus stays on Retry');
        answer();
        await retryFresh.waitFor({ state: 'detached' });
        await smoke.settle();
        assert.equal(sent['/api/fresh/metadata'], before['/api/fresh/metadata'] + 1, 'one request');
        assert.ok(await summary.isVisible(), 'the summary stays open');
        await until(focusInSummary, 'the focus inside the summary');
        assert.match(await counter.innerText(), /· 1 check not run$/);

        await page.setViewportSize({ width: 390, height: 844 });
        await smoke.settle();
        if (!(await summary.isVisible())) await counter.click();
        await summary.waitFor();
        await smoke.settle();
        const box = (await summary.boundingBox())!;
        assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= 390 && box.y + box.height <= 844, `the summary fits: ${JSON.stringify(box)}`);
        const footer = (await counter.boundingBox())!;
        assert.ok(footer.x >= 0 && footer.x + footer.width <= 390, `the counter fits: ${JSON.stringify(footer)}`);
        for (const [what, locator] of [['the summary', summary], ['the editor', wizard]] as const) {
          assert.ok(await locator.evaluate(el => el.scrollWidth <= el.clientWidth), `${what} does not scroll sideways`);
        }
        await retryFields.scrollIntoViewIfNeeded();
        assert.ok(await d.onTop(retryFields), 'Retry can be reached');
        await page.keyboard.press('Escape');
        await summary.waitFor({ state: 'hidden' });

        // The header, the stages and the footer are taller than this screen: the editor scrolls to Save.
        await page.setViewportSize({ width: 320, height: 640 });
        await smoke.settle();
        const panel = (await wizard.locator(':scope > div').first().boundingBox())!;
        await wizard.getByRole('button', { name: /^4\. Status matrix/ }).hover(); // waits until no toast covers it
        await page.mouse.wheel(0, 1000);
        const save = wizard.getByRole('button', { name: exactName('Save Integration Rule') });
        await until(async () => { const b = (await save.boundingBox())!; return b.y + b.height <= panel.y + panel.height; }, 'Save inside the editor');

        // Asking for the lists again edited nothing: the editor closes without a question.
        await wizard.getByRole('button', { name: 'Close wizard' }).click();
        await expectClosed(wizard, 'unchanged rule editor');
        assert.equal(await d.confirm.isVisible(), false);
      });
    } finally {
      answer();
      await smoke.context.unroute(overridden, override);
      await page.setViewportSize({ width: 1280, height: 900 });
    }
  });

  await smoke.step(t, 'data visibility: opened from the rule row, it follows the draft and leads by keyboard to a setting, also at 390 px', async () => {
    const wizard = d.dialog('wizard-dialog');
    const report = wizard.locator('#wizard-data-visibility');
    const cell = report.locator('tr[data-row="privateNote"] td[data-side="jiraToFresh"]');
    const focused = (selector: string) => until(() => wizard.locator(selector).evaluate(el => el === el.ownerDocument.activeElement), `the focus on ${selector}`);

    await d.gotoTab('Sync rules', 'Hardware requests');
    await main.locator('ul[aria-label="Integration rules"] > li').filter({ hasText: 'Service desk incidents' })
      .getByRole('button', { name: 'Data visibility of Service desk incidents' }).click();
    await expectOpen(wizard, 'rule editor on the report');
    await report.getByText('Shows the rule as saved.').waitFor();
    await focused('#wizard-data-visibility-summary');
    await cell.getByText('Not copied', { exact: true }).waitFor();

    const link = cell.getByRole('button', { name: 'Go to the setting Internal comments & private notes' });
    await link.focus();
    await page.keyboard.press('Enter');
    await focused('#wizard-sync-internal-notes');
    await page.keyboard.press('Space');
    await cell.getByText('Copied', { exact: true }).waitFor();
    await report.getByText('Shows the unsaved draft.').waitFor();

    await page.setViewportSize({ width: 390, height: 844 });
    try {
      await smoke.settle();
      await cell.scrollIntoViewIfNeeded();
      // Stacked cells name their direction, and nothing from the report up to the editor scrolls sideways.
      await cell.getByText('Jira → Freshservice').waitFor();
      const overflow = await report.evaluate(el => {
        const boxes = [el, ...Array.from(el.querySelectorAll('table, td, th'))];
        for (let node = el.parentElement; node; node = node.parentElement) boxes.push(node);
        return Math.max(...boxes.map(node => node.clientWidth ? node.scrollWidth - node.clientWidth : 0));
      });
      assert.ok(overflow <= 1, `the report scrolls sideways by ${overflow}px at 390 px`);
      const box = (await cell.boundingBox())!;
      assert.ok(box.x >= 0 && box.x + box.width <= 390, `the cell fits the screen: ${JSON.stringify(box)}`);
    } finally {
      await page.setViewportSize({ width: 1280, height: 900 });
    }

    await wizard.getByRole('button', { name: 'Close wizard' }).click();
    await expectOpen(d.confirm, 'Discard unsaved changes question');
    await d.confirm.getByRole('button', { name: exactName('Discard changes') }).click();
    await expectClosed(wizard, 'rule editor');
  });

  await smoke.step(t, 'mapping diagram: drawn from the status matrix, read by keyboard, leads to its row, also at 390 px', async () => {
    const wizard = d.dialog('wizard-dialog');
    const viewport = wizard.getByRole('group', { name: /^Status mapping diagram/ });
    const details = wizard.getByRole('region', { name: 'Selection details' });
    const node = viewport.getByRole('button', { name: /^Jira status Done/ });
    const show = async (view: 'Table' | 'Diagram') => wizard.getByRole('radiogroup', { name: 'Mapping view' }).getByRole('radio', { name: view }).click();

    await d.gotoTab('Sync rules', 'Hardware requests');
    await main.locator('ul[aria-label="Integration rules"] > li').filter({ hasText: 'Service desk incidents' })
      .getByRole('button', { name: exactName('Edit') }).click();
    await expectOpen(wizard, 'rule editor');
    await smoke.settle();
    await wizard.locator('button').filter({ hasText: 'Status matrix' }).first().click();
    await show('Diagram');
    await until(async () => (await viewport.locator('svg path').count()) > 0, 'the lines of the diagram');

    // Tab reaches the one node that is a tab stop; an arrow and Enter select the next one.
    await wizard.getByRole('radio', { name: 'On create' }).focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('ArrowDown');
    assert.ok(await node.evaluate(el => el === el.ownerDocument.activeElement), 'the arrow moved the focus to Done');
    await page.keyboard.press('Enter');
    assert.equal(await node.getAttribute('aria-pressed'), 'true');
    await details.getByRole('heading', { name: 'Jira status Done' }).waitFor();
    await details.getByText('Closed (5)').first().waitFor();

    const link = details.getByRole('button', { name: 'Go to status row 2 in the table' }).first();
    await link.focus();
    await page.keyboard.press('Enter');
    await until(() => wizard.locator('#wizard-status-row-1').evaluate(el => el === el.ownerDocument.activeElement), 'the focus on the row');

    await page.setViewportSize({ width: 390, height: 844 });
    try {
      await show('Diagram');
      await smoke.settle();
      await details.getByRole('heading', { name: 'Jira status Done' }).waitFor();
      // Only the box of the diagram scrolls sideways: nothing around it does.
      assert.ok(await viewport.evaluate(el => el.scrollWidth > el.clientWidth), 'the diagram scrolls in its own box');
      const overflow = await viewport.evaluate(el => {
        const boxes = [];
        for (let box = el.parentElement; box; box = box.parentElement) boxes.push(box);
        return Math.max(...boxes.map(box => box.clientWidth ? box.scrollWidth - box.clientWidth : 0));
      });
      assert.ok(overflow <= 1, `the editor scrolls sideways by ${overflow}px at 390 px`);
      // The hidden status line under the diagram must not give the dialog a scroll range of its own.
      const below = await wizard.evaluate(el => el.scrollHeight - el.clientHeight);
      assert.ok(below <= 1, `the dialog itself scrolls by ${below}px`);
    } finally {
      await page.setViewportSize({ width: 1280, height: 900 });
    }

    // Nothing was changed, so the editor closes without a question.
    await wizard.getByRole('button', { name: 'Close wizard' }).click();
    await expectClosed(wizard, 'rule editor');
  });

  await smoke.step(t, 'the record check shows an overlap, opens a rule at its filters and checks the unsaved draft, also at 390 px', async () => {
    const wizard = d.dialog('wizard-dialog');
    const check = d.dialog('routing-dialog');
    const path = '/api/integrations/routing-check';
    // The server would read the record from Jira, so the browser answers: two enabled rules match it.
    const sent: Array<Record<string, any>> = [];
    const row = (integrationId: string, name: string, draft: boolean) => ({
      integrationId, name, draft, enabled: true, direction: 'BIDIRECTIONAL', connection: { id: 'jira-1', name: 'Smoke Jira' },
      target: 'Smoke Freshservice: type Incident', outcome: 'MATCH', hold: null, blockers: ['Sync is paused'],
      steps: [{ check: 'ROUTING', result: 'PASSED', text: 'Matches project SD, type Task' },
        { check: 'FILTERS', result: 'PASSED', text: 'Matches the trigger filters for new records', filters: [
          { kind: 'GROUP', depth: 0, text: 'Any of', result: true },
          { kind: 'CONDITION', depth: 1, text: 'labels CONTAINS "escalated-to-the-service-desk-by-a-very-long-label"', result: true,
            values: '["escalated-to-the-service-desk-by-a-very-long-label"]' }] }],
    });
    const answer = (url: URL) => url.pathname === path;
    const override = async (route: Route) => {
      const body = route.request().postDataJSON();
      sent.push(body);
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        record: { system: 'jira', id: 'SD-5', requestedId: 'SD-5', title: 'Printer on the third floor', connection: { id: 'jira-1', name: 'Smoke Jira' } },
        holders: [], overlap: true, maintenancePaused: true,
        rules: [row('rule-1', 'Service desk incidents', Boolean(body.rule)), row('rule-3', 'Platform operations', false),
          { ...row('other', 'Retired rule', false), enabled: false }, { ...row('kept', 'Unlinked rule', false), outcome: 'EXCLUDED', hold: 'Unlinked with re-creation suppressed' }] }) });
    };
    const run = async (connectionId = 'jira-1') => {
      await check.getByLabel('Connection').selectOption(connectionId);
      await check.getByLabel('Jira issue key').fill('SD-5');
      await smoke.userAction([/^POST \/api\/integrations\/routing-check$/], async () => {
        await check.getByRole('button', { name: exactName('Check') }).click();
        await check.getByText('2 enabled rules match this record: Service desk incidents, Platform operations.').waitFor();
      });
      for (const name of ['Service desk incidents', 'Platform operations']) await check.getByRole('heading', { name }).waitFor();
    };
    const fits = async () => {
      const box = (await check.locator('form').boundingBox())!;
      assert.ok(box.x >= 0 && box.x + box.width <= 390, 'the record check fits the screen');
      const overflow = await check.evaluate(el => Math.max(...[el, ...Array.from(el.querySelectorAll('div'))].map(node => node.scrollWidth - node.clientWidth)));
      assert.ok(overflow <= 1, `the record check scrolls sideways by ${overflow}px at 390 px`);
      assert.equal(await check.evaluate(el => el.scrollHeight - el.clientHeight), 0, 'only the body of the record check scrolls, not the dialog');
    };
    await smoke.context.route(answer, override);
    try {
      await d.gotoTab('Sync rules', 'Hardware requests');
      await d.button('Check a record').click();
      await expectOpen(check, 'record check');
      await run();
      assert.deepEqual([...sent], [{ connectionId: 'jira-1', jiraKey: 'SD-5' }]);
      const rowNamed = (name: string) => check.getByRole('listitem').filter({ has: page.getByRole('heading', { name }) });
      const disabledMarks = (name: string) => rowNamed(name).getByText('Disabled', { exact: true }).filter({ visible: true }).count();
      assert.equal(await disabledMarks('Retired rule'), 1, 'a disabled rule is marked, once');
      assert.equal(await disabledMarks('Platform operations'), 0);
      assert.ok(await rowNamed('Unlinked rule').getByText('Unlinked with re-creation suppressed').isVisible(), 'the hold reason shows');
      assert.ok(await rowNamed('Platform operations').getByText('Not running now: Sync is paused').isVisible(), 'the blockers show');
      assert.ok(await check.getByText('1 disabled rule also matches and would add an overlap when enabled: Retired rule.').isVisible());

      await page.setViewportSize({ width: 390, height: 844 });
      try {
        await fits();
      } finally {
        await page.setViewportSize({ width: 1280, height: 900 });
      }

      await check.getByRole('button', { name: 'Open filters of rule Service desk incidents' }).click();
      await expectClosed(check, 'record check after Open filters');
      await expectOpen(wizard, 'rule editor from the record check');
      await wizard.locator('[aria-current="step"]').filter({ hasText: 'Trigger filters' }).waitFor();
      await smoke.settle();

      // The draft entry: the check opens above the editor and sends the form with the record; its row goes back.
      await wizard.getByRole('button', { name: exactName('Check overlaps') }).click();
      await expectOpen(check, 'record check of the draft');
      await check.getByRole('heading', { name: 'Check a record: unsaved draft and other rules' }).waitFor();
      await run();
      assert.equal(sent.length, 2);
      assert.equal(sent[1].rule.id, 'rule-1');
      await check.getByText('Draft', { exact: true }).filter({ visible: true }).waitFor();

      // The draft row, then Esc above the editor: each closes only the check.
      await check.getByRole('button', { name: 'Open filters of rule Service desk incidents' }).click();
      await expectClosed(check, 'record check after the draft row');
      await expectOpen(wizard, 'editor after the draft row');
      await wizard.getByRole('button', { name: exactName('Check overlaps') }).click();
      await expectOpen(check, 'record check of the draft');
      await page.keyboard.press('Escape');
      await expectClosed(check, 'record check after Esc');
      await expectOpen(wizard, 'editor after Esc');

      // With unsaved changes another rule asks first, above the check; a no leaves both, a yes opens that rule.
      const name = wizard.locator('input[x-model="wizardForm.name"]');
      await wizard.getByRole('button', { name: /General/ }).click();
      await name.fill('Edited, not saved');
      await wizard.getByRole('button', { name: exactName('Check overlaps') }).click();
      await expectOpen(check, 'record check of the edited draft');
      await run();
      assert.equal(sent.at(-1)!.rule.name, 'Edited, not saved');
      const other = check.getByRole('button', { name: 'Open filters of rule Platform operations' });
      await other.click();
      await expectOpen(d.confirm, 'Discard unsaved changes question');
      assert.ok(await d.onTop(d.confirm.getByRole('button', { name: exactName('Keep editing') })), 'the question is above the check');
      await d.decline('Cancel', 'Keep editing');
      await expectOpen(check, 'record check after Keep editing');
      assert.equal(await name.inputValue(), 'Edited, not saved');
      await other.click();
      await expectOpen(d.confirm, 'Discard unsaved changes question');
      await d.confirm.getByRole('button', { name: exactName('Discard changes') }).click();
      await expectClosed(check, 'record check after Discard changes');
      await expectOpen(wizard, 'editor of the other rule');
      assert.equal(await name.inputValue(), 'Platform operations');
      await wizard.locator('[aria-current="step"]').filter({ hasText: 'Trigger filters' }).waitFor();
      await smoke.settle();
      await wizard.getByRole('button', { name: exactName('Check overlaps') }).click();
      await expectOpen(check, 'record check above the other rule');
      // That rule reads Jira through the second connection, the only Jira one a draft of it offers.
      assert.equal(await check.getByLabel('Connection').locator('option[value="jira-1"]').count(), 0);
      await run('jira-2');
      await check.getByRole('button', { name: 'Close record check' }).click();
      await expectClosed(check, 'record check closed');
      await wizard.getByRole('button', { name: 'Close wizard' }).click();
      await expectClosed(wizard, 'unchanged rule editor');
    } finally {
      await smoke.context.unroute(answer, override);
    }
  });

  await smoke.step(t, 'Connections: Check access opens without a request, runs from the keyboard and fits 390 px', async () => {
    // The server would ask Jira, so the browser answers, for the configuration the row shows.
    const listed = await (await fetch(smoke.base + '/api/connections')).json() as { connections: Array<{ id: string; updatedAt: string }> };
    const jira = listed.connections.find(c => c.id === 'jira-1')!;
    const at = new Date().toISOString();
    const step = (id: string, title: string, kind: 'read' | 'write', status: string, nextAction: string | null) => ({
      id, title, kind, status, httpStatus: null, explanation: `${title}: answer-of-the-step-without-a-place-to-break-the-line-${id}`,
      nextAction, durationMs: kind === 'read' ? 1400 : null, checkedAt: kind === 'read' ? at : null });
    const sent: unknown[] = [];
    const answer = (url: URL) => url.pathname === '/api/connections/jira-1/diagnostics';
    const override = async (route: Route) => {
      sent.push(route.request().postDataJSON());
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        connectionId: 'jira-1', connectionUpdatedAt: jira.updatedAt, provider: 'jira', apiGateway: false,
        context: { integrationId: 'rule-1', integrationName: 'Service desk incidents', projectKey: 'SD', issueType: 'Task', workspaceId: null },
        startedAt: at, finishedAt: at, requests: 2, pausedUntil: at,
        checks: [step('auth', 'Sign-in', 'read', 'CONFIRMED', null), step('project', 'Project SD', 'read', 'DENIED', 'Give the account access to the project'),
          step('write.comments', 'Add comments', 'write', 'UNCONFIRMED', null)] }) });
    };
    await smoke.context.route(answer, override);
    try {
      await d.gotoTab('Connections', 'Smoke Freshservice');
      const card = main.getByRole('listitem').filter({ has: page.getByRole('heading', { name: exactName('Smoke Jira') }) });
      const toggle = card.getByRole('button', { name: 'Check access of connection Smoke Jira' });
      const submit = card.getByRole('button', { name: exactName('Run checks') });
      await toggle.focus();
      await page.keyboard.press('Enter');
      await card.getByText('Only reads. Nothing is created or changed in Jira.').waitFor();
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      assert.equal(await card.getByLabel('Check for').inputValue(), 'rule:rule-1');
      assert.equal(sent.length, 0, 'opening sends nothing');

      // Edit and Delete, the scope, then Run checks.
      for (let i = 0; i < 4; i++) await page.keyboard.press('Tab');
      assert.ok(await submit.evaluate(el => el === el.ownerDocument.activeElement), 'Run checks is reached by keyboard');
      await smoke.userAction([], async () => {
        await page.keyboard.press('Enter');
        await card.getByRole('status').getByText('1 confirmed, 1 access denied, 1 not confirmed').waitFor();
      });
      assert.deepEqual([...sent], [{ integrationId: 'rule-1' }]);
      assert.ok(await submit.evaluate(el => el === el.ownerDocument.activeElement), 'the focus stays on Run checks');
      await card.getByRole('status').getByText(/The site is rate limited until .*; the remaining checks did not run/).waitFor();
      const reads = card.getByRole('list', { name: 'Reads' }).getByRole('listitem');
      const writes = card.getByRole('list', { name: 'Write rights' }).getByRole('listitem');
      assert.equal(await reads.count(), 2);
      assert.equal(await writes.count(), 1);
      await reads.nth(1).getByText('Access denied').waitFor();
      await reads.nth(1).getByText('Give the account access to the project').waitFor();
      await reads.nth(1).getByText(/^1\.4 s · /).waitFor();
      await writes.first().getByText('Not confirmed').waitFor();
      await card.getByText('Nothing was written to test these').waitFor();

      await page.setViewportSize({ width: 390, height: 844 });
      try {
        await smoke.settle();
        const overflow = await page.locator('html').evaluate(el => el.scrollWidth - el.clientWidth);
        assert.ok(overflow <= 0, `the page scrolls sideways by ${overflow}px at 390 px`);
        const inCard = await card.evaluate(el => Math.max(...[el, ...Array.from(el.querySelectorAll('div, li, form'))].map(node => node.scrollWidth - node.clientWidth)));
        assert.ok(inCard <= 1, `the connection card overflows by ${inCard}px at 390 px`);
      } finally {
        await page.setViewportSize({ width: 1280, height: 900 });
      }
      await toggle.click();
      await submit.waitFor({ state: 'hidden' });
    } finally {
      await smoke.context.unroute(answer, override);
    }
  });

  await smoke.step(t, 'Connections: "Used by" lists the rules and their work, fits 390 px, leads to the Queue and only reads', async () => {
    const writes = smoke.writes.length;
    await d.gotoTab('Connections', 'Smoke Freshservice');
    const card = main.getByRole('listitem').filter({ has: page.getByRole('heading', { name: exactName('Smoke Jira') }) });
    const toggle = card.locator('button[aria-controls="connection-dependencies-jira-1"]');
    const panel = card.getByRole('group', { name: 'Rules and work of connection Smoke Jira' });
    await toggle.focus();
    await page.keyboard.press('Enter');
    const summary = '2 rules, 3 synced pairs; queue: 1 pending, 0 processing, 1 failed';
    await panel.getByRole('status').getByText(summary).waitFor();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    const rules = panel.getByRole('list', { name: 'Rules that use this connection' }).getByRole('listitem');
    const first = rules.filter({ hasText: 'Service desk incidents' });
    await first.getByRole('button', { name: exactName('3 synced pairs') }).waitFor();

    await page.setViewportSize({ width: 390, height: 844 });
    try {
      await smoke.settle();
      const overflow = await page.locator('html').evaluate(el => el.scrollWidth - el.clientWidth);
      assert.ok(overflow <= 0, `the page scrolls sideways by ${overflow}px at 390 px`);
      const inCard = await card.evaluate(el => Math.max(...[el, ...Array.from(el.querySelectorAll('div, li, form'))].map(node => node.scrollWidth - node.clientWidth)));
      assert.ok(inCard <= 1, `the connection card overflows by ${inCard}px at 390 px`);
    } finally {
      await page.setViewportSize({ width: 1280, height: 900 });
    }

    // The pending link, so the Queue page keeps its default status for the later steps.
    await first.getByRole('button', { name: exactName('1 pending') }).click();
    await main.locator('h1').filter({ hasText: exactName('Queue') }).waitFor();
    await main.locator('#queue-page tbody tr').filter({ hasText: 'SD-5' }).first().waitFor();
    assert.equal(await main.getByRole('combobox', { name: 'Rule', exact: true }).inputValue(), 'rule-1');

    await d.gotoTab('Connections', 'Smoke Freshservice');
    await card.getByRole('button', { name: 'Edit connection Smoke Jira' }).click();
    const dialog = d.dialog('connection-dialog');
    await expectOpen(dialog, 'connection dialog');
    await dialog.getByRole('button', { name: exactName('Rules and work this change affects') }).click();
    await dialog.getByRole('status').getByText(summary).waitFor();
    await dialog.getByRole('button', { name: 'Close dialog' }).click();
    await expectClosed(dialog, 'connection dialog');
    await toggle.click();
    await panel.waitFor({ state: 'hidden' });
    assert.equal(smoke.writes.length, writes, 'nothing was written');
  });

  await smoke.step(t, 'Sync rules map: lines, selection, shared nodes, keyboard, zoom, table, filters shared with the list, and no request of its own', async () => {
    const view = main.getByRole('radiogroup', { name: 'Sync rules view' });
    const map = main.locator('section[aria-labelledby="topology-heading"]');
    const details = map.getByRole('region', { name: 'Selection details' });
    const chip = (name: string) => map.getByRole('button', { name: new RegExp(`^Rule ${name}:`) });
    const node = (name: RegExp) => map.getByRole('button', { name });
    const search = main.locator('#rules-search');
    const rows = main.locator('ul[aria-label="Integration rules"] > li');
    const noMatch = main.getByRole('heading', { name: 'No rules match the filters' });
    const pressed = async (): Promise<string[]> => map.locator('[aria-pressed="true"]').evaluateAll(
      els => els.map(el => el.getAttribute('aria-label') ?? ''));
    const tabStops = () => map.locator('button[tabindex="0"]').count();
    const focused = page.locator(':focus');
    const focusedId = async (): Promise<string> => (await focused.getAttribute('id', { timeout: 500 }).catch(() => null)) ?? '';

    await d.gotoTab('Sync rules', 'Hardware requests');
    await smoke.settle();
    const firstRequest = smoke.requests.length;
    await view.getByRole('radio', { name: exactName('Map') }).click();
    await map.waitFor();
    await map.getByRole('heading', { name: '3 rules between 2 Jira projects and 1 Freshworks target' }).waitFor();

    // One line group per rule with two lines each, drawn into an svg that has a viewBox.
    const svg = map.locator('svg.topology-edges');
    assert.match((await svg.getAttribute('viewBox')) ?? '', /^0 0 \d+ \d+$/);
    await until(async () => (await svg.locator('g.topology-edge').count()) === 3, 'one line group per rule');
    assert.equal(await svg.locator('path.topology-edge-line').count(), 6, 'two lines per chip');
    assert.equal(await map.locator('[id^="topo-rule"]').count(), 3, 'one chip per rule');
    // Two connections to one Jira site share a frame.
    await map.getByRole('button', { name: /^Jira site smoke-jira\.invalid/ }).getByText('2 connections').waitFor();
    assert.equal(await tabStops(), 1, 'exactly one map button is a tab stop');

    // Rule-1 and rule-2 sit between the same two nodes; each can be selected on its own.
    await chip('Service desk incidents').click();
    await details.getByRole('heading', { name: 'Service desk incidents' }).waitFor();
    assert.deepEqual(await pressed(), [await chip('Service desk incidents').getAttribute('aria-label')]);
    assert.match(await details.innerText(), /Synced pairs\s*3/);
    await chip('Hardware requests').click();
    await details.getByRole('heading', { name: 'Hardware requests' }).waitFor();
    assert.deepEqual(await pressed(), [await chip('Hardware requests').getAttribute('aria-label')]);
    assert.match(await details.innerText(), /Synced pairs\s*0/);

    // Their shared project lists both rules; sharing a node is not a conflict.
    await node(/^Jira project SD in Smoke Jira/).click();
    await details.getByRole('heading', { name: /^Jira project SD/ }).waitFor();
    const dependent = details.getByRole('list', { name: 'Rules that depend on the selection' });
    assert.deepEqual(await dependent.getByRole('button').allInnerTexts(), ['Hardware requests', 'Service desk incidents']);
    await details.getByText('Rules that share a node are not in conflict because of that alone', { exact: false }).waitFor();
    assert.equal(await tabStops(), 1);
    // A selected node dims the rule that does not depend on it, and a rule button of the list selects that rule.
    await until(async () => (await svg.locator('g.topology-edge.is-dimmed[data-rule-id="rule-3"]').count()) === 1, 'the unrelated rule is dimmed');
    assert.equal(await svg.locator('g.topology-edge.is-dimmed').count(), 1, 'only the unrelated rule is dimmed');
    await dependent.getByRole('button', { name: 'Hardware requests' }).click();
    await details.getByRole('heading', { name: 'Hardware requests' }).waitFor();

    // A click on a drawn hit line selects its rule.
    const hit = svg.locator('g[data-rule-id="rule-3"] path.topology-edge-hit').first();
    await hit.evaluate(el => el.scrollIntoView({ block: 'center', inline: 'center' }));
    const point = await hit.evaluate(el => {
      const path = el as unknown as { getTotalLength(): number; getPointAtLength(n: number): { x: number; y: number };
        getScreenCTM(): { a: number; d: number; e: number; f: number }; ownerDocument: { elementFromPoint(x: number, y: number): unknown } };
      const p = path.getPointAtLength(path.getTotalLength() / 2);
      const m = path.getScreenCTM();
      const x = m.a * p.x + m.e;
      const y = m.d * p.y + m.f;
      return { x, y, onLine: path.ownerDocument.elementFromPoint(x, y) === el };
    });
    assert.ok(point.onLine, 'the middle of the hit line is the line');
    await page.mouse.click(point.x, point.y);
    await details.getByRole('heading', { name: 'Platform operations' }).waitFor();
    assert.deepEqual(await pressed(), [await chip('Platform operations').getAttribute('aria-label')]);

    // Keyboard: Enter on a chip moves the focus to the details, Escape returns it; ArrowLeft and ArrowRight walk the lines.
    await chip('Service desk incidents').focus();
    await page.keyboard.press('Enter');
    await until(async () => (await details.evaluate(el => el === el.ownerDocument.activeElement)), 'the focus in the details region');
    await details.getByRole('heading', { name: 'Service desk incidents' }).waitFor();
    await page.keyboard.press('Escape');
    await until(async () => (await focusedId()) === (await chip('Service desk incidents').getAttribute('id')), 'the focus back on the chip');
    assert.deepEqual(await pressed(), []);
    await page.keyboard.press('ArrowLeft');
    await until(async () => (await focusedId()).startsWith('topo-end'), 'the focus on a Jira endpoint');
    assert.match((await focused.getAttribute('aria-label')) ?? '', /^Jira project SD/);
    await page.keyboard.press('ArrowRight');
    await until(async () => (await focusedId()).startsWith('topo-rule'), 'the focus back on a chip');
    assert.equal(await tabStops(), 1, 'exactly one tab stop after moving');
    assert.equal(await map.locator('button[tabindex="0"]').evaluate(el => el === el.ownerDocument.activeElement), true, 'the tab stop is the focused element');

    // Zoom and the text alternative.
    const zoom = map.getByRole('group', { name: 'Map zoom' });
    await zoom.getByRole('button', { name: 'Zoom out' }).click();
    await zoom.getByText('75%', { exact: true }).waitFor();
    await zoom.getByRole('button', { name: 'Reset zoom' }).click();
    await zoom.getByText('100%', { exact: true }).waitFor();
    await map.getByRole('button', { name: 'Show as table' }).click();
    const table = map.getByRole('region', { name: 'Sync rules as a table' });
    await table.waitFor();
    assert.equal(await table.locator('tbody tr').count(), 3, 'one table row per rule');
    await map.getByRole('button', { name: 'Hide table' }).click();
    await table.waitFor({ state: 'hidden' });

    // The map made no request of its own (only the dashboard's timer polls); checked before the rule editor opens, which loads its own data.
    const timer = new Set(['/api/stats', '/api/health/details']);
    const stray = smoke.requests.slice(firstRequest).map(r => r.path.split('?')[0]).filter(p => !timer.has(p));
    assert.deepEqual(stray, [], 'requests the map sent');

    // The two buttons of a rule's details: the editor (closed unchanged) and the Synced issues page of that rule.
    const wizard = d.dialog('wizard-dialog');
    await chip('Service desk incidents').click();
    await details.getByRole('button', { name: exactName('Edit rule') }).click();
    await expectOpen(wizard, 'rule editor from the map');
    await smoke.settle();
    await wizard.getByRole('button', { name: 'Close wizard' }).click();
    await expectClosed(wizard, 'rule editor from the map');

    // Filters are shared by both views.
    await search.fill('Hardware');
    await until(async () => (await map.locator('[id^="topo-rule"]').count()) === 1, 'one chip for the search');
    await chip('Hardware requests').waitFor();
    await view.getByRole('radio', { name: exactName('List') }).click();
    await until(async () => (await rows.filter({ visible: true }).count()) === 1, 'one rule in the list');
    assert.match(await rows.filter({ visible: true }).first().innerText(), /Hardware requests/);
    assert.equal(await search.inputValue(), 'Hardware', 'the search box keeps its text');
    await search.fill('no such rule anywhere');
    await noMatch.waitFor();
    await view.getByRole('radio', { name: exactName('Map') }).click();
    await noMatch.waitFor();
    assert.equal(await map.count(), 0, 'no map when no rule matches');
    await view.getByRole('radio', { name: exactName('List') }).click();
    await noMatch.waitFor();
    await d.button('Clear filters').first().click();
    await until(async () => (await rows.count()) === 3, 'all rules after Clear filters');
    assert.equal(await search.inputValue(), '');

    // At 390 px the map is drawn inside its own scroll area and the page does not scroll sideways.
    await view.getByRole('radio', { name: exactName('Map') }).click();
    await map.waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    try {
      await map.getByRole('heading', { name: /^3 rules between/ }).waitFor();
      const overflow = await page.locator('html').evaluate(html => html.scrollWidth - html.clientWidth);
      assert.ok(overflow <= 1, `the page scrolls sideways by ${overflow}px at 390 px`);
      await chip('Service desk incidents').click();
      await details.getByRole('heading', { name: 'Service desk incidents' }).waitFor();
    } finally {
      await page.setViewportSize({ width: 1280, height: 900 });
    }

    // Show synced pairs opens Synced issues with the rule chip; back on the tab, the map is still the saved view.
    await details.getByRole('button', { name: exactName('Show synced pairs') }).click();
    await main.locator('h1').filter({ hasText: exactName('Synced issues') }).waitFor();
    await main.getByText('Rule:', { exact: false }).filter({ hasText: 'Service desk incidents' }).filter({ visible: true }).first().waitFor();
    await d.gotoTab('Sync rules');
    await view.getByRole('radio', { name: exactName('List') }).click();
    await rows.first().waitFor();
    assert.equal(await map.count(), 0, 'the list replaces the map');
  });

  await smoke.step(t, 'Overview: collapsed Sync rules expand, chart range and a tooltip on hover', async () => {
    await d.gotoTab('Overview');
    const rulesToggle = main.getByRole('button', { name: /^Sync rules/ });
    assert.equal(await rulesToggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await main.getByText('Hardware requests').filter({ visible: true }).count(), 0);
    await rulesToggle.click();
    await main.getByText('Hardware requests').filter({ visible: true }).first().waitFor();
    await main.getByRole('group', { name: 'Activity period' }).getByRole('button', { name: exactName('30 days') }).click();
    await smoke.settle();
    const plot = main.getByRole('group', { name: /Use the left and right arrow keys/ }).filter({ visible: true }).first();
    const card = plot.locator('xpath=ancestor::section[1]');
    const before = await card.innerText();
    const box = await plot.boundingBox();
    assert.ok(box, 'the chart has a box');
    await page.mouse.move(box.x + box.width - 4, box.y + box.height / 2, { steps: 4 });
    await until(async () => (await card.innerText()) !== before, 'the chart tooltip');
  });

  await smoke.step(t, 'tab, collapsed rail, theme, chart range, expanded Overview rules, Sync rules Map view, log view and Auto-refresh survive a reload', async () => {
    // Collapsed rail and light theme are still set from the steps before.
    await d.gotoTab('Sync rules');
    await main.getByRole('radiogroup', { name: 'Sync rules view' }).getByRole('radio', { name: exactName('Map') }).click();
    await d.gotoTab('Activity logs');
    await main.getByRole('radiogroup', { name: 'Log view' }).getByRole('radio', { name: exactName('Timeline') }).click();
    await main.getByRole('checkbox', { name: 'Auto-refresh' }).uncheck();
    await smoke.settle();
    await page.reload();
    const load = smoke.loads;
    await main.locator('h1').filter({ hasText: exactName('Activity logs') }).waitFor();
    await main.getByRole('radiogroup', { name: 'Log view' }).getByRole('radio', { name: exactName('Timeline') })
      .and(page.locator('[aria-checked="true"]')).waitFor();
    assert.equal(await main.getByRole('checkbox', { name: 'Auto-refresh' }).isChecked(), false);
    assert.equal(await d.theme(), 'light');
    await d.sidebar.getByRole('button', { name: 'Expand sidebar' }).waitFor();
    await d.gotoTab('Overview');
    await main.getByRole('group', { name: 'Activity period' }).getByRole('button', { name: exactName('30 days') })
      .and(page.locator('[aria-pressed="true"]')).waitFor();
    await main.getByText('Hardware requests').filter({ visible: true }).first().waitFor();
    await smoke.settle();
    assert.equal(smoke.requestsOfLoad(load).filter(r => r.path === '/api/session').length, 1, 'one session request after the reload');
    // The Map view was saved with the page state; back to List so nothing later opens the map.
    await d.gotoTab('Sync rules');
    const view = main.getByRole('radiogroup', { name: 'Sync rules view' });
    await view.getByRole('radio', { name: exactName('Map') }).and(page.locator('[aria-checked="true"]')).waitFor();
    await main.locator('section[aria-labelledby="topology-heading"]').waitFor();
    await view.getByRole('radio', { name: exactName('List') }).click();
    await view.getByRole('radio', { name: exactName('List') }).and(page.locator('[aria-checked="true"]')).waitFor();
  });

  await smoke.step(t, 'Sync rules folders and tags: folder bar and counts, tag filter, chips, Clear filters, "Folder and tags" save and New folder cancel', async () => {
    await d.gotoTab('Sync rules', 'Hardware requests');
    const rows = main.locator('ul[aria-label="Integration rules"] > li');
    const folders = main.getByRole('radiogroup', { name: 'Folders' });
    const folder = (label: string, count: number) => folders.getByRole('radio', { name: new RegExp(`${label}\\s+${count}$`) });
    const checked = (radio: Locator) => radio.and(page.locator('[aria-checked="true"]'));
    const shown = async (...names: string[]) => {
      await until(async () => (await rows.count()) === names.length, `${names.length} rule rows`);
      for (const name of names) assert.equal(await rows.filter({ hasText: name }).count(), 1, name);
    };
    const tag = main.locator('#rules-tag');

    for (const [label, count] of [['All rules', 3], ['No folder', 1], ['Operations', 1], ['Support', 1]] as const) await folder(label, count).waitFor();
    await checked(folder('All rules', 3)).waitFor();
    await main.getByRole('button', { name: exactName('Rename folder') }).waitFor({ state: 'hidden' });
    await main.getByRole('button', { name: exactName('Delete folder') }).waitFor({ state: 'hidden' });

    await folder('Operations', 1).click();
    await checked(folder('Operations', 1)).waitFor();
    await shown('Service desk incidents');
    await main.getByRole('button', { name: exactName('Rename folder') }).waitFor();
    await main.getByRole('button', { name: exactName('Delete folder') }).waitFor();
    await folder('No folder', 1).click();
    await shown('Platform operations');
    await main.getByRole('button', { name: exactName('Rename folder') }).waitFor({ state: 'hidden' });
    await folder('Support', 1).click();
    await shown('Hardware requests');
    await folder('All rules', 3).click();
    await shown('Service desk incidents', 'Hardware requests', 'Platform operations');
    assert.deepEqual(await tag.locator('option').allInnerTexts(), ['All tags', 'eu (1)', 'prod (2)']);

    // The tag filter, then a chip on a card; Clear filters resets the folder, the tag and the rest.
    await tag.selectOption({ label: 'prod (2)' });
    await shown('Service desk incidents', 'Hardware requests');
    await folder('Support', 1).click();
    await shown('Hardware requests');
    await main.getByRole('button', { name: exactName('Clear filters') }).first().click();
    await shown('Service desk incidents', 'Hardware requests', 'Platform operations');
    assert.equal(await tag.inputValue(), '');
    await checked(folder('All rules', 3)).waitFor();
    await rows.filter({ hasText: 'Service desk incidents' }).getByRole('button', { name: 'Show rules tagged eu' }).click();
    await shown('Service desk incidents');
    assert.equal(await tag.inputValue(), 'eu');
    await main.getByRole('button', { name: exactName('Clear filters') }).first().click();
    await shown('Service desk incidents', 'Hardware requests', 'Platform operations');

    // "Folder and tags" of one rule: a typed tag is added by a comma, Save sends one PUT and the card shows the result.
    const organize = d.dialog('rule-organize-dialog');
    await rows.filter({ hasText: 'Hardware requests' }).getByRole('button', { name: /^Folder and tags of / }).click();
    await expectOpen(organize, 'Folder and tags');
    assert.equal(await d.onTop(organize.getByRole('button', { name: exactName('Cancel') })), true);
    await organize.locator('#rule-organize-folder').selectOption({ label: 'Operations' });
    await organize.locator('#rule-organize-tags').pressSequentially('Night Shift,', { delay: 20 });
    await organize.getByRole('button', { name: 'Remove tag night shift' }).waitFor();
    await organize.locator('#rule-organize-tags').pressSequentially('x'.repeat(33), { delay: 5 });
    await organize.locator('#rule-organize-tags').press('Enter');
    await organize.getByRole('alert').filter({ hasText: 'Rule tags must be at most 32 characters' }).waitFor();
    await organize.locator('#rule-organize-tags').fill('');
    const put = page.waitForRequest(r => r.method() === 'PUT' && new URL(r.url()).pathname === '/api/integrations/rule-2/organization');
    await smoke.userAction([/^PUT \/api\/integrations\/rule-2\/organization$/], async () => {
      await organize.getByRole('button', { name: exactName('Save') }).click();
      await expectClosed(organize, 'Folder and tags');
    });
    const body = (await put).postDataJSON();
    assert.deepEqual([typeof body.folderId, body.tags], ['string', ['night shift', 'prod']]);
    await folder('Operations', 2).waitFor();
    await rows.filter({ hasText: 'Hardware requests' }).getByRole('button', { name: 'Show rules tagged night shift' }).waitFor();
    assert.deepEqual(await tag.locator('option').allInnerTexts(), ['All tags', 'eu (1)', 'night shift (1)', 'prod (2)']);

    // New folder: the dialog opens, a Cancel sends nothing; at 390 px it fits the screen.
    const dialog = d.dialog('rule-folder-dialog');
    await main.getByRole('button', { name: exactName('New folder') }).click();
    await expectOpen(dialog, 'New folder');
    await dialog.locator('#rule-folder-name').fill('Smoke folder');
    await page.setViewportSize({ width: 390, height: 844 });
    try {
      const box = (await dialog.locator('form').boundingBox())!;
      assert.ok(box.x >= 0 && box.x + box.width <= 390, 'the folder dialog fits the screen');
      await dialog.getByRole('button', { name: exactName('Cancel') }).click();
      await expectClosed(dialog, 'New folder');
      const overflow = await page.locator('html').evaluate(html => html.scrollWidth - html.clientWidth);
      assert.ok(overflow <= 1, `the Sync rules page scrolls sideways by ${overflow}px at 390 px`);
    } finally {
      await page.setViewportSize({ width: 1280, height: 900 });
    }
    assert.equal(await main.getByText('Smoke folder').count(), 0, 'nothing was created');
  });

  // Last, because they save: the steps before count the seeded rules and targets.
  await smoke.step(t, 'the rule editor offers the Freshservice workspaces, asks for the lists of the chosen one, and keeps the saved choice', async () => {
    const wizard = d.dialog('wizard-dialog');
    const workspace = wizard.locator('#wizard-fresh-workspace');
    const edit = async () => {
      await main.locator('ul[aria-label="Integration rules"] > li').filter({ hasText: 'Hardware requests' })
        .getByRole('button', { name: exactName('Edit') }).click();
      await expectOpen(wizard, 'rule editor');
      await workspace.waitFor();
      await smoke.settle();
    };

    await d.gotoTab('Sync rules', 'Hardware requests');
    await edit();
    assert.deepEqual(await workspace.locator('option').allInnerTexts(), ['Primary workspace (IT)', 'IT', 'HR']);
    assert.equal(await workspace.locator('option:checked').innerText(), 'Primary workspace (IT)');

    const metadata = page.waitForRequest(r => new URL(r.url()).pathname === '/api/fresh/metadata' && new URL(r.url()).searchParams.get('workspaceId') === '3');
    await workspace.selectOption({ label: 'HR' });
    assert.equal(new URL((await metadata).url()).searchParams.get('connectionId'), 'fresh-1');
    await smoke.settle();

    const request = page.waitForRequest(r => r.method() === 'POST' && new URL(r.url()).pathname === '/api/integrations');
    await smoke.userAction([/^POST \/api\/integrations$/], async () => {
      await wizard.getByRole('button', { name: /Save/ }).click();
      await expectClosed(wizard, 'saved rule editor');
    });
    assert.equal((await request).postDataJSON().freshWorkspaceId, 3);

    await edit();
    assert.equal(await workspace.locator('option:checked').innerText(), 'HR', 'the saved choice is shown');
    await wizard.getByRole('button', { name: 'Close wizard' }).click();
    await expectClosed(wizard, 'unchanged rule editor');
  });

  await smoke.step(t, 'the rule editor offers company and product on a Freshdesk connection only, and keeps the saved choice', async () => {
    const wizard = d.dialog('wizard-dialog');
    const connection = wizard.locator('#wizard-fresh-connection');
    const company = wizard.locator('#wizard-fresh-company');
    const product = wizard.locator('#wizard-fresh-product');
    const chosen = (select: Locator) => select.locator('option:checked').innerText();
    const edit = async () => {
      await main.locator('ul[aria-label="Integration rules"] > li').filter({ hasText: 'Hardware requests' })
        .getByRole('button', { name: exactName('Edit') }).click();
      await expectOpen(wizard, 'rule editor');
      await smoke.settle();
    };

    await d.gotoTab('Sync rules', 'Hardware requests');
    await edit();
    assert.deepEqual([await company.isVisible(), await product.isVisible()], [false, false], 'hidden on Freshservice');

    await connection.selectOption('desk-1');
    await company.waitFor();
    await product.waitFor();
    await smoke.settle();
    assert.deepEqual(await company.locator('option').allInnerTexts(), ['None', 'Acme', 'Globex']);
    assert.deepEqual(await product.locator('option').allInnerTexts(), ['None', 'Alpha', 'Beta']);
    await company.selectOption({ label: 'Globex' });
    await product.selectOption({ label: 'Beta' });

    const request = page.waitForRequest(r => r.method() === 'POST' && new URL(r.url()).pathname === '/api/integrations');
    await smoke.userAction([/^POST \/api\/integrations$/], async () => {
      await wizard.getByRole('button', { name: /Save/ }).click();
      await expectClosed(wizard, 'saved rule editor');
    });
    const saved = (await request).postDataJSON();
    assert.deepEqual([saved.freshConnectionId, saved.freshCompanyId, saved.freshProductId], ['desk-1', 32, 42]);

    await edit();
    assert.deepEqual([await chosen(company), await chosen(product)], ['Globex', 'Beta'], 'the saved choice is shown');
    await wizard.getByRole('button', { name: 'Close wizard' }).click();
    await expectClosed(wizard, 'unchanged rule editor');
  });

  await smoke.step(t, 'field condition: added in the field settings, shown as a badge, moved with its row and saved, also at 390 px', async () => {
    const wizard = d.dialog('wizard-dialog');
    const settings = d.dialog('field-settings-dialog');
    const rows = wizard.getByRole('group', { name: /^Field mapping \d+$/ });
    const badge = wizard.getByRole('button', { name: /^Conditional: / });
    const edit = async () => {
      await main.locator('ul[aria-label="Integration rules"] > li').filter({ hasText: 'Service desk incidents' })
        .getByRole('button', { name: exactName('Edit') }).click();
      await expectOpen(wizard, 'rule editor');
      await smoke.settle();
      await wizard.locator('button').filter({ hasText: 'Field mappings' }).first().click();
      await smoke.settle();
    };

    await d.gotoTab('Sync rules', 'Hardware requests');
    await edit();
    await wizard.getByRole('button', { name: exactName('Add field mapping') }).click();
    const added = rows.nth(1);
    await added.getByText('Select Jira Field').click();
    await added.getByRole('button', { name: /^Summary/ }).click();
    await added.getByText('Select Freshworks Field').click();
    await added.getByPlaceholder('Type option name').filter({ visible: true }).fill('cf_note');
    await added.getByRole('button', { name: /Use custom key: cf_note/ }).click();
    assert.equal(await badge.count(), 0);

    await rows.first().getByTitle('Configure field lifecycle, defaults and value mappings').click();
    await expectOpen(settings, 'field settings');
    const jira = settings.getByRole('group', { name: /^Jira → Freshservice: only when/ });
    await settings.getByRole('group', { name: /^Freshservice → Jira: only when/ }).waitFor();
    await jira.getByRole('button', { name: exactName('+ condition') }).click();
    // A condition without a field keeps the dialog open.
    await settings.getByRole('button', { name: exactName('Save Settings') }).click();
    await settings.getByRole('alert').filter({ hasText: 'has a condition without a field' }).waitFor();
    await expectOpen(settings, 'field settings with an incomplete condition');
    await jira.getByRole('button', { name: exactName('Field') }).click();
    await jira.getByPlaceholder('Type field name').fill('labels');
    await jira.getByRole('button', { name: /Use custom key: labels/ }).click();
    await jira.getByLabel('Condition value').fill(' vip ');
    await jira.getByRole('button', { name: exactName('+ group') }).click();
    await jira.getByRole('button', { name: exactName('Remove group') }).click();
    await smoke.settle();
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      const overflow = await settings.evaluate(el => Math.max(...[el, ...el.querySelectorAll('div, p')].map((node: any) => node.clientWidth ? node.scrollWidth - node.clientWidth : 0)));
      assert.ok(overflow <= 1, `the field settings scroll sideways by ${overflow}px at ${width} px`);
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await settings.getByRole('button', { name: exactName('Save Settings') }).click();
    await expectClosed(settings, 'field settings');

    const text = 'Conditional: Jira → Freshservice: only when labels CONTAINS "vip"';
    assert.equal(await badge.getAttribute('aria-label'), text);
    assert.equal(await rows.first().getByRole('button', { name: 'Move field mapping row 1 up' }).isDisabled(), true);
    // The row moves with its settings, and the focus follows it.
    await rows.first().getByRole('button', { name: 'Move field mapping row 1 down' }).press('Enter');
    await rows.nth(1).getByRole('button', { name: text }).waitFor();
    await until(() => rows.nth(1).getByRole('button', { name: 'Move field mapping row 2 up' }).evaluate(el => el === el.ownerDocument.activeElement), 'the focus on the moved row');
    assert.equal(await rows.first().getByRole('button', { name: /^Conditional/ }).count(), 0);
    await rows.first().getByText('(summary)').waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    const overflow = await wizard.locator('#wizard-field-row-1').evaluate(el => el.scrollWidth - el.clientWidth);
    assert.ok(overflow <= 1, `the field row overflows by ${overflow}px at 390 px`);
    await page.setViewportSize({ width: 1280, height: 900 });

    const request = page.waitForRequest(r => r.method() === 'POST' && new URL(r.url()).pathname === '/api/integrations');
    await smoke.userAction([/^POST \/api\/integrations$/], async () => {
      await wizard.getByRole('button', { name: /Save/ }).click();
      await expectClosed(wizard, 'saved rule editor');
    });
    const sent = (await request).postDataJSON().fieldMappings;
    assert.deepEqual(sent.map((row: any) => [row.jiraField, row.freshField, row.condition]), [
      ['summary', 'cf_note', undefined],
      ['customfield_10010', 'category', { jiraFilters: [{ field: 'labels', operator: 'CONTAINS', value: 'vip' }] }],
    ]);

    await edit();
    await rows.nth(1).getByRole('button', { name: text }).waitFor();
    await wizard.getByRole('button', { name: 'Close wizard' }).click();
    await expectClosed(wizard, 'unchanged rule editor');
  });
});

test('dashboard smoke with a token: sign-in, expired session and credentials that cannot be read', RUN_TIMEOUT, async t => {
  // Without SETTINGS_ENCRYPTION_KEY the seeded connections and alert destinations cannot be read.
  const smoke = await open(t, { MANAGEMENT_API_TOKEN: TOKEN }, 'light');
  const d = dashboard(smoke);
  const { page, main } = d;
  const login = '/api/login';

  await smoke.step(t, '/login: light before the first paint, the expired banner, a wrong token and a sign-in', async () => {
    await page.goto(smoke.base + '/login');
    assert.equal(await smoke.themeAtBody(), 'light');
    assert.equal(await page.locator('#expired-banner').isVisible(), false);
    await page.goto(smoke.base + '/login?expired=1');
    await page.locator('#expired-banner').waitFor();

    const sent = await smoke.userAction([new RegExp(`^POST ${login}$`)], async () => {
      await page.locator('#token').fill('wrong-' + TOKEN);
      await page.getByRole('button', { name: 'Sign in' }).click();
      await page.locator('#login-error').filter({ hasText: /\S/ }).waitFor();
    }, [{ method: 'POST', path: new RegExp(`^${login}$`), status: 401 }]);
    assert.deepEqual(sent, [`POST ${login}`]);

    await smoke.userAction([new RegExp(`^POST ${login}$`)], async () => {
      await page.locator('#token').fill(TOKEN);
      await page.getByRole('button', { name: 'Sign in' }).click();
      await page.waitForURL(url => new URL(url).pathname === '/');
      await main.locator('h1').filter({ hasText: /\S/ }).first().waitFor();
    });
    assert.equal(await smoke.themeAtBody(), 'light', 'the dashboard is light before the first paint');
    assert.equal(smoke.requestsOfLoad(smoke.loads).filter(r => r.path === '/api/session').length, 1);
  });

  await smoke.step(t, 'connections and alert destinations that cannot be read are listed with their reason', async () => {
    await d.gotoTab('Connections', 'Smoke Freshservice');
    const unreadable = main.getByText('Configuration cannot be read', { exact: true }).filter({ visible: true });
    await until(async () => (await unreadable.count()) === 4, 'four connections that cannot be read');
    assert.equal(await main.getByRole('button', { name: exactName('Test') }).filter({ visible: true }).count(), 0, 'no Test button');
    await main.getByRole('button', { name: 'Replace the configuration of connection Smoke Jira' }).click();
    await expectOpen(d.dialog('connection-dialog'), 'Replace configuration');
    await d.dialog('connection-dialog').getByText('cannot be read', { exact: false }).first().waitFor();
    assert.equal(await d.dialog('connection-dialog').locator('#connection-name').inputValue(), 'Smoke Jira', 'only the name is filled in');
    await d.dialog('connection-dialog').getByRole('button', { name: 'Close dialog' }).first().click();
    await expectClosed(d.dialog('connection-dialog'), 'Replace configuration');

    await d.gotoTab('Notifications');
    await main.getByRole('button', { name: 'Discard saved destinations' }).waitFor();
    assert.equal(await main.getByRole('button', { name: exactName('Add destination') }).isDisabled(), true);
  });

  await smoke.step(t, 'Log out returns to /login without the expired banner', async () => {
    const sent = await smoke.userAction([/^POST \/api\/logout$/], async () => {
      await d.sidebar.getByRole('button', { name: 'Log out' }).click();
      await page.waitForURL(url => new URL(url).pathname === '/login');
    });
    assert.deepEqual(sent, ['POST /api/logout'], 'Log out ends the session on the server');
    assert.equal(await page.locator('#expired-banner').isVisible(), false);
  });

  await smoke.step(t, 'a deleted session cookie redirects once to /login?expired=1', async () => {
    await smoke.userAction([new RegExp(`^POST ${login}$`)], async () => {
      await page.locator('#token').fill(TOKEN);
      await page.getByRole('button', { name: 'Sign in' }).click();
      await page.waitForURL(url => new URL(url).pathname === '/');
    });
    await smoke.settle();
    const before = smoke.loads;
    await smoke.expecting([{ method: 'GET', path: /^\/api\//, status: 401 }], async () => {
      await smoke.context.clearCookies();
      await page.waitForURL(url => new URL(url).pathname === '/login' && new URL(url).search === '?expired=1', { timeout: 10_000 });
      await page.locator('#expired-banner').waitFor();
      await page.waitForTimeout(4_500); // a second redirect would come with the next poll tick
    });
    assert.equal(smoke.loads - before, 1, 'one redirect');
  });
});
