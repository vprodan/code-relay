// Decides whether a run still works, so that two runs never edit one project at the same time.

import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { headerOf } from './guard.mjs';
import { readJson } from './store.mjs';
import { firstMessage } from './usage.mjs';

const QUIET_MS = 5 * 60_000;
const GRACE_MS = 60_000;

function safeParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The result that Claude Code stored for a finished workflow, or null. */
export function workflowResult(store, spec) {
  const launch = store.read(spec.run, 'launch.json');
  if (!launch || launch.nonce !== spec.nonce || !launch.scriptPath) return null;
  // Claude Code keeps <session>/workflows/<id>.json beside <session>/workflows/scripts/.
  const record = readJson(join(launch.scriptPath, '..', '..', `${launch.workflow}.json`));
  if (!record || /^(running|pending|paused)$/.test(record.status)) return null;
  const result = typeof record.result === 'string' ? safeParse(record.result) : record.result;
  return { status: record.status, ...(result && typeof result === 'object' ? result : {}) };
}

export function isActive(store, spec, now = Date.now()) {
  const launch = store.read(spec.run, 'launch.json');
  if (!launch || launch.nonce !== spec.nonce || workflowResult(store, spec)) return false;
  const dir = join(launch.scriptPath, '..', '..', '..', 'subagents', 'workflows', String(launch.workflow));
  const transcripts = launch.scriptPath && existsSync(dir) ? readdirSync(dir).map((name) => join(dir, name)) : [];
  const latest = Math.max(launch.time, ...transcripts.map((path) => statSync(path).mtimeMs));
  if (now - latest < QUIET_MS) return true;
  // A long command, a long thought or an open permission prompt writes nothing until it ends.
  // So an agent without a result counts as working until its own time limit has passed.
  const ended = new Set(store.attempts(spec.run).map((a) => a.header.attempt));
  return transcripts.filter((path) => /agent-[^/]+\.jsonl$/.test(path)).some((path) => {
    const message = firstMessage(path);
    const header = message && headerOf(message.text);
    return Boolean(header) && !ended.has(header.attempt) && now - message.started < header.limits.timeout_seconds * 1000 + GRACE_MS;
  });
}

/** Another run that may edit this project now, or null. */
export const activeRun = (store, projectId, except) =>
  store.runsOf(projectId).find((spec) => spec.mode === 'run' && spec.run !== except && isActive(store, spec)) || null;
