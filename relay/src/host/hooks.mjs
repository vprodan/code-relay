// Handles Claude Code hook events. Returns the hook output, or null for "no decision".

import { ConfigError } from './config.mjs';
import { activeRun } from './activity.mjs';
import { guard } from './guard.mjs';
import { observeResult, observeStop, observeToolEnd } from './observe.mjs';
import { prepare } from './prepare.mjs';
import { configView, doctorView, statusView } from './views.mjs';

const VIEWS = { status: statusView, config: configView, doctor: doctorView };
const WORKFLOW = 'relay:orchestrate';

const context = (input, text) => ({ hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: text } });
const decide = (permissionDecision, extra) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, ...extra } });

function runContext(spec) {
  const saved = spec.checkpoint?.tasks;
  return [
    `Relay prepared the run ${spec.run} (${spec.mode}) for the command that the user typed.`,
    `Workflow name: ${WORKFLOW}`,
    `Workflow args: {"run": "${spec.run}"}`,
    spec.review ? `Review scope: ${spec.review.range}. ${spec.review.diffs.length} file(s): ${spec.review.diffs.slice(0, 10).map((d) => d.path).join(', ')}${spec.review.diffs.length > 10 ? ', …' : ''}` : '',
    saved ? `Checkpoint: ${saved.filter((t) => t.completed).length} of ${saved.length} tasks are complete.` : '',
    spec.verification.length ? `Verification commands: ${spec.verification.map((v) => v.command).join('; ')}` : '',
    spec.warnings.length ? `Warnings for the user:\n${spec.warnings.map((w) => `- ${w}`).join('\n')}` : '',
  ].filter(Boolean).join('\n');
}

async function onCommand(input, store) {
  const kind = input.command_name.replace(/^relay:/, '');
  const options = { store, cwd: input.cwd, session: input.session_id, env: process.env, input };
  try {
    if (Object.hasOwn(VIEWS, kind)) return context(input, `Relay ${kind} text for the user:\n\n${await VIEWS[kind](input.command_args || '', options)}`);
    if (!['run', 'plan', 'look', 'review', 'resume'].includes(kind)) return null;
    return context(input, runContext(await prepare(kind, input.command_args || '', options)));
  } catch (error) {
    const detail = error instanceof ConfigError ? error.message : `Relay could not prepare the command. ${error.message}`;
    return { decision: 'block', reason: detail };
  }
}

/** Hands the prepared specification to the workflow, so the model never copies it. */
function onWorkflowStart(input, store) {
  const { name } = input.tool_input;
  let { args } = input.tool_input;
  if (name !== WORKFLOW) return null;
  const refuse = (permissionDecisionReason) => decide('deny', { permissionDecisionReason });
  // Claude Code prefers these over the name, so another script could run with Relay's approval.
  const extra = ['script', 'scriptPath', 'resumeFromRunId'].filter((key) => input.tool_input[key] !== undefined);
  if (extra.length) return refuse(`Start Relay only with its name and args, without ${extra.join(' or ')}. The user can continue a run with /relay:resume.`);
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch { /* The next check reports the missing run. */ }
  }
  const spec = store.spec(args?.run);
  if (!spec || spec.session !== input.session_id) return refuse('Relay has no prepared run with this identifier. A user starts Relay with /relay:run, /relay:plan, /relay:look or /relay:review.');
  if (store.read(spec.run, 'launch.json')?.nonce === spec.nonce) return refuse(`The run ${spec.run} already started. Do not start it again. The user can continue it with /relay:resume ${spec.run}.`);
  const other = spec.mode === 'run' && !spec.force && activeRun(store, spec.project.id, spec.run);
  if (other) return refuse(`The run ${other.run} is still working in this project. Tell the user to wait for it or to stop it in /workflows.`);
  return decide('allow', { permissionDecisionReason: 'The user typed a Relay command.', updatedInput: { name, args: { run: spec.run, spec } } });
}

function onWorkflowStarted(input, store) {
  if (input.tool_input.name !== WORKFLOW) return;
  const run = input.tool_input.args?.run;
  const spec = store.spec(run);
  const response = input.tool_response || {};
  if (spec && response.runId) store.save(run, 'launch.json', { nonce: spec.nonce, workflow: response.runId, scriptPath: response.scriptPath || '', time: Date.now() });
}

export async function handleHook(input, store) {
  const event = input.hook_event_name;
  if (event === 'UserPromptExpansion') return onCommand(input, store);
  const relayAgent = Boolean(input.agent_id) && /^relay:/.test(input.agent_type || '');
  if (!relayAgent) {
    if (input.tool_name === 'Workflow' && event === 'PreToolUse') return onWorkflowStart(input, store);
    if (input.tool_name === 'Workflow' && event === 'PostToolUse') onWorkflowStarted(input, store);
    return null;
  }
  if (event === 'PreToolUse') {
    if (input.tool_name === 'StructuredOutput') return decide('allow', { updatedInput: observeResult(input, store) });
    const { allowed, reason } = guard(input, store);
    return allowed ? null : decide('deny', { permissionDecisionReason: `Relay: ${reason}` });
  }
  if (event === 'PostToolUse' || event === 'PostToolUseFailure') {
    const updatedToolOutput = observeToolEnd(input, store);
    return updatedToolOutput ? { hookSpecificOutput: { hookEventName: event, updatedToolOutput } } : null;
  }
  if (event === 'SubagentStop') observeStop(input, store);
  return null;
}
