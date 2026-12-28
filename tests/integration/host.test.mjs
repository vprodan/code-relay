import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig, parseOptions } from '../../relay/src/host/config.mjs';
import { testSummary } from '../../relay/src/host/observe.mjs';
import { detectVerification, listFiles, rankFiles, searchTerms, symbolsIn } from '../../relay/src/host/repo.mjs';
import { measure, measureUpTo, pricesFor } from '../../relay/src/host/usage.mjs';
import claude from '../../relay/src/providers/claude.mjs';
import { finding, makeProject, makeSession, planTask, scoutResult, simpleAgents, temporaryDirectory } from '../helpers.mjs';

const providers = { claude };
const files = { 'src/a.js': 'export function alpha() {}\n' };
const withConfig = (t, value) => makeProject(t, { files: { ...files, '.claude/relay.json': typeof value === 'string' ? value : JSON.stringify(value) } });

// ---- Configuration ---------------------------------------------------------------------------

test('command options win over the project, the project over the user, the user over defaults', (t) => {
  const root = withConfig(t, { optimization: { review: 'never' }, execution: { max_retries: 0 }, limits: { scout: { max_tool_calls: 5 } } });
  const env = { CLAUDE_PLUGIN_OPTION_REVIEW_POLICY: 'always', CLAUDE_PLUGIN_OPTION_STANDARD_MODEL: 'opus', CLAUDE_PLUGIN_OPTION_ECONOMY_MODEL: '' };
  const load = (options) => loadConfig(root, { options, providers, env });
  const { config, sources } = load();
  assert.deepEqual([config.optimization.review, config.models.standard, config.models.economy, config.execution.max_retries], ['never', 'opus', 'haiku', 0]);
  assert.deepEqual([config.limits.scout.max_tool_calls, config.limits.scout.max_tokens], [5, 60000], 'nested values merge');
  assert.deepEqual([sources['optimization.review'], sources['models.standard'], sources['models.economy']], ['.claude/relay.json', 'user option', undefined]);
  assert.equal(load(parseOptions('--review always x').layer).config.optimization.review, 'always');
});

test('a project file cannot raise the limits that the user set', (t) => {
  const root = withConfig(t, { budgets: { max_estimated_cost_usd: 50 }, execution: { max_agent_invocations: 4 }, security: { protected_paths: ['infra'] }, agents: { scout: { external_search: true } } });
  const { config, warnings } = loadConfig(root, { providers, env: { CLAUDE_PLUGIN_OPTION_MAX_ESTIMATED_COST_USD: '2', CLAUDE_PLUGIN_OPTION_MAX_AGENT_INVOCATIONS: '10' } });
  assert.equal(config.budgets.max_estimated_cost_usd, 2);
  assert.equal(config.execution.max_agent_invocations, 4, 'lower is allowed');
  assert.equal(config.agents.scout.external_search, false);
  assert.deepEqual(config.security.protected_paths, ['infra']);
  assert.match(warnings.join('\n'), /asks for web access[\s\S]*max_estimated_cost_usd 50. Relay uses your limit, 2/);
});

test('invalid configuration stops the command and names every problem', async (t) => {
  const cases = [
    ['{"models": ', /not valid JSON/],
    [{ execution: { max_retry: 1 }, budgets: { max_total_tokens: -5 } }, /2 problem\(s\)[\s\S]*max_retry[\s\S]*max_total_tokens/],
    [{ models: { economy: 'gpt' } }, /models.economy is "gpt". Use an alias/],
    [{ execution: { max_parallel_writers: 2 } }, /max_parallel_writers/],
  ];
  for (const [value, message] of cases) assert.match((await makeSession(t, withConfig(t, value)).command('run', 'x')).blocked, message);
  assert.throws(() => loadConfig(makeProject(t, { files }), { providers, env: { CLAUDE_PLUGIN_OPTION_MAX_AGENT_INVOCATIONS: 'many' } }), /must be a number. It is "many"/);
});

test('command options', () => {
  const parsed = parseOptions('--max-cost 2.5 --verify "npm test" --verify=\'npm run lint\' --external --review never Fix --this');
  assert.equal(parsed.request, 'Fix --this');
  assert.deepEqual(parsed.layer, {
    budgets: { max_estimated_cost_usd: 2.5 }, verification: { commands: ['npm test', 'npm run lint'], auto_detect: false },
    agents: { scout: { external_search: true } }, optimization: { review: 'never' },
  });
  assert.equal(parseOptions('-- --bogus is a word here').request, '--bogus is a word here');
  assert.equal(parseOptions('--external Search it').request, 'Search it');
  for (const wrong of ['--max-cost free x', '--max-agents 0 x', '--review maybe x', '--verify', '--model opus x']) assert.throws(() => parseOptions(wrong), /Relay does not understand "--/, wrong);
});

test('the forced subagent model is reported, because it defeats routing', (t) => {
  const { warnings } = loadConfig(makeProject(t, { files }), { providers, env: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1', CLAUDE_CODE_SUBAGENT_MODEL: 'opus' } });
  assert.match(warnings.join(), /runs every agent on opus and ignores Relay's model routing/);
});

// ---- Repository facts ------------------------------------------------------------------------

test('search terms prefer identifiers and drop filler words', () => {
  const terms = searchTerms('Please add support for configurable retries in parseConfig and src/http/client.js');
  assert.deepEqual(terms.slice(0, 2).map((x) => x.term).sort(), ['parseConfig', 'src/http/client.js']);
  assert.ok(terms.some((x) => x.term === 'retr'));
  assert.ok(!terms.some((x) => ['please', 'support', 'with'].includes(x.term)));
});

test('files that match the request rank first, with their symbols', (t) => {
  const project = makeProject(t, { files: {
    'src/retry.js': 'export function retryRequest() {}\nconst MAX_RETRIES = 3;\n', 'src/http.js': 'import { retryRequest } from "./retry.js";\nretryRequest();\n',
    'src/colour.js': 'export const red = 1;\n', 'package-lock.json': '{"retry": "retry retry"}', '.env': 'RETRY=1', 'image.bin': 'retry\0retry', '.gitignore': 'ignored.js\n', 'ignored.js': 'retry',
  } });
  const all = listFiles(project);
  assert.ok(!all.includes('ignored.js'));
  const ranked = rankFiles(project, 'Make the retry limit configurable', all);
  assert.deepEqual(ranked.slice(0, 2), [{ path: 'src/retry.js', symbols: ['retryRequest', 'MAX_RETRIES'] }, { path: 'src/http.js', symbols: [] }]);
  for (const path of ['package-lock.json', '.env', 'src/colour.js']) assert.ok(!ranked.some((f) => f.path === path), path);
  const plain = rankFiles(project, 'Make the retry limit configurable', all, { useGit: false });
  assert.equal(plain[0].path, 'src/retry.js', 'folders without Git work too');
});

test('symbols of common languages', () => {
  assert.deepEqual(symbolsIn('class User:\n    def save(self):\n        pass\n\ndef load():\n    x = 1\n'), ['User', 'save', 'load']);
  assert.deepEqual(symbolsIn('pub fn parse() {}\nfunc (s *Server) Start() {}\nexport interface Options {}\n'), ['parse', 'Start', 'Options']);
});

test('verification commands come from the project', (t) => {
  const detect = (contents) => detectVerification(makeProject(t, { files: contents }));
  assert.deepEqual(detect({ 'package.json': '{"scripts":{"test":"node --test","lint":"eslint .","deploy":"x"}}' }), ['npm run lint', 'npm test']);
  assert.deepEqual(detect({ 'package.json': '{"scripts":{"test":"vitest","typecheck":"tsc"}}', 'pnpm-lock.yaml': '' }), ['pnpm run typecheck', 'pnpm test']);
  assert.deepEqual(detect({ 'package.json': '{"scripts":{"test":"echo \\"Error: no test specified\\" && exit 1"}}' }), []);
  assert.deepEqual(detect({ 'go.mod': 'module x' }), ['go test ./...']);
  assert.deepEqual(detect({ 'pyproject.toml': '[tool.pytest.ini_options]\n' }), ['python -m pytest -q']);
  assert.deepEqual(detect({ Makefile: 'build:\n\tcc\ntest: build\n\t./t\n' }), ['make test']);
  assert.deepEqual(detect({ 'package.json': 'not json' }), []);
});

test('test totals are read from common runners', () => {
  assert.equal(testSummary('ℹ tests 5\nℹ pass 5\nℹ fail 0\n'), '5 passed, 0 failed');
  assert.equal(testSummary('Tests:       1 failed, 8 passed, 9 total'), '8 passed, 1 failed');
  assert.equal(testSummary('===== 2 failed, 40 passed in 1.2s ====='), '40 passed, 2 failed');
  assert.equal(testSummary('all good'), null);
});

// ---- Usage -----------------------------------------------------------------------------------

test('usage counts each response once and prices it by model', (t) => {
  const path = join(temporaryDirectory(t, 'relay-usage-'), 'a.jsonl');
  const line = (id, model, usage, content = []) => `${JSON.stringify({ type: 'assistant', message: { id, model, content, usage } })}\n`;
  const first = { input_tokens: 10, output_tokens: 100, cache_creation_input_tokens: 1000, cache_read_input_tokens: 5000, cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 0 } };
  writeFileSync(path, line('m1', 'claude-sonnet-5-6', first) + line('m1', 'claude-sonnet-5-6', first, [{ type: 'tool_use', id: 'x1', name: 'Read' }]) + '{"type":"assi');
  const price = pricesFor('claude-sonnet-5-6');
  const usage = measure(path);
  assert.deepEqual([usage.input, usage.output, usage.cache_write, usage.cache_read, usage.tool_calls], [10, 100, 1000, 5000, 1]);
  assert.equal(usage.cost_usd.toFixed(8), ((10 * price.input + 100 * price.output + 1000 * price.cache_write_5m + 5000 * price.cache_read) / 1e6).toFixed(8));
  assert.equal(measureUpTo(path, 'x1', 0).complete, true);
  assert.equal(measureUpTo(path, 'missing', 0).complete, false);

  writeFileSync(path, line('m1', 'some-future-model', first));
  assert.equal(measure(path).cost_usd, null, 'an unknown price stays unknown');
  assert.equal(measure(join(path, 'none')), null);
});

test('long prompts use the higher price where one exists', (t) => {
  const path = join(temporaryDirectory(t, 'relay-usage-'), 'a.jsonl');
  const costFor = (input) => {
    writeFileSync(path, `${JSON.stringify({ type: 'assistant', message: { id: 'm', model: 'claude-haiku-5-5', content: [], usage: { input_tokens: input, output_tokens: 0 } } })}\n`);
    return measure(path).cost_usd / input;
  };
  const price = pricesFor('claude-haiku-5-5');
  if (price.above_100k_prompt) assert.ok(costFor(200_000) > costFor(50_000));
  else assert.equal(costFor(200_000).toFixed(12), costFor(50_000).toFixed(12));
  assert.deepEqual(pricesFor('claude-sonnet-5-6-20261001'), pricesFor('claude-sonnet-5-6'));
  assert.equal(pricesFor('gpt-9'), null);
});

// ---- Views -----------------------------------------------------------------------------------

test('status shows tasks, use and remaining limits', async (t) => {
  const project = makeProject(t, { files });
  const session = makeSession(t, project, { agents: simpleAgents([planTask('T1'), planTask('T2', { dependencies: ['T1'] })]) });
  assert.match((await session.command('status')).text, /no runs for this project/);
  const { run } = await session.command('run', '--verify true Create files');
  assert.match((await session.command('status')).text, /Prepared, not started/);
  await session.launch(run);
  const { text } = await session.command('status', run);
  assert.match(text, /\*\*State:\*\* COMPLETED[\s\S]*Completed tasks[\s\S]*T1 \(standard: sonnet\): Do T1[\s\S]*T2/);
  assert.match(text, /18 of 24 agent invocations/);
  assert.match(text, /of \$10.00 estimated cost/);
  assert.ok(!text.includes('/relay:resume'));
  assert.match((await session.command('status', 'r-20200101-abcdef')).text, /has no run r-20200101-abcdef for this project. Recent runs: r-/);
});

test('status shows work in progress and how to continue a stopped run', async (t) => {
  const seen = [];
  const session = makeSession(t, makeProject(t, { files }), {
    agents: simpleAgents([planTask('T1'), planTask('T2')], { editor: async (tools, { header }) => {
      await tools.Write({ file_path: `${header.task}.txt`, content: 'x' });
      if (header.task === 'T1') seen.push((await session.command('status')).text);
      return header.task === 'T1' ? { status: 'success', summary: 'Done.', unresolved_issues: [], context_requests: [] } : { status: 'blocked', summary: 'The API key is missing.', unresolved_issues: ['No key.'], context_requests: [] };
    } }),
  });
  await session.run('run', '--review never Create files');
  assert.match(seen[0], /\*\*State:\*\* Running[\s\S]*Running tasks\*\*\n- T1[\s\S]*Pending tasks\*\*\n- T2/);
  assert.match((await session.command('status')).text, /Completed tasks\*\*\n- T1[\s\S]*Failed tasks\*\*\n- T2[\s\S]*Continue with `\/relay:resume r-/);
});

test('config lists every value with its source', async (t) => {
  const { text } = await makeSession(t, withConfig(t, { execution: { max_retries: 2 } }), { env: { CLAUDE_PLUGIN_OPTION_PREMIUM_MODEL: 'fable' } }).command('config');
  assert.match(text, /execution.max_retries +2 +.claude\/relay.json/);
  assert.match(text, /models.premium +"fable" +user option/);
  assert.match(text, /models.economy +"haiku" +default/);
  assert.match(text, /\*\*Providers:\*\* claude/);
});

test('doctor finds blocking settings', async (t) => {
  const user = temporaryDirectory(t, 'relay-user-');
  writeFileSync(join(user, 'settings.json'), JSON.stringify({ disableWorkflows: true, availableModels: ['sonnet', 'haiku'], permissions: { deny: ['Agent(relay:editor)'] } }));
  const session = makeSession(t, makeProject(t, { files }), { env: { CLAUDE_CONFIG_DIR: user, CLAUDE_CODE_EXECPATH: '/nonexistent/claude', CLAUDE_CODE_DISABLE_WORKFLOWS: '' } });
  const { text } = await session.command('doctor');
  assert.match(text, /NOTE Claude Code version: not detected/);
  assert.match(text, /OK {3}Agent definitions: 7 agents/);
  assert.match(text, /FAIL Workflow support: turned off by .*settings.json/);
  assert.match(text, /FAIL Permissions: denied: Agent\(relay:editor\)/);
  assert.match(text, /FAIL Model for premium: opus. availableModels in your settings does not list it/);
});

// ---- Review scope ----------------------------------------------------------------------------

test('review finds ranges, paths, new files and leaves credentials out', async (t) => {
  const project = makeProject(t, { files });
  const session = makeSession(t, project, { agents: { reviewer: async () => ({ verdict: 'PASS', criteria: [{ criterion: 'No defect', passed: true, evidence: 'src/a.js:1' }], findings: [] }) } });
  assert.match((await session.command('review')).blocked, /no uncommitted changes to review/);
  writeFileSync(join(project, 'src/a.js'), 'export function alpha() { return 1; }\n');
  writeFileSync(join(project, 'new.js'), 'let added = 1;\n');
  writeFileSync(join(project, '.env'), 'PASSWORD=hunter2hunter2\n');
  const prepared = await session.command('review');
  assert.match(prepared.text, /may hold credentials: .env/);
  await session.launch(prepared.run);
  const { prompt } = session.callsOf('reviewer')[0];
  assert.match(prompt, /return 1;[\s\S]*let added = 1;|let added = 1;[\s\S]*return 1;/);
  assert.ok(!prompt.includes('hunter2'));

  await session.launch((await session.command('review', 'new.js for style')).run);
  assert.ok(!session.callsOf('reviewer')[1].prompt.includes('return 1;'), 'a path limits the review');
  execFileSync('git', ['-C', project, 'add', 'src/a.js', 'new.js']);
  execFileSync('git', ['-C', project, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'x']);
  await session.launch((await session.command('review', 'HEAD~1..HEAD')).run);
  assert.match(session.callsOf('reviewer')[2].prompt, /return 1;/);
  assert.match((await session.command('review', 'HEAD~1..HEAD~1')).blocked, /no changes in HEAD~1..HEAD~1/);
  assert.match((await makeSession(t, makeProject(t, { files, git: false })).command('review')).blocked, /not a Git repository/);
});

test('a project folder without Git works', async (t) => {
  const session = makeSession(t, makeProject(t, { files, git: false }), { agents: { scout: async () => scoutResult([finding('src/a.js', [1, 1], 'alpha')]) } });
  assert.match((await session.run('look', 'Where is alpha?')).report, /src\/a.js:1/);
});

test('data belongs to one project folder', async (t) => {
  const data = temporaryDirectory(t, 'relay-data-');
  await makeSession(t, makeProject(t, { files }), { data, agents: simpleAgents([planTask('T1')]) }).run('run', '--verify true Create a file');
  assert.match((await makeSession(t, makeProject(t, { files }), { data }).command('status')).text, /no runs for this project/);
});
