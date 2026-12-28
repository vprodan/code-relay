// Turns a /relay command into a run specification. No model takes part.

import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBudget } from '../core/budget.mjs';
import { planningQuestion } from '../core/context.mjs';
import { normalizePath } from '../core/paths.mjs';
import { validatePlan } from '../core/plan.mjs';
import { loadProviders } from '../providers/index.mjs';
import { activeRun, isActive, workflowResult } from './activity.mjs';
import { ConfigError, loadConfig, parseOptions } from './config.mjs';
import { cachedFindings, learnFromRuns, selectKnowledge } from './memory.mjs';
import { changesBy, diffsFor } from './observe.mjs';
import { isSecretPath, redact } from './redact.mjs';
import { detectVerification, diffFile, dirtyFiles, fileHash, git, hashFiles, isGit, languagesOf, listFiles, rankFiles } from './repo.mjs';
import { hash, newRunId, token } from './store.mjs';

const CLI = fileURLToPath(new URL('./relay.mjs', import.meta.url));
const EXAMPLES = {
  run: '/relay:run Add a --json option to the export command',
  plan: '/relay:plan Refactor the authentication module',
  look: '/relay:look Where is the authentication token validated?',
};

export function describeProject(cwd, env = process.env) {
  const root = realpathSync(env.CLAUDE_PROJECT_DIR && existsSync(env.CLAUDE_PROJECT_DIR) ? env.CLAUDE_PROJECT_DIR : cwd);
  return { id: hash(root).slice(0, 16), root, git: isGit(root) };
}

function indexFor(project, request, config) {
  const files = listFiles(project.root, project.git);
  return {
    files,
    index: {
      file_count: files.length,
      files_hash: hash(files.join('\0')),
      candidates: rankFiles(project.root, request, files, { useGit: project.git, secretPaths: config.security.secret_paths }),
    },
  };
}

function verificationFor(root, config) {
  const commands = config.verification.commands.length ? config.verification.commands : config.verification.auto_detect ? detectVerification(root) : [];
  return commands.map((command, i) => ({ id: `V${i + 1}`, command: command.trim() }));
}

/** Collects the changes that /relay:review should inspect. */
function reviewScope(project, request, config) {
  if (!project.git) throw new ConfigError('/relay:review compares versions with Git, but this folder is not a Git repository.');
  const { root } = project;
  const words = request.split(/\s+/).filter(Boolean);
  const branches = new Set((git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes', 'refs/tags']) || '').split('\n').filter(Boolean));
  const isCommit = (word) => (/^(HEAD|[0-9a-f]{7,40})([~^]\d*)*$/.test(word) || branches.has(word)) && git(root, ['rev-parse', '--verify', '--quiet', `${word}^{commit}`]) !== null;
  const range = words.find((word) => {
    const ends = word.split(/\.{2,3}/);
    return ends.length === 2 && ends.every((end) => end === '' || isCommit(end)) && word !== '..' && word !== '...';
  }) || (words.length && isCommit(words[0]) ? words[0] : null); // A branch name inside a sentence is an ordinary word.
  const paths = words.map(normalizePath).filter((path) => path && path !== '.' && /[./]/.test(path) && existsSync(join(root, path)));
  const wholeTree = !range || !range.includes('..');
  const hasCommit = git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']) !== null;
  const base = range || (hasCommit ? 'HEAD' : git(root, ['hash-object', '-t', 'tree', '/dev/null']).trim()); // The empty tree
  const names = (git(root, ['diff', '--name-only', '--relative', '-z', base, '--', ...(paths.length ? paths : ['.'])]) || '').split('\0').filter(Boolean);
  const added = wholeTree ? (git(root, ['ls-files', '-z', '--others', '--exclude-standard', '--', ...(paths.length ? paths : ['.'])]) || '').split('\0').filter(Boolean) : [];
  const skipped = [...names, ...added].filter((path) => isSecretPath(path, config.security.secret_paths));
  const diffs = [
    ...names.map((path) => ({ path, text: redact(git(root, ['diff', '--no-color', '--no-ext-diff', '--relative', '-U4', base, '--', path]) || '') || null })),
    ...added.map((path) => ({ path, text: redact(diffFile(null, root, path).text || '') || null })),
  ].filter(({ path }) => !skipped.includes(path));
  if (!diffs.length) {
    throw new ConfigError(range ? `There are no changes in ${range} to review.` : 'There are no uncommitted changes to review. To review commits, name a range, such as /relay:review main...HEAD.');
  }
  return {
    warnings: skipped.length ? [`Not reviewed, because these files may hold credentials: ${skipped.join(', ')}.`] : [],
    review: {
      range: `${range || 'uncommitted changes'}${paths.length ? ` in ${paths.join(', ')}` : ''}`,
      objective: request || 'Review the uncommitted changes.',
      criteria: [
        'The change contains no defect that gives a wrong result, a crash or a data loss.',
        'Existing callers and tests of the changed code still work.',
        'The change follows the conventions of the surrounding code.',
      ],
      diffs,
    },
  };
}

/** Rebuilds the orchestrator's state from the attempts on disk. */
export function buildCheckpoint(store, spec) {
  const { root } = spec.project;
  const budget = createBudget(spec.config);
  const attempts = {};
  const done = new Map();
  const partial = {};
  const warnings = [];
  const touched = new Map(); // path -> hash after the latest recorded change
  const records = store.attempts(spec.run);

  // An agent file that still exists belongs to an attempt that never finished.
  for (const agent of store.agents().filter((a) => a.header.run === spec.run)) {
    if (records.some((r) => r.header.attempt === agent.header.attempt)) continue;
    const modified = changesBy(store.calls(agent.id), root);
    const record = { header: agent.header, value: null, observed: { modified_files: modified }, started: agent.started, finished: Date.now(), file_hashes: hashFiles(root, modified) };
    store.saveAttempt(spec.run, agent.header.attempt, record); // A later resume needs it again.
    records.push(record);
    store.dropAgent(agent.id);
  }

  const plans = [];
  const findings = [];
  for (const { header, value, observed, file_hashes: hashes } of records) {
    const [, key, n] = /^(.+?)-A?(\d+)$/.exec(header.attempt);
    attempts[key] = Math.max(attempts[key] || 0, Number(n));
    budget.totals.invocations += 1;
    budget.record({ role: { editor: 'specialist', analyst: 'specialist', 'scout-web': 'scout' }[header.agent] || header.agent, requested: header.model, usage: observed.usage });
    for (const file of observed.modified_files || []) touched.set(file, hashes[file] ?? null);
    findings.push(...(observed.findings || []));
    if (header.agent === 'boss' && value?.decision === 'ready') plans.push(value);
    if (!header.task) continue;
    const refused = observed.not_permitted || [];
    if (value?.status === 'success' && !refused.length) done.set(header.task, { files: [...new Set([...(done.get(header.task)?.files || []), ...(observed.modified_files || [])])], summary: value.summary, report: value.report, claims: value.changes });
    else if (observed.modified_files?.length || value) {
      partial[header.task] = {
        category: refused.length ? 'PERMISSION_DENIED' : value ? 'IMPLEMENTATION_FAILURE' : 'UNKNOWN_FAILURE',
        message: refused.length ? `Claude Code refused: ${refused.join('; ')}. The user has continued the run since then, so try again.` : value ? value.summary : 'The run stopped before this attempt finished.', modified_files: observed.modified_files || [],
      };
    }
  }

  for (const [id, { files }] of done) {
    if (!files.length || diffsFor(store, spec.run, root, files).some((d) => d.changed)) continue;
    done.delete(id);
    warnings.push(`The changes of ${id} are no longer in the project, so Relay does this task again.`);
  }

  const known = new Map(findings.filter((f) => f.verified && fileHash(root, f.source) === f.sha256).map((f) => [f.id, f]));
  const tasks = [];
  let latest = null;
  for (const plan of plans) {
    const finished = tasks.filter((t) => t.completed).map((t) => t.task.id);
    const abandoned = tasks.filter((t) => !t.completed).map((t) => t.task.id);
    const checked = validatePlan({ ...plan, observed: undefined, attempt: undefined }, { config: spec.config, commands: spec.verification.map((v) => v.id), findings: [...known.keys()], completed: finished, abandoned });
    if (checked.errors.length) continue;
    // A newer plan replaces the unfinished tasks of the older one.
    tasks.splice(0, tasks.length, ...tasks.filter((t) => t.completed), ...checked.tasks.map((task) => ({ task, completed: done.has(task.id), ...done.get(task.id) })));
    latest = plan;
  }

  const changed = [...touched].filter(([path, sha]) => sha && fileHash(root, path) !== sha).map(([path]) => path);
  if (changed.length) warnings.push(`These files changed after the run stopped: ${changed.join(', ')}. Relay keeps the changes and checks the current content.`);
  const { totals, byModel } = budget;
  return {
    findings: [...known.values()],
    warnings,
    checkpoint: {
      attempts, budget: { totals, by_model: byModel }, partial,
      diffs: diffsFor(store, spec.run, root, [...touched.keys()]).filter((d) => d.changed),
      ...(latest ? { tasks, strategy: latest.strategy, constraints: latest.constraints || [] } : {}),
    },
  };
}

function resumeTarget(store, project, request, force) {
  const [first = '', ...others] = request.split(/\s+/);
  const named = /^r-/.test(first);
  const runs = store.runsOf(project.id).filter((spec) => ['run', 'plan'].includes(spec.mode));
  const spec = named ? runs.find((s) => s.run === first)
    : runs.find((s) => workflowResult(store, s)?.state !== 'COMPLETED');
  if (!spec) throw new ConfigError(named ? `Relay has no run ${first} for this project. /relay:status lists the runs.` : 'There is no unfinished Relay run for this project.');
  if (workflowResult(store, spec)?.state === 'COMPLETED') throw new ConfigError(`The run ${spec.run} is already complete. Start a new one with /relay:run.`);
  if (!force && isActive(store, spec)) throw new ConfigError(`The run ${spec.run} is still working. Follow it in /workflows, or stop it there first. If its session has ended, use /relay:resume --force ${spec.run}.`);
  return { spec, answer: (named ? others.join(' ') : request).trim() };
}

/** Handles run, plan, look, review and resume. Returns { spec, warnings }. */
export async function prepare(kind, args, { store, cwd, session, env = process.env }) {
  const project = describeProject(cwd, env);
  const { providers, problems } = await loadProviders(store.root);
  const { layer, request, force } = parseOptions(args);
  const previous = kind === 'resume' ? resumeTarget(store, project, request, force) : null;
  if (!request && EXAMPLES[kind]) throw new ConfigError(`Say what you want. Example: ${EXAMPLES[kind]}`);

  const other = ['run', 'resume'].includes(kind) && !force && activeRun(store, project.id, previous?.spec.run);
  if (other) throw new ConfigError(`The run ${other.run} is still working in this project, and two runs could overwrite each other's changes. Wait for it, or stop it in /workflows. If its session has ended, add --force.`);

  const options = { ...previous?.spec.options, ...layer };
  const { config, warnings } = loadConfig(project.root, { options, providers, env });
  warnings.push(...problems);
  const mode = kind === 'resume' ? 'run' : kind;
  const objective = redact(previous ? previous.spec.objective + (previous.answer ? `\n\nLater answer from the user: ${previous.answer}` : '') : request);

  store.prune(previous?.spec.run);
  learnFromRuns(store, project, workflowResult);
  const { files, index } = indexFor(project, objective, config);
  const spec = {
    version: 1,
    run: previous?.spec.run || newRunId(),
    nonce: token(16),
    session,
    created: previous?.spec.created || Date.now(),
    mode,
    objective,
    answers: [...(previous?.spec.answers || []), ...(previous?.answer ? [redact(previous.answer)] : [])],
    force,
    options,
    config,
    host: { cli: CLI, data: store.root },
    project: { ...project, languages: languagesOf(files), dirty: project.git ? dirtyFiles(project.root) : [] },
    index,
    verification: ['run', 'plan'].includes(mode) ? (previous && !layer.verification ? previous.spec.verification : verificationFor(project.root, config)) : [],
    knowledge: ['run', 'plan'].includes(mode) ? selectKnowledge(store, project, config, objective) : [],
    findings: [],
    warnings: [],
  };
  if (['run', 'plan'].includes(mode) && !spec.verification.length) warnings.push('Relay found no command that checks this project. Add one with --verify "command" to prove the result.');

  if (previous) {
    // Files that Relay changed itself are not user changes.
    spec.project.dirty = previous.spec.project.dirty;
    const saved = buildCheckpoint(store, spec);
    spec.checkpoint = saved.checkpoint;
    spec.findings = saved.findings;
    warnings.push(...saved.warnings);
  } else if (mode === 'review') {
    const scope = reviewScope(project, request, config);
    spec.review = scope.review;
    spec.objective = scope.review.objective;
    warnings.push(...scope.warnings);
  } else if (config.optimization.result_caching) {
    const cached = cachedFindings(store, spec, mode === 'look' ? objective : planningQuestion(objective));
    if (cached) Object.assign(spec, { findings: cached.findings, cached_answer: cached.answer });
  }
  spec.warnings = warnings;
  store.saveSpec(spec);
  return spec;
}
