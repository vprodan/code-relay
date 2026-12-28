# Security

Relay adds restrictions to Claude Code. Your permission rules, permission mode and sandbox settings apply to Claude agents, including the Runner that starts an external program. The tables and tool restrictions below describe Claude agents.

## Codex and other external agents

Only choose an external provider if you trust the project, the program and the service with your code. The task, file excerpts, diffs and verification results can go to the configured service. Only your own options can select an external provider. A repository cannot install one or move a role to an external tier.

Claude Code checks the Runner's launch command. Relay cannot check individual tools, reads, network access, credential paths or overwrites inside Codex. Codex loads its own configuration, rules and hooks. Review those settings, including any connected tools, before enabling it.

Relay requests Codex's `read-only` sandbox for Scouts, analysts and reviewers, and `workspace-write` only for editors. It disables subagents and built-in web search. The editor sandbox covers the workspace, which can include files outside the task.

Relay compares the Git-visible workspace and the latest commit after the program exits. It stops for an out-of-scope change, a new commit or a crash after edits. It keeps the changes for inspection. Relay checks credential paths by hash and excludes their contents from backups and diffs. The comparison cannot see ignored files, reads or changes outside the workspace. See [Providers](providers.md#limits) for time, token and cost limits.

## Who enforces what

| Behaviour | Enforced by Claude Code | Enforced by the plugin | Prompt only | Not possible |
| --- | :---: | :---: | :---: | :---: |
| New conversation for each agent and each retry | ✔ | | | |
| Agents have only the tools in their definition | ✔ | ✔ | | |
| Boss has no tools | ✔ | ✔ | | |
| No agent can start another agent | ✔ | ✔ | | |
| Results match a JSON Schema | ✔ | ✔ | | |
| Your permission rules and prompts | ✔ | | | |
| Editors change only the files of their task | | ✔ | | |
| Editors read only the files of their task | | ✔ | | |
| No access outside the workspace, also through links | | ✔ | | |
| No access to credential files | | ✔ | | |
| Runner runs only approved commands, exactly as written | | ✔ | | |
| Citations, changes and exit codes come from facts, not from the agent | | ✔ | | |
| Limits on agents, retries, tokens, cost and time | | ✔ | | |
| Web access only with your consent | | ✔ | | |
| Model for each role | ✔ | ✔ | | |
| Only one task in an agent's conversation | | ✔ | | |
| Plain language | | partly | ✔ | |
| Agents ignore instructions inside files | | effects are limited | ✔ | |
| Reviewer judges only from evidence | | partly | ✔ | |
| Stop a response in the middle | | | | ✔ |
| Delete Claude Code's own transcripts | | | | ✔ |
| Undo what a verification command did | | | | ✔ |
| Exact invoice amounts | | | | ✔ |

"Enforced by the plugin" means that a hook refuses the tool call, or that the orchestrator refuses the result. The hook fails closed: when it crashes, the tool call does not run.

## What each agent may do

| Agent | Tools | Further limits |
| --- | --- | --- |
| Boss | none | |
| Scout, Analyst, Reviewer | Read, Grep, Glob | Workspace only, no credential files, no `.git` |
| Scout with web access | the same, WebFetch, WebSearch | Only with `--external` or your option. `allowed_domains` limits fetches. |
| Editor | Read, Grep, Edit, Write | Only the files of its task. No shell, no deleting, no renaming. |
| Runner | Bash | Only the approved commands of the run |

An agent cannot widen these limits. The guard reads each contract from the task text that Claude Code recorded when it started the agent. The agent cannot edit that record.

## What Relay approves by itself

The guard only refuses. It never approves an edit or a command, so Claude Code still asks you, or applies your permission mode. Relay approves exactly two calls:

- **The start of its own workflow,** and only for a run that you prepared in the same session by typing a `/relay` command. A model cannot start Relay on its own, and Relay refuses the start when the call names another script.
- **The `StructuredOutput` call** with which a Relay agent returns its result. It has no effect outside the workflow.

Your deny rules win over both.

Verification commands are ordinary commands with your rights. Relay takes them from `--verify`, from `.claude/relay.json` or from the project's scripts. In a repository that you do not trust, read them first. The start message lists them, and in the default permission mode Claude Code asks before each one.

## Your work

- Relay never commits, pushes, resets, discards or deploys.
- An agent cannot replace a whole file that has uncommitted content from you. It must edit it in place. Relay checks this at each write, so it also covers changes that you make during a run.
- Only one run changes a project at a time.
- When an editor does not answer in time, Relay stops. It does not start a second editor that could collide with a late change.
- Relay always protects `.git`, `.claude`, `.mcp.json` and `.gitmodules` in every folder, and `.claude-plugin` in the main folder. Add more with `security.protected_paths`.
- Before the first change to a file, Relay saves the original in its data folder.
- If a run stops, the changes stay in your workspace and the report lists them.

## Credentials

- Agents cannot open files such as `.env`, private keys, `.npmrc` or anything in `.ssh` and `.aws`. Templates such as `.env.example` stay readable. Search results leave these files out.
- An agent cannot write `[redacted]` over the real value.
- Relay replaces known token formats with `[redacted]` in tool output, results, diffs and stored records. It recognises formats, not every possible secret.
- Relay stores no conversations, no private reasoning and no sign-in data.

## Effect on other sessions

While the plugin is enabled, Claude Code calls a small shell script around each tool call. For everything that does not mention Relay it ends at once and changes nothing. On an Apple silicon Mac it took a median of 4 ms per call, or 9 ms with a 200 KB payload. The plugin's descriptions add about 420 tokens to each session. Relay does not change your settings files.

## Report a problem

Relay is not a sandbox. It limits Relay's own agents. It does not protect you from a malicious verification command, dependency or provider file. For untrusted code, use Claude Code's sandbox or a container.
