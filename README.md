# Code Relay

This repository holds [Relay](relay/README.md), a Claude Code plugin that gives planning, searching, implementation and review to separate agents with suitable models.

Install it from GitHub, then run `/relay:doctor` in a new Claude Code session:

```bash
claude plugin marketplace add vprodan/code-relay
claude plugin install relay@code-relay
```

- To use the plugin, read [relay/README.md](relay/README.md). It lists the requirements, commands and settings.
- To develop it, read [relay/docs/testing.md](relay/docs/testing.md).

| Path | Content |
| --- | --- |
| `relay/` | The plugin |
| `scripts/` | Builds the workflow script and the agent files, and packages the plugin |
| `tests/` | Offline tests with mock agents, and a script for live runs |
| `demo/retry-app/` | A small application for demonstrations |
| `benchmark/` | Compares Relay with a single agent |

```bash
npm test          # offline tests, no model calls
npm run build     # after a change in relay/src/core, relay/schemas or relay/prompts
npm run package   # writes dist/relay-<version>.zip
npm run validate  # validates the plugin with Claude Code
```
