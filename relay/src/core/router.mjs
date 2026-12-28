// Chooses a model for each operation. This is the only place that maps work to models.

export const TIERS = ['economy', 'standard', 'premium'];

/** Operation -> the agent role that performs it. `null` means deterministic code, so no model. */
export const OPERATIONS = {
  discovery: 'scout',
  planning: 'boss',
  replanning: 'boss',
  implementation: 'specialist',
  analysis: 'specialist',
  correction: 'specialist',
  verification: 'runner',
  review: 'reviewer',
  scheduling: null,
  schema_validation: null,
  dependency_resolution: null,
  file_hashing: null,
  budget_calculation: null,
};

/** "sonnet" -> Claude. "codex:some-model" -> the external provider "codex". */
export function parseModel(value) {
  const match = /^(?!arn:)([a-z][a-z0-9-]*):(.+)$/.exec(value);
  return match ? { provider: match[1], model: match[2] } : { provider: 'claude', model: value };
}

/** Returns { role, tier, provider, model, effort }, or null for deterministic operations. */
export function route(operation, config, requestedTier = null) {
  if (!Object.hasOwn(OPERATIONS, operation)) throw new Error(`"${operation}" is not a known operation.`);
  const role = OPERATIONS[operation];
  if (role === null) return null;
  const agent = config.agents[role];
  const tier = requestedTier || agent.tier;
  return { role, tier, effort: agent.effort, ...parseModel(config.models[tier]) };
}

/** The next stronger tier, or null when the configuration does not allow one. */
export function escalate(tier, config) {
  if (!config.optimization.automatic_model_escalation) return null;
  const next = TIERS[TIERS.indexOf(tier) + 1];
  if (!next || (next === 'premium' && !config.optimization.allow_premium_specialists)) return null;
  return next;
}
