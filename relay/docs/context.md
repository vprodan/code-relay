# Context and memory

An agent should know everything it needs for its task and nothing else. This page describes what each agent sees and what Relay keeps.

## What each agent sees

| Agent | Receives | Does not receive |
| --- | --- | --- |
| Scout | One question, the ranked file list | The plan, other answers |
| Boss | Objective, findings, relevant decisions, verification commands, limits | File access, conversations of other agents |
| Specialist | One task with its criteria and constraints, the evidence for its files, short results of the tasks it depends on | The plan, other tasks, unrelated findings, earlier attempts' conversations |
| Runner | Commands and, for an external agent, its task text | Other tasks |
| Reviewer | Objective, criteria, reasons for corrections, the real diff, command results | The implementer's summary. It sees the claimed changes, marked as unproven. |

The Boss, Claude specialists and the Claude reviewer also get your `CLAUDE.md` files from Claude Code. Claude Scouts and the Runner do not load them. Codex uses its own instructions and configuration. Relay requests an ephemeral Codex session without saved memories. For a fact that matters only to some objectives, use `knowledge` in `.claude/relay.json`. Relay then adds it only when it fits.

## How a package is built

1. Code ranks the files with a text search over names and content. This needs no model.
2. The Scout cites source lines. The host copies the exact text from the files and records a hash.
3. For each task, the orchestrator selects the findings that the plan names and those about the task's files. It drops duplicates.
4. If the evidence is too large, Relay leaves out whole findings and names them. It never shortens a constraint, a criterion or an error message. In the Boss's package, a long excerpt stops after 24 lines and says so.
5. A specialist that lacks something returns a question. Relay looks in the known findings first, then sends a Scout. A new specialist then gets the answer.

## Four kinds of memory

| Memory | Content | Lifetime |
| --- | --- | --- |
| Working memory | The conversation of one agent and the log of its tool calls | Relay deletes the log when the agent stops. No other agent sees the conversation. |
| Run memory | Specification, plan, results, measured facts, original files | The last 40 runs |
| Project memory | Decisions of completed runs that passed verification or review, with file hashes | At most 200 per project |
| Curated knowledge | The `knowledge` list in `.claude/relay.json` | You maintain it |

Before planning, Relay selects at most eight entries that share terms with the objective. It marks a decision as "files changed since" when its files are different now, and drops it when all of them are gone.

## Cache

Relay stores a Scout's answer only when the host confirmed every citation. It uses the answer again only when the question, the Scout's model, the settings and the list of files are the same, and every cited file has the same content. Verification results are never reused after a change.

Claude's own prompt cache works separately. Relay supports it by keeping each role's instructions identical, so different tasks of one role share the cached beginning.

## Where the data is

Everything is in the plugin's data folder, readable only by your user. `/relay:doctor` shows the path. To delete it, remove that folder. When you uninstall the plugin, Claude Code deletes the folder unless you ask it to keep the data.

Claude Code also stores a transcript of every agent, as it does for all sessions. Relay cannot delete those. Your `cleanupPeriodDays` setting controls them.
