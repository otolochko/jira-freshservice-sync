import fs from 'node:fs/promises';
import axios, { isAxiosError, type AxiosInstance } from 'axios';
import type { IntegrationApplyItem, IntegrationApplyResponse, RuleChange } from '../types/index.js';

/**
 * `sync-hub config export|diff|apply` (JFSHD-165): declarative rule configuration from CI. A thin client of the
 * management API (GET /api/integrations/export, POST /api/integrations/apply/dry-run, POST /api/integrations/apply);
 * every rule, guard and write stays on the server.
 */

export const USAGE = `Usage: sync-hub config <command> [options]

Commands:
  export [file]   Write every integration rule to file (stdout when omitted or "-")
  diff <file>     Show what apply would change (exit 0: no changes, 2: changes, 1: error)
  apply <file>    Create or update the rules of file by slug, all or nothing

Options:
  --url <url>     Sync Hub base URL (default: SYNC_HUB_URL, else http://127.0.0.1:3000)
  -h, --help      Show this help

Environment:
  MANAGEMENT_API_TOKEN  Management API token, sent as a bearer token (never pass it as an argument)
  SYNC_HUB_URL          Sync Hub base URL
`;

/** Exit codes: success, failure (including usage errors and refused applies), and a diff that found changes. */
export const EXIT = { OK: 0, ERROR: 1, CHANGES: 2 } as const;

export interface CliIo {
  env: Record<string, string | undefined>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

/** A failure the CLI explains itself; `usage` adds the help text (a mistake in the arguments). */
class CliError extends Error {
  constructor(message: string, readonly usage = false) { super(message); }
}

/** Command, file and options of an argument list; throws CliError on anything it does not know. */
function parseArgs(argv: string[]): { help: boolean; command?: string; file?: string; url?: string } {
  const positional: string[] = [];
  let url: string | undefined;
  let help = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '-h' || arg === '--help') help = true;
    else if (arg === '--url') {
      url = argv[++index];
      if (!url) throw new CliError('--url needs a value', true);
    } else if (arg.startsWith('--url=')) url = arg.slice('--url='.length);
    else if (arg.startsWith('-') && arg !== '-') throw new CliError(`Unknown option ${arg}`, true);
    else positional.push(arg);
  }
  if (help) return { help };
  const [group, command, file, ...rest] = positional;
  if (group !== 'config') throw new CliError(group ? `Unknown command ${group}` : 'Missing command', true);
  if (!command || !['export', 'diff', 'apply'].includes(command)) throw new CliError(command ? `Unknown config command ${command}` : 'Missing config command', true);
  if (rest.length) throw new CliError(`Unexpected argument ${rest[0]}`, true);
  if (command !== 'export' && (!file || file === '-')) throw new CliError(`config ${command} needs a file`, true);
  return { help, command, file, url };
}

/**
 * The API client: bearer token from the environment, no redirects (they would carry the token elsewhere), statuses
 * handled by the caller. A refused URL is never echoed: it may carry credentials, and CI logs keep stderr. A query or
 * fragment is refused (Axios would append /api/... after it, so the request would go to /; an address copied from the
 * dashboard ends with its tab, #integrations), and the base URL is origin and path, so an empty ? or # is dropped.
 */
function apiClient(rawUrl: string, token: string | undefined): AxiosInstance {
  let base: URL;
  try { base = new URL(rawUrl); } catch { throw new CliError('Invalid Sync Hub URL: use http(s)://host[:port]'); }
  if (base.username || base.password) throw new CliError('The Sync Hub URL must not contain credentials; set MANAGEMENT_API_TOKEN instead');
  if (base.protocol !== 'http:' && base.protocol !== 'https:') throw new CliError('Invalid Sync Hub URL: use http:// or https://');
  if (base.search || base.hash) throw new CliError('Invalid Sync Hub URL: remove the ?query and #fragment');
  return axios.create({
    baseURL: `${base.origin}${base.pathname}`.replace(/\/+$/, ''),
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    maxRedirects: 0,
    timeout: 120_000,
    validateStatus: () => true
  });
}

/**
 * The parsed file, always a JSON object: Axios refuses to send a number or `true` and sends a string, `false` or `null`
 * as a form, so any other value would fail as a network error or HTTP 415 instead of naming the file.
 */
async function readConfigFile(file: string): Promise<object> {
  let text: string;
  try { text = await fs.readFile(file, 'utf8'); } catch (error: any) { throw new CliError(`Cannot read ${file}: ${error.code ?? error.message}`); }
  let body: unknown;
  try { body = JSON.parse(text); } catch (error: any) { throw new CliError(`${file} is not valid JSON: ${error.message}`); }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new CliError(`${file} is not an integration export: it must contain a JSON object`);
  return body;
}

/** A short, readable value of a changed setting: scalars as JSON, lists by what changed (order counts), objects as changed. */
function describeChange(change: RuleChange): string {
  if (change.added?.length || change.removed?.length) return `${change.added?.length ?? 0} added, ${change.removed?.length ?? 0} removed`;
  if (Array.isArray(change.before) && Array.isArray(change.after)) return 'reordered';
  const scalar = (value: unknown) => value === null ? '(none)' : typeof value === 'object' ? null : JSON.stringify(value);
  const before = scalar(change.before);
  const after = scalar(change.after);
  return before !== null && after !== null ? `${before} → ${after}` : 'changed';
}

const ACTION_MARK: Record<IntegrationApplyItem['action'], string> = { create: '+ create   ', update: '~ update   ', unchanged: '= unchanged' };

/** One block per rule of the plan: its action, slug and name, then each changed setting or the reason it is refused. */
function formatResults(results: IntegrationApplyItem[]): string {
  const lines: string[] = [];
  for (const item of results) {
    const version = item.version ? ` (v${item.version})` : '';
    lines.push(`${item.error ? '! refused  ' : ACTION_MARK[item.action]} ${item.slug}  ${JSON.stringify(item.name)}${version}`);
    if (item.error) lines.push(`    ${item.error}`);
    for (const change of item.changes) lines.push(`    ${change.label}: ${describeChange(change)}`);
  }
  return lines.length ? `${lines.join('\n')}\n` : '';
}

function errorText(status: number, data: unknown): string {
  const message = data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string' ? (data as { error: string }).error : null;
  return `HTTP ${status}${message ? `: ${message}` : ''}`;
}

/** Whether a response body is an apply result (also the body of its 409). */
function isApplyResponse(data: unknown): data is IntegrationApplyResponse {
  return Boolean(data && typeof data === 'object' && Array.isArray((data as IntegrationApplyResponse).results) && (data as IntegrationApplyResponse).summary);
}

/** Whether a response body is an integration export (a proxy or sign-in page can answer 200 too). */
function isExport(data: unknown): data is { format: string; version: number; integrations: unknown[] } {
  const body = data as { format?: unknown; version?: unknown; integrations?: unknown } | null;
  return Boolean(body && typeof body === 'object' && body.format === 'jira-fresh-sync-hub/integrations' && typeof body.version === 'number' &&
    Array.isArray(body.integrations));
}

async function exportCommand(api: AxiosInstance, file: string | undefined, io: CliIo): Promise<number> {
  const res = await api.get('/api/integrations/export');
  if (res.status !== 200) throw new CliError(`Export failed: ${errorText(res.status, res.data)}`);
  if (!isExport(res.data)) throw new CliError('Export failed: the response is not an integration export; check the Sync Hub URL');
  // No exportedAt: the same rules always give the same file, so a commit shows real changes only.
  const { format, version, integrations } = res.data;
  const text = `${JSON.stringify({ format, version, integrations }, null, 2)}\n`;
  if (!file || file === '-') {
    io.stdout(text);
  } else {
    try { await fs.writeFile(file, text); } catch (error: any) { throw new CliError(`Cannot write ${file}: ${error.code ?? error.message}`); }
    io.stderr(`Exported ${integrations.length} integration rules to ${file}\n`);
  }
  return EXIT.OK;
}

async function applyCommand(api: AxiosInstance, file: string, dryRun: boolean, io: CliIo): Promise<number> {
  const body = await readConfigFile(file);
  const res = await api.post(dryRun ? '/api/integrations/apply/dry-run' : '/api/integrations/apply', body);
  if (res.status === 409 && isApplyResponse(res.data)) {
    io.stdout(formatResults(res.data.results));
    io.stderr(`Error: ${res.data.error ?? 'the configuration cannot be applied'}\n`);
    return EXIT.ERROR;
  }
  const failed = `${dryRun ? 'Diff' : 'Apply'} failed`;
  if (res.status !== 200) throw new CliError(`${failed}: ${errorText(res.status, res.data)}`);
  if (!isApplyResponse(res.data)) throw new CliError(`${failed}: the response is not an apply result; check the Sync Hub URL`);
  const { summary, results } = res.data;
  io.stdout(formatResults(results));
  if (dryRun) {
    io.stdout(`Plan: ${summary.create} to create, ${summary.update} to update, ${summary.unchanged} unchanged.\n`);
    return summary.create + summary.update > 0 ? EXIT.CHANGES : EXIT.OK;
  }
  io.stdout(`Applied: ${summary.create} created, ${summary.update} updated, ${summary.unchanged} unchanged.\n`);
  return EXIT.OK;
}

/** Runs `sync-hub` with these arguments (without `node` and the script) and returns the exit code; never throws. */
export async function runCli(argv: string[], io: CliIo): Promise<number> {
  try {
    const args = parseArgs(argv);
    if (args.help) { io.stdout(USAGE); return EXIT.OK; }
    const api = apiClient(args.url ?? io.env.SYNC_HUB_URL ?? 'http://127.0.0.1:3000', io.env.MANAGEMENT_API_TOKEN?.trim() || undefined);
    if (args.command === 'export') return await exportCommand(api, args.file, io);
    return await applyCommand(api, args.file!, args.command === 'diff', io);
  } catch (error: any) {
    if (error instanceof CliError) {
      io.stderr(`${error.message}\n${error.usage ? `\n${USAGE}` : ''}`);
      return EXIT.ERROR;
    }
    // A transport failure: the code names the cause (ECONNREFUSED, a timeout), never the request or its headers.
    if (isAxiosError(error)) io.stderr(`Cannot reach Sync Hub: ${error.code ?? 'request failed'}\n`);
    else io.stderr(`sync-hub failed: ${error instanceof Error ? error.message : String(error)}\n`);
    return EXIT.ERROR;
  }
}
