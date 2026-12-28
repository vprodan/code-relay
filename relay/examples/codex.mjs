// EXAMPLE, not part of Relay's supported features. A provider that runs OpenAI's Codex CLI.
//
// Its options were checked against `codex exec --help` of codex-cli 0.180.0. It was never run
// against the Codex service, so test it in a copy of a project first.
// To install it, copy this file to <plugin data>/providers/codex.mjs. See docs/providers.md.
//
// Codex sends the task, with excerpts of your code, to OpenAI and uses your Codex account.

export default {
  id: 'codex',
  roles: ['scout', 'specialist', 'reviewer'],

  acceptsModel: (model) => /^[\w.-]+$/.test(model) || 'Use a model name that your Codex account offers.',

  /** The command that performs one task. Relay writes the task to its standard input. */
  command: ({ model, effort, workspace, writes, outputFile }) => ({
    file: 'codex',
    args: [
      'exec', '--model', model, '--effort', effort,
      '--sandbox', writes ? 'workspace-write' : 'read-only', // Codex enforces this itself.
      '--cd', workspace, '--no-subagents', '--ephemeral', '--json', '--output-last-message', outputFile, '-',
    ],
  }),

  /** Turns the finished process into { result, usage }. Relay validates the result. */
  parse: ({ stdout, stderr, exitCode, output }) => {
    if (exitCode !== 0 || !output.trim()) throw new Error(stderr.trim().split('\n').slice(-3).join(' ') || 'Codex wrote no final message.');
    const json = output.trim().replace(/^```(?:json)?\n([\s\S]*)\n```$/, '$1');
    return { result: JSON.parse(json), usage: usageFrom(stdout) };
  },
};

/** Adds up token use from the event stream. Returns null when the events have another format. */
function usageFrom(stdout) {
  const turns = stdout.split('\n').flatMap((line) => {
    try {
      const event = JSON.parse(line);
      return event.type === 'turn.completed' && event.usage ? [event.usage] : [];
    } catch {
      return [];
    }
  });
  if (!turns.length) return null;
  const sum = (name) => turns.reduce((total, usage) => total + (usage[name] || 0), 0);
  const cached = sum('cached_input_tokens');
  // Relay has no prices for other vendors, so the cost stays unknown.
  return { model: 'codex', input: sum('input_tokens') - cached, output: sum('output_tokens'), cache_write: 0, cache_read: cached, tool_calls: 0, cost_usd: null };
}
