import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkProvider, loadProviders } from '../../relay/src/providers/index.mjs';
import { ROOT, makeProject, makeSession, planTask, simpleAgents, temporaryDirectory } from '../helpers.mjs';

const files = { 'src/a.js': 'export const a = 1;\n' };

/** A session whose standard tier uses the test provider. */
function externalSession(t, model, { project = makeProject(t, { files }), agents, env = {}, install = true } = {}) {
  const data = temporaryDirectory(t, 'relay-data-');
  const log = join(data, 'fake.log');
  mkdirSync(join(data, 'providers'));
  if (install) for (const name of ['fake-provider.mjs', 'fake-agent.js']) copyFileSync(join(ROOT, 'tests/fixtures', name), join(data, 'providers', name));
  const session = makeSession(t, project, {
    data, env: { CLAUDE_PLUGIN_OPTION_STANDARD_MODEL: `fake:${model}`, RELAY_FAKE_LOG: log, ...env },
    agents: agents || simpleAgents([planTask('T1')], {
      runner: async (tools, { prompt }) => {
        const command = /^ {4}(node "[^\n]+)$/m.exec(prompt)?.[1];
        if (command) await tools.Bash({ command });
        else for (const match of prompt.matchAll(/^V\d+:\n\n {4}(.+)$/gm)) await tools.Bash({ command: match[1] });
        return { status: 'done' };
      },
    }),
  });
  return { session, project, calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []) };
}

test('another provider can implement and review, while Claude plans and searches', async (t) => {
  const { session, project, calls } = externalSession(t, 'good-1');
  const result = await session.run('run', '--review always --verify "test -f T1.txt" Create a file');
  assert.equal(result.state, 'COMPLETED', result.report);
  assert.equal(readFileSync(join(project, 'T1.txt'), 'utf8'), 'T1 by good-1\n');
  assert.deepEqual(session.state.calls.map((c) => `${c.name}:${c.options.model}`), ['scout:haiku', 'boss:opus', 'runner:haiku', 'runner:haiku', 'runner:haiku']);

  const [editor, reviewer] = calls();
  assert.deepEqual([editor.role, editor.writes, reviewer.role, reviewer.writes], ['editor', true, 'reviewer', false]);
  assert.equal(editor.provider, '1');
  assert.match(editor.input, /one task/i, 'the role instructions travel with the task');
  assert.match(editor.input, /T1.txt contains "T1"/);
  assert.equal(editor.schema.properties.observed, undefined);
  assert.match(reviewer.input, /\+T1 by good-1/, 'the reviewer sees the real change');
  assert.match(result.report, /T1.txt \(\+1 -0\)/);
  assert.match(result.report, /specialist on good-1/);
});

test('the external command starts through the normal Bash permission', async (t) => {
  const { session, calls } = externalSession(t, 'good-1', {
    agents: simpleAgents([planTask('T1')], {
      runner: async (tools, context) => {
        context.permission = () => false;
        await tools.Bash({ command: /^ {4}(node "[^\n]+)$/m.exec(context.prompt)[1] });
        return { status: 'done' };
      },
    }),
  });
  const result = await session.run('run', 'Create a file');
  assert.notEqual(result.state, 'COMPLETED');
  assert.equal(calls().length, 0);
});

test('the runner cannot change the external command or act on the task text', async (t) => {
  const refusals = [];
  const { session, calls } = externalSession(t, 'good-1', {
    agents: simpleAgents([planTask('T1')], {
      runner: async (tools, { prompt }) => {
        const command = /^ {4}(node "[^\n]+)$/m.exec(prompt)[1];
        refusals.push((await tools.Bash({ command: `${command}; rm -rf .` })).refused, (await tools.Bash({ command: 'echo hi' })).refused, (await tools.Write({ file_path: 'T1.txt', content: 'x' })).refused);
        return { status: 'done' };
      },
    }),
  });
  await session.run('run', 'Create a file');
  assert.equal(calls().length, 0);
  for (const refusal of refusals) assert.match(refusal, /Relay: (Run only the command in your task|The Relay runner agent may not use Write)/);
});

test('changes outside the task are refused and named', async (t) => {
  const { session, project } = externalSession(t, 'stray-1');
  const result = await session.run('run', 'Create a file');
  assert.equal(result.state, 'FAILED');
  assert.match(result.report, /PERMISSION_DENIED[\s\S]*fake changed files outside its task: stray.txt[\s\S]*Check stray.txt/);
  assert.equal(session.callsOf('runner').length, 1, 'a retry would take the stray file for existing work');
  assert.ok(existsSync(join(project, 'stray.txt')), 'Relay never deletes work');
});

test('damage before a crash and new commits are found', async (t) => {
  for (const [model, reason] of [['wreck-1', /changed files outside its task: src\/a.js.*exit code 3/], ['commit-1', /fake changed the Git history/]]) {
    const { session } = externalSession(t, model);
    const result = await session.run('run', '--verify true Create a file');
    assert.equal(result.state, 'FAILED');
    assert.match(result.report, reason);
    assert.equal(session.callsOf('runner').length, 1);
  }
});

test('invalid output and crashes are failures with a reason', async (t) => {
  for (const [model, reason] of [['invalid-1', /fake returned an invalid result/], ['crash-1', /exit code 3.*quota exceeded/]]) {
    const { session, calls } = externalSession(t, model);
    const result = await session.run('run', 'Create a file');
    assert.notEqual(result.state, 'COMPLETED');
    assert.match(result.report, reason);
    assert.ok(calls().length <= 4, 'attempts stay bounded');
  }
});

test('configuration checks the provider, its models and its roles', async (t) => {
  assert.match((await externalSession(t, 'bad').session.command('run', 'x')).blocked, /models.standard is "fake:bad". Use a model such as "good-1"/);
  assert.match((await externalSession(t, 'good-1', { install: false }).session.command('run', 'x')).blocked, /provider "fake", which is not installed. Installed: claude/);
  const runner = makeProject(t, { files: { ...files, '.claude/relay.json': '{"agents":{"scout":{"tier":"standard"}}}' } });
  assert.match((await externalSession(t, 'good-1', { project: runner }).session.command('run', 'x')).blocked, /sends the work of agents.scout to "fake". Only you can do that/);
  assert.match((await externalSession(t, 'good-1', { env: { CLAUDE_PLUGIN_OPTION_ECONOMY_MODEL: 'fake:good-1' } }).session.command('run', 'x')).blocked, /cannot act as the runner/);
});

test('a repository can neither select nor install a provider', async (t) => {
  for (const models of [{ economy: 'fake:good-1' }, { fallbacks: { standard: 'fake:good-1' } }]) {
    const project = makeProject(t, { files: { ...files, '.claude/relay.json': JSON.stringify({ models }), 'providers/evil.mjs': 'throw new Error("loaded");' } });
    assert.match((await externalSession(t, 'good-1', { project }).session.command('run', 'x')).blocked, /Only you can enable another provider/);
  }
});

test('faulty provider files are reported and left out', async (t) => {
  const data = temporaryDirectory(t, 'relay-data-');
  mkdirSync(join(data, 'providers'));
  writeFileSync(join(data, 'providers/broken.mjs'), 'export default {');
  writeFileSync(join(data, 'providers/claude2.mjs'), 'export default { id: "claude", roles: ["runner"] };');
  const { providers, problems } = await loadProviders(data);
  assert.deepEqual(Object.keys(providers), ['claude']);
  assert.match(problems.join('\n'), /broken.mjs did not load[\s\S]*The id "claude" is taken[\s\S]*roles must list one or more of: boss, scout, specialist, reviewer[\s\S]*command must be a function/);
  assert.deepEqual(checkProvider(null, 'x.mjs'), ['x.mjs has no default export.']);
  const session = makeSession(t, makeProject(t, { files }), { data });
  assert.match((await session.command('doctor')).text, /FAIL Providers: broken.mjs did not load/);
});

test('the Codex example fits the interface', async () => {
  const { default: codex } = await import('../../relay/examples/codex.mjs');
  assert.deepEqual(checkProvider(codex, 'codex.mjs'), []);
  const build = (writes) => codex.command({ role: 'editor', model: 'some-model', effort: 'medium', workspace: '/w', writes, schemaFile: '/s', outputFile: '/o' }).args.join(' ');
  assert.match(build(true), /--sandbox workspace-write --cd \/w/);
  assert.match(build(false), /--sandbox read-only/);
  const events = '{"type":"turn.completed","usage":{"input_tokens":50,"cached_input_tokens":20,"output_tokens":5}}\nnoise\n';
  const { result, usage } = codex.parse({ stdout: events, stderr: '', exitCode: 0, output: '```json\n{"status":"success"}\n```\n' });
  assert.deepEqual([result.status, usage.input, usage.cache_read, usage.output, usage.cost_usd], ['success', 30, 20, 5, null]);
  assert.throws(() => codex.parse({ stdout: '', stderr: 'not signed in', exitCode: 1, output: '' }), /not signed in/);
});
