// Reads and writes Relay's state. Everything lives in the plugin's own data directory, so
// uninstalling the plugin removes it and no repository receives extra files.

import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const RUN_ID = /^r-\d{8}-[0-9a-f]{6}$/;
const KEEP_RUNS = 40;

export const hash = (content) => createHash('sha256').update(content).digest('hex');
export const token = (bytes) => randomBytes(bytes).toString('hex');
export const newRunId = (now = new Date()) => `r-${now.toISOString().slice(0, 10).replaceAll('-', '')}-${token(3)}`;

export function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

/** Writes through a temporary file, so an interrupted write never leaves half a file. */
export function writeFile(path, content) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${token(3)}.tmp`;
  writeFileSync(temporary, content, { mode: 0o600 });
  renameSync(temporary, path);
}

export const writeJson = (path, value) => writeFile(path, `${JSON.stringify(value, null, 1)}\n`);

export function openStore(root = process.env.CLAUDE_PLUGIN_DATA) {
  if (!root) throw new Error('CLAUDE_PLUGIN_DATA is not set. Relay runs only as a Claude Code plugin.');
  const runs = join(root, 'runs');
  const runDir = (run) => {
    if (!RUN_ID.test(run)) throw new Error(`"${run}" is not a Relay run identifier.`);
    return join(runs, run);
  };
  const names = (dir) => (existsSync(dir) ? readdirSync(dir).sort() : []);
  const runNames = () => names(runs).filter((name) => RUN_ID.test(name));
  const agentFile = (id) => {
    if (!/^[\w-]+$/.test(id)) throw new Error('The agent identifier is not valid.');
    return join(root, 'agents', id);
  };

  return {
    root,
    runDir,
    projectDir: (project) => join(root, 'projects', project),

    spec: (run) => (RUN_ID.test(run || '') ? readJson(join(runDir(run), 'spec.json')) : null),
    saveSpec: (spec) => writeJson(join(runDir(spec.run), 'spec.json'), spec),
    read: (run, name) => readJson(join(runDir(run), name)),
    save: (run, name, value) => writeJson(join(runDir(run), name), value),

    /** Attempt records, oldest first. */
    attempts: (run) => names(join(runDir(run), 'attempts')).map((name) => readJson(join(runDir(run), 'attempts', name)))
      .filter(Boolean).sort((a, b) => a.started - b.started),
    saveAttempt: (run, id, value) => writeJson(join(runDir(run), 'attempts', `${id}.json`), value),

    /** Runs of one project, newest first. */
    runsOf: (project) => runNames().map((name) => readJson(join(runs, name, 'spec.json')))
      .filter((spec) => spec && spec.project.id === project).sort((a, b) => b.created - a.created),

    prune(keep) {
      const old = runNames().filter((name) => name !== keep).map((name) => ({ name, time: statSync(join(runs, name)).mtimeMs })).sort((a, b) => b.time - a.time).slice(KEEP_RUNS);
      for (const { name } of old) rmSync(join(runs, name), { recursive: true, force: true });
    },

    /** Remembers the content that Relay itself wrote, to tell it from the user's changes. */
    saveWritten: (run, path, sha) => writeJson(join(runDir(run), 'written', `${hash(path).slice(0, 24)}.json`), { path, sha }),
    writtenHash: (run, path) => readJson(join(runDir(run), 'written', `${hash(path).slice(0, 24)}.json`))?.sha ?? null,

    // Working memory of a running agent. Relay deletes it when the agent stops.
    agent: (id) => readJson(`${agentFile(id)}.json`),
    agents: () => names(join(root, 'agents')).filter((n) => n.endsWith('.json')).map((n) => readJson(join(root, 'agents', n))).filter(Boolean),
    saveAgent: (id, value) => writeJson(`${agentFile(id)}.json`, value),
    logCall(id, event) {
      mkdirSync(join(root, 'agents'), { recursive: true, mode: 0o700 });
      appendFileSync(`${agentFile(id)}.jsonl`, `${JSON.stringify(event)}\n`, { mode: 0o600 });
    },
    calls(id) {
      const file = `${agentFile(id)}.jsonl`;
      if (!existsSync(file)) return [];
      return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    },
    dropAgent(id) {
      for (const suffix of ['.json', '.jsonl']) rmSync(`${agentFile(id)}${suffix}`, { force: true });
    },
  };
}
