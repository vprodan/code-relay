// Runs one task with an external agent through its provider adapter.
//
// The runner agent starts this with one approved Bash command, so Claude Code's permission
// rules apply. The external program enforces its own sandbox. Relay then compares the workspace
// before and after, and rejects the result when a file outside the task's scope changed.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import findingSchema from '../../schemas/finding.schema.json' with { type: 'json' };
import planSchema from '../../schemas/plan.schema.json' with { type: 'json' };
import resultSchema from '../../schemas/result.schema.json' with { type: 'json' };
import reviewSchema from '../../schemas/review.schema.json' with { type: 'json' };
import { coveredBy, isProtected } from '../core/paths.mjs';
import { validate } from '../core/schema.mjs';
import { loadProviders } from '../providers/index.mjs';
import { backup } from './guard.mjs';
import { diffsFor } from './observe.mjs';
import { redactDeep } from './redact.mjs';
import { dirtyFiles, git, hashFiles, isGit } from './repo.mjs';
import { hash, writeFile } from './store.mjs';

const SCHEMAS = { finding: findingSchema, plan: planSchema, result: resultSchema, review: reviewSchema };

/** External agents do not load Relay's agent files, so the role's instructions travel with the task. */
function instructions(agent) {
  const file = new URL(`../../agents/${agent}.md`, import.meta.url);
  return readFileSync(file, 'utf8').replace(/^---\n[\s\S]*?\n---\n/, '').trim();
}

/** A file that had no uncommitted change before the run has its original in Git. */
function saveOriginal(store, run, root, path, head) {
  const name = hash(path).slice(0, 24);
  const file = join(store.runDir(run), 'originals', name);
  if (existsSync(`${file}.json`)) return;
  const original = git(root, ['show', `${head}:./${path}`], { encoding: 'buffer' });
  if (original !== null) writeFile(file, original);
  store.save(run, `originals/${name}.json`, { path, existed: original !== null });
}

export async function runExternal(run, attempt, store) {
  const finish = (value) => {
    store.save(run, `external/${attempt}.result.json`, redactDeep(value));
    return value;
  };
  const task = /^[\w-]+$/.test(attempt) ? store.read(run, `external/${attempt}.json`) : null;
  const spec = store.spec(run);
  if (!task || !spec) throw new Error(`Relay has no external task ${attempt} for the run ${run}.`);
  const { header, body } = task;
  const { root } = spec.project;
  const { providers } = await loadProviders(store.root);
  const provider = providers[header.external.provider];
  if (!provider) return finish({ error: `The provider "${header.external.provider}" is not installed.` });
  if (!isGit(root)) return finish({ error: 'External agents need a Git repository, because Relay uses Git to check what they changed.' });

  const head = git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'])?.trim() || null;
  const before = hashFiles(root, dirtyFiles(root));
  for (const path of Object.keys(before)) backup(store, run, root, path);
  const temporary = mkdtempSync(join(tmpdir(), 'relay-'));
  const schemaFile = join(temporary, 'schema.json');
  const outputFile = join(temporary, 'output.json');
  const schema = structuredClone(SCHEMAS[header.external.schema]);
  delete schema.properties.observed;
  writeFileSync(schemaFile, JSON.stringify(schema));
  const writes = header.agent === 'editor';
  const name = header.external.provider;

  /** Starts the program. Returns { result, usage } or { error }. */
  const start = () => {
    const { file, args, env } = provider.command({ role: header.agent, model: header.external.model, effort: header.external.effort, workspace: root, writes, schemaFile, outputFile });
    const ended = spawnSync(file, args, {
      cwd: root, encoding: 'utf8', timeout: header.limits.timeout_seconds * 1000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env },
      input: `${instructions(header.agent)}\n\nReturn only JSON that matches this schema:\n${JSON.stringify(schema)}\n\n# Task\n\n${body}`,
    });
    if (ended.error) return { error: `${file} did not finish. ${ended.error.message}` };
    try {
      const { result, usage } = provider.parse({ stdout: ended.stdout, stderr: ended.stderr, exitCode: ended.status, output: existsSync(outputFile) ? readFileSync(outputFile, 'utf8') : '' });
      const problems = validate(result, schema, 'result');
      return problems.length ? { error: `${name} returned an invalid result. ${problems.slice(0, 3).join(' ')}`, usage } : { result, usage };
    } catch (error) {
      return { error: `${file} ended with exit code ${ended.status} and gave no usable result. ${error.message}` };
    }
  };

  let outcome;
  try {
    outcome = start();
  } catch (error) {
    outcome = { error: `The provider ${name} failed. ${error.message}` };
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }

  // Compare the workspace in every case. A program that crashed may have changed files first.
  const now = hashFiles(root, dirtyFiles(root));
  const modified = [...new Set([...Object.keys(before), ...Object.keys(now)])].filter((path) => (before[path] ?? null) !== (now[path] ?? null)).sort();
  for (const path of modified) saveOriginal(store, run, root, path, head);
  const observed = { modified_files: modified, diffs: diffsFor(store, run, root, modified), usage: outcome.usage || null };
  if ((git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'])?.trim() || null) !== head) {
    return finish({ error: `${name} changed the Git history. The latest commit was ${head || 'none'} before.`, observed: { ...observed, outside: ['the latest commits'] } });
  }
  const outside = modified.filter((path) => !writes || !coveredBy(header.write || [], path) || isProtected(path, spec.config.security.protected_paths));
  if (outside.length) return finish({ error: `${name} changed files outside its task: ${outside.join(', ')}.${outcome.error ? ` ${outcome.error}` : ''}`, observed: { ...observed, outside } });
  return finish(outcome.error ? { error: outcome.error, observed } : { result: outcome.result, observed });
}
