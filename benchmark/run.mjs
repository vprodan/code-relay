// Live benchmark: the same objective for one Opus agent, one Sonnet agent and Relay.
// It uses your Claude Code sign-in and spends real tokens. See relay/docs/testing.md.
//
// Usage: node benchmark/run.mjs [--tasks retry,shop] [--approaches opus,sonnet,relay]
//                               [--repeat 1] [--session-model haiku] [--parallel 3] [--keep]

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const { values: options } = parseArgs({ options: {
  tasks: { type: 'string', default: 'retry,shop' }, approaches: { type: 'string', default: 'opus,sonnet,relay' },
  repeat: { type: 'string', default: '1' }, 'session-model': { type: 'string', default: 'haiku' },
  parallel: { type: 'string', default: '3' }, keep: { type: 'boolean', default: false },
} });
const config = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
const output = mkdtempSync(join(tmpdir(), 'relay-benchmark-'));

const jsonLines = (path) => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').flatMap((line) => {
  try {
    return line ? [JSON.parse(line)] : [];
  } catch {
    return [];
  }
}) : []);

/** Every transcript of a session: the main one and those of its workflow agents. */
function transcripts(session) {
  const projects = join(config, 'projects');
  const project = readdirSync(projects).map((name) => join(projects, name)).find((dir) => existsSync(join(dir, `${session}.jsonl`)));
  if (!project) return { main: null, agents: [] };
  const folder = join(project, session, 'subagents');
  const agents = existsSync(folder) ? readdirSync(folder, { recursive: true }).filter((name) => /agent-[^/]+\.jsonl$/.test(name)).map((name) => join(folder, name)) : [];
  return { main: join(project, `${session}.jsonl`), agents };
}

/** The largest prompt that one agent sent to its model. */
const peakContext = (path) => Math.max(0, ...jsonLines(path).filter((l) => l.type === 'assistant' && l.message?.usage)
  .map(({ message: { usage: u } }) => (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0)));

function start(task, approach, log) {
  const prompt = approach === 'relay' ? `/relay:run --verify "${task.verify}" ${task.objective}` : `${task.objective} The command that checks this project is: ${task.verify}`;
  const model = approach === 'relay' ? options['session-model'] : approach;
  const env = { ...process.env, ...(approach === 'relay' ? {} : { RELAY_PLUGIN: '' }) };
  return new Promise((resolve) => {
    let stdout = '';
    const child = spawn(join(root, 'tests/live/run.sh'), [join(root, task.project), log, 'auto', prompt, '--model', model, '--strict-mcp-config'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
    child.stdout.on('data', (data) => { stdout += data; });
    child.on('close', () => resolve(stdout.trim().split('\n').at(-1)));
  });
}

async function measure({ task, approach, round }) {
  const log = join(output, `${task.name}-${approach}-${round}.jsonl`);
  const started = Date.now();
  const workspace = await start(task, approach, log);
  const seconds = Math.round((Date.now() - started) / 1000);

  const events = jsonLines(log);
  const result = events.findLast((e) => e.type === 'result') || {};
  const models = Object.entries(result.modelUsage || {});
  const sum = (field) => models.reduce((total, [, usage]) => total + (usage[field] || 0), 0);
  const { main, agents } = transcripts(result.session_id);
  const reported = /^- Total: (\d+) invocation/m.exec(result.result || '');
  const [, command, ...args] = /^(\S+) ?(.*)$/.exec(task.verify);
  const verification = spawnSync(command, args.join(' ').split(' ').filter(Boolean), { cwd: workspace, encoding: 'utf8' });
  const acceptance = spawnSync(process.execPath, [join(root, 'benchmark/accept.mjs'), task.name], { cwd: workspace, encoding: 'utf8', timeout: 60000 });
  const checks = JSON.parse(acceptance.stdout || '{"total":0,"passed":0,"failed":["no output"]}');
  const files = spawnSync('git', ['-C', workspace, 'status', '--short'], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean).length;
  if (!options.keep) rmSync(workspace, { recursive: true, force: true });
  const row = {
    task: task.name, approach, round, seconds,
    finished: approach === 'relay' ? /^## Execution completed/m.test(result.result || '') : result.subtype === 'success',
    verification_passed: verification.status === 0, checks_passed: checks.passed, checks_total: checks.total, failed_checks: checks.failed, files_changed: files,
    cost_usd: result.total_cost_usd ?? null,
    premium_cost_usd: models.filter(([id]) => /opus|fable/.test(id)).reduce((total, [, usage]) => total + usage.costUSD, 0),
    session_model: approach === 'relay' ? options['session-model'] : approach,
    input_tokens: sum('inputTokens'), output_tokens: sum('outputTokens'), cache_write_tokens: sum('cacheCreationInputTokens'), cache_read_tokens: sum('cacheReadInputTokens'),
    agents: approach === 'relay' ? Number(reported?.[1] ?? agents.length) : 1,
    // Relay names attempts <task>-A<n>. A second attempt is a retry, and tasks C<n> are corrections.
    retries: agents.filter((path) => /"attempt\\*":\\*"[\w-]+-A?[2-9]\d*\\*"/.test(readFileSync(path, 'utf8').slice(0, 4000)) && !/"attempt\\*":\\*"(scout|verify|review)-/.test(readFileSync(path, 'utf8').slice(0, 4000))).length,
    corrections: agents.filter((path) => /"attempt\\*":\\*"C\d+-A1/.test(readFileSync(path, 'utf8').slice(0, 4000))).length,
    peak_context_tokens: approach === 'relay' ? agents.map(peakContext).sort((a, b) => b - a) : main ? [peakContext(main)] : [],
    models: Object.fromEntries(models.map(([id, usage]) => [id, Number(usage.costUSD.toFixed(5))])),
  };
  console.error(`${basename(log, '.jsonl')}: ${row.checks_passed}/${row.checks_total} checks, $${row.cost_usd?.toFixed(3)}, ${seconds} s${options.keep ? `, ${workspace}` : ''}`);
  return row;
}

const names = (text) => text.split(',').map((name) => name.trim()).filter(Boolean);
const tasks = names(options.tasks).map((name) => ({ name, ...JSON.parse(readFileSync(join(root, 'benchmark/tasks', name, 'task.json'), 'utf8')) }));
const queue = [];
for (let round = 1; round <= Number(options.repeat); round += 1) for (const task of tasks) for (const approach of names(options.approaches)) queue.push({ task, approach, round });
const rows = [];
await Promise.all(Array.from({ length: Number(options.parallel) }, async () => {
  while (queue.length) rows.push(await measure(queue.shift()));
}));

const version = spawnSync('claude', ['--version'], { encoding: 'utf8' }).stdout.trim();
const record = { kind: 'live measurement', date: new Date().toISOString(), claude_code: version, runs: rows.sort((a, b) => a.task.localeCompare(b.task) || a.approach.localeCompare(b.approach) || a.round - b.round) };
const file = join(root, 'benchmark/results', `live-${record.date.slice(0, 19).replaceAll(':', '')}.json`);
mkdirSync(dirname(file), { recursive: true });
writeFileSync(file, `${JSON.stringify(record, null, 1)}\n`);

const median = (list) => [...list].sort((a, b) => a - b)[Math.floor((list.length - 1) / 2)];
const range = (list, format) => (list.length > 1 ? `${format(median(list))} (${format(Math.min(...list))}-${format(Math.max(...list))})` : format(list[0]));
console.log('| Task | Approach | Runs | Checks passed | Cost, USD | Premium model, USD | Time, s | New tokens | Cached tokens | Agents | Largest context |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
for (const task of tasks) {
  for (const approach of names(options.approaches)) {
    const own = rows.filter((r) => r.task === task.name && r.approach === approach);
    const dollars = (n) => n.toFixed(3);
    const thousands = (n) => `${Math.round(n / 1000)}k`;
    console.log(`| ${[task.name, approach, own.length, `${own.reduce((n, r) => n + r.checks_passed, 0)} of ${own.reduce((n, r) => n + r.checks_total, 0)}`,
      range(own.map((r) => r.cost_usd), dollars), range(own.map((r) => r.premium_cost_usd), dollars), range(own.map((r) => r.seconds), String),
      range(own.map((r) => r.input_tokens + r.cache_write_tokens + r.output_tokens), thousands), range(own.map((r) => r.cache_read_tokens), thousands),
      range(own.map((r) => r.agents), String), range(own.map((r) => r.peak_context_tokens[0] || 0), thousands)].join(' | ')} |`);
  }
}
console.error(`\nSaved ${file}\nRaw output: ${output}`);
