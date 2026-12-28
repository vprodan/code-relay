// Records what agents really did and attaches those facts to their results.
//
// A workflow script cannot read files or run commands. This module is its eyes: just before an
// agent's structured result is accepted, the host replaces its `observed` field with measured facts.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkFinding } from './evidence.mjs';
import { contractOf } from './guard.mjs';
import { saveCachedFindings } from './memory.mjs';
import { redact, redactDeep, withoutSecretFiles } from './redact.mjs';
import { diffFile, dirtyFiles, fileHash, hashFiles, insideWorkspace } from './repo.mjs';
import { measure, measureUpTo, toolError } from './usage.mjs';
import { hash } from './store.mjs';

const NOT_PERMITTED = /permission|not allowed|denied|requires approval|rejected|doesn't want/i;
const tail = (text, max = 4000) => (text.length > max ? `(Last ${max} characters.)\n${text.slice(-max)}` : text);

/** Test totals from common runners. Returns null when the output has no recognised summary. */
export function testSummary(output) {
  const patterns = [
    [/^[ℹ#] pass (\d+)$/m, /^[ℹ#] fail (\d+)$/m],
    [/Tests?:?\s.*?(\d+) passed/, /Tests?:?\s.*?(\d+) failed/],
    [/(\d+) passed/, /(\d+) failed/],
  ];
  for (const [pass, fail] of patterns) {
    const passed = pass.exec(output);
    if (passed) return `${passed[1]} passed, ${fail.exec(output)?.[1] || 0} failed`;
  }
  return null;
}

function commandResults(spec, header, calls, transcript) {
  return (header.commands || []).map((id) => {
    const { command } = spec.verification.find((v) => v.id === id);
    const start = calls.findLast((c) => c.event === 'start' && c.command === id);
    const end = start && calls.find((c) => c.event !== 'start' && c.id === start.id);
    if (end) {
      return { id, command, status: end.event === 'done' ? 'passed' : 'failed', exit_code: end.exit_code, output: end.output, tests: testSummary(end.output || '') };
    }
    const error = start && toolError(transcript, start.id);
    if (error) return { id, command, status: 'not permitted', exit_code: null, output: '', reason: tail(redact(error), 300) };
    return { id, command, status: 'not run', exit_code: null, output: '', reason: 'The runner did not run it.' };
  });
}

/** The diff between the state before the run and now, for every file Relay touched. */
export function diffsFor(store, run, root, paths) {
  return paths.map((path) => {
    const name = hash(path).slice(0, 24);
    const record = store.read(run, `originals/${name}.json`);
    const original = join(store.runDir(run), 'originals', name);
    const existed = Boolean(record?.existed && existsSync(original));
    const diff = diffFile(existed ? original : null, root, path);
    const changed = (existed ? hash(readFileSync(original)) : null) !== fileHash(root, path); // Also true for a new, empty file.
    return { path, ...diff, changed, text: diff.text === null ? null : redact(diff.text) };
  });
}

/** Files that an agent's own calls changed, compared with their content before its first edit. */
export function changesBy(calls, root) {
  const before = new Map();
  for (const call of calls) if (call.event === 'start' && call.path && 'before' in call && !before.has(call.path)) before.set(call.path, call.before);
  return [...before].filter(([path, old]) => fileHash(root, path) !== old).map(([path]) => path).sort();
}

/** Files that earlier attempts of the same task changed, including attempts that never ended. */
function earlierChanges(store, { run, task, attempt }, root) {
  const same = ({ header }) => header.run === run && header.task === task && header.attempt !== attempt;
  return [...new Set([
    ...store.attempts(run).filter(same).flatMap((a) => a.observed?.modified_files || []),
    ...store.agents().filter(same).flatMap((a) => changesBy(store.calls(a.id), root)),
  ])];
}

/** Builds the `observed` facts for one result. */
function factsFor(input, contract, store) {
  const { header, spec, transcript, started } = contract;
  const { root } = spec.project;
  const calls = store.calls(input.agent_id);
  const observed = {
    nonce: spec.nonce,
    attempt: header.attempt,
    usage: measureUpTo(transcript, input.tool_use_id),
    duration_ms: Date.now() - started,
    refused: calls.filter((c) => c.event === 'refused').map((c) => c.reason),
  };
  const limit = calls.findLast((c) => c.limit);
  if (limit) observed.limit = limit.limit;

  if (header.agent === 'editor' && !header.external) {
    const own = changesBy(calls, root);
    // An attempt that died could not report its changes, so the next one reports them too.
    const earlier = earlierChanges(store, header, root).filter((path) => !own.includes(path));
    observed.diffs = [...diffsFor(store, header.run, root, own), ...diffsFor(store, header.run, root, earlier).filter((d) => d.changed)];
    observed.modified_files = observed.diffs.map((d) => d.path);
    const finished = new Set(calls.filter((c) => ['done', 'failed'].includes(c.event)).map((c) => c.id));
    const changedLater = (call) => calls.slice(calls.indexOf(call)).some((c) => c.path === call.path && finished.has(c.id));
    observed.not_permitted = calls.filter((c) => c.event === 'start' && 'before' in c && !finished.has(c.id) && !changedLater(c)).flatMap((c) => {
      const error = toolError(transcript, c.id);
      return error && NOT_PERMITTED.test(error) ? [`${c.tool} ${c.path}`] : [];
    });
  }
  if (header.commands) {
    observed.commands = commandResults(spec, header, calls, transcript);
    const snapshot = calls.find((c) => c.event === 'snapshot');
    if (snapshot) {
      const now = hashFiles(root, dirtyFiles(root));
      observed.side_effects = [...new Set([...Object.keys(now), ...Object.keys(snapshot.files)])].filter((path) => (now[path] ?? null) !== (snapshot.files[path] ?? null));
    }
  }
  if (header.external) {
    const external = store.read(header.run, `external/${header.attempt}.result.json`);
    // Keep the Runner's priced usage separate, even when Codex never starts.
    if (header.external.provider === 'codex') {
      observed.runner_usage = observed.usage;
      observed.usage = null;
    }
    Object.assign(observed, external?.observed);
    if (external?.result) observed.external = external;
    else observed.external_error = external?.error || `The external agent did not run. ${(observed.refused || []).join(' ')}`.trim();
  }
  return observed;
}

/** Handles an agent's StructuredOutput call. Returns the input that the workflow script receives. */
export function observeResult(input, store) {
  const contract = contractOf(input, store);
  // Without a contract the result keeps no `observed` field, and the orchestrator refuses it.
  if (contract.error) return { ...input.tool_input, observed: undefined };
  const { header, spec } = contract;
  const value = { ...input.tool_input };
  delete value.observed;
  const observed = factsFor(input, contract, store);
  const output = observed.external ? observed.external.result : value;
  if (['scout', 'scout-web'].includes(header.agent) && Array.isArray(output.findings)) {
    const options = { root: spec.project.root, cwd: input.cwd, secretPaths: spec.config.security.secret_paths, webAllowed: spec.config.agents.scout.external_search, question: header.question };
    observed.findings = output.findings.map((finding) => checkFinding(finding, options));
    if (spec.config.optimization.result_caching) saveCachedFindings(store, spec, header.question, output, observed.findings);
  }
  if (header.agent === 'boss' && output.decision === 'ready') store.save(header.run, 'plan.json', redactDeep({ ...output, attempt: header.attempt }));
  store.saveAttempt(header.run, header.attempt, redactDeep({
    header, value: output, observed: { ...observed, nonce: undefined }, started: contract.started, finished: Date.now(),
    file_hashes: hashFiles(spec.project.root, observed.modified_files || []),
  }));
  return { ...value, observed };
}

/** Records the end of a tool call. Returns new output when the original held credentials. */
export function observeToolEnd(input, store) {
  const failed = input.hook_event_name === 'PostToolUseFailure';
  const contract = store.agent(input.agent_id);
  if (!contract) return null;
  const event = { event: failed ? 'failed' : 'done', id: input.tool_use_id, tool: input.tool_name, time: Date.now() };
  if (input.tool_name === 'Bash') {
    const response = input.tool_response || {};
    const text = failed ? String(input.error || '') : [response.stdout, response.stderr].filter(Boolean).join('\n');
    event.output = tail(redact(text));
    // Claude Code reports exit code 1 of test, grep, diff and find as a normal result with a meaning.
    const meaning = !failed && (response.returnCodeInterpretation || response.exitMeaning);
    if (meaning) Object.assign(event, { event: 'failed', output: `${event.output}\n(${meaning})`.trim() });
    event.exit_code = failed ? Number(/Exit code (\d+)/.exec(text)?.[1] ?? NaN) || null : meaning ? 1 : 0;
    if (!failed && (response.interrupted || response.backgroundTaskId)) Object.assign(event, { event: 'failed', exit_code: null, output: `The command did not finish in time.\n${event.output}` });
  }
  if (!failed && ['Edit', 'Write'].includes(input.tool_name)) {
    const { root } = store.spec(contract.header.run).project;
    const path = insideWorkspace(root, input.tool_input.file_path, input.cwd);
    // An edit next to the user's own changes does not turn the whole file into Relay's work.
    const start = store.calls(input.agent_id).findLast((c) => c.event === 'start' && c.id === input.tool_use_id);
    if (path && start?.replaceable) store.saveWritten(contract.header.run, path, fileHash(root, path));
  }
  store.logCall(input.agent_id, event);
  if (failed || !input.tool_response) return null;
  const searched = input.tool_name === 'Grep' ? withoutSecretFiles(input.tool_response, store.spec(contract.header.run).config.security.secret_paths) : input.tool_response;
  const safe = redactDeep(searched);
  return JSON.stringify(safe) === JSON.stringify(input.tool_response) ? null : safe;
}

/** Stores final usage and deletes the agent's working memory. */
export function observeStop(input, store) {
  const contract = store.agent(input.agent_id);
  if (!contract) return;
  const { header, transcript, started } = contract;
  const spec = store.spec(header.run);
  const saved = store.read(header.run, `attempts/${header.attempt}.json`);
  const usage = measure(input.agent_transcript_path || transcript);
  const record = saved || {
    header, value: null, started, finished: Date.now(), file_hashes: {},
    observed: { modified_files: changesBy(store.calls(input.agent_id), spec.project.root) },
  };
  const key = header.external?.provider === 'codex' ? 'runner_usage' : 'usage';
  store.saveAttempt(header.run, header.attempt, { ...record, observed: { ...record.observed, [key]: usage && { ...usage, complete: true } }, stopped: Date.now() });
  store.dropAgent(input.agent_id);
}
