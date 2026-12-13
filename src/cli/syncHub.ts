#!/usr/bin/env node
// Entry point of the `sync-hub` command (package.json "bin"); the commands are in configCli.ts.
import { runCli } from './configCli.js';

process.exitCode = await runCli(process.argv.slice(2), {
  env: process.env,
  stdout: text => process.stdout.write(text),
  stderr: text => process.stderr.write(text)
});
