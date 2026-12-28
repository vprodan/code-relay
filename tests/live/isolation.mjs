// Checks real transcripts of a Relay run: does each agent start fresh, and does anything private leak?
// Usage: node tests/live/isolation.mjs [--marker <text>]... <output.jsonl from run.sh>...
//
// --marker lists the agents whose whole conversation contains the text. Put a unique text into a file
// that only one task needs, and check that no independent task received it.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';

const lines = (path) => readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const projects = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
let failed = false;

const { values: { marker: markers = [] }, positionals: logs } = parseArgs({ allowPositionals: true, options: { marker: { type: 'string', multiple: true } } });

for (const log of logs) {
  const session = lines(log).find((e) => e.session_id)?.session_id;
  const folder = readdirSync(projects).map((name) => join(projects, name, session, 'subagents')).find(existsSync);
  const agents = readdirSync(folder, { recursive: true }).filter((n) => /agent-[^/]+\.jsonl$/.test(n)).map((name) => {
    const entries = lines(join(folder, name));
    const text = JSON.stringify(entries);
    const header = JSON.parse(/\[relay\] (\{.*\})/.exec(entries.filter((e) => e.type === 'user').map((e) => (typeof e.message.content === 'string' ? e.message.content : e.message.content.map((c) => c.text || '').join('\n'))).join('\n'))[1]);
    const blocks = entries.filter((e) => e.type === 'assistant').flatMap((e) => e.message.content);
    return {
      name: basename(name), header, text,
      fresh: entries.find((e) => e.type === 'user').parentUuid === null,
      tasks: new Set([...text.matchAll(/\[relay\] \{\\*"run/g)].map((m) => m[0])).size,
      model: entries.find((e) => e.type === 'assistant')?.message.model,
      tools: [...new Set(blocks.filter((b) => b.type === 'tool_use').map((b) => b.name))],
      // Private: what the agent wrote or thought outside its structured result.
      private: blocks.flatMap((b) => [b.text, b.thinking]).filter((t) => t && t.length >= 40).map((t) => JSON.stringify(t).slice(1, -1)),
      callIds: blocks.filter((b) => b.type === 'tool_use').map((b) => b.id),
    };
  });
  console.log(`\n${basename(log)}: ${agents.length} agents`);
  for (const agent of agents) {
    const leaks = agents.filter((other) => other !== agent && [...other.private, ...other.callIds].some((item) => agent.text.includes(item)));
    const ok = agent.fresh && !leaks.length;
    failed ||= !ok;
    console.log(`${ok ? 'OK  ' : 'FAIL'} ${agent.header.attempt.padEnd(9)} ${agent.header.agent.padEnd(9)} ${String(agent.model).padEnd(18)} new conversation: ${agent.fresh}, leaks from: ${leaks.map((l) => l.header.attempt).join(', ') || 'none'}, items compared: ${agent.private.length + agent.callIds.length}, tools: ${agent.tools.join(' ') || 'none'}`);
  }
  for (const marker of markers) console.log(`Marker "${marker}" is in the conversation of: ${agents.filter((a) => a.text.includes(marker)).map((a) => a.header.attempt).sort().join(', ') || 'no agent'}`);
}
process.exitCode = failed ? 1 : 0;
