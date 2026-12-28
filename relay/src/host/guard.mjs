// Enforces each agent's contract before a tool call runs.
//
// The guard can only refuse. It never approves a tool call, so Claude Code's own permission
// rules still apply to everything the guard lets through.

import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { coveredBy, isGitInternal, isProtected } from '../core/paths.mjs';
import { EXTERNAL_MARKER, externalCommand } from '../core/providers.mjs';
import { REDACTED, isSecretPath, redact } from './redact.mjs';
import { dirtyFiles, fileHash, git, hashFiles, insideWorkspace, isGit, readText } from './repo.mjs';
import { firstMessage, measure, newTokens } from './usage.mjs';
import { hash } from './store.mjs';

/** Tools each agent type may use. Agent files list the same tools; this is a second lock. */
export const TOOLS = {
  boss: [],
  scout: ['Read', 'Grep', 'Glob'],
  'scout-web': ['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch'],
  analyst: ['Read', 'Grep', 'Glob'],
  editor: ['Read', 'Grep', 'Edit', 'Write'],
  runner: ['Bash'],
  reviewer: ['Read', 'Grep', 'Glob'],
};

const deny = (reason) => ({ allowed: false, reason });
const ALLOW = { allowed: true };

function findTranscript(input) {
  if (input.agent_transcript_path) return input.agent_transcript_path;
  const wanted = `agent-${input.agent_id}.jsonl`;
  const search = (dir, depth) => {
    if (depth < 0 || !existsSync(dir)) return null;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name === wanted) return join(dir, wanted);
      const nested = entry.isDirectory() ? search(join(dir, entry.name), depth - 1) : null;
      if (nested) return nested;
    }
    return null;
  };
  return search(join(String(input.transcript_path).replace(/\.jsonl$/, ''), 'subagents'), 3);
}

/** Reads the contract from the first line that starts with the marker. Later lines hold untrusted text. */
export function headerOf(text) {
  const line = text.split('\n').map((l) => l.trim()).find((l) => l.startsWith('[relay]'));
  try {
    return line ? JSON.parse(line.slice('[relay]'.length)) : null;
  } catch {
    return null;
  }
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Finds the contract that the orchestrator gave this agent.
 *
 * The contract comes from the task text that Claude Code recorded when it started the agent.
 * The agent cannot edit that record, so it cannot widen its own permissions.
 * Returns { header, spec, transcript, started }, or { error }.
 */
export function contractOf(input, store, attempts = 15) {
  const saved = store.agent(input.agent_id);
  if (saved) return { ...saved, spec: store.spec(saved.header.run) };
  let transcript = null;
  let message = null;
  for (let i = 0; i < attempts && !message; i += 1) {
    if (i) pause(100); // Claude Code writes the transcript asynchronously.
    transcript = findTranscript(input);
    message = transcript && firstMessage(transcript);
  }
  if (!message) return { error: 'Relay could not find the task record of this agent.' };
  const header = headerOf(message.text);
  if (!header) return { error: 'Relay agents run only through the /relay commands. This agent has no Relay task.' };
  const spec = store.spec(header.run);
  if (!spec || spec.session !== input.session_id) return { error: `The run ${header.run} does not belong to this session.` };
  const type = String(input.agent_type).replace(/^relay:/, '');
  if (type !== (header.external ? 'runner' : header.agent)) return { error: 'The agent type does not match its task.' };
  const contract = { id: input.agent_id, header, transcript, started: message.started };
  store.saveAgent(input.agent_id, contract);
  return { ...contract, spec };
}

/** Refuses further work when the attempt has used up its time, calls or tokens. */
function checkLimits({ header, started, transcript }, calls) {
  const { limits } = header;
  const stop = (limit, detail) => ({ ...deny(`${detail} Return your result now with StructuredOutput. Report unfinished work as "partial".`), limit });
  if (Date.now() - started > limits.timeout_seconds * 1000) return stop('time', `This attempt reached its limit of ${limits.timeout_seconds} seconds.`);
  if (calls.filter((c) => c.event === 'start').length >= limits.max_tool_calls) return stop('tool call', `This attempt reached its limit of ${limits.max_tool_calls} tool calls.`);
  if (newTokens(measure(transcript)) >= limits.max_tokens) return stop('token', `This attempt reached its limit of ${limits.max_tokens} new tokens.`);
  return ALLOW;
}

function checkRead(input, { header, spec }) {
  const given = input.tool_name === 'Read' ? input.tool_input.file_path : input.tool_input.path;
  const path = insideWorkspace(spec.project.root, given || input.cwd, input.cwd);
  if (!path) return deny(`"${given}" is outside the workspace.`);
  const { secret_paths: secrets } = spec.config.security;
  if (isSecretPath(path, secrets)) return deny(`"${path}" may hold credentials. Relay agents do not read such files.`);
  if (isGitInternal(path)) return deny('Relay agents do not read Git internals.');
  for (const pattern of [input.tool_input.glob, input.tool_name === 'Glob' ? input.tool_input.pattern : null]) {
    if (!pattern) continue;
    if (pattern.split('/').includes('..') || /^\s*[/~]/.test(pattern)) return deny('Use a pattern inside the workspace.');
    if (isSecretPath(pattern.replaceAll('*', ''), secrets)) return deny(`The pattern "${pattern}" targets files that may hold credentials.`);
  }
  if (header.agent === 'editor' && spec.config.context.strict_read_scope && !coveredBy([...header.read, ...header.write], path)) {
    return deny(`"${path}" is not in this task's files. If you need it, return the status "needs_context" and say what you need to know.`);
  }
  return { ...ALLOW, path };
}

/** Keeps the original of each file before Relay first changes it. */
export function backup(store, run, root, path) {
  const dir = join(store.runDir(run), 'originals');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = hash(path).slice(0, 24);
  const exists = existsSync(join(root, path));
  try {
    writeFileSync(join(dir, `${name}.json`), JSON.stringify({ path, existed: exists }), { flag: 'wx', mode: 0o600 });
    if (exists) writeFileSync(join(dir, name), readFileSync(join(root, path)), { mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

/** True when replacing the whole file loses nothing that the user wrote and did not commit. */
function isReplaceable(store, run, root, path) {
  const current = fileHash(root, path);
  if (current === null || store.writtenHash(run, path) === current) return true;
  // --filters gives the content as Git checks it out, for example with CRLF line ends.
  const committed = isGit(root) ? git(root, ['cat-file', '--filters', `HEAD:./${path}`], { encoding: 'buffer' }) : null;
  return committed !== null && hash(committed) === current;
}

function checkWrite(input, { header, spec }, store) {
  const { root } = spec.project;
  const given = input.tool_input.file_path;
  const path = insideWorkspace(root, given, input.cwd);
  if (!path) return deny(`"${given}" is outside the workspace.`);
  if (isProtected(path, spec.config.security.protected_paths)) return deny(`"${path}" is protected. Relay never changes it.`);
  if (isSecretPath(path, spec.config.security.secret_paths)) return deny(`"${path}" may hold credentials. Relay agents do not change such files.`);
  if (!coveredBy(header.write, path)) {
    return deny(`"${path}" is outside this task's write scope (${header.write.join(', ')}). If the task needs it, return the status "blocked" and explain why.`);
  }
  const replaceable = isReplaceable(store, header.run, root, path);
  if (input.tool_name === 'Write') {
    const current = readText(root, path) || '';
    if (String(input.tool_input.content).includes(REDACTED) && redact(current) !== current) {
      return deny(`"${path}" holds a value that Relay shows as "${REDACTED}". Use Edit on the other lines, so the real value stays.`);
    }
    if (!replaceable) {
      return deny(isGit(root)
        ? `"${path}" has content that is not committed and that Relay did not write. Use Edit, so that content stays.`
        : `"${path}" already exists, and without Git Relay cannot tell whether its content is saved elsewhere. Use Edit, so that content stays.`);
    }
  }
  backup(store, header.run, root, path);
  return { ...ALLOW, path, before: fileHash(root, path), replaceable };
}

function checkBash(input, contract, store, calls) {
  const { header, spec } = contract;
  const command = String(input.tool_input.command || '').trim();
  if (input.tool_input.run_in_background) return deny('Run the command in the foreground.');
  if (input.tool_input.dangerouslyDisableSandbox) return deny('Relay does not run commands outside the sandbox.');
  if (header.external) {
    if (command !== externalCommand(spec, header.attempt)) return deny('Run only the command in your task, exactly as written.');
    const { text } = firstMessage(contract.transcript);
    const [indent] = /^[ \t]*/.exec(text.split('\n').find((l) => l.trim().startsWith('[relay]'))); // Claude Code indents workflow task text.
    const body = text.slice(text.indexOf(EXTERNAL_MARKER) + EXTERNAL_MARKER.length + 1).split('\n')
      .map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line)).join('\n');
    store.save(header.run, `external/${header.attempt}.json`, { header, body });
    return { ...ALLOW, command: 'external' };
  }
  const approved = spec.verification.find((v) => header.commands.includes(v.id) && v.command.trim() === command);
  if (!approved) return deny('This command is not in the approved list. Copy an approved command exactly.');
  if (!calls.some((c) => c.event === 'start') && isGit(spec.project.root)) {
    store.logCall(input.agent_id, { event: 'snapshot', files: hashFiles(spec.project.root, dirtyFiles(spec.project.root)) });
  }
  return { ...ALLOW, command: approved.id };
}

function checkWeb(input, { spec }) {
  const { external_search: allowed, allowed_domains: domains } = spec.config.agents.scout;
  if (!allowed) return deny('Web access is not enabled for this run.');
  if (input.tool_name === 'WebFetch' && domains.length) {
    let host = '';
    try {
      host = new URL(input.tool_input.url).hostname;
    } catch { /* An invalid URL has no host, so the next check refuses it. */ }
    if (!domains.some((d) => host === d || host.endsWith(`.${d}`))) return deny(`Relay may fetch only from: ${domains.join(', ')}.`);
  }
  return ALLOW;
}

/** Decides one tool call of a Relay agent and records it. */
export function guard(input, store) {
  const type = String(input.agent_type).replace(/^relay:/, '');
  if (!TOOLS[type]?.includes(input.tool_name)) return deny(`The Relay ${type} agent may not use ${input.tool_name}.`);
  const contract = contractOf(input, store);
  if (contract.error) return deny(contract.error);
  const calls = store.calls(input.agent_id);
  let decision = checkLimits(contract, calls);
  if (decision.allowed) {
    if (input.tool_name === 'Bash') decision = checkBash(input, contract, store, calls);
    else if (['Edit', 'Write'].includes(input.tool_name)) decision = checkWrite(input, contract, store);
    else if (['WebFetch', 'WebSearch'].includes(input.tool_name)) decision = checkWeb(input, contract);
    else decision = checkRead(input, contract);
  }
  const { allowed, reason, ...details } = decision;
  store.logCall(input.agent_id, { event: allowed ? 'start' : 'refused', id: input.tool_use_id, tool: input.tool_name, time: Date.now(), ...details, ...(allowed ? {} : { reason }) });
  return decision;
}
