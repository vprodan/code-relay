// Counts agent calls, tokens and estimated cost, and refuses work beyond the limits.
// Numbers come from the host's measurements. A missing number stays unknown.

// Each Codex task needs a Claude Runner too. Reserve both before either starts.
const invocations = (provider) => provider === 'codex' ? 2 : 1;

export function createBudget(config, seed = null) {
  const totals = {
    invocations: 0, input: 0, output: 0, cache_write: 0, cache_read: 0,
    cost_usd: 0, unmeasured: 0, unpriced: 0, tool_calls: 0, cache_hits: 0,
  };
  const byModel = {};
  if (seed) {
    Object.assign(totals, seed.totals);
    for (const [key, entry] of Object.entries(seed.by_model || {})) byModel[key] = { ...entry };
  }
  // Cache reads are excluded: they are cheap, and a long agent repeats them on every turn.
  const newTokens = () => totals.input + totals.cache_write + totals.output;

  return {
    totals,
    byModel,
    newTokens,
    /** Returns the reason a new agent may not start, or null after counting it. */
    reserve(provider) {
      const { max_agent_invocations: calls } = config.execution;
      const { max_total_tokens: tokens, max_estimated_cost_usd: cost } = config.budgets;
      if (totals.invocations >= calls) return `The run used all ${calls} agent invocations (execution.max_agent_invocations).`;
      if (totals.invocations + invocations(provider) > calls) return 'Codex and its Claude Runner need two agent invocations. Only one remains.';
      if (newTokens() >= tokens) return `The run used ${newTokens()} new tokens. The limit is ${tokens} (budgets.max_total_tokens).`;
      if (totals.cost_usd >= cost) return `The estimated cost reached $${totals.cost_usd.toFixed(2)}. The limit is $${cost.toFixed(2)} (budgets.max_estimated_cost_usd).`;
      totals.invocations += invocations(provider);
      return null;
    },
    restore(header, observed, role) {
      const provider = header.external && header.external.provider;
      totals.invocations += invocations(provider);
      this.record({ role, requested: header.model, provider, usage: observed.usage, runnerUsage: observed.runner_usage });
    },
    record({ role, requested, provider, usage, runnerUsage }) {
      if (provider === 'codex') {
        this.record({ role: 'runner', requested: config.models[config.agents.runner.tier], usage: runnerUsage });
        requested = `codex:${requested}`;
      }
      const model = (usage && usage.model) || requested;
      const entry = byModel[`${role} ${model}`] ??= {
        role, model, requested, invocations: 0, input: 0, output: 0, cache_write: 0, cache_read: 0, cost_usd: 0, unmeasured: 0, unpriced: 0,
      };
      entry.invocations += 1;
      if (!usage) {
        entry.unmeasured += 1;
        totals.unmeasured += 1;
        return;
      }
      for (const key of ['input', 'output', 'cache_write', 'cache_read']) {
        entry[key] += usage[key];
        totals[key] += usage[key];
      }
      totals.tool_calls += usage.tool_calls || 0;
      if (typeof usage.cost_usd === 'number') {
        entry.cost_usd += usage.cost_usd;
        totals.cost_usd += usage.cost_usd;
      } else {
        entry.unpriced += 1;
        totals.unpriced += 1;
      }
    },
  };
}
