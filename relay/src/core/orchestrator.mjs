// The Relay orchestrator. It owns the execution lifecycle and contains no model calls of its own:
// every decision here is a rule. Agents are reached only through `host.agent`.
//
// `spec` comes from the Relay host (src/host/prepare.mjs). `host` supplies agent(), log(),
// setTimeout() and clearTimeout(), so the same code runs in the workflow runtime and in tests.

import findingSchema from '../../schemas/finding.schema.json' with { type: 'json' };
import planSchema from '../../schemas/plan.schema.json' with { type: 'json' };
import resultSchema from '../../schemas/result.schema.json' with { type: 'json' };
import reviewSchema from '../../schemas/review.schema.json' with { type: 'json' };
import runnerSchema from '../../schemas/runner.schema.json' with { type: 'json' };
import taskSchema from '../../schemas/task.schema.json' with { type: 'json' };
import { createBudget } from './budget.mjs';
import { bossBody, planningQuestion, reviewerBody, runnerBody, scoutBody, selectFindings, specialistBody } from './context.mjs';
import { Stop, classifyError, classifyResult, failure, recover } from './failures.mjs';
import { checkCommunication } from './language.mjs';
import { createMachine } from './machine.mjs';
import { coveredBy, normalizePath } from './paths.mjs';
import { validatePlan } from './plan.mjs';
import { providerFor } from './providers.mjs';
import { renderReport } from './report.mjs';
import { parseModel, route } from './router.mjs';
import { runGraph, runLimited } from './scheduler.mjs';
import { validate } from './schema.mjs';

const GRACE_SECONDS = 30;
const SCHEMAS = { finding: findingSchema, plan: planSchema, result: resultSchema, review: reviewSchema, runner: runnerSchema };

export async function orchestrate(spec, host) {
  if (!spec || !spec.nonce) {
    return {
      state: 'FAILED',
      report: '## Relay did not start\n\nThis workflow needs a run that a Relay command prepared.\n\n**Next steps**\n- Start with `/relay:run <objective>`.\n- If you did, run `/relay:doctor`. It checks that the Relay hooks are active.',
    };
  }
  const { config } = spec;
  const saved = spec.checkpoint || {};
  const machine = createMachine((state, reason) => host.log(reason ? `${state}: ${reason}` : state));
  const budget = createBudget(config, saved.budget);
  const attempts = { ...saved.attempts };
  const counters = { retries: 0, corrections: 0, replans: 0, ...saved.counters };
  const findings = new Map((spec.findings || []).map((f) => [f.id, f]));
  const records = new Map();
  const diffs = new Map((saved.diffs || []).map((d) => [d.path, d]));
  const notes = [...(spec.warnings || [])];
  const seenRequests = new Set();
  const facts = { spec, budget, notes, counters, next: [], changed: [], findings: [], tasks: [], verification: null, review: null };
  let revision = 0;
  let verifiedRevision = -1;
  let forceReview = '';

  const note = (text) => { if (!notes.includes(text)) notes.push(text); };
  const nextAttempt = (key) => {
    attempts[key] = (attempts[key] || 0) + 1;
    return /^(boss|scout|verify|review)$/.test(key) ? `${key}-${attempts[key]}` : `${key}-A${attempts[key]}`;
  };

  // ---------------------------------------------------------------- dispatch

  async function withDeadline(promise, seconds) {
    if (typeof host.setTimeout !== 'function') return { value: await promise };
    let timer;
    const expired = new Promise((resolve) => { timer = host.setTimeout(() => resolve({ expired: true }), (seconds + GRACE_SECONDS) * 1000); });
    promise.catch(() => {}); // The race may already be over when the agent fails.
    try {
      return await Promise.race([promise.then((value) => ({ value })), expired]);
    } finally {
      if (typeof host.clearTimeout === 'function') host.clearTimeout(timer);
    }
  }

  /**
   * Starts one fresh agent and waits for its structured result.
   * Returns { value, observed } or { problem }. Never returns an unchecked result.
   */
  async function dispatch({ key, operation, agent, schemaName, tier, model, header = {}, body, phase, about = '', retry = 0 }) {
    const request = `${agent}\n${model || tier || ''}\n${retry}\n${body}`;
    if (seenRequests.has(request)) {
      return { problem: failure('INVALID_CONTEXT', 'The same request already failed and there is no new information.', { run_level: true }) };
    }
    seenRequests.add(request);
    const r = { ...route(operation, config, tier), ...(model ? parseModel(model) : {}) };
    const refusal = budget.reserve(r.provider);
    if (refusal) throw new Stop('BLOCKED', 'RESOURCE_LIMIT', refusal);

    const record = (observed) => budget.record({
      role: r.role, requested: r.model, provider: r.provider, usage: observed && observed.usage, runnerUsage: observed && observed.runner_usage,
    });
    const attempt = nextAttempt(key);
    const limits = config.limits[r.role];
    const provider = providerFor(r.provider);
    const call = provider.toCall({
      agent, body, phase, config, spec, route: r, schemaName,
      schema: SCHEMAS[schemaName],
      header: { run: spec.run, attempt, agent, model: r.model, limits, ...header },
      label: `${attempt}${about ? ` ${about}` : ''} (${r.provider === 'claude' ? '' : `${r.provider}:`}${r.model})`,
    });

    let raw;
    try {
      const outcome = await withDeadline(host.agent(call.prompt, call.options), limits.timeout_seconds);
      if (outcome.expired) {
        record(null);
        return { problem: failure('TIMEOUT', `The agent did not finish within ${limits.timeout_seconds} seconds.`, { late: true }) };
      }
      raw = outcome.value;
    } catch (error) {
      record(null);
      return { problem: classifyError(error) };
    }
    const observed = (raw && raw.observed) || null;
    if (raw && (!observed || observed.nonce !== spec.nonce)) {
      throw new Stop('FAILED', 'PLATFORM_LIMITATION', 'The Relay hooks did not check an agent result, so Relay stopped. Run /relay:doctor.');
    }
    record(observed);
    if (observed && (observed.outside || observed.interrupted)) {
      // A new attempt would see these files as existing work, so only the user can resolve this.
      const paths = observed.outside || observed.modified_files;
      throw new Stop('FAILED', observed.outside ? 'PERMISSION_DENIED' : 'UNKNOWN_FAILURE', `${observed.external_error} Relay stopped and kept the files.`, {
        next: [`Check ${paths.join(', ')}. Undo the changes that you do not want, and then use /relay:resume.`],
      });
    }
    const value = provider.fromResult(raw);
    if (!value) {
      return {
        observed: observed || {},
        problem: observed && observed.external_error
          ? failure('UNKNOWN_FAILURE', observed.external_error)
          : failure('MODEL_UNAVAILABLE', `The agent on ${r.model} returned no result. The model may be unavailable, or someone skipped the agent.`),
      };
    }
    const errors = validate(value, SCHEMAS[schemaName], 'result');
    if (errors.length) return { observed, problem: failure('UNKNOWN_FAILURE', `The result has an invalid format. ${errors.slice(0, 5).join(' ')}`) };
    for (const { issue } of config.communication.checks ? checkCommunication(schemaName, value) : []) facts.wording = (facts.wording || []).concat(`${attempt}: ${issue}`);
    return { value, observed };
  }

  /** Dispatches Boss, Scout, Reviewer and Runner calls with one bounded recovery attempt. */
  async function dispatchWithRetry(request) {
    let last = await dispatch(request);
    if (last.problem) {
      const role = route(request.operation, config).role;
      const step = recover(last.problem, { retries: 0, contextRounds: Infinity, tier: request.tier || config.agents[role].tier, config });
      // A command that still runs must not run a second time next to itself.
      const repeatable = !(last.problem.late && request.agent === 'runner');
      if (repeatable && (step.action === 'retry' || step.action === 'fallback')) {
        counters.retries += 1;
        if (step.model) note(`${request.agent} used the fallback model ${step.model}.`);
        last = await dispatch({ ...request, model: step.model, body: `${request.body}\n\n(Attempt 2. The first attempt ended with ${last.problem.category}.)` });
      }
    }
    return last;
  }

  // --------------------------------------------------------------- discovery

  /** Answers questions with Scouts. Returns the ids of findings that were not known before. */
  async function discover(questions, phase = 'Discover') {
    const agent = config.agents.scout.external_search ? 'scout-web' : 'scout';
    const answers = await runLimited(questions, config.execution.max_parallel_agents, async (question) => {
      const out = await dispatchWithRetry({
        key: 'scout', operation: 'discovery', agent, schemaName: 'finding', phase,
        header: { question: question.question }, body: scoutBody(spec, question),
      });
      if (out.problem) {
        note(`A search ended with ${out.problem.category}: ${out.problem.message}`);
        return null;
      }
      return out;
    });
    const added = [];
    for (const out of answers.filter(Boolean)) {
      for (const finding of out.observed.findings || []) {
        if (finding.issue) note(`Relay ignored a finding about ${finding.source}: ${finding.issue}`);
        else if (!findings.has(finding.id)) {
          findings.set(finding.id, finding);
          added.push(finding.id);
        }
      }
    }
    return { answers: answers.filter(Boolean).map((out) => out.value), added };
  }

  const terms = (text) => new Set(text.toLowerCase().match(/[a-z0-9_]{4,}/g) || []);

  /** Known findings that already answer a question. */
  function knownAnswers(question, scope, exclude) {
    const wanted = terms(question);
    return [...findings.values()].filter((f) => {
      if (exclude.includes(f.id) || (scope && !coveredBy([scope], f.source))) return false;
      const present = terms(`${f.summary} ${f.symbol || ''} ${f.source}`);
      const shared = [...wanted].filter((term) => present.has(term)).length;
      return wanted.size > 0 && shared / wanted.size >= 0.6;
    }).map((f) => f.id);
  }

  /** Fulfils a specialist's context requests from known findings first, then with Scouts. */
  async function fulfil(requests, have) {
    const open = [];
    const ids = [];
    for (const request of requests.slice(0, 3)) {
      const scope = request.scope ? normalizePath(request.scope) : '.';
      if (!request.question.trim() || !scope) continue;
      const known = knownAnswers(request.question, scope === '.' ? null : scope, have);
      if (known.length) {
        ids.push(...known);
        budget.totals.cache_hits += known.length;
      } else open.push({ question: request.question, scope, reason: request.reason });
    }
    if (open.length) ids.push(...(await discover(open)).added);
    return [...new Set(ids)];
  }

  // ---------------------------------------------------------------- planning

  const completedTasks = () => [...records.values()].filter((r) => r.machine.state === 'COMPLETED')
    .map((r) => ({ id: r.task.id, objective: r.task.objective, files: r.files }));

  /** Asks the Boss for a plan. Returns validated tasks, or null when nothing is left to do. */
  async function plan(problem = null) {
    let errors = null;
    let previous = null;
    let corrections = 0;
    let rounds = 0;
    const planning = problem ? 'REPLANNING' : 'PLANNING';
    for (;;) {
      machine.to(planning);
      const out = await dispatchWithRetry({
        key: 'boss', operation: problem ? 'replanning' : 'planning', agent: 'boss', schemaName: 'plan', phase: 'Plan',
        body: bossBody(spec, {
          findings: [...findings.values()], failure: problem, errors, previous,
          completed: completedTasks(), maxTokens: config.context.max_tokens.boss,
        }),
      });
      if (out.problem) throw new Stop('FAILED', out.problem.category, `Planning failed. ${out.problem.message}`);
      const decision = out.value;
      facts.strategy = decision.strategy;

      if (decision.decision === 'complete') {
        facts.reason = decision.reason || decision.strategy;
        return null;
      }
      const forUser = decision.missing_information.filter((m) => m.ask_user).map((m) => m.question);
      if (decision.decision === 'blocked' || (decision.decision === 'need_context' && forUser.length)) {
        const questions = forUser.length ? forUser : decision.missing_information.map((m) => m.question);
        throw new Stop('BLOCKED', 'USER_DECISION_REQUIRED', decision.reason || 'The plan needs a decision from you.', { next: questions });
      }
      if (decision.decision === 'need_context') {
        if (rounds >= config.execution.max_context_rounds || !decision.missing_information.length) {
          throw new Stop('BLOCKED', 'MISSING_CONTEXT', 'Relay could not find the information that the plan needs.', { next: decision.missing_information.map((m) => m.question) });
        }
        rounds += 1;
        machine.to('WAITING_FOR_CONTEXT');
        const { added } = await discover(decision.missing_information.slice(0, 3));
        if (!added.length) {
          throw new Stop('BLOCKED', 'MISSING_CONTEXT', 'The repository does not contain the information that the plan needs.', { next: decision.missing_information.map((m) => m.question) });
        }
        errors = null;
        continue;
      }
      const checked = decision.decision === 'ready'
        ? validatePlan(decision, {
          config, commands: spec.verification.map((v) => v.id), findings: [...findings.keys()],
          completed: completedTasks().map((task) => task.id),
          abandoned: [...records.values()].filter((r) => r.machine.state !== 'COMPLETED').map((r) => r.task.id),
        })
        : { errors: [`The decision "${decision.decision}" is not possible here. Return "ready", "need_context", "blocked" or "complete".`], warnings: [], tasks: [] };
      if (!checked.errors.length) {
        for (const warning of checked.warnings) note(warning);
        spec.constraints = decision.constraints || [];
        return checked.tasks;
      }
      if (corrections >= 1) throw new Stop('FAILED', 'INVALID_PLAN', `The plan is still invalid after a correction. ${checked.errors.join(' ')}`);
      corrections += 1;
      errors = checked.errors;
      previous = { strategy: decision.strategy, tasks: decision.tasks };
      host.log(`Plan rejected: ${errors.join(' ')}`);
    }
  }

  // --------------------------------------------------------------- execution

  function addRecord(task) {
    const record = { task, machine: createMachine((state) => host.log(`${task.id} ${state}`)), files: [], summary: '', report: '', problem: null };
    records.set(task.id, record);
    record.machine.to('READY');
    return record;
  }

  function contractFor(task, tier, attempt) {
    const { max_tokens, max_tool_calls, timeout_seconds } = config.limits.specialist;
    const contract = {
      task_id: task.id,
      attempt_id: attempt,
      expertise: task.role,
      permission_profile: task.profile,
      objective: task.objective,
      context_refs: task.context_refs,
      allowed_read_paths: task.read_paths,
      allowed_write_paths: task.write_paths,
      constraints: spec.constraints || [],
      acceptance_criteria: task.acceptance_criteria,
      dependencies: task.dependencies,
      model_tier: tier,
      budget: { max_tokens, max_tool_calls, timeout_seconds },
    };
    const errors = validate(contract, taskSchema, 'task contract');
    if (errors.length) throw new Stop('FAILED', 'INVALID_PLAN', errors.join(' '));
    return contract;
  }

  /** Runs one task: a fresh specialist per attempt, until it succeeds or recovery is exhausted. */
  async function execute(task, problem = null, phase = 'Build') {
    const record = records.get(task.id);
    let tier = task.model_tier;
    let model = null;
    let retries = 0;
    let contextRounds = 0;
    let extra = [];
    let current = problem || (saved.partial && saved.partial[task.id]) || null;
    record.machine.to('RUNNING');
    for (;;) {
      const chosen = selectFindings(task, [...findings.values()], extra);
      const sources = chosen.map((f) => f.source).filter((s) => normalizePath(s));
      const readable = { ...task, read_paths: task.profile === 'editor' ? [...new Set([...task.read_paths, ...sources])].filter((p) => !coveredBy(task.write_paths, p)) : task.read_paths };
      const contract = contractFor(readable, tier, `${task.id}-A${(attempts[task.id] || 0) + 1}`);
      const out = await dispatch({
        key: task.id, operation: task.correction ? 'correction' : task.profile === 'editor' ? 'implementation' : 'analysis',
        agent: task.profile, schemaName: 'result', tier, model, phase, about: task.role, retry: retries,
        header: { task: task.id, read: contract.allowed_read_paths, write: contract.allowed_write_paths },
        body: specialistBody(spec, {
          task, contract, findings: chosen, problem: current, maxTokens: config.context.max_tokens.specialist,
          dependencies: task.dependencies.map((id) => records.get(id)).filter(Boolean)
            .map((r) => ({ id: r.task.id, summary: r.summary, files: r.files, report: r.report })),
        }),
      });

      const observed = out.observed || {};
      const modified = observed.modified_files || [];
      if (modified.length) {
        revision += 1;
        record.files = [...new Set([...record.files, ...modified])];
        for (const diff of observed.diffs || []) diffs.set(diff.path, diff);
      }
      const trouble = out.problem || classifyResult(out.value, observed);
      // Without measured facts, an editor may have changed files that nobody recorded.
      record.unconfirmed = Boolean(trouble) && task.profile === 'editor' && !observed.attempt;
      if (record.unconfirmed) {
        revision += 1;
        trouble.unconfirmed = true;
      }
      if (trouble && trouble.late && task.profile === 'editor') {
        throw new Stop('BLOCKED', 'TIMEOUT', `${task.id}: ${trouble.message} It may still wait for a permission and change files later, so Relay did not start another editor.`, {
          next: [`Stop the agent of ${task.id} in \`/workflows\`. Then check ${task.write_paths.join(', ')}.`],
        });
      }
      if (!trouble) {
        record.summary = out.value.summary;
        record.report = out.value.report || '';
        record.claims = out.value.changes || [];
        for (const issue of out.value.unresolved_issues) note(`${task.id}: ${issue}`);
        const unsupported = record.claims.map((c) => normalizePath(relative(c.path))).filter((p) => p && !record.files.includes(p));
        if (unsupported.length) forceReview = `${task.id} reported changes to ${unsupported.join(', ')}, but the host saw none.`;
        if (task.profile === 'editor' && !record.files.length) forceReview = `${task.id} reported success without changing a file.`;
        record.machine.to('COMPLETED');
        return true;
      }

      record.problem = trouble;
      const step = recover(trouble, { retries, contextRounds, tier, config });
      if (step.action === 'scout') {
        contextRounds += 1;
        record.machine.to('WAITING_FOR_CONTEXT');
        const ids = await fulfil(trouble.requests || [], chosen.map((f) => f.id));
        if (ids.length) {
          extra = [...extra, ...ids];
          current = { ...trouble, message: 'It needed more information. The evidence now includes it.' };
          record.machine.to('RUNNING');
          continue;
        }
        record.problem = failure('MISSING_CONTEXT', `Relay could not answer: ${(trouble.requests || []).map((q) => q.question).join(' ')}`);
      } else if (step.action !== 'stop') {
        retries += 1;
        counters.retries += 1;
        record.machine.to('RETRYING');
        if (step.escalated) note(`${task.id} moved from the ${tier} tier to the ${step.tier} tier after a failed attempt.`);
        if (step.model) note(`${task.id} used the fallback model ${step.model}.`);
        tier = step.tier;
        model = step.model || null;
        current = { ...trouble, modified_files: record.files };
        record.machine.to('RUNNING');
        continue;
      } else {
        record.problem = { ...trouble, message: step.reason };
      }
      record.summary = `${record.problem.category}: ${record.problem.message}`;
      record.machine.to('FAILED');
      return false;
    }
  }

  /** Agents often report absolute paths. */
  const relative = (path) => (path.startsWith(`${spec.project.root}/`) ? path.slice(spec.project.root.length + 1) : path);

  async function build(tasks) {
    machine.to('RUNNING');
    await runGraph(tasks, {
      maxParallel: config.execution.max_parallel_agents,
      completed: completedTasks().map((t) => t.id),
      execute,
      onBlocked: (task, dependency) => {
        const record = records.get(task.id);
        record.problem = failure('DEPENDENCY_FAILURE', `${dependency} did not finish.`);
        record.summary = `Not started because ${dependency} did not finish.`;
        record.machine.to('BLOCKED');
      },
    });
  }

  // ------------------------------------------------- verification and review

  const editors = () => [...records.values()].filter((r) => r.machine.state === 'COMPLETED' && r.task.profile === 'editor');

  /** Tasks whose agent ended without a result. It may have changed files that nobody recorded. */
  const uncertain = () => [...records.values()].filter((r) => r.unconfirmed).map((r) => r.task.id);

  /** Runs the approved commands. Returns a problem when one fails, otherwise null. */
  async function verify() {
    if (!spec.verification.length || !(diffs.size || uncertain().length)) return null;
    if (verifiedRevision !== revision) {
      machine.to('VERIFYING');
      const out = await dispatchWithRetry({
        key: 'verify', operation: 'verification', agent: 'runner', schemaName: 'runner', phase: 'Verify',
        header: { commands: spec.verification.map((v) => v.id), revision },
        body: `${runnerBody(spec.verification)}\nWorkspace revision: ${revision}.`,
      });
      const ran = (out.observed && out.observed.commands) || [];
      facts.verification = spec.verification.map((v) => ran.find((c) => c.id === v.id)
        || { ...v, status: 'not run', reason: out.problem ? out.problem.message : 'The runner skipped it.' });
      if (out.observed && (out.observed.side_effects || []).length) note(`Verification changed these files: ${out.observed.side_effects.join(', ')}.`);
      verifiedRevision = revision;
    }
    const failed = facts.verification.filter((v) => v.status === 'failed');
    if (!failed.length) return null;
    return failure('VERIFICATION_FAILURE', `These commands failed: ${failed.map((v) => `\`${v.command}\` (exit code ${v.exit_code ?? 'unknown'})`).join(', ')}.`, {
      evidence: failed.map((v) => `$ ${v.command}\n${v.output}`).join('\n\n'),
    });
  }

  /** Decides whether an independent review is needed. Returns the reason, or null to skip it. */
  function reviewReason() {
    const policy = config.optimization.review;
    if (policy === 'never') return null;
    if (policy === 'always') return 'the configuration requires it';
    if (forceReview) return forceReview;
    if (uncertain().length) return `an agent of ${uncertain().join(', ')} ended without a result`;
    const done = editors();
    if (!done.length && !diffs.size) return null;
    const risky = done.filter((r) => r.task.risk !== 'low');
    if (risky.length) return `${risky.map((r) => r.task.id).join(', ')} has ${risky.some((r) => r.task.risk === 'high') ? 'high' : 'medium'} risk`;
    const passed = new Set((facts.verification || []).filter((v) => v.status === 'passed').map((v) => v.id));
    const uncovered = done.filter((r) => !r.task.verified_by.length || r.task.verified_by.some((id) => !passed.has(id)));
    return uncovered.length ? `no passing command covers ${uncovered.map((r) => r.task.id).join(', ')}` : null;
  }

  let lastReview = null;

  async function review(tasks) {
    const subject = `${revision} ${tasks.map((t) => t.id)}`;
    if (lastReview && lastReview.subject === subject) return lastReview.problem; // Nothing changed since that verdict.
    const problem = await reviewOnce(tasks);
    if (problem && !problem.unreviewed) lastReview = { subject, problem };
    return problem;
  }

  async function reviewOnce(tasks) {
    let extra = [];
    for (let round = 0; ; round += 1) {
      machine.to('REVIEWING');
      const out = await dispatchWithRetry({
        key: 'review', operation: 'review', agent: 'reviewer', schemaName: 'review', phase: 'Review',
        body: reviewerBody(spec, {
          tasks, corrections: [...records.values()].filter((r) => r.corrects && r.machine.state === 'COMPLETED').map((r) => ({ id: r.task.id, ...r.corrects })),
          diffs: [...diffs.values()], verification: facts.verification || [],
          claims: [...records.values()].flatMap((r) => (r.claims || []).map((c) => `${r.task.id}: ${relative(c.path)}: ${c.description}`)),
          findings: extra.map((id) => findings.get(id)), maxTokens: config.context.max_tokens.reviewer,
        }),
      });
      if (out.problem) return failure(out.problem.category, `The independent review did not finish. ${out.problem.message}`, { unreviewed: true });
      const result = out.value;
      // The verdict must follow from the evidence. A PASS with an unmet criterion is a FAIL.
      if (result.verdict === 'PASS' && (result.criteria.some((c) => !c.passed) || result.findings.some((f) => ['critical', 'high'].includes(f.severity)))) {
        result.verdict = 'FAIL';
        note('The reviewer answered PASS but listed an unmet criterion or a serious finding, so Relay counts it as FAIL.');
      }
      facts.review = result;
      if (result.verdict === 'PASS') return null;
      if (result.verdict === 'NEEDS_INFORMATION') {
        const questions = (result.missing_information || []).slice(0, 3).map((question) => ({ question, scope: '.', reason: 'The independent review needs it.' }));
        if (round >= 1 || !questions.length) return failure('MISSING_CONTEXT', 'The independent review could not reach a verdict.', { unreviewed: true });
        machine.to('WAITING_FOR_CONTEXT');
        extra = await fulfil(questions, []);
        if (!extra.length) return failure('MISSING_CONTEXT', 'The independent review could not reach a verdict.', { unreviewed: true });
        continue;
      }
      return failure('VERIFICATION_FAILURE', 'The independent review found problems.', {
        evidence: [
          ...result.criteria.filter((c) => !c.passed).map((c) => `Not met: ${c.criterion}\nEvidence: ${c.evidence}`),
          ...result.findings.map((f) => `${f.severity}: ${relative(f.source)}${f.line ? `:${f.line}` : ''}\n${f.problem}\nRequired correction: ${f.required_correction}`),
        ].join('\n\n'),
      });
    }
  }

  async function correct(problem) {
    counters.corrections += 1;
    machine.to('RETRYING', problem.message);
    const done = editors().map((r) => r.task);
    const writes = [...new Set([...done.flatMap((t) => t.write_paths), ...diffs.keys()])];
    let n = 1;
    while (records.has(`C${n}`)) n += 1;
    const task = {
      id: `C${n}`, correction: true, profile: 'editor', risk: 'medium', dependencies: [], context_refs: [], verified_by: spec.verification.map((v) => v.id),
      role: 'debugging_specialist',
      objective: `Correct the problem described below. ${problem.message}`,
      write_paths: writes.filter((path) => !writes.some((other) => other !== path && coveredBy([other], path))),
      read_paths: [...new Set(done.flatMap((t) => t.read_paths))],
      acceptance_criteria: [...new Set(done.flatMap((t) => t.acceptance_criteria))],
      model_tier: config.agents.specialist.tier,
    };
    addRecord(task).corrects = problem;
    machine.to('RUNNING');
    return execute(task, { ...problem, modified_files: [...diffs.keys()] }, 'Verify');
  }

  /** Verifies, reviews and corrects until the work passes. Returns null or the open problem. */
  async function assure() {
    for (;;) {
      let problem = await verify();
      if (!problem) {
        const why = reviewReason();
        if (!why) {
          facts.reviewSkipped = config.optimization.review === 'never'
            ? 'Skipped because the configuration or the command turned it off.'
            : diffs.size ? 'Skipped. Every task has low risk, and passing commands cover it.' : 'Skipped. No file changed.';
          return null;
        }
        host.log(`Review needed: ${why}`);
        problem = await review([...records.values()].filter((r) => (r.machine.state === 'COMPLETED' || r.declaredDone) && !r.task.correction).map((r) => r.task));
        if (!problem || problem.unreviewed) return problem;
      }
      if (counters.corrections >= config.execution.max_corrections) return problem;
      if (!(await correct(problem))) return { ...problem, message: `${problem.message} The correction also failed.` };
    }
  }

  // ------------------------------------------------------------------- modes

  const canReplan = (problem) => counters.replans < config.execution.max_replans
    && !['PERMISSION_DENIED', 'CANCELLED', 'PLATFORM_LIMITATION', 'USER_DECISION_REQUIRED'].includes(problem.category) && !problem.run_level && !problem.unreviewed;

  async function runMode() {
    let tasks;
    if (saved.tasks) {
      machine.to('READY', 'Continuing from the checkpoint');
      spec.constraints = saved.constraints || [];
      facts.strategy = saved.strategy;
      for (const entry of saved.tasks) {
        const record = addRecord(entry.task);
        if (!entry.completed) continue;
        Object.assign(record, { files: entry.files, summary: entry.summary, report: entry.report || '', claims: entry.claims || [] });
        record.machine.to('RUNNING');
        record.machine.to('COMPLETED');
      }
      tasks = saved.tasks.map((entry) => entry.task);
    } else {
      if (spec.index.file_count > 0 && !findings.size) {
        machine.to('DISCOVERING');
        await discover([{ question: planningQuestion(spec.objective), scope: '.', reason: 'The planner cannot read files. It sees only your findings.' }]);
      } else if (findings.size) {
        budget.totals.cache_hits += findings.size;
      }
      tasks = await plan();
      if (!tasks) return machine.to('COMPLETED');
      machine.to('READY', `${tasks.length} task(s)`);
      tasks.forEach(addRecord);
    }
    if (spec.mode === 'plan') {
      facts.next.push(`Run the plan with \`/relay:resume ${spec.run}\`.`);
      return machine.state;
    }

    for (;;) {
      await build(tasks);
      const failed = [...records.values()].filter((r) => r.machine.state === 'FAILED' && !r.replaced);
      const problem = failed.length ? failed[0].problem : await assure();
      if (!problem) return machine.to('COMPLETED');
      if (!canReplan(problem)) {
        const blocked = ['PERMISSION_DENIED', 'MISSING_CONTEXT', 'USER_DECISION_REQUIRED'].includes(problem.category);
        throw new Stop(blocked ? 'BLOCKED' : 'FAILED', problem.category, problem.message, problem);
      }
      counters.replans += 1;
      const open = [...records.values()].filter((r) => ['FAILED', 'BLOCKED'].includes(r.machine.state) && !r.replaced);
      const next = await plan({
        ...problem,
        message: [problem.message, problem.evidence, ...open.map((r) => `${r.task.id} (${r.task.objective}): ${r.summary}`)].filter(Boolean).join('\n').slice(0, 6000),
      });
      open.forEach((r) => { r.replaced = true; r.summary += next ? ' A new plan replaced this task.' : ' The planner sees no work left.'; });
      if (!next) {
        // The Boss sees no work left. The commands and the review decide whether that is true.
        if (open.length) {
          const names = open.map((r) => r.task.id).join(', ');
          if (config.optimization.review === 'never') throw new Stop('FAILED', problem.category, `${problem.message} The planner sees no work left, but no review may confirm it.`);
          open.forEach((r) => { r.declaredDone = true; });
          forceReview = `${names} failed, but the planner sees no work left`;
        }
        machine.to('READY', 'Nothing left to do');
        tasks = [];
        continue;
      }
      machine.to('READY', `New plan with ${next.length} task(s)`);
      next.forEach(addRecord);
      tasks = next;
    }
  }

  async function lookMode() {
    machine.to('DISCOVERING');
    let result = { answers: spec.cached_answer ? [{ answer: spec.cached_answer, missing_information: [], uncertainties: [] }] : [] };
    if (findings.size) budget.totals.cache_hits += findings.size;
    else result = await discover([{ question: spec.objective, scope: '.', reason: 'The user asked this question. Answer it directly.' }]);
    const [answer] = result.answers;
    facts.findings = [...findings.values()];
    if (!answer) throw new Stop('FAILED', 'UNKNOWN_FAILURE', 'The search did not finish.');
    facts.answer = answer.answer;
    facts.headline = facts.findings.length ? 'Answer' : 'No source found';
    for (const text of [...answer.missing_information, ...(answer.uncertainties || [])]) note(`Not confirmed: ${text}`);
    return machine.to('COMPLETED');
  }

  async function reviewMode() {
    for (const diff of spec.review.diffs) diffs.set(diff.path, diff);
    facts.headline = 'Review finished';
    const problem = await review([{ id: 'R1', objective: spec.review.objective, acceptance_criteria: spec.review.criteria }]);
    if (problem && problem.unreviewed) throw new Stop('BLOCKED', problem.category, problem.message);
    facts.headline = facts.review.verdict === 'PASS' ? 'Review passed' : 'Review found problems';
    return machine.to('COMPLETED');
  }

  // --------------------------------------------------------------- lifecycle

  try {
    await { run: runMode, plan: runMode, look: lookMode, review: reviewMode }[spec.mode]();
  } catch (error) {
    const stop = error instanceof Stop ? error : new Stop('FAILED', 'UNKNOWN_FAILURE', `Relay hit an internal error: ${error && error.message}`);
    machine.to(stop.state, stop.category);
    for (const record of records.values()) {
      if (!['RUNNING', 'RETRYING', 'WAITING_FOR_CONTEXT'].includes(record.machine.state)) continue;
      record.summary = 'Interrupted before it finished.';
      record.machine.to('BLOCKED');
    }
    facts.reason = `${stop.category}: ${stop.message}`;
    facts.headline = 'Relay could not finish';
    facts.next.push(...(stop.details.next || []));
    if (stop.category === 'PERMISSION_DENIED' && !stop.details.next) facts.next.push('Allow the refused action in `/permissions`, or change the plan.');
    if (stop.category === 'RESOURCE_LIMIT') facts.next.push('Raise the limit in `.claude/relay.json` or with a command option.');
    if (['run', 'plan'].includes(spec.mode)) facts.next.push(`Continue with \`/relay:resume ${spec.run}\`. Finished tasks are not repeated.`);
  }

  facts.state = machine.state;
  if (facts.verification && verifiedRevision !== revision) {
    facts.verification = facts.verification.map(({ id, command }) => ({ id, command, status: 'not run', reason: 'Files changed after the last check.' }));
  }
  for (const { task, unconfirmed } of records.values()) {
    if (unconfirmed) note(`${task.id}: an agent ended without a result. Check these files for unfinished changes: ${task.write_paths.join(', ')}.`);
  }
  facts.tasks = [...records.values()].map((r) => ({ task: r.task, state: r.machine.state, summary: r.summary, report: r.report }));
  facts.changed = spec.mode === 'review' ? [] : [...diffs.values()].filter((d) => d.changed !== false).map((d) => `${d.path}${d.added == null ? '' : ` (+${d.added} -${d.removed})`}`);
  if (facts.wording) note(`Wording checks found ${facts.wording.length} issue(s) in agent text. They do not affect correctness.`);
  return {
    run: spec.run,
    state: facts.state,
    verification: facts.verification ? (facts.verification.every((v) => v.status === 'passed') ? 'passed' : 'not passed') : 'not run',
    review: facts.review ? facts.review.verdict : 'not run',
    report: renderReport(facts),
  };
}
