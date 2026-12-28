// Finds the installed providers.
//
// A user can add providers as files in <plugin data>/providers/<id>.mjs.
// Repositories cannot add providers, because a provider runs a program with the user's rights.
// docs/providers.md describes the interface.

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import claude from './claude.mjs';
import codex from './codex.mjs';

const BUILT_IN = { claude, codex };
const ROLES = ['boss', 'scout', 'specialist', 'reviewer'];

/** Returns the problems that stop a provider from loading. */
export function checkProvider(provider, file) {
  const problems = [];
  if (!provider || typeof provider !== 'object') return [`${file} has no default export.`];
  if (!/^[a-z][a-z0-9-]*$/.test(provider.id || '')) problems.push('id must use lowercase letters, digits and hyphens.');
  if (Object.hasOwn(BUILT_IN, provider.id)) problems.push(`The id "${provider.id}" is taken. Remove the duplicate provider file.`);
  if (!Array.isArray(provider.roles) || !provider.roles.length || provider.roles.some((r) => !ROLES.includes(r))) problems.push(`roles must list one or more of: ${ROLES.join(', ')}.`);
  for (const name of ['acceptsModel', 'command', 'parse']) if (typeof provider[name] !== 'function') problems.push(`${name} must be a function.`);
  return problems.map((problem) => `${file}: ${problem}`);
}

/** Returns { providers, problems }. A faulty provider is reported and left out. */
export async function loadProviders(dataDir) {
  const providers = { ...BUILT_IN };
  const problems = [];
  const dir = join(dataDir, 'providers');
  for (const name of existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith('.mjs')).sort() : []) {
    try {
      const provider = (await import(pathToFileURL(join(dir, name)).href)).default;
      const found = checkProvider(provider, name);
      if (found.length) problems.push(...found);
      else providers[provider.id] = provider;
    } catch (error) {
      problems.push(`${name} did not load. ${error.message}`);
    }
  }
  return { providers, problems };
}
