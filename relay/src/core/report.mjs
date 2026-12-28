// Writes the final report from recorded facts. The main outcome comes first.

const HEADLINES = {
  COMPLETED: 'Execution completed',
  READY: 'Plan ready',
  BLOCKED: 'Execution blocked',
  FAILED: 'Execution failed',
  CANCELLED: 'Execution cancelled',
};

const count = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;
const bullets = (items) => items.map((item) => `- ${item}`).join('\n');
const number = (n) => n.toLocaleString('en-US');

export function usageLines(budget) {
  const lines = Object.values(budget.byModel).map((m) => {
    const tokens = m.unmeasured === m.invocations
      ? 'tokens unavailable'
      : `${number(m.input + m.cache_write)} input, ${number(m.cache_read)} cached, ${number(m.output)} output tokens`;
    const cost = m.unmeasured + m.unpriced === m.invocations ? 'cost unavailable' : `about $${m.cost_usd.toFixed(4)}`;
    const swapped = m.requested !== m.model && !m.model.includes(m.requested) ? ` (requested ${m.requested})` : '';
    return `${m.role} on ${m.model}${swapped}: ${count(m.invocations, 'invocation')}, ${tokens}, ${cost}`;
  });
  const { totals } = budget;
  const partial = totals.unmeasured + totals.unpriced > 0;
  lines.push(`Total: ${count(totals.invocations, 'invocation')}, ${number(budget.newTokens())} new tokens, about $${totals.cost_usd.toFixed(4)}${partial ? ' for priced work' : ''}`);
  if (Object.values(budget.byModel).some((m) => m.requested.startsWith('codex:'))) {
    lines.push('The cost limit does not count Codex work. Agent and time limits apply. Relay counts reported new tokens before the next agent starts.');
  }
  if (totals.cache_hits) lines.push(`Reused ${count(totals.cache_hits, 'cached finding')} instead of searching again`);
  return lines;
}

function planLines(tasks) {
  return tasks.map((t) => [
    `**${t.id}** (${t.role.replaceAll('_', ' ')}, ${t.model_tier}, ${t.risk} risk): ${t.objective}`,
    t.write_paths.length ? `  - Changes: ${t.write_paths.join(', ')}` : '  - Changes: nothing',
    t.dependencies.length ? `  - After: ${t.dependencies.join(', ')}` : '',
    ...t.acceptance_criteria.map((c) => `  - Done when: ${c}`),
  ].filter(Boolean).join('\n'));
}

const block = (title, items) => (items.length ? `**${title}**\n${bullets(items)}` : '');
const source = (f) => (f.lines && f.lines[0] ? `${f.source}:${f.lines[0]}` : f.source);

/** `facts` is the orchestrator's record of the run. Returns Markdown. */
export function renderReport(facts) {
  const { spec, state, budget, tasks, reason, notes, strategy, answer, findings, review, verification, changed, next, counters } = facts;
  const parts = [`## ${spec.mode === 'look' || spec.mode === 'review' ? facts.headline : HEADLINES[state]}`];
  if (reason) parts.push(reason);

  if (spec.mode === 'look') {
    if (answer) parts.push(answer);
    parts.push(block('Sources', findings.map((f) => `${source(f)}${f.symbol ? ` \`${f.symbol}\`` : ''}: ${f.summary}${f.verified ? '' : ' (source not checked)'}`)));
  } else if (spec.mode === 'review') {
    const paths = spec.review.diffs.map((d) => d.path);
    parts.push(`**Scope**\n${spec.review.range}: ${paths.slice(0, 10).join(', ')}${paths.length > 10 ? ` and ${paths.length - 10} more` : ''}`);
  } else {
    parts.push(`**Objective**\n${spec.objective}`);
  }

  if (spec.mode === 'plan' && state === 'READY') {
    if (strategy) parts.push(`**Strategy**\n${strategy}`);
    parts.push(block('Tasks', planLines(tasks.map((t) => t.task))));
  } else if (tasks.length) {
    const by = (status) => tasks.filter((t) => t.state === status).length;
    const results = [`${count(by('COMPLETED'), 'task')} completed`, `${count(by('FAILED'), 'task')} failed`];
    if (by('BLOCKED')) results.push(`${count(by('BLOCKED'), 'task')} blocked`);
    const waiting = tasks.filter((t) => ['CREATED', 'READY'].includes(t.state)).length;
    if (waiting) results.push(`${count(waiting, 'task')} not started`);
    for (const [key, noun] of [['retries', 'retry'], ['corrections', 'correction'], ['replans', 'replan']]) {
      if (counters[key]) results.push(`${counters[key]} ${counters[key] === 1 ? noun : noun.replace(/y$/, 'ie') + 's'}`);
    }
    parts.push(block('Results', results));
    parts.push(block('Tasks', tasks.map((t) => `${t.task.id} ${t.state.toLowerCase()}: ${t.summary || t.task.objective}`)));
    const reports = tasks.filter((t) => t.report);
    for (const t of reports) parts.push(`**${t.task.id} report**\n${t.report}`);
  }

  parts.push(block('Changed files', changed));
  if (verification) {
    parts.push(block('Verification', verification.length
      ? verification.map((v) => `\`${v.command}\`: ${v.status}${v.tests ? ` (${v.tests})` : ''}${v.reason ? `. ${v.reason}` : ''}`)
      : ['No command ran.']));
  }
  if (review) {
    const failed = review.criteria.filter((c) => !c.passed).map((c) => `Not met: ${c.criterion.replace(/\.$/, '')}. ${c.evidence}`);
    const order = ['critical', 'high', 'medium', 'low'];
    const problems = [...review.findings].sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity))
      .map((f) => `${f.severity}: ${f.source}${f.line ? `:${f.line}` : ''}. ${f.problem}${f.impact ? ` Impact: ${f.impact}` : ''} Correction: ${f.required_correction}`);
    parts.push(block(`Independent review: ${review.verdict}`, [...failed, ...problems].length ? [...failed, ...problems] : ['All criteria are met.']));
  } else if (facts.reviewSkipped) {
    parts.push(block('Independent review', [facts.reviewSkipped]));
  }
  parts.push(block('Notes', notes));
  parts.push(block('Model usage (cost is estimated from list prices)', usageLines(budget)));
  parts.push(block('Next steps', next));
  return parts.filter(Boolean).join('\n\n');
}
