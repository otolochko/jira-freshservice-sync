import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { loadSyncApp } from './helpers/dashboardHarness.js';

// The copy buttons of the dashboard (src/web/clipboard.ts). A page on plain HTTP has no navigator.clipboard: there the
// text is copied from a selected field. That Chrome really copies it is checked in src/tests/browser.

type Command = () => boolean;

/** A dashboard with a stand-in document that records what a copy does; `region` is the toast region's parent. */
function dashboard(navigator: object, command: Command = () => true) {
  const steps: string[] = [];
  class HTMLElement {
    constructor(readonly name: string) {}
    focus() { document.activeElement = this; steps.push(`focus ${this.name}`); }
  }
  class Field extends HTMLElement {
    value = '';
    readOnly = false;
    style: Record<string, string> = {};
    select() { steps.push(`select ${this.value}`); }
    remove() { steps.push('remove'); }
  }
  const node = (name: string) => Object.assign(new HTMLElement(name), { appendChild: (_field: Field) => { steps.push(`add to ${name}`); } });
  const button = new HTMLElement('button');
  const document = {
    hidden: false, documentElement: { classList: { contains: () => false } }, body: node('body'), activeElement: button as HTMLElement,
    createElement: () => new Field('field'),
    execCommand: (name: string) => { steps.push(name); return command(); },
  };
  const app = loadSyncApp(vm.createContext({
    localStorage: { getItem: () => null, setItem: () => {} }, document, navigator, HTMLElement,
    window: { location: { origin: 'http://sync-hub.test:3000', assign: () => {}, replace: () => {} }, addEventListener: () => {} },
    Headers, URL, console, setInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {},
    fetch: async () => { throw new Error('a copy sends nothing'); },
  }));
  app.$refs = { toastRegion: { parentNode: node('open dialog') } };
  const toasts = () => [...app.notifications].map((toast: { text: string; type: string }) => `${toast.type}: ${toast.text}`);
  return { app, steps, toasts, document, button, node };
}

test('the clipboard of a secure page gets the text; a refusal is reported and not worked around', async () => {
  const written: string[] = [];
  const allowed = dashboard({ clipboard: { writeText: async (text: string) => { written.push(text); } } });
  await allowed.app.copyToClipboard('marker-1', 'Marker copied');
  assert.deepEqual(written, ['marker-1']);
  assert.deepEqual(allowed.toasts(), ['success: Marker copied']);

  const refused = dashboard({ clipboard: { writeText: async () => { throw new Error('NotAllowedError'); } } });
  await refused.app.copyToClipboard('marker-1', 'Marker copied');
  assert.deepEqual(refused.toasts(), ['error: Failed to copy to clipboard']);
  assert.deepEqual([...allowed.steps, ...refused.steps], []);
});

test('on plain HTTP the text is copied from a field inside the topmost dialog, and the focus returns', async () => {
  const d = dashboard({});
  await d.app.copyToClipboard('marker-1', 'Marker copied');
  assert.deepEqual(d.steps, ['add to open dialog', 'focus field', 'select marker-1', 'copy', 'remove', 'focus button']);
  assert.equal(d.document.activeElement, d.button);
  assert.deepEqual(d.toasts(), ['success: Marker copied']);

  d.steps.length = 0;
  d.app.$refs = {};
  await d.app.copyToClipboard('marker-1');
  assert.equal(d.steps[0], 'add to body', 'without a toast region');
});

test('a copy the browser does not carry out is reported, and the field is removed', async () => {
  for (const command of [() => false, () => { throw new Error('not supported'); }] as Command[]) {
    const d = dashboard({}, command);
    await d.app.copyToClipboard('marker-1', 'Marker copied');
    assert.deepEqual(d.toasts(), ['error: Failed to copy to clipboard']);
    assert.deepEqual(d.steps.slice(-2), ['remove', 'focus button']);
  }
});

test('the diagnostic summary is copied on plain HTTP too, from a field in its own dialog', async () => {
  const d = dashboard({});
  const dialog = Object.assign(d.node('diagnostic dialog'), { open: false, showModal() { this.open = true; } });
  d.app.$refs = { diagnosticDialog: dialog };
  d.app.openDiagnostic('system', { kind: 'BACKUP_OVERDUE', severity: 'warning', message: 'Database backups are overdue' });
  await d.app.copyDiagnostic();
  assert.equal(d.app.diagnosticCopy, 'copied');
  assert.deepEqual(d.steps.slice(0, 3), ['add to diagnostic dialog', 'focus field', `select ${d.app.diagnosticText}`]);
});
