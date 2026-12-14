import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Locator } from 'playwright-core';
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

  await smoke.step(t, 'the rule, connection, import, history, preview and migration dialogs open and close', async () => {
    const rules = () => main.locator('ul[aria-label="Integration rules"] > li');
    const cases: Array<[tab: string, opener: () => Locator, id: string, close: string]> = [
      ['Sync rules', () => main.getByRole('button', { name: 'Import configuration' }), 'import-dialog', 'Close dialog'],
      ['Sync rules', () => rules().first().getByRole('button', { name: /^History of / }), 'rule-history-dialog', 'Close history'],
      ['Sync rules', () => rules().first().getByRole('button', { name: /^Preview / }), 'preview-dialog', 'Close preview'],
      ['Connections', () => main.getByRole('button', { name: /^Edit connection / }).first(), 'connection-dialog', 'Close dialog'],
      ['Connections', () => main.getByRole('button', { name: 'Add Jira connection' }), 'connection-dialog', 'Close dialog'],
      ['Bulk migration', () => main.getByRole('button', { name: exactName('Details') }).first(), 'migration-details-dialog', 'Close dialog'],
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

  await smoke.step(t, 'the rule editor: every stage of an existing and a new rule, field settings, and questions above it', async () => {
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

  await smoke.step(t, 'tab, collapsed rail, theme, chart range, expanded Overview rules, log view and Auto-refresh survive a reload', async () => {
    // Collapsed rail and light theme are still set from the steps before.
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
    await until(async () => (await unreadable.count()) === 2, 'two connections that cannot be read');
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
