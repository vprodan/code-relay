// SIMULATION. This is arithmetic with assumed token counts and list prices, not a measurement.
// It shows how cost grows with the number of features, so you can see where each approach fits.
//
// Usage: node benchmark/simulate.mjs [--features 1,3,6,12,24,48] [--set growth=9000]...

import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const { models } = JSON.parse(readFileSync(new URL('../relay/config/pricing.json', import.meta.url), 'utf8'));
const { values: options } = parseArgs({ options: { features: { type: 'string', default: '1,3,6,12,24,48' }, set: { type: 'string', multiple: true, default: [] } } });

// Assumptions. The starting values are rounded from the first live runs on 2026-12-28.
const assume = {
  prefix: 12000, // cached system prompt and tools of a normal session
  start: 8000, // first request of a normal session: instructions, objective, first files
  growth: 5000, // tokens that each feature adds to a conversation: files read, edits, results
  output: 2500, // output tokens per feature
  turns: 2, // responses per feature
  features_per_task: 3, // how many small features the Boss puts into one task
  agent_prefix: 5000, // cached part of a Relay agent's first request
  package: 4000, // task package of a specialist
  boss_input: 2500, boss_output: 700, // base, plus the next two per feature
  boss_input_per_feature: 1000, boss_output_per_feature: 700,
  scout_cost_usd: 0.003, runner_cost_usd: 0.001, session_cost_usd: 0.004,
  review_input: 6000, review_input_per_feature: 2500, review_output: 1500, review_output_per_feature: 900,
};
for (const pair of options.set) {
  const [name, value] = pair.split('=');
  if (!(name in assume) || !Number.isFinite(Number(value))) throw new Error(`Unknown assumption "${pair}". Known: ${Object.keys(assume).join(', ')}`);
  assume[name] = Number(value);
}

/** Cost of one conversation: each response reads the earlier context from the cache. */
function conversation(price, { cached, first, responses, added, output }) {
  let context = cached;
  let cost = 0;
  for (let i = 0; i < responses; i += 1) {
    const fresh = i === 0 ? first : added / Math.max(1, responses - 1);
    cost += (context * price.cache_read + fresh * price.cache_write_5m + (output / responses) * price.output) / 1e6;
    context += fresh + output / responses;
  }
  return { cost, context };
}

const single = (price, n) => conversation(price, { cached: assume.prefix, first: assume.start, responses: 1 + n * assume.turns, added: n * assume.growth, output: n * assume.output });

function relay(n) {
  const opus = models['claude-opus-5-6'];
  const sonnet = models['claude-sonnet-5-6'];
  const tasks = Math.ceil(n / assume.features_per_task);
  const boss = conversation(opus, { cached: 3000, first: assume.boss_input + n * assume.boss_input_per_feature, responses: 1, added: 0, output: assume.boss_output + n * assume.boss_output_per_feature });
  const each = n / tasks;
  const specialist = conversation(sonnet, { cached: assume.agent_prefix, first: assume.package, responses: 1 + Math.ceil(each * assume.turns), added: each * assume.growth, output: each * assume.output * 1.2 });
  const review = conversation(sonnet, { cached: assume.agent_prefix, first: assume.review_input + n * assume.review_input_per_feature, responses: 3, added: n * 1000, output: assume.review_output + n * assume.review_output_per_feature });
  return {
    cost: boss.cost + tasks * specialist.cost + review.cost + assume.scout_cost_usd + assume.runner_cost_usd + assume.session_cost_usd,
    withoutReview: boss.cost + tasks * specialist.cost + assume.scout_cost_usd + assume.runner_cost_usd + assume.session_cost_usd,
    context: Math.max(boss.context, specialist.context, review.context),
  };
}

console.log('SIMULATION with assumed token counts. Not a measurement.\n');
console.log('| Features | One Sonnet agent, USD | One Opus agent, USD | Relay, USD | Relay without review, USD | Context, one agent | Context, Relay |\n| --- | --- | --- | --- | --- | --- | --- |');
for (const n of options.features.split(',').map(Number)) {
  const [sonnet, opus, team] = [single(models['claude-sonnet-5-6'], n), single(models['claude-opus-5-6'], n), relay(n)];
  console.log(`| ${[n, sonnet.cost.toFixed(2), opus.cost.toFixed(2), team.cost.toFixed(2), team.withoutReview.toFixed(2), `${Math.round(sonnet.context / 1000)}k`, `${Math.round(team.context / 1000)}k`].join(' | ')} |`);
}
console.log(`\nAssumptions: ${JSON.stringify(assume)}`);
