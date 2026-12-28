// A second provider for tests. It runs a small script instead of a real agent.
import { fileURLToPath } from 'node:url';

export default {
  id: 'fake',
  roles: ['scout', 'specialist', 'reviewer', 'boss'],
  acceptsModel: (model) => /^[a-z]+-1$/.test(model) || 'Use a model such as "good-1".',
  command: ({ role, model, effort, workspace, writes, schemaFile, outputFile }) => ({
    file: process.execPath,
    args: [process.env.RELAY_FAKE_AGENT || fileURLToPath(new URL('./fake-agent.js', import.meta.url)), JSON.stringify({ role, model, effort, workspace, writes, schemaFile, outputFile })],
    env: { FAKE_PROVIDER: '1' },
  }),
  parse: ({ stdout, exitCode, output }) => {
    if (exitCode !== 0) throw new Error(stdout.trim());
    return { result: JSON.parse(output), usage: { model: 'good-1', input: 100, output: 20, cache_write: 0, cache_read: 0, tool_calls: 1, cost_usd: null } };
  },
};
