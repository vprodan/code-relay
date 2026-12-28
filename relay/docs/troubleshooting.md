# Troubleshooting and known limits

Start with `/relay:doctor`. It starts no agent and names most problems.

## Problems

| What you see | Cause and solution |
| --- | --- |
| `/relay:…` commands are missing | The plugin is not loaded. Check `claude plugin list`, then restart Claude Code. |
| "The Relay hooks did not run" | Hooks are off. Look for `disableAllHooks` or `allowManagedHooksOnly` in your settings. |
| "Relay needs Node.js" | Install Node.js 20.10 or later, and start Claude Code from a shell where `node` works. |
| Claude Code does not know the workflow | Dynamic workflows are off. Turn them on in `/config`, and check `disableWorkflows`. |
| PERMISSION_DENIED | Claude Code refused an edit or a command. Allow it in `/permissions` or choose another permission mode, then run `/relay:resume`. With `claude -p`, nobody can answer a question, so give the permission before you start. |
| MODEL_UNAVAILABLE | Your account does not offer the model, or someone skipped the agent in `/workflows`. Set another model in `/config`, or add `models.fallbacks`. |
| RESOURCE_LIMIT | The run reached a limit. `/relay:resume --max-agents 40` continues it. Your own limits in `/config` stay in force for project files, but a command option can raise them. |
| USER_DECISION_REQUIRED | The plan needs an answer. Give it after the command: `/relay:resume <run> <answer>`. |
| "This command is not in the approved list" | The Runner changed the command. Relay counts it as not run. Use a shorter command, for example a script. |
| "The run … is still working in this project" | Two runs could overwrite each other's changes. Wait, stop the other run in `/workflows`, or add `--force` when its session has ended. |
| "Use Edit, so that content stays" in the transcript | Normal. The guard stopped an agent from replacing your uncommitted work, and the agent edits the file instead. |
| The verification fails before any change | The project's checks already failed. Correct them first, or name another command with `--verify`. |
| The run is still working, but nothing moves | Look in `/workflows` for an agent that waits for your permission. This time counts toward the limit of the agent. |
| `.claude/relay.json has … problem(s)` | The message names each setting. `/relay:config` shows the valid result. |
| Codex CLI missing or an unknown option | Install or update Codex CLI on the `PATH` used by Claude Code. Check `codex --version` and `codex exec --help`. Relay was tested with 0.180.0. |
| Codex sign-in failed | Run `codex login`, then `codex login status` in the same shell. Restart Claude Code and check `/relay:doctor`. |
| Codex cannot use the model | Choose an ID available to your account in `/config`. Sign-in alone cannot confirm model access. |
| Codex cannot act as the Runner or Boss | Keep both roles on Claude. For a Codex Scout, follow [the economy tier setup](providers.md#use-codex). |
| The ID `codex` is taken | Remove the old example from `providers/` in the data folder shown by `/relay:doctor`. |
| Invalid or missing Codex result | Inspect any changes. Retry with a smaller task or choose a different model. Relay requires a single JSON answer matching the role's schema. |
| Codex timed out or changed files outside its task | Inspect the workspace and Git history before resuming. Keep or undo the changes yourself. Split long tasks to fit the Runner's ten-minute timeout. |

To stop a run, open `/workflows` and stop it there. Changes stay in the workspace, and `/relay:resume` continues the run.

If the session ended in the middle of a run, Relay cannot see that at once. It treats the run as working until five minutes pass without activity, and until the time limit of an agent that was still working has passed. That can take 16 minutes. If you know that the session has ended, use `/relay:resume --force`.

## Known limits

**Work**

- Claude editors cannot run commands, delete or rename files. For Codex, see [external agent limits](security.md#codex-and-other-external-agents).
- Editors run one at a time. Only reading and analysis run in parallel.
- Relay has no Git worktrees, because they would miss uncommitted work.
- The Scout searches text, with patterns for symbols. It has no language server or syntax tree.
- A project in a subfolder of a repository is limited to that subfolder.

**Limits and cost**

- Relay checks limits before an agent starts and before each tool call. The last response can go over a limit.
- Cost is an estimate from list prices in `config/pricing.json`. It does not include the session that starts Relay. In our live runs that was about $0.004 with a new Haiku session. It is more with a larger model or a long conversation.
- Codex cost is unknown and excluded from the cost limit. The Claude Runner still counts. Relay reserves two agent slots per Codex task, enforces the time limit and counts reported new tokens after the task. It cannot stop individual Codex tool calls.

**Platform**

- When someone skips an agent in `/workflows`, Relay cannot tell this from an unavailable model.
- `/relay:status`, `/relay:resume` and project memory read the record that Claude Code keeps for a finished workflow. Its format is not documented and may change. Without it, a run looks unfinished, and nothing else breaks.
- Relay depends on hooks being able to replace a structured result. This works in 2.1.358. If it stops working, Relay ends each run with a clear error, because it does not accept unchecked results.
- Claude Code keeps its own transcripts.

**Not tested live**

- Models through Amazon Bedrock, Google Cloud or another gateway
- Windows. The hook filter needs a POSIX shell.
- Codex Scouts and analysts, and third-party provider files. See [Codex checks](testing.md#codex-in-version-020) for the roles tested live.
- Web access of Scouts
- Runs with more than three tasks, or in repositories with thousands of files
