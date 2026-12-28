// Text for /relay:status, /relay:config and /relay:doctor.

import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseModel, TIERS } from '../core/router.mjs';
import { usageLines } from '../core/report.mjs';
import { createBudget } from '../core/budget.mjs';
import { validatePlan } from '../core/plan.mjs';
import { loadProviders } from '../providers/index.mjs';
import { checkCodex } from '../providers/codex.mjs';
import { ConfigError, PROJECT_FILE, loadConfig } from './config.mjs';
import { countCache, loadMemory } from './memory.mjs';
import { workflowResult } from './activity.mjs';
import { describeProject } from './prepare.mjs';
import { TOOLS } from './guard.mjs';
import { git } from './repo.mjs';
import { readJson } from './store.mjs';
import { PRICING_DATE } from './usage.mjs';

const PLUGIN = fileURLToPath(new URL('../../', import.meta.url));
export const MINIMUM_VERSION = '2.1.323';
const bullets = (items, empty = 'None') => (items.length ? items.map((i) => `- ${i}`).join('\n') : `- ${empty}`);

/** Task states derived from the attempts on disk. */
function taskStates(store, spec) {
  const plan = store.read(spec.run, 'plan.json');
  const attempts = store.attempts(spec.run);
  const active = new Set(store.agents().filter((a) => a.header.run === spec.run && !attempts.some((r) => r.header.attempt === a.header.attempt)).map((a) => a.header.task || a.header.agent));
  const done = new Set(attempts.filter((a) => a.header.task && a.value?.status === 'success' && !a.observed.not_permitted?.length).map((a) => a.header.task));
  const tried = new Set(attempts.filter((a) => a.header.task).map((a) => a.header.task));
  const tasks = plan ? validatePlan({ ...plan, attempt: undefined }, { config: spec.config, commands: spec.verification.map((v) => v.id), findings: plan.tasks.flatMap((t) => t.context_refs || []) }).tasks : [];
  const extra = [...tried].filter((id) => !tasks.some((t) => t.id === id)).map((id) => ({ id, objective: /^C\d+$/.test(id) ? 'Correction' : 'Task of an earlier plan', dependencies: [], model_tier: spec.config.agents.specialist.tier }));
  return {
    attempts, active,
    tasks: [...extra, ...tasks].map((task) => {
      const stuck = task.dependencies.some((d) => tried.has(d) && !done.has(d) && !active.has(d));
      const state = done.has(task.id) ? 'completed' : active.has(task.id) ? 'running' : tried.has(task.id) ? 'failed' : stuck ? 'blocked' : 'pending';
      return { ...task, state };
    }),
  };
}

export function statusView(args, { store, cwd, env }) {
  const project = describeProject(cwd, env);
  const runs = store.runsOf(project.id);
  if (!runs.length) return 'Relay has no runs for this project. Start one with /relay:run.';
  const wanted = args.trim().split(/\s+/)[0];
  const spec = wanted ? runs.find((s) => s.run === wanted) : runs[0];
  if (!spec) return `Relay has no run ${wanted} for this project. Recent runs: ${runs.slice(0, 5).map((s) => s.run).join(', ')}.`;

  const result = workflowResult(store, spec);
  const { tasks, attempts, active } = taskStates(store, spec);
  const launched = store.read(spec.run, 'launch.json')?.nonce === spec.nonce;
  const state = result?.state || (result ? `Workflow ${result.status}` : !launched ? 'Prepared, not started' : active.size ? 'Running' : 'Running between agents, or interrupted');
  const budget = createBudget(spec.config);
  for (const { header, observed } of attempts) {
    budget.restore(header, observed, header.external ? `${header.agent} (external)` : header.agent);
  }
  const group = (name) => tasks.filter((t) => t.state === name).map((t) => `${t.id} (${t.model_tier}: ${spec.config.models[t.model_tier]}): ${t.objective}`);
  const { execution, budgets } = spec.config;
  const parts = [
    `## Relay run ${spec.run}`,
    `**State:** ${state}\n**Mode:** ${spec.mode}\n**Objective:** ${spec.objective}`,
  ];
  if (tasks.length) for (const name of ['running', 'completed', 'failed', 'blocked', 'pending']) if (group(name).length) parts.push(`**${name[0].toUpperCase()}${name.slice(1)} tasks**\n${bullets(group(name))}`);
  if (active.size) parts.push(`**Active agents**\n${bullets([...active])}`);
  parts.push(`**Resources used**\n${bullets(usageLines(budget))}`);
  parts.push(`**Remaining limits**\n${bullets([
    `${Math.max(0, execution.max_agent_invocations - budget.totals.invocations)} of ${execution.max_agent_invocations} agent invocations`,
    `${Math.max(0, budgets.max_total_tokens - budget.newTokens()).toLocaleString('en-US')} of ${budgets.max_total_tokens.toLocaleString('en-US')} new tokens`,
    `$${Math.max(0, budgets.max_estimated_cost_usd - budget.totals.cost_usd).toFixed(2)} of $${budgets.max_estimated_cost_usd.toFixed(2)} estimated cost`,
  ])}`);
  if (result?.state && result.state !== 'COMPLETED' && ['run', 'plan'].includes(spec.mode)) parts.push(`Continue with \`/relay:resume ${spec.run}\`.`);
  if (runs.length > 1) parts.push(`**Other runs**\n${bullets(runs.filter((s) => s !== spec).slice(0, 5).map((s) => `${s.run} (${s.mode}): ${s.objective.split('\n')[0].slice(0, 80)}`))}`);
  return parts.join('\n\n');
}

function flatten(value, prefix = '') {
  return Object.entries(value).flatMap(([key, item]) => (item !== null && typeof item === 'object' && !Array.isArray(item) && Object.keys(item).length
    ? flatten(item, `${prefix}${key}.`) : [[prefix + key, item]]));
}

export async function configView(_args, { store, cwd, env }) {
  const project = describeProject(cwd, env);
  const { providers, problems } = await loadProviders(store.root);
  const { config, sources, warnings } = loadConfig(project.root, { providers, env });
  const rows = flatten(config).map(([key, value]) => `${key.padEnd(44)} ${JSON.stringify(value).padEnd(18)} ${sources[key] || 'default'}`);
  return [
    '## Relay configuration',
    `Order, strongest first: command options, \`${PROJECT_FILE}\`, your options in \`/config\`, defaults. A project file can lower your own limits, but not raise them.`,
    `\`\`\`\n${'setting'.padEnd(44)} ${'value'.padEnd(18)} source\n${rows.join('\n')}\n\`\`\``,
    `**Always on**\n${bullets(['The Boss has no tools.', 'Scouts, analysts and reviewers cannot write.', 'No agent can start another agent.', 'Every attempt uses a new agent.', 'Writers run one at a time, and only one run changes a project at a time.'])}`,
    `**Providers:** ${Object.keys(providers).join(', ')}`,
    [...warnings, ...problems].length ? `**Warnings**\n${bullets([...warnings, ...problems])}` : '',
  ].filter(Boolean).join('\n\n');
}

const versionAtLeast = (version, minimum) => {
  const [a, b] = [version, minimum].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
};

function settings(root, env) {
  const user = env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  return [join(user, 'settings.json'), join(root, '.claude/settings.json'), join(root, '.claude/settings.local.json')].map((file) => ({ file, value: readJson(file) })).filter((s) => s.value);
}

/** Compares each agent file's tool list with the guard's list. */
export function checkAgents(dir = join(PLUGIN, 'agents')) {
  return Object.entries(TOOLS).flatMap(([name, tools]) => {
    const file = join(dir, `${name}.md`);
    if (!existsSync(file)) return [`agents/${name}.md is missing.`];
    const line = /^tools: (.*)$/m.exec(readFileSync(file, 'utf8'));
    const listed = line ? line[1].replace(/[[\]]/g, '').split(',').map((t) => t.trim()).filter(Boolean) : null;
    return listed && listed.join() === tools.join() ? [] : [`agents/${name}.md lists different tools than the guard allows.`];
  });
}

export async function doctorView(_args, { store, cwd, env, input = {} }) {
  const project = describeProject(cwd, env);
  const rows = [];
  const check = (name, ok, detail) => rows.push(`${ok === null ? 'NOTE' : ok ? 'OK  ' : 'FAIL'} ${name}: ${detail}`);
  const manifest = readJson(join(PLUGIN, '.claude-plugin/plugin.json'));

  let version = null;
  try {
    version = /\d+\.\d+\.\d+/.exec(execFileSync(env.CLAUDE_CODE_EXECPATH || 'claude', ['--version'], { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] }))?.[0];
  } catch { /* Reported below. */ }
  check('Claude Code version', version ? versionAtLeast(version, MINIMUM_VERSION) : null, version ? `${version} (needs ${MINIMUM_VERSION} or later)` : `not detected. Relay needs ${MINIMUM_VERSION} or later. Check with "claude --version".`);
  check('Node.js version', versionAtLeast(process.versions.node, '20.10.0'), `${process.versions.node} (needs 20.10 or later)`);
  check('Plugin', Boolean(manifest), manifest ? `${manifest.name} ${manifest.version} in ${PLUGIN}` : 'the manifest is not readable');
  check('Hooks', true, 'active. A Relay hook produced this report.');
  const agents = checkAgents();
  check('Agent definitions', !agents.length, agents.join(' ') || `${Object.keys(TOOLS).length} agents, tool lists match the guard`);
  check('Workflow script', existsSync(join(PLUGIN, 'workflows/orchestrate.js')), 'workflows/orchestrate.js');

  const files = settings(project.root, env);
  const disabled = env.CLAUDE_CODE_DISABLE_WORKFLOWS === '1' ? 'CLAUDE_CODE_DISABLE_WORKFLOWS' : files.find((s) => s.value.disableWorkflows === true)?.file;
  check('Workflow support', !disabled, disabled ? `turned off by ${disabled}. Relay needs dynamic workflows.` : 'not turned off in your settings or environment. On the Pro plan, turn on Dynamic workflows in /config.');
  const denied = files.flatMap((s) => (s.value.permissions?.deny || []).filter((rule) => /^(Workflow|Agent)(\(|$)/.test(rule)).map((rule) => `${rule} in ${s.file}`));
  check('Permissions', !denied.length, denied.length ? `denied: ${denied.join(', ')}` : `mode "${input.permission_mode || 'unknown'}". Claude Code may ask before edits and verification commands.`);

  try {
    mkdirSync(store.root, { recursive: true });
    accessSync(store.root, constants.W_OK);
    check('Data folder', true, `${store.root}. This project has ${loadMemory(store, project).length} stored decision(s) and ${countCache(store, project)} cached search(es).`);
  } catch {
    check('Data folder', false, `${store.root} is not writable`);
  }
  const gitVersion = git(project.root, ['--version']);
  check('Git', project.git ? true : null, project.git ? gitVersion.trim() : 'this folder is not a Git repository. /relay:review and external agents need one.');

  const { providers, problems } = await loadProviders(store.root);
  check('Providers', !problems.length, problems.join(' ') || Object.keys(providers).join(', '));
  try {
    const { config, warnings } = loadConfig(project.root, { providers, env });
    check('Configuration', true, existsSync(join(project.root, PROJECT_FILE)) ? `${PROJECT_FILE} is valid` : 'plugin defaults and your options');
    for (const warning of warnings) check('Configuration', null, warning);
    const allowlist = files.map((s) => s.value.availableModels).find(Array.isArray);
    if (TIERS.some((tier) => parseModel(config.models[tier]).provider === 'codex')) checkCodex(check, project.root, env);
    for (const tier of TIERS) {
      const model = config.models[tier];
      if (parseModel(model).provider === 'codex') {
        check(`Model for ${tier}`, null, `${model}. The cost limit does not count Codex work.`);
        continue;
      }
      const override = env[`ANTHROPIC_DEFAULT_${model.toUpperCase()}_MODEL`];
      const listed = !allowlist || allowlist.some((entry) => String(entry).includes(model));
      check(`Model for ${tier}`, listed ? null : false, `${model}${override ? ` (your environment sets it to ${override})` : ''}. ${listed ? 'Claude Code confirms access when the first agent starts.' : 'availableModels in your settings does not list it.'}`);
    }
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    check('Configuration', false, error.message);
  }
  return [
    '## Relay doctor',
    `\`\`\`\n${rows.join('\n')}\n\`\`\``,
    `**Limits of the platform**\n${bullets([
      'Relay\'s guard refuses calls beyond an attempt\'s time, call and token limits. It cannot stop a response that the model is already writing.',
      'Claude Code keeps its own transcripts of agents. Relay cannot delete them.',
      `Cost is an estimate from list prices of ${PRICING_DATE}. Your plan may bill differently.`,
    ])}`,
  ].join('\n\n');
}
