# Providers

Relay includes Claude and Codex. Every tier defaults to Claude. You need Codex CLI only if you choose it in your own options.

## Use Codex

1. In the shell where you start Claude Code, check `codex --version` and `codex login status`. If needed, install Codex CLI on `PATH` and run `codex login`.
2. In Claude Code, open `/config` and set Relay's `standard_model` to `codex:<model>`. Replace `<model>` with a model ID your Codex account offers. Leave the other tiers on Claude.
3. Run `/relay:doctor` in a Git repository. It checks the CLI version and sign-in without a model call. The first task checks access to the model.
4. Try `/relay:review` on an existing diff, or `/relay:run --verify "npm test" …` in a disposable project. Clear the option to restore Sonnet.

The standard tier covers editing, read-only analysis and review. The Boss can choose the economy tier for a simple edit. The Boss and Runner stay on Claude when using the built-in providers.

For a **Codex Scout**, keep `standard_model` on Claude, set `agents.runner.tier` to `"standard"` in `.claude/relay.json`, then choose `codex:<model>` as your personal `economy_model`. Try `/relay:look`. This also routes economy-tier edits to Codex. Codex searches local files only. Use a Claude Scout for web search.

Only your personal options can select Codex. A project cannot set an external model, even as a fallback, or move a role to an external tier. No provider file is needed. If you installed the old example, remove the duplicate from your plugin data folder.

### Limits

Each Codex task reserves **two agent invocations**, one for the Claude Runner and one for Codex. Relay counts both agents' reported new tokens against the run limit. It subtracts cached input from Codex's input total and shows cache reads separately. It checks the budget before the next dispatch. It cannot interrupt Codex for token or tool use mid-task. The process has the role's time limit and the Runner's Bash command has a ten-minute limit.

**The cost limit does not count Codex work.** Relay has no Codex prices. It records `cost_usd: null` for Codex and still estimates the Claude Runner's cost.

## How it works

```mermaid
sequenceDiagram
  participant O as Orchestrator
  participant R as Runner (Claude)
  participant H as Relay host
  participant X as External agent
  O->>R: Run this one command
  R->>H: node relay.mjs exec … (Claude Code asks for permission)
  H->>H: Note the state of the workspace
  H->>X: Role instructions, task and result schema
  X->>H: JSON result
  H->>H: Validate the result and compare the workspace
  H->>O: Result and measured changes
```

Claude agents run inside Claude Code. An external agent is a separate program. Relay starts it through a Runner with one fixed command.

The [Codex provider](../src/providers/codex.mjs) runs `codex exec` in the workspace with the task and schema on standard input. It uses `workspace-write` for editors and `read-only` for analysts, reviewers and Scouts. It requests an ephemeral session, disables subagents and web search, and skips saved memories. Codex still loads its own configuration. Read the [security limits](security.md#codex-and-other-external-agents) before sharing code.

Relay reads the final JSON from `--output-last-message` and counts `turn.completed` usage from the `--json` stream. Codex rejected Relay's optional fields with `--output-schema`, so Relay sends the schema in the prompt and validates the answer itself. See the [live checks](testing.md#codex-in-version-020).

## Interface

A provider is a file with a default export:

```js
export default {
  id: 'my-agent',                                  // used in model names: my-agent:<model>
  roles: ['scout', 'specialist', 'reviewer'],      // also possible: 'boss'
  acceptsModel: (model) => true,                   // or a text that says what is wrong
  command: ({ role, model, effort, workspace, writes, schemaFile, outputFile }) => ({
    file: 'my-agent-cli', args: ['--model', model], env: {},
  }),
  parse: ({ model, stdout, stderr, exitCode, output }) => ({ result: {}, usage: null }),
};
```

| Part | Contract |
| --- | --- |
| `command` | Returns a program and its arguments. Relay starts it without a shell, in the workspace, and writes the task to its standard input. |
| `guidance` | Optional text returned by `command` to explain how the program should use its tools and return its answer. |
| `writes` | `true` only for a specialist that may edit. Pass it to the program's own sandbox. |
| `schemaFile` | A JSON Schema of the result. The task text contains it too. |
| `outputFile` | A path that the program may use for its result. `parse` gets the content as `output`. |
| `parse` | Returns the result object, and `usage` with `model`, `input`, `output`, `cache_write`, `cache_read`, `tool_calls` and `cost_usd`. Use `null` for values that you do not know. Throw an error when there is no result. |

## Install a custom provider

1. Run `/relay:doctor` and read the path of the data folder.
2. Copy the file to `providers/` in that folder.
3. In `/config`, set the model of a Relay tier to `<id>:<model>`. The IDs `claude` and `codex` are reserved.
4. Run `/relay:doctor` again. It lists the provider, or says why the file did not load.
5. Try it with `/relay:look` in a copy of a project.

The Runner always needs a Claude model, because it uses Claude Code's Bash tool. Keep `economy` on Claude, or give `agents.runner.tier` a tier that uses Claude. The Boss can use another provider only if the file lists the role `boss`.

A repository cannot install or select a provider. A provider runs a program with your rights and sends code to another service, so only you can enable it.

## Differences from Claude agents

| Topic | Claude agent | External agent |
| --- | --- | --- |
| Each tool call checked before it runs | Yes | No. Only the program's own sandbox applies. |
| Changes outside the task | Refused | Found afterwards, also after a crash. Relay stops the run, names the files and keeps them. |
| New commits | Not possible | Found afterwards. Relay stops the run. |
| Reading credential files | Refused | Depends on the program |
| Tool call and token limits | Checked before tool calls | Only the time limit during execution. Reported tokens count towards the run limit afterwards. |
| Cost | Estimated from list prices | Only known prices count towards the limit. Codex cost is unknown. |
| Git | Recommended | Required, because Relay compares the workspace through Git. It does not see changes to files that Git ignores. |
