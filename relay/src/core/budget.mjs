// Counts agent calls, tokens and estimated cost, and refuses work beyond the limits.
// Numbers come from the host's transcript measurements. A missing number stays unknown.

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
    reserve() {
      const { max_agent_invocations: calls } = config.execution;
      const { max_total_tokens: tokens, max_estimated_cost_usd: cost } = config.budgets;
      if (totals.invocations >= calls) return `The run used all ${calls} agent invocations (execution.max_agent_invocations).`;
      if (newTokens() >= tokens) return `The run used ${newTokens()} new tokens. The limit is ${tokens} (budgets.max_total_tokens).`;
      if (totals.cost_usd >= cost) return `The estimated cost reached $${totals.cost_usd.toFixed(2)}. The limit is $${cost.toFixed(2)} (budgets.max_estimated_cost_usd).`;
      totals.invocations += 1;
      return null;
    },
    record({ role, requested, usage }) {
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
