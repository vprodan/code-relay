// Deterministic plain-language checks based on the four ISO 24495-1:2023 principles.
// They measure wording only. Technical correctness is tracked separately.

const VAGUE = /\b(properly|appropriate(?:ly)?|as needed|as necessary|nice(?:ly)?|clean(?:ly)?|robust(?:ly)?|good|better|best practices?|user[- ]friendly|works? (?:well|fine|correctly)|high quality|etc)\b/i;
const CONCRETE = /`[^`]+`|"[^"]+"|\d|[\w-]+\.[a-z]{1,5}\b|\w+\(\)|[a-z][A-Z]|_|\b(returns?|pass(?:es)?|fails?|exists?|rejects?|accepts?|contains?|unchanged|equals?|throws?|logs?|prints?|exits?|matches|remains?|supports?|supported|includes?|uses?|calls?|zero|empty|default|only|every|never|no)\b/;
const DECORATIVE = /\b(seamless(?:ly)?|cutting[- ]edge|powerful|leverag(?:e|es|ing)|utili[sz](?:e|es|ing)|simply|very|really|world[- ]class|effortless(?:ly)?)\b/i;
const MAX_SENTENCE_WORDS = 35;

const words = (text) => text.split(/\s+/).filter(Boolean);

/** True when a reader could decide whether the criterion is met. */
export function isMeasurable(criterion) {
  return words(criterion).length >= 3 && (!VAGUE.test(criterion) || CONCRETE.test(criterion.replace(VAGUE, '')));
}

/** Returns wording problems in a natural-language field. Code is ignored. */
export function checkText(text) {
  const prose = String(text || '').replace(/```[\s\S]*?```/g, ' ').replace(/`[^`]*`/g, 'code');
  const issues = [];
  for (const sentence of prose.split(/(?<=[.!?])\s+|\n+/)) {
    const count = words(sentence).length;
    if (count > MAX_SENTENCE_WORDS) issues.push({ principle: 'understandable', issue: `A sentence has ${count} words. Use at most ${MAX_SENTENCE_WORDS}.` });
  }
  const decorative = prose.match(DECORATIVE);
  if (decorative) issues.push({ principle: 'understandable', issue: `"${decorative[0]}" adds no information.` });
  return issues;
}

/** Checks one agent result. `kind` selects the fields that its reader needs. */
export function checkCommunication(kind, value) {
  const issues = [];
  const add = (principle, issue) => issues.push({ principle, issue });
  const texts = [];
  if (kind === 'plan') {
    texts.push(value.strategy, ...value.tasks.map((t) => t.objective));
    for (const task of value.tasks) {
      if (task.acceptance_criteria.some((c) => !isMeasurable(c))) add('usable', `${task.id} has an acceptance criterion that cannot be measured.`);
    }
  } else if (kind === 'finding') {
    texts.push(value.answer, ...value.findings.map((f) => f.summary));
    if (value.status !== 'not_found' && value.findings.length === 0) add('findable', 'The answer has no source reference.');
    if (value.status === 'not_found' && value.missing_information.length === 0) add('relevant', 'The answer does not say what is missing.');
  } else if (kind === 'result') {
    texts.push(value.summary);
    if (value.status !== 'success' && value.unresolved_issues.length + value.context_requests.length === 0) {
      add('usable', 'The result is not complete and does not say what stopped it.');
    }
  } else if (kind === 'review') {
    texts.push(...value.findings.flatMap((f) => [f.problem, f.required_correction]));
    if (value.verdict === 'FAIL' && value.findings.length === 0) add('usable', 'The verdict is FAIL without a finding to correct.');
  }
  return [...issues, ...texts.flatMap(checkText)];
}
