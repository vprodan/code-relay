// Test harness. It runs the built workflow script with the real hooks and the real file system.
// Only the model is replaced: each agent is a function that a test supplies.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { handleHook } from '../relay/src/host/hooks.mjs';
import { openStore } from '../relay/src/host/store.mjs';
import defaults from '../relay/config/defaults.json' with { type: 'json' };

export const ROOT = fileURLToPath(new URL('../', import.meta.url));
export const PLUGIN = join(ROOT, 'relay');
const SCRIPT = readFileSync(join(PLUGIN, 'workflows/orchestrate.js'), 'utf8');

export const configWith = (change = () => {}) => {
  const config = structuredClone(defaults);
  change(config);
  return config;
};

/** Text a mock agent can rely on: the `[relay]` header and the task below it. */
export const headerOf = (prompt) => JSON.parse(/\[relay\] (\{.*\})/.exec(prompt)[1]);

export function temporaryDirectory(t, name = 'relay-test-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), name)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function makeProject(t, { from = null, files = {}, git = true } = {}) {
  const dir = temporaryDirectory(t, 'relay-project-');
  if (from) cpSync(join(ROOT, from), dir, { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  if (git) {
    const run = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' });
    run('init', '-q');
    run('add', '-A');
    run('commit', '-q', '--no-verify', '-m', 'Fixture');
  }
  return dir;
}

const TOOL_USAGE = { input_tokens: 10, output_tokens: 100, cache_creation_input_tokens: 1000, cache_read_input_tokens: 500, cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 0 } };
const MODEL_IDS = { haiku: 'claude-haiku-5-5', sonnet: 'claude-sonnet-5-6', opus: 'claude-opus-5-6' };

/**
 * A stand-in for a Claude Code session.
 * `agents` maps an agent name to async (tools, { prompt, header, options }) => structured output.
 */
export function makeSession(t, project, { agents = {}, session = 'session-1', data = null, env = {}, hooks = true } = {}) {
  const store = openStore(data || temporaryDirectory(t, 'relay-data-'));
  const transcripts = temporaryDirectory(t, 'relay-transcripts-');
  const transcriptPath = join(transcripts, `${session}.jsonl`);
  const state = { calls: [], running: 0, peak: 0, log: [], prompts: [], timeline: [] };
  // Claude Code gives plugin variables to hooks, but not to Bash commands.
  const shellEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('CLAUDE_PLUGIN')));
  let agentNumber = 0;
  let workflow = 'wf_1';
  let clock = Date.now();

  const withEnvironment = async (action) => {
    const saved = { ...process.env };
    delete process.env.CLAUDE_PROJECT_DIR;
    Object.assign(process.env, env);
    try {
      return await action();
    } finally {
      process.env = saved;
    }
  };
  const hook = (event) => withEnvironment(() => handleHook({ session_id: session, transcript_path: transcriptPath, cwd: project, permission_mode: 'default', ...event }, store));

  /** What Claude Code does with a tool call: guard, permission check, run, observe. */
  async function useTool(identity, transcript, name, input, permission) {
    const id = `toolu_${identity.agent_id}_${state.timeline.length}_${Math.trunc(clock += 1)}`;
    const record = (content, isError) => appendFileSync(transcript, `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] } })}\n`);
    const event = { ...identity, tool_name: name, tool_input: input, tool_use_id: id };
    const before = hooks ? await hook({ hook_event_name: 'PreToolUse', ...event }) : null;
    const decision = before?.hookSpecificOutput;
    if (decision?.permissionDecision === 'deny') {
      record(decision.permissionDecisionReason, true);
      return { refused: decision.permissionDecisionReason };
    }
    if (permission && !permission(name, input)) {
      record('Permission to use this tool was denied.', true);
      return { notPermitted: true };
    }
    const path = input.file_path && (input.file_path.startsWith('/') ? input.file_path : join(project, input.file_path));
    let response;
    let error;
    try {
      if (name === 'Read') response = { type: 'text', file: { filePath: path, content: readFileSync(path, 'utf8') } };
      else if (name === 'Write') {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, input.content);
        response = { type: 'create', filePath: path };
      } else if (name === 'Edit') {
        const text = readFileSync(path, 'utf8');
        assert.ok(text.includes(input.old_string), `old_string not found in ${path}`);
        writeFileSync(path, text.replace(input.old_string, () => input.new_string));
        response = { filePath: path };
      } else if (name === 'Bash') {
        const result = spawnSync('sh', ['-c', input.command], { cwd: project, encoding: 'utf8', env: { ...process.env, ...shellEnv, NODE_TEST_CONTEXT: undefined } });
        if (result.status !== 0) throw new Error(`Exit code ${result.status}\n${result.stdout}${result.stderr}`);
        response = { stdout: result.stdout, stderr: result.stderr, interrupted: false, isImage: false };
      } else response = { ok: true };
    } catch (problem) {
      error = problem.message;
    }
    record(error || 'ok', Boolean(error));
    if (!hooks) return error ? { error } : { response };
    if (error) {
      await hook({ hook_event_name: 'PostToolUseFailure', ...event, error });
      return { error };
    }
    const after = await hook({ hook_event_name: 'PostToolUse', ...event, tool_response: response });
    return { response: after?.hookSpecificOutput?.updatedToolOutput || response };
  }

  /** The workflow runtime's agent() function. */
  async function agent(prompt, options) {
    const name = options.agentType.replace('relay:', '');
    const header = headerOf(prompt);
    const entry = { name, header, prompt, options, tools: [] };
    state.calls.push(entry);
    state.running += 1;
    state.peak = Math.max(state.peak, state.running);
    state.timeline.push(`start ${header.attempt}`);
    try {
      const behaviour = agents[name];
      if (!behaviour) throw new Error(`The test defines no "${name}" agent.`);
      const agentId = `a${agentNumber += 1}`;
      const transcript = join(transcripts, session, 'subagents/workflows', workflow, `agent-${agentId}.jsonl`);
      mkdirSync(dirname(transcript), { recursive: true });
      const task = prompt.split('\n').map((line) => `  ${line}`).join('\n');
      writeFileSync(transcript, `${JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: `[Workflow harness] The computed task text follows:\n${task}` } })}\n`);
      const identity = { agent_id: agentId, agent_type: options.agentType };
      let message = 0;
      const speak = (usage = TOOL_USAGE, call = { id: 'toolu_x', name: 'x' }) => appendFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { id: `${agentId}-${message += 1}`, model: MODEL_IDS[options.model] || options.model, content: [{ type: 'tool_use', ...call }], usage } })}\n`);
      const context = { prompt, header, options, transcript, identity, speak, permission: null };
      const tools = Object.fromEntries(['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash', 'WebFetch', 'WebSearch', 'Agent', 'NotebookEdit'].map((tool) => [tool, async (input) => {
        speak();
        const result = await useTool(identity, transcript, tool, input, context.permission);
        entry.tools.push({ tool, input, ...result });
        return result;
      }]));
      const value = await behaviour(tools, context);
      if (value === null) return null;
      speak(TOOL_USAGE, { id: `so-${agentId}`, name: 'StructuredOutput' });
      let output = JSON.parse(JSON.stringify(value));
      if (hooks) output = (await hook({ hook_event_name: 'PreToolUse', ...identity, tool_name: 'StructuredOutput', tool_input: output, tool_use_id: `so-${agentId}` })).hookSpecificOutput.updatedInput;
      entry.output = output;
      if (hooks && !context.killed) await hook({ hook_event_name: 'SubagentStop', ...identity, agent_transcript_path: transcript });
      return JSON.parse(JSON.stringify(output));
    } finally {
      state.running -= 1;
      state.timeline.push(`end ${header.attempt}`);
    }
  }

  /** Runs the built script under the restrictions of the workflow runtime. */
  async function runScript(args, { timers = true, fast = false } = {}) {
    const sandbox = { args, agent, log: (text) => state.log.push(text), phase: () => {}, console };
    if (timers) {
      const active = new Set();
      sandbox.setTimeout = (action, ms) => { const timer = setTimeout(action, fast ? ms / 200 : ms); active.add(timer); return timer; };
      sandbox.clearTimeout = (timer) => { clearTimeout(timer); active.delete(timer); };
      t.after(() => active.forEach((timer) => clearTimeout(timer))); // An abandoned run must not keep the process alive.
    }
    const vmContext = vm.createContext(sandbox);
    vm.runInContext('Date.now = () => { throw new Error("Date.now is not available"); }; Math.random = () => { throw new Error("Math.random is not available"); };', vmContext);
    const body = SCRIPT.replace(/^export const meta/, 'const meta');
    return JSON.parse(JSON.stringify(await vm.runInContext(`(async () => {\n${body}\n})()`, vmContext)));
  }

  /** Types a /relay command. Returns { blocked } or { run, text }. */
  async function command(name, commandArgs = '') {
    const output = await hook({ hook_event_name: 'UserPromptExpansion', expansion_type: 'slash_command', command_name: `relay:${name}`, command_args: commandArgs, command_source: 'plugin' });
    if (output?.decision === 'block') return { blocked: output.reason };
    const text = output.hookSpecificOutput.additionalContext;
    return { text, run: /run (r-\d{8}-[0-9a-f]{6})/.exec(text)?.[1] };
  }

  /** Starts the workflow the way the model does, with only the run identifier. */
  async function launch(run, options = {}) {
    const input = { name: 'relay:orchestrate', args: { run } };
    const started = await hook({ hook_event_name: 'PreToolUse', tool_name: 'Workflow', tool_input: input, tool_use_id: 'w1' });
    const decision = started.hookSpecificOutput;
    if (decision.permissionDecision === 'deny') return { denied: decision.permissionDecisionReason };
    const id = `wf_${run}_${agentNumber}`;
    workflow = id;
    const scriptPath = join(transcripts, session, 'workflows/scripts', `orchestrate-${id}.js`);
    await hook({ hook_event_name: 'PostToolUse', tool_name: 'Workflow', tool_input: decision.updatedInput, tool_response: { runId: id, scriptPath }, tool_use_id: 'w1' });
    const result = await runScript(decision.updatedInput.args, options);
    mkdirSync(dirname(dirname(scriptPath)), { recursive: true });
    if (!options.killed) writeFileSync(join(dirname(dirname(scriptPath)), `${id}.json`), JSON.stringify({ runId: id, status: 'completed', result }));
    return result;
  }

  const run = async (name, commandArgs, options) => {
    const prepared = await command(name, commandArgs);
    assert.ok(prepared.run, `The command did not prepare a run: ${prepared.blocked || prepared.text}`);
    return { ...prepared, ...(await launch(prepared.run, options)) };
  };
  return { store, state, hook, agent, command, launch, run, runScript, callsOf: (name) => state.calls.filter((c) => c.name === name), exists: (path) => existsSync(join(project, path)) };
}

// ---- Ready-made agent behaviour -------------------------------------------------------------

export const finding = (source, lines, symbol, extra = {}) => ({ source, lines, symbol, kind: 'code', summary: `Defines ${symbol}.`, confidence: 'high', ...extra });
export const scoutResult = (findings, extra = {}) => ({ status: 'success', answer: 'The code is in the cited lines.', findings, missing_information: [], ...extra });
export const planTask = (id, extra = {}) => ({
  id, role: 'software_engineer', profile: 'editor', objective: `Do ${id}.`, dependencies: [], context_refs: [], read_paths: [], write_paths: [`${id}.txt`],
  acceptance_criteria: [`${id}.txt contains "${id}"`], verified_by: [], risk: 'low', model_tier: 'standard', ...extra,
});
export const planResult = (tasks, extra = {}) => ({ decision: 'ready', strategy: 'Change the files.', tasks, missing_information: [], ...extra });
export const success = (extra = {}) => ({ status: 'success', summary: 'The task is complete.', unresolved_issues: [], context_requests: [], ...extra });
export const pass = (extra = {}) => ({ verdict: 'PASS', criteria: [{ criterion: 'All', passed: true, evidence: 'a.txt:1' }], findings: [], ...extra });

/** Agents that complete any plan of planTask() tasks. */
export const simpleAgents = (tasks, extra = {}) => ({
  scout: async () => scoutResult([]),
  boss: async () => planResult(tasks),
  editor: async (tools, { header }) => {
    await tools.Write({ file_path: `${header.task}.txt`, content: `${header.task}\n` });
    return success({ changes: [{ path: `${header.task}.txt`, description: 'Created.' }] });
  },
  analyst: async () => success({ report: 'The analysis.' }),
  runner: async (tools, { header, prompt }) => {
    if (header.external) await tools.Bash({ command: /^ {4}(node "[^\n]+)$/m.exec(prompt)[1] });
    else for (const match of prompt.matchAll(/^V\d+:\n\n {4}(.+)$/gm)) await tools.Bash({ command: match[1] });
    return { status: 'done' };
  },
  reviewer: async () => pass(),
  ...extra,
});
