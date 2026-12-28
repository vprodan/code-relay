// Names what went wrong and picks the recovery step. No model takes part in this decision.

import { escalate } from './router.mjs';

export const RECOVERY = {
  MISSING_CONTEXT: 'scout',
  INVALID_CONTEXT: 'scout',
  INVALID_PLAN: 'replan',
  IMPLEMENTATION_FAILURE: 'retry',
  VERIFICATION_FAILURE: 'correct',
  PERMISSION_DENIED: 'report',
  MODEL_UNAVAILABLE: 'fallback',
  RESOURCE_LIMIT: 'retry',
  TIMEOUT: 'retry',
  CONFLICT: 'retry',
  DEPENDENCY_FAILURE: 'report',
  USER_DECISION_REQUIRED: 'report',
  PLATFORM_LIMITATION: 'report',
  CANCELLED: 'report',
  UNKNOWN_FAILURE: 'retry',
};

export const failure = (category, message, extra = {}) => ({ category, message, ...extra });

/** Stops the whole run. `state` is the final execution state. */
export class Stop extends Error {
  constructor(state, category, message, details = {}) {
    super(message);
    this.state = state;
    this.category = category;
    this.details = details;
  }
}

/** Classifies an error that agent() threw. */
export function classifyError(error) {
  const message = String((error && error.message) || error);
  if (/agent type .* not found/i.test(message)) return failure('PLATFORM_LIMITATION', `Claude Code did not load a Relay agent. Run /relay:doctor. Details: ${message}`);
  if (/stalled|lost its reply|abandoned/i.test(message)) return failure('TIMEOUT', message);
  if (/budget|token target|limit/i.test(message)) return failure('RESOURCE_LIMIT', message, { run_level: true });
  if (/model/i.test(message)) return failure('MODEL_UNAVAILABLE', message);
  if (/abort|cancel/i.test(message)) return failure('CANCELLED', message);
  return failure('UNKNOWN_FAILURE', message);
}

/** Judges a specialist's result against what the host observed. Returns null when it succeeded. */
export function classifyResult(value, observed) {
  const partial = { modified_files: observed.modified_files || [], issues: value.unresolved_issues };
  if ((observed.not_permitted || []).length) {
    return failure('PERMISSION_DENIED', `Claude Code's permission settings refused: ${observed.not_permitted.join('; ')}.`, partial);
  }
  if (value.status === 'success') return null;
  const issues = value.unresolved_issues.join(' ');
  if (value.status === 'cancelled') return failure('CANCELLED', value.summary, partial);
  if (observed.limit) return failure(observed.limit === 'time' ? 'TIMEOUT' : 'RESOURCE_LIMIT', `The attempt reached its ${observed.limit} limit. ${value.summary}`, partial);
  if (value.status === 'needs_context' && value.context_requests.length) return failure('MISSING_CONTEXT', value.summary, { ...partial, requests: value.context_requests });
  if (value.status === 'blocked') return failure('INVALID_PLAN', `${value.summary} ${issues}`.trim(), partial);
  return failure('IMPLEMENTATION_FAILURE', `${value.summary} ${issues}`.trim(), partial);
}

/**
 * Chooses the next step for one task.
 * @returns { action: "retry" | "scout" | "fallback" | "stop", tier?, reason }
 */
export function recover(problem, { retries, contextRounds, tier, config }) {
  const step = RECOVERY[problem.category];
  const { max_retries: maxRetries, max_context_rounds: maxRounds } = config.execution;
  if (step === 'report' || step === 'replan' || problem.run_level) return { action: 'stop', reason: problem.message };
  if (step === 'scout') {
    return contextRounds < maxRounds
      ? { action: 'scout', tier, reason: problem.message }
      : { action: 'stop', reason: `The task still lacks information after ${maxRounds} context round(s).` };
  }
  if (retries >= maxRetries) return { action: 'stop', reason: `The task failed after ${retries + 1} attempt(s). ${problem.message}` };
  if (step === 'fallback') {
    const fallback = config.models.fallbacks[tier];
    return { action: 'fallback', tier, model: fallback || null, reason: problem.message };
  }
  // More capability helps only when the work itself failed, not when time or permission ran out.
  const stronger = problem.category === 'IMPLEMENTATION_FAILURE' ? escalate(tier, config) : null;
  return { action: 'retry', tier: stronger || tier, escalated: Boolean(stronger), reason: problem.message };
}
