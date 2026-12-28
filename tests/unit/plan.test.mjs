import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findCycle, validatePlan } from '../../relay/src/core/plan.mjs';
import { configWith, planResult, planTask } from '../helpers.mjs';

const check = (tasks, extra = {}, context = {}) => validatePlan(planResult(tasks, extra), { config: configWith(), ...context });
const refuses = (tasks, pattern, context) => assert.match(check(tasks, {}, context).errors.join('\n'), pattern);

test('accepts a valid plan and keeps its order', () => {
  const { errors, tasks } = check([planTask('T1'), planTask('T2', { dependencies: ['T1'] })]);
  assert.deepEqual(errors, []);
  assert.deepEqual(tasks.map((t) => t.id), ['T1', 'T2']);
});

test('refuses circular, unknown and duplicate references', () => {
  refuses([planTask('T1', { dependencies: ['T2'] }), planTask('T2', { dependencies: ['T1'] })], /circle: T1, T2/);
  refuses([planTask('T1', { dependencies: ['T1'] })], /circle: T1/);
  refuses([planTask('T1', { dependencies: ['T9'] })], /T1 depends on "T9", which does not exist/);
  refuses([planTask('T1'), planTask('T1')], /"T1" is used more than once/);
  assert.deepEqual(findCycle([planTask('A'), planTask('B', { dependencies: ['A'] })]), []);
});

test('refuses identifiers that Relay uses itself', () => {
  for (const id of ['C1', 'boss', 'Review']) refuses([planTask(id)], /reserved/);
  refuses([planTask('../x')], /not valid/);
});

test('refuses unsafe write scopes', () => {
  for (const path of ['../other/file', '/etc/passwd', '~/x', 'src/**/*.js', 'a/../../b', 'C:\\x']) refuses([planTask('T1', { write_paths: [path] })], /Use a path relative to the workspace/);
  for (const path of ['.git/config', '.claude/settings.json', '.GIT/hooks/x', '.mcp.json']) refuses([planTask('T1', { write_paths: [path] })], /is protected/);
  for (const path of ['.', './']) refuses([planTask('T1', { write_paths: [path] })], /not the whole workspace/);
});

test('accepts common ways to name a folder', () => {
  const { tasks } = check([planTask('T1', { write_paths: ['src/', './lib/**', 'docs/*'] })]);
  assert.deepEqual(tasks[0].write_paths, ['src', 'lib', 'docs']);
});

test('matches the permission profile with the write scope', () => {
  refuses([planTask('T1', { write_paths: [] })], /names no write_paths/);
  refuses([planTask('T1', { profile: 'analyst' })], /write_paths must be empty/);
  refuses([planTask('T1', { profile: 'admin' })], /profile must be one of: editor, analyst/);
});

test('refuses criteria that nobody can measure', () => {
  refuses([planTask('T1', { acceptance_criteria: [] })], /no acceptance criteria/);
  refuses([planTask('T1', { acceptance_criteria: ['It works well.'] })], /cannot be measured/);
  refuses([planTask('T1', { acceptance_criteria: ['Done'] })], /cannot be measured/);
});

test('enforces the task limit across plans', () => {
  const config = configWith((c) => { c.execution.max_tasks = 2; });
  assert.match(validatePlan(planResult([planTask('T3'), planTask('T4')]), { config, completed: ['T1'] }).errors.join(), /allows 1 more/);
  refuses([], /has no tasks/);
});

test('allows dependencies on finished tasks but not their identifiers', () => {
  assert.deepEqual(check([planTask('T2', { dependencies: ['T1'] })], {}, { completed: ['T1'] }).errors, []);
  refuses([planTask('T1')], /used more than once/, { completed: ['T1'] });
});

test('reserves the premium tier for planning unless the configuration allows it', () => {
  const premium = [planTask('T1', { model_tier: 'premium' })];
  const { tasks, warnings } = check(premium);
  assert.equal(tasks[0].model_tier, 'standard');
  assert.match(warnings.join(), /premium tier is reserved/);
  const config = configWith((c) => { c.optimization.allow_premium_specialists = true; });
  assert.equal(validatePlan(planResult(premium), { config }).tasks[0].model_tier, 'premium');
});

test('ignores unknown evidence and command references with a warning', () => {
  const { tasks, warnings } = check([planTask('T1', { context_refs: ['F-1', 'F-2'], verified_by: ['V9'] })], {}, { findings: ['F-1'] });
  assert.deepEqual(tasks[0].context_refs, ['F-1']);
  assert.deepEqual(tasks[0].verified_by, []);
  assert.equal(warnings.length, 2);
});

test('reports a malformed plan instead of failing', () => {
  assert.match(validatePlan({ decision: 'ready' }, { config: configWith() }).errors.join(), /plan.tasks is missing/);
  assert.match(validatePlan({ ...planResult([]), extra: 1 }, { config: configWith() }).errors.join(), /not a known field/);
});
