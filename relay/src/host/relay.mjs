#!/usr/bin/env node
// Entry point for Relay's hooks, and for the one command that external agents use.
//
//   node relay.mjs hook                         reads a hook event from stdin
//   node relay.mjs exec <data> <run> <attempt>  runs one task with an external agent

import { readFileSync } from 'node:fs';
import { runExternal } from './external.mjs';
import { handleHook } from './hooks.mjs';
import { openStore } from './store.mjs';

const [command, ...args] = process.argv.slice(2);
try {
  if (command === 'hook') {
    const output = await handleHook(JSON.parse(readFileSync(0, 'utf8')), openStore());
    if (output) process.stdout.write(JSON.stringify(output));
  } else if (command === 'exec' && args.length === 3) {
    const [data, run, attempt] = args;
    const result = await runExternal(run, attempt, openStore(data));
    process.stdout.write(result.error ? `Relay: ${result.error}\n` : 'Relay: the external agent finished.\n');
    process.exitCode = result.error ? 1 : 0;
  } else {
    process.stderr.write('Usage: relay.mjs hook | relay.mjs exec <data> <run> <attempt>\n');
    process.exitCode = 1;
  }
} catch (error) {
  // Exit code 2 refuses the tool call, so a fault in Relay never widens an agent's access.
  process.stderr.write(`Relay stopped because of an internal error: ${error.message}\n`);
  process.exitCode = 2;
}
