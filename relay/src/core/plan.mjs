// Turns the Boss's plan into validated tasks. Nothing runs until this passes.

import planSchema from '../../schemas/plan.schema.json' with { type: 'json' };
import { isMeasurable } from './language.mjs';
import { covers, isProtected, normalizePath } from './paths.mjs';
import { validate } from './schema.mjs';

/** Returns the task ids that form a dependency cycle, or an empty list. */
export function findCycle(tasks) {
  const waiting = new Map(tasks.map((task) => [task.id, new Set(task.dependencies)]));
  for (let removed = true; removed;) {
    removed = false;
    for (const [id, dependencies] of waiting) {
      if ([...dependencies].some((d) => waiting.has(d))) continue;
      waiting.delete(id);
      removed = true;
    }
  }
  return [...waiting.keys()];
}

function checkPaths(task, field, errors, protectedPaths) {
  const result = [];
  for (const raw of task[field] || []) {
    const path = normalizePath(raw);
    if (!path) errors.push(`${task.id}: ${field} contains "${raw}". Use a path relative to the workspace, without ".." or wildcards.`);
    else if (field === 'write_paths' && path === '.') errors.push(`${task.id}: write_paths must name files or directories, not the whole workspace.`);
    else if (field === 'write_paths' && isProtected(path, protectedPaths)) errors.push(`${task.id}: "${path}" is protected. No task may change it.`);
    else if (!result.includes(path)) result.push(path);
  }
  return result;
}

/**
 * @param plan    what the Boss returned
 * @param context { config, commands, findings, completed, abandoned }
 *                `completed` lists finished tasks. `abandoned` lists tasks that a new plan replaces.
 * @returns { errors, warnings, tasks } — `tasks` is only usable when `errors` is empty
 */
export function validatePlan(plan, { config, commands = [], findings = [], completed = [], abandoned = [] }) {
  const errors = validate(plan, planSchema, 'plan');
  const warnings = [];
  if (errors.length) return { errors, warnings, tasks: [] };

  if (plan.tasks.length === 0) errors.push('The plan is "ready" but has no tasks.');
  const limit = config.execution.max_tasks - completed.length;
  if (plan.tasks.length > limit) errors.push(`The plan has ${plan.tasks.length} tasks. This run allows ${limit} more.`);

  const ids = new Set(completed);
  for (const task of plan.tasks) {
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,15}$/.test(task.id)) errors.push(`Task identifier "${task.id}" is not valid. Use a short name such as T1.`);
    // Relay names its own attempts and correction tasks this way.
    if (/^(C\d+|boss|scout|verify|review)$/i.test(task.id)) errors.push(`Task identifier "${task.id}" is reserved. Use a name such as T1.`);
    if (abandoned.includes(task.id)) errors.push(`Task identifier "${task.id}" belongs to a task that failed. Use a new identifier.`);
    if (ids.has(task.id)) errors.push(`Task identifier "${task.id}" is used more than once.`);
    ids.add(task.id);
  }

  const known = (list, valid, label, task) => (list || []).filter((ref) => {
    if (valid.includes(ref)) return true;
    warnings.push(`${task.id}: ${label} "${ref}" does not exist and was ignored.`);
    return false;
  });

  const tasks = plan.tasks.map((task) => {
    for (const dependency of task.dependencies) {
      if (!ids.has(dependency)) errors.push(`${task.id} depends on "${dependency}", which does not exist.`);
    }
    if (!/^[a-z][a-z0-9_]{1,48}$/.test(task.role)) errors.push(`${task.id}: role "${task.role}" must be in snake_case, such as software_engineer.`);
    if (task.acceptance_criteria.length === 0) errors.push(`${task.id} has no acceptance criteria.`);
    for (const criterion of task.acceptance_criteria) {
      if (!isMeasurable(criterion)) errors.push(`${task.id}: the criterion "${criterion}" cannot be measured. State an observable result.`);
    }
    const write = checkPaths(task, 'write_paths', errors, config.security.protected_paths);
    const read = checkPaths(task, 'read_paths', errors, []);
    if (task.profile === 'editor' && write.length === 0) errors.push(`${task.id} is an editor task but names no write_paths.`);
    if (task.profile === 'analyst' && write.length > 0) errors.push(`${task.id} is an analyst task, so write_paths must be empty.`);

    let tier = task.model_tier;
    if (tier === 'premium' && !config.optimization.allow_premium_specialists) {
      tier = 'standard';
      warnings.push(`${task.id}: the premium tier is reserved for planning. The task uses the standard tier.`);
    }
    return {
      id: task.id,
      role: task.role,
      profile: task.profile,
      objective: task.objective,
      dependencies: [...new Set(task.dependencies)],
      context_refs: known(task.context_refs, findings, 'finding', task),
      read_paths: read.filter((path) => !write.some((scope) => covers(scope, path))),
      write_paths: write,
      acceptance_criteria: task.acceptance_criteria,
      verified_by: known(task.verified_by, commands, 'verification command', task),
      risk: task.risk,
      model_tier: tier,
    };
  });

  const cycle = findCycle(plan.tasks);
  if (cycle.length) errors.push(`These tasks depend on each other in a circle: ${cycle.join(', ')}.`);
  return { errors, warnings, tasks };
}
