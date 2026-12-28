import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { buildCheckpoint } from '../../relay/src/host/prepare.mjs';
import { hash } from '../../relay/src/host/store.mjs';
import codex from '../../relay/src/providers/codex.mjs';
import { ROOT, makeProject, makeSession, planTask, simpleAgents, temporaryDirectory } from '../helpers.mjs';

function codexSession(t, model = 'good', { config = {}, env = {}, task = planTask('T1') } = {}) {
  const bin = temporaryDirectory(t);
  const log = join(bin, 'calls');
  copyFileSync(join(ROOT, 'tests/fixtures/codex'), join(bin, 'codex'));
  chmodSync(join(bin, 'codex'), 0o755);
  const project = makeProject(t, { files: {
    'src/a.js': 'export const a = 1;\n',
    '.claude/relay.json': JSON.stringify({ execution: { max_retries: 0, max_replans: 0 }, ...config }),
  } });
  const session = makeSession(t, project, {
    env: {
      PATH: bin + delimiter + process.env.PATH, RELAY_CODEX_LOG: log, CLAUDE_PLUGIN_OPTION_STANDARD_MODEL: `codex:${model}`,
      CLAUDE_CODE_EXECPATH: '/nonexistent/claude', ...env,
    },
    agents: simpleAgents([task]),
  });
  const calls = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
  return { session, calls, project };
}

function checkCall({ args, cwd, input }, project, sandbox, effort = 'medium') {
  assert.equal(cwd, project);
  assert.deepEqual(args, [
    'exec', '--model', 'good', '--effort', effort, '--cd', project, '--sandbox', sandbox,
    '--no-subagents', '--disable', 'multi_agent_v2', '--no-read-memories', '--web-search', 'disabled',
    '--ephemeral', '--json', '--output-last-message', args.at(-2), '-',
  ]);
  assert.ok(!existsSync(args.at(-2)), 'the temporary output file was removed');
  assert.match(input, /Return only JSON that matches this schema:\n\{.*\}\n\n# Task/);
  assert.doesNotMatch(input, /"observed":/);
}

test('Codex edits and reviews through Claude Runners, with separate usage in reports and checkpoints', async (t) => {
  const { session, project, calls } = codexSession(t);
  const result = await session.run('run', '--review always --verify "test -f T1.txt" Create a file');
  assert.equal(result.state, 'COMPLETED', result.report);
  assert.equal(result.verification, 'passed');
  assert.equal(result.review, 'PASS');
  assert.deepEqual(session.state.calls.map((c) => c.options.model), ['haiku', 'opus', 'haiku', 'haiku', 'haiku']);
  const [editor, reviewer] = calls();
  checkCall(editor, project, 'workspace-write');
  assert.match(editor.input, /exactly one task[\s\S]*T1.txt contains "T1"/);
  checkCall(reviewer, project, 'read-only');
  assert.match(reviewer.input, /independent Reviewer[\s\S]*\+T1/);
  for (const text of [result.report, (await session.command('status')).text]) {
    assert.match(text, /on codex:good: 1 invocation, 30 input, 20 cached, 5 output tokens, cost unavailable/);
    assert.match(text, /runner on claude-haiku-5-5: 3 invocations/);
    assert.match(text, /Total: 7 invocations, 8,950 new tokens/);
    assert.match(text, /cost limit does not count Codex work/);
  }
  const { budget } = buildCheckpoint(session.store, session.store.spec(result.run)).checkpoint;
  assert.equal(budget.totals.invocations, 7);
  assert.equal(budget.totals.unpriced, 2);
  assert.equal(budget.by_model['specialist codex:good'].input, 30);
  assert.equal(session.store.read(result.run, 'external/T1-A1.result.json').observed.usage.cost_usd, null);
});

test('Codex analysis and searches are read-only and the host checks the cited lines', async (t) => {
  const analyst = codexSession(t, 'good', { task: planTask('T1', { profile: 'analyst', write_paths: [], read_paths: ['src/a.js'] }) });
  const analysis = await analyst.session.run('run', '--review never Explain the constant');
  assert.equal(analysis.state, 'COMPLETED', analysis.report);
  assert.match(analysis.report, /The value in src\/a.js:1 is 1/);
  checkCall(analyst.calls()[0], analyst.project, 'read-only');

  const scout = codexSession(t, 'good', {
    env: { CLAUDE_PLUGIN_OPTION_ECONOMY_MODEL: 'codex:good', CLAUDE_PLUGIN_OPTION_STANDARD_MODEL: 'sonnet' },
    config: { agents: { runner: { tier: 'standard' } } },
  });
  const answer = await scout.session.run('look', 'Where is a defined?');
  assert.equal(answer.state, 'COMPLETED', answer.report);
  assert.match(answer.report, /src\/a.js:1/);
  assert.equal(scout.session.state.calls[0].options.model, 'sonnet');
  assert.equal(scout.session.store.attempts(answer.run)[0].observed.findings[0].verified, true);
  checkCall(scout.calls()[0], scout.project, 'read-only', 'low');
});

test('Codex stays opt-in, cannot be assigned by the repository and cannot plan or run commands', async (t) => {
  for (const [options, reason] of [
    [{ config: { agents: { scout: { tier: 'standard' } } } }, /Only you can do that/],
    [{
      env: { CLAUDE_PLUGIN_OPTION_ECONOMY_MODEL: 'codex:other' },
      config: { agents: { runner: { tier: 'premium' }, scout: { tier: 'standard' } } },
    }, /Only you can do that/],
    [{ config: { models: { fallbacks: { standard: 'codex:good' } } } }, /Only you can enable/],
    [{ env: { CLAUDE_PLUGIN_OPTION_ECONOMY_MODEL: 'codex:good' } }, /cannot act as the runner/],
    [{ env: { CLAUDE_PLUGIN_OPTION_PREMIUM_MODEL: 'codex:good' } }, /cannot act as the boss/],
    [{ env: { CLAUDE_PLUGIN_OPTION_STANDARD_MODEL: 'codex:--flag' } }, /Use codex:<model>/],
  ]) {
    const { session, calls } = codexSession(t, 'good', options);
    assert.match((await session.command('run', 'Create a file')).blocked, reason);
    assert.deepEqual(calls(), []);
  }
});

test('doctor checks version and sign-in only for an active Codex tier', async (t) => {
  const defaults = codexSession(t, 'good', { env: { CLAUDE_PLUGIN_OPTION_STANDARD_MODEL: '' } });
  assert.doesNotMatch((await defaults.session.command('doctor')).text, /Codex CLI|Codex sign-in/);
  assert.deepEqual(defaults.calls(), []);
  const user = temporaryDirectory(t);
  writeFileSync(join(user, 'settings.json'), '{"availableModels":["haiku","opus"]}');
  const { session, calls } = codexSession(t, 'good', { env: { CLAUDE_CONFIG_DIR: user } });
  const { text } = await session.command('doctor');
  assert.match(text, /OK +Codex CLI: 0.180.0/);
  assert.match(text, /OK +Codex sign-in: Signed in/);
  assert.doesNotMatch(text, /FAIL Model for standard/);
  assert.deepEqual(calls().map((c) => c.args), [['--version'], ['login', 'status']]);
  const signedOut = codexSession(t, 'good', { env: { RELAY_SIGNED_OUT: '1' } });
  assert.match((await signedOut.session.command('doctor')).text, /FAIL Codex sign-in: .*codex login/);
  const missing = codexSession(t, 'good', { env: { PATH: user } });
  assert.match((await missing.session.command('doctor')).text, /FAIL Codex CLI: Not found.*Install Codex CLI on PATH/);
});

test('Codex errors name a next step without copying raw diagnostics', async (t) => {
  for (const [model, reason] of [
    ['signed-out', /exit code 1.*not signed in.*codex login/],
    ['unknown', /cannot use "unknown".*\/config/],
    ['malformed', /not valid JSON/],
    ['empty', /wrote no final message/],
    ['invalid', /codex returned an invalid result.*status/],
  ]) {
    const { session } = codexSession(t, model);
    const result = await session.run('run', 'Create a file');
    assert.equal(result.state, 'FAILED', result.report);
    assert.match(result.report, reason);
    assert.doesNotMatch(result.report, /private diagnostic/);
    if (model === 'malformed') assert.match(result.report, /30 input, 20 cached, 5 output/);
  }
});

test('a Codex scope violation or crash after edits stops retries', async (t) => {
  for (const [model, reason] of [
    ['stray', /outside its task: stray.txt/], ['wreck', /outside its task: src\/a.js.*exit code 3/],
    ['crash', /exit code 3[\s\S]*Check T1.txt/],
  ]) {
    const { session, calls } = codexSession(t, model, { config: { execution: { max_retries: 1 } } });
    const result = await session.run('run', 'Create a file');
    assert.equal(result.state, 'FAILED');
    assert.match(result.report, reason);
    assert.doesNotMatch(result.report, /private diagnostic/);
    assert.equal(calls().length, 1);
  }
});

test('Codex workspace checks detect changes to credential files without copying their contents', async (t) => {
  const { project, session } = codexSession(t, 'secret');
  writeFileSync(join(project, '.env'), 'private marker\n');
  const result = await session.run('run', 'Create a file');
  assert.ok(!existsSync(join(session.store.runDir(result.run), 'originals', hash('.env').slice(0, 24))));
  assert.match(result.report, /outside its task: .env/);
  assert.doesNotMatch(JSON.stringify(session.store.attempts(result.run)), /private marker/);
  assert.doesNotMatch(JSON.stringify(buildCheckpoint(session.store, session.store.spec(result.run))), /private marker/);
});

test('the external process timeout rejects even a valid final file', async (t) => {
  const { session } = codexSession(t, 'hang', { config: { limits: { specialist: { timeout_seconds: 10 } } } });
  const result = await session.run('run', 'Create a file');
  assert.equal(result.state, 'FAILED');
  assert.match(result.report, /codex timed out after 10 seconds/);
  assert.match(result.report, /30 input, 20 cached, 5 output/);
});

test('the agent and token limits include Codex and its Runner', async (t) => {
  const agents = codexSession(t);
  assert.match((await agents.session.run('run', '--max-agents 3 Create a file')).report, /RESOURCE_LIMIT.*two agent invocations/);
  assert.equal(agents.calls().length, 0);
  const tokens = codexSession(t, 'good', { config: { budgets: { max_total_tokens: 4450 } } });
  const result = await tokens.session.run('run', '--verify true Create a file');
  assert.match(result.report, /RESOURCE_LIMIT.*4475 new tokens/);
  assert.equal(tokens.calls().length, 1);
});

test('Codex sums completed turns, ignores noise and leaves missing usage unknown', () => {
  const parse = (stdout) => codex.parse({ model: 'good', stdout, stderr: '', exitCode: 0, output: '```json\n{"status":"success"}\n```\n' });
  const turn = '{"type":"turn.completed","usage":{"input_tokens":50,"cached_input_tokens":20,"output_tokens":5}}\n';
  const { result, usage } = parse(turn + 'noise\n' + turn);
  assert.deepEqual([result.status, usage.input, usage.cache_read, usage.output, usage.cost_usd], ['success', 60, 40, 10, null]);
  assert.equal(parse('').usage, null);
});
