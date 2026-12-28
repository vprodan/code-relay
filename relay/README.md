# Relay

Relay is a Claude Code plugin that splits a development objective between models. A strong model plans, a cheap model searches, and a fresh specialist does each task. An independent reviewer checks the result. Ordinary code, not a model, controls the order, the limits and the retries.

| Role | Default model | What it may do |
| --- | --- | --- |
| Boss | Opus | Plans. It has no tools. |
| Scout | Haiku | Searches and cites source lines. Read-only. |
| Specialist | Sonnet | Does one task in a new conversation. It edits only the task's files, or analyses without writing. |
| Runner | Haiku | Runs approved verification commands and launches external agents. |
| Reviewer | Sonnet | Checks the change independently. Read-only. |
| Orchestrator | None | Schedules, validates, counts, retries and reports. |

**Use it** for objectives with several parts, risky changes that need an independent check, or long work that you may want to resume.
**Do not use it** for small changes. In our [benchmark](docs/testing.md#benchmark), Relay cost about twice as much as one Sonnet agent and took four to five times as long. All approaches were equally correct. What you pay for is an independent review, enforced limits and a run that you can resume.

## Install

You need:

- Claude Code 2.1.323 or later, signed in. Relay uses your sign-in and has no keys of its own.
- Dynamic workflows. On the Pro plan, turn them on in `/config`.
- Node.js 20.10 or later on your `PATH`.
- Access to the Haiku, Sonnet and Opus models, or [other models that you choose](docs/configuration.md#models).
- Git, for `/relay:review` and for external agents. It is recommended for everything else.

**Install it from GitHub.** Run these commands in a terminal:

```bash
claude plugin marketplace add vprodan/code-relay
claude plugin install relay@code-relay
```

Then start a new Claude Code session and run `/relay:doctor`. It checks the versions, permissions, configuration and agents, and starts no agent.

| Task | Command |
| --- | --- |
| Update | `claude plugin marketplace update code-relay` and `claude plugin update relay@code-relay`, then restart Claude Code |
| Turn off | `claude plugin disable relay@code-relay` |
| Remove | `claude plugin uninstall relay@code-relay` and `claude plugin marketplace remove code-relay` |

**Try it in one session** without installing it:

```bash
git clone https://github.com/vprodan/code-relay.git
claude --plugin-dir ./code-relay/relay
```

Relay writes nothing to your repository except the changes that you ask for. Its own state is in the plugin's data folder. `/relay:doctor` shows the path.

## Optional Codex support

Claude is the default for every tier. To use Codex for standard-tier editing, analysis and review, install Codex CLI on `PATH`, run `codex login` and set Relay's `standard_model` in `/config` to `codex:<model>`. Choose a model your account offers. Run `/relay:doctor` to check the CLI and sign-in. No provider file is needed.

Codex uses its own sandbox and receives task content and code. Relay checks changes after it exits. **The cost limit excludes Codex.** Its Claude Runner still counts towards cost. Agent and time limits apply, and Relay counts reported new tokens before the next agent starts. See [Providers](docs/providers.md) for Scout setup, limits and live test results.

## Commands

| Command | What it does | Agents |
| --- | --- | --- |
| `/relay:run <objective>` | Searches, plans, implements, verifies and reviews | All roles, as needed |
| `/relay:plan <objective>` | Makes a plan and changes nothing | Scout, Boss |
| `/relay:look <question>` | Answers a question about the code, with sources | Scout |
| `/relay:review [range or paths] [focus]` | Reviews uncommitted changes, or a Git range | Reviewer |
| `/relay:resume [run] [answer]` | Runs a plan, or continues a stopped run | What is still needed |
| `/relay:status [run]` | Shows tasks, use and remaining limits | None |
| `/relay:config` | Shows every setting and its source | None |
| `/relay:doctor` | Checks the installation | None |

Options go before the text:

| Option | Meaning |
| --- | --- |
| `--verify "command"` | A command that proves the result. Repeat it for more commands. Without it, Relay looks for the project's own checks. |
| `--review auto\|always\|never` | When to use the independent reviewer |
| `--max-cost USD` | Start no new agent after this estimated cost. Excludes Codex work. |
| `--max-agents N` | Start at most N agents |
| `--external` | Let Claude Scouts use the web in this run |
| `--force` | Start although another run seems to work in this project. Use it only when that session has ended. |

## Examples

Answer a question for a fraction of a cent:

```
/relay:look Where is the authentication token validated?
```

Implement with proof:

```
/relay:run --verify "npm test" Make the retry limit configurable. Zero retries must still send the first request.
```

Check the plan before anything changes:

```
/relay:plan Split the billing module into invoices and payments
/relay:resume
```

Answer a question that stopped a run:

```
/relay:resume r-20261228-2da39e Use PostgreSQL
```

Review a branch before you merge it:

```
/relay:review main...HEAD Look for changes that break existing callers
```

The run works in the background, so you can keep using the session. `/workflows` shows live progress. Claude Code asks for permission as usual. Only one run can change a project at a time. Do not edit the files of a running task yourself.

## Documentation

- [Architecture](docs/architecture.md): components, diagrams, lifecycle, routing and recovery
- [Configuration](docs/configuration.md): models, limits, project file and precedence
- [Security](docs/security.md): capabilities table, permissions and boundaries
- [Context and memory](docs/context.md): what each agent sees, and what Relay keeps
- [Providers](docs/providers.md) covers Codex and custom providers
- [Communication policy](docs/communication.md): plain language and how to evaluate it
- [Testing and benchmark](docs/testing.md): offline tests, live checks and measured costs
- [Troubleshooting and known limits](docs/troubleshooting.md)

## License

[MIT](LICENSE)
