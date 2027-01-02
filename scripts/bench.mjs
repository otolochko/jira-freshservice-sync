import { execFileSync, fork } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import v8 from 'node:v8';

// The cases and the seed import dist/, so they are imported only after the runner has checked that it exists.
const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');
const CHILD_TIMEOUT_MS = 5 * 60_000;
const BYTES_PER_LINK = 40 * 1024;
/** The finished jobs do not grow with the links. */
const FIXED_BYTES = 400 * 1024 * 1024;
const FILESYSTEMS = { 0xef53: 'ext4', 0x9123683e: 'btrfs', 0x58465342: 'xfs', 0x01021994: 'tmpfs', 0x794c7630: 'overlayfs', 0x2fc12fc1: 'zfs' };

let activeChild = null;

/** The options of the command line; throws on an unknown one or a size that is not a positive integer. */
export function parseBenchArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: { links: { type: 'string', default: '10000,100000,1000000' }, only: { type: 'string' }, dir: { type: 'string' }, reuse: { type: 'boolean', default: false } },
  });
  const sizes = values.links.split(',').map(Number);
  if (!sizes.every(size => Number.isSafeInteger(size) && size > 0)) throw new Error('--links takes positive integers separated by commas');
  return {
    sizes,
    // Case names contain `?` and parentheses, so a name given as it is counts too.
    only: values.only ? name => name === values.only || new RegExp(values.only).test(name) : () => true,
    dir: values.dir ? path.resolve(values.dir) : path.join(ROOT, '.artifacts/bench'),
    reuse: values.reuse,
  };
}

/** Milliseconds with about two significant digits below 10, whole numbers above. */
export function formatMs(ms) {
  if (ms < 0.995) return ms.toFixed(2);
  if (ms < 9.95) return ms.toFixed(1);
  return Math.round(ms).toLocaleString('en-US');
}

const row = cells => `| ${cells.map(cell => String(cell).replaceAll('|', '\\|')).join(' | ')} |`;
const table = (head, rows) => [row(head), row(head.map((_, i) => i ? '---:' : '---')), ...rows.map(row), ''].join('\n');

/** The markdown of a results.json: one table per group and one of the peak memory. A failed case shows its status. */
export function renderMarkdown({ startedAt, environment, sizes, results }) {
  const count = links => links.toLocaleString('en-US');
  const columns = sizes.map(size => size.links);
  const names = [...new Set(results.map(result => result.name))];
  const find = (name, links) => results.find(result => result.name === name && result.links === links);
  const cells = (name, links, values) => {
    const result = find(name, links);
    return result?.status === 'ok' ? values(result) : values(null).map(() => result?.status ?? '-');
  };
  const output = ['# Benchmark results', '', `Started ${startedAt}`, '',
    table(['environment', 'value'], Object.entries(environment)),
    table(['links', 'seed, s', 'steady, MB', 'backlog, MB'], sizes.map(size => [count(size.links),
      size.seedMs === null ? 'reused' : (size.seedMs / 1000).toFixed(1), Math.round(size.steadyBytes / 1048576), Math.round(size.backlogBytes / 1048576)]))];
  for (const group of new Set(results.map(result => result.group))) {
    const stall = group === 'Polling';
    const head = columns.flatMap(links => [`${count(links)} median`, `${count(links)} p95`, ...(stall ? [`${count(links)} stall`] : [])]);
    const rows = names.filter(name => results.some(result => result.name === name && result.group === group)).map(name => [name,
      ...columns.flatMap(links => cells(name, links, result => [
        result && formatMs(result.medianMs), result && formatMs(result.p95Ms),
        ...(stall ? [result && (result.stallMs === undefined ? '-' : formatMs(result.stallMs))] : [])]))]);
    output.push(`## ${group}, ms`, '', table(['case', ...head], rows));
  }
  output.push('## Peak RSS, MB', '', table(['case', ...columns.map(count)],
    names.map(name => [name, ...columns.flatMap(links => cells(name, links, result => [result && Math.round(result.peakRssMb)]))])));
  return output.join('\n');
}

/**
 * Waits until a copy is on the disk, and puts it into the file cache in the place of its source. Without that a case also
 * measures the writing of its own copy, or reads a large copy from the disk.
 */
function settle(source, copy) {
  const fd = fs.openSync(copy, 'r+');
  try {
    fs.fsyncSync(fd);
    try {
      execFileSync('dd', [`if=${source}`, 'iflag=nocache', 'count=0'], { stdio: 'ignore' });
    } catch { /* no GNU dd: the source stays in the cache */ }
    const chunk = Buffer.allocUnsafe(1 << 24);
    while (fs.readSync(fd, chunk) > 0);
  } finally {
    fs.closeSync(fd);
  }
}

/** Calls `work` with a private copy of a database, `<source>.copy`, removed afterwards, also on SIGINT. */
export async function withWorkCopy(source, work) {
  const { removeDatabase } = await import('./bench-seed.mjs');
  const copy = `${source}.copy`;
  const interrupted = () => {
    activeChild?.kill('SIGKILL');
    removeDatabase(copy);
    process.exit(130);
  };
  process.once('SIGINT', interrupted);
  try {
    removeDatabase(copy);
    for (const suffix of ['', '-wal']) {
      if (!fs.existsSync(source + suffix)) continue;
      fs.copyFileSync(source + suffix, copy + suffix, fs.constants.COPYFILE_FICLONE);
      settle(source + suffix, copy + suffix);
    }
    return await work(copy);
  } finally {
    process.removeListener('SIGINT', interrupted);
    removeDatabase(copy);
  }
}

/**
 * Runs one case in its own process, so that peak memory and a crash belong to it. Resolves to the timings with status
 * 'ok', or to a status 'timeout', 'out of memory' or 'error' (with the last lines of stderr).
 */
export function runInChild(name, { timeoutMs = CHILD_TIMEOUT_MS, ...options }) {
  return new Promise(resolve => {
    const child = fork(SELF, ['--child'], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    activeChild = child;
    let stderr = '';
    let outOfMemory = false;
    let timedOut = false;
    let result = null;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stderr.on('data', chunk => {
      stderr += chunk;
      outOfMemory ||= stderr.includes('heap out of memory');
      stderr = stderr.slice(-20_000);
    });
    child.on('message', message => { result = message; });
    child.on('error', error => { stderr += `\n${error.message}`; });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      activeChild = null;
      if (result && code === 0) resolve({ ...result, status: 'ok' });
      else if (timedOut) resolve({ status: 'timeout' });
      else if (outOfMemory || signal === 'SIGABRT') resolve({ status: 'out of memory' });
      else resolve({ status: 'error', error: [`exit ${signal ?? code}`, ...stderr.split('\n').filter(Boolean).slice(0, 12)].join('\n') });
    });
    child.send({ name, ...options });
  });
}

/** Runs a case on a database; one that writes on a copy, and one that can run only once per database on up to three. */
async function measure(testCase, file, links, tooSlowMs) {
  const run = path => runInChild(testCase.name, { file: path, links });
  if (!testCase.writes) return run(file);
  const outcomes = [];
  do outcomes.push(await withWorkCopy(file, run));
  while (testCase.once && outcomes.length < 3 && outcomes.at(-1).medianMs < tooSlowMs);
  if (outcomes.length === 1 || outcomes.at(-1).status !== 'ok') return outcomes.at(-1);
  outcomes.sort((a, b) => a.medianMs - b.medianMs);
  const slowest = outcomes.at(-1).medianMs;
  return { ...outcomes[1], samples: outcomes.length, p95Ms: slowest, maxMs: slowest,
    ...(outcomes[1].stallMs !== undefined && { stallMs: Math.max(...outcomes.map(outcome => outcome.stallMs)) }) };
}

async function describeEnvironment(dir) {
  const require = createRequire(import.meta.url);
  const { default: Database } = await import('better-sqlite3');
  const memory = new Database(':memory:');
  const sqlite = memory.prepare('select sqlite_version() as version').get().version;
  memory.close();
  let commit = 'unknown';
  try {
    commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { /* not a git checkout */ }
  return {
    cpu: os.cpus()[0]?.model ?? 'unknown',
    'logical cores': os.cpus().length,
    'RAM, GB': Math.round(os.totalmem() / 1073741824),
    os: `${os.type()} ${os.release()}`,
    filesystem: FILESYSTEMS[fs.statfsSync(dir).type] ?? 'unknown',
    node: process.version,
    SQLite: sqlite,
    'better-sqlite3': require('better-sqlite3/package.json').version,
    'V8 heap limit, MB': Math.round(v8.getHeapStatistics().heap_size_limit / 1048576),
    app: require('../package.json').version,
    commit,
  };
}

/** Writes `results-<start>.json` and `.md`: a short run never replaces the numbers of another one. */
function writeReport(dir, report) {
  const name = path.join(dir, `results-${report.startedAt.replace(/[-:]|\.\d+/g, '')}`);
  fs.writeFileSync(`${name}.json`, `${JSON.stringify(report, null, 2)}\n`);
  fs.writeFileSync(`${name}.md`, renderMarkdown(report));
  return `${name}.md`;
}

async function main(argv) {
  const options = parseBenchArgs(argv);
  if (!fs.existsSync(path.join(ROOT, 'dist/db/database.js'))) throw new Error('dist/ is missing; run `npm run build` first');
  fs.mkdirSync(options.dir, { recursive: true });
  const { CASES, TOO_SLOW_MS } = await import('./bench-cases.mjs');
  const { canReuse, databasePaths, seedDatabases } = await import('./bench-seed.mjs');
  const cases = CASES.filter(testCase => options.only(testCase.name));
  if (!cases.length) throw new Error('--only matches no case');
  const largest = Math.max(...options.sizes);
  const present = Object.values(databasePaths(options.dir, largest)).reduce((sum, file) => sum + (fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0), 0);
  const disk = fs.statfsSync(options.dir);
  const needed = largest * BYTES_PER_LINK + FIXED_BYTES - present;
  if (disk.bavail * disk.bsize < needed) throw new Error(`${options.dir} needs ${Math.ceil(needed / 1048576)} MB free for this size`);

  const report = { startedAt: new Date().toISOString(), environment: await describeEnvironment(options.dir), sizes: [], results: [] };
  let reportFile;
  for (const links of options.sizes) {
    let files = databasePaths(options.dir, links);
    let seedMs = null;
    if (!options.reuse || !canReuse(files)) {
      console.log(`[${links}] seeding`);
      const start = performance.now();
      files = seedDatabases(options.dir, links);
      seedMs = performance.now() - start;
    }
    report.sizes.push({ links, seedMs, steadyBytes: fs.statSync(files.steady).size, backlogBytes: fs.statSync(files.backlog).size });
    for (const testCase of cases) {
      const outcome = await measure(testCase, files[testCase.state], links, TOO_SLOW_MS);
      report.results.push({ name: testCase.name, group: testCase.group, state: testCase.state, links, ...outcome });
      console.log(`[${links}] ${testCase.name}: ${outcome.status === 'ok'
        ? `median ${formatMs(outcome.medianMs)} ms, p95 ${formatMs(outcome.p95Ms)} ms (${outcome.samples} samples)` : outcome.status}`);
      if (outcome.status === 'error') {
        console.error(outcome.error);
        process.exitCode = 1;
      }
      reportFile = writeReport(options.dir, report);
    }
  }
  console.log(`\n${renderMarkdown(report)}\n${reportFile}`);
}

async function runChild() {
  process.once('message', async ({ name, ...options }) => {
    try {
      const { CASES, runCase } = await import('./bench-cases.mjs');
      const result = await runCase(CASES.find(testCase => testCase.name === name), options);
      process.send(result, () => process.exit(0));
    } catch (error) {
      console.error(error.stack);
      process.exit(1);
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  try {
    if (process.argv[2] === '--child') await runChild();
    else await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
