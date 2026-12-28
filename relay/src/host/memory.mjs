// Project memory (kept between runs) and the cache of checked findings.

import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { redact } from './redact.mjs';
import { fileHash, searchTerms } from './repo.mjs';
import { hash, readJson, writeJson } from './store.mjs';

// Change this when a prompt or schema changes the meaning of a cached finding.
const CACHE_VERSION = 1;
const MAX_ENTRIES = 200;

const cachePath = (store, spec, question) => join(store.projectDir(spec.project.id), 'findings', `${hash(JSON.stringify([
  CACHE_VERSION, question.trim().toLowerCase().replace(/\s+/g, ' '), spec.config.models[spec.config.agents.scout.tier], spec.config.agents.scout.external_search, spec.config.security.secret_paths,
])).slice(0, 32)}.json`);

/** Stores findings only when every one was checked against a file. */
export function saveCachedFindings(store, spec, question, value, findings) {
  if (value.status !== 'success' || !findings.length || findings.some((f) => !f.verified)) return;
  writeJson(cachePath(store, spec, question), { answer: redact(value.answer), findings, files: spec.index.files_hash });
}

/** Returns { answer, findings } when no source changed and no file was added or removed. */
export function cachedFindings(store, spec, question) {
  const entry = readJson(cachePath(store, spec, question));
  if (!entry || entry.files !== spec.index.files_hash) return null;
  return entry.findings.every((f) => fileHash(spec.project.root, f.source) === f.sha256) ? entry : null;
}

const memoryPath = (store, project) => join(store.projectDir(project.id), 'memory.json');
export const loadMemory = (store, project) => readJson(memoryPath(store, project)) || [];

/**
 * Adds decisions from finished runs. Only a completed run that passed verification or an
 * independent review qualifies. Claude Code records the workflow result; Relay reads it here.
 */
export function learnFromRuns(store, project, resultOf) {
  const memory = loadMemory(store, project);
  const known = new Set(memory.map((entry) => entry.run));
  let changed = false;
  for (const spec of store.runsOf(project.id)) {
    if (spec.mode !== 'run' || known.has(spec.run)) continue;
    const result = resultOf(store, spec);
    if (!result || result.state !== 'COMPLETED' || !(result.verification === 'passed' || result.review === 'PASS')) continue;
    const plan = store.read(spec.run, 'plan.json');
    const files = [...new Set(store.attempts(spec.run).flatMap((a) => a.observed?.modified_files || []))];
    if (!plan || !files.length) continue;
    memory.push({ run: spec.run, date: new Date(spec.created).toISOString().slice(0, 10), text: redact(plan.strategy), files: Object.fromEntries(files.map((f) => [f, fileHash(project.root, f)])) });
    changed = true;
  }
  if (changed) writeJson(memoryPath(store, project), memory.slice(-MAX_ENTRIES));
}

/** Selects the few entries that matter for a request. Marks entries whose files changed since. */
export function selectKnowledge(store, project, config, request) {
  const curated = config.knowledge.map((k) => ({ text: redact(k.text), source: k.source || '.claude/relay.json', status: 'stated by the project' }));
  const learned = config.memory.project_memory ? loadMemory(store, project).flatMap((entry) => {
    const files = Object.entries(entry.files);
    const present = files.filter(([path]) => existsSync(join(project.root, path)));
    if (!present.length) return []; // Every file is gone, so the decision is obsolete.
    const same = present.length === files.length && present.every(([path, sha]) => fileHash(project.root, path) === sha);
    return [{ text: `${entry.date}: ${entry.text}`, source: present.map(([path]) => path).slice(0, 5).join(', '), status: same ? 'verified decision' : 'earlier decision, files changed since' }];
  }) : [];
  const terms = searchTerms(request).map(({ term }) => term.toLowerCase());
  const score = (entry) => terms.filter((term) => `${entry.text} ${entry.source}`.toLowerCase().includes(term)).length;
  return [...curated, ...learned].map((entry) => ({ entry, score: score(entry) })).filter(({ score: s }) => s > 0)
    .sort((a, b) => b.score - a.score).slice(0, config.memory.max_entries_per_run).map(({ entry }) => entry);
}

export function countCache(store, project) {
  const dir = join(store.projectDir(project.id), 'findings');
  return existsSync(dir) ? readdirSync(dir).length : 0;
}
