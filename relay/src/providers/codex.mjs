// Codex CLI writes the final answer to a file and usage events to stdout.
// Diagnostics may contain account details. Only return messages we write ourselves.

import { spawnSync } from 'node:child_process';

const INSTALL = 'Install Codex CLI on PATH and check "codex --version" in the shell that starts Claude Code.';
const LOGIN = 'Codex is not signed in. Run "codex login", then "codex login status".';
const signedOut = (text) => /not logged in|not signed in|unauthorized|authentication required/i.test(text);

export function checkCodex(check, cwd, env) {
  const run = (args) => spawnSync('codex', args, { cwd, env, encoding: 'utf8', timeout: 15000 });
  const version = run(['--version']);
  const number = /\b\d+\.\d+\.\d+(?:-[\w.-]+)?/.exec(version.stdout)?.[0];
  if (version.status !== 0 || !number) {
    const reason = version.error?.code === 'ENOENT' ? 'Not found.' : 'Could not read the version.';
    check('Codex CLI', false, `${reason} ${INSTALL}`);
    return;
  }
  check('Codex CLI', true, number);
  const login = run(['login', 'status']);
  if (login.status === 0) check('Codex sign-in', true, 'Signed in. Model access is checked when the task runs.');
  else if (signedOut(login.stderr) || signedOut(login.stdout)) check('Codex sign-in', false, LOGIN);
  else check('Codex sign-in', false, 'Could not determine sign-in status. Check "codex login status" in your shell.');
}

function eventsFrom(stdout, model) {
  let usage = null;
  let failure = '';
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.type === 'turn.failed') failure = event.error?.message;
    if (event?.type === 'error') failure = event.message;
    if (event?.type !== 'turn.completed' || !event.usage) continue;
    const { input_tokens: input, cached_input_tokens: cached = 0, output_tokens: output } = event.usage;
    if (![input, cached, output].every(Number.isFinite)) continue;
    usage ??= { model: `codex:${model}`, input: 0, output: 0, cache_write: 0, cache_read: 0, tool_calls: null, cost_usd: null };
    usage.input += input - cached;
    usage.cache_read += cached;
    usage.output += output;
  }
  return { usage, failure };
}

export default {
  id: 'codex',
  roles: ['scout', 'specialist', 'reviewer'],
  acceptsModel: (model) => /^[\w][\w.-]*$/.test(model) || 'Use codex:<model> with a model ID available to your Codex account.',

  // Codex requires every property in --output-schema to be mandatory. Relay's prompt
  // carries the schema with its optional fields intact, and the host checks the answer.
  command: ({ model, effort, workspace, writes, outputFile }) => ({
    file: 'codex',
    guidance: [
      'In Codex, the task begins under "# Task". Use local read-only commands for Read, Grep and Glob.',
      'Stay in the assigned files. Do not access credentials, the web or other agents. Leave tests to Relay.',
      'Replace StructuredOutput with the final JSON message. Omit observed. Relay checks the result and changes after you finish.',
    ].join(' '),
    args: [
      'exec', '--model', model, '--effort', effort, '--cd', workspace,
      '--sandbox', writes ? 'workspace-write' : 'read-only',
      '--no-subagents', '--disable', 'multi_agent_v2', '--no-read-memories', '--web-search', 'disabled',
      '--ephemeral', '--json', '--output-last-message', outputFile, '-',
    ],
  }),

  parse: ({ model, stdout, stderr, exitCode, output }) => {
    const { usage, failure } = eventsFrom(stdout, model);
    const fail = (message) => { throw Object.assign(new Error(message), { usage }); };
    if (exitCode !== 0) {
      const detail = `${failure} ${stderr}`;
      if (signedOut(detail)) fail(LOGIN);
      if (/model.*(not supported|not found|does not exist|unavailable)|unknown model|model_not_found/i.test(detail)) {
        fail(`Codex cannot use "${model}". Choose a model available to your account in /config.`);
      }
      fail('Check /relay:doctor and "codex exec --help" in your shell.');
    }
    if (!output.trim()) fail('Codex wrote no final message. Check /relay:doctor and retry the task.');
    const json = output.trim().replace(/^```(?:json)?\r?\n([\s\S]*)\r?\n```$/, '$1');
    try {
      return { result: JSON.parse(json), usage };
    } catch {
      fail('The final Codex message was not valid JSON. Retry the task or change the model in /config.');
    }
  },
};
