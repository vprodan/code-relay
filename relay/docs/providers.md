# Other agents

Version 0.1 ships with one provider: Claude. The orchestrator does not depend on it. You can add an agent of another vendor, such as Codex, as one JavaScript file.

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

Claude agents run inside Claude Code. An external agent is a separate program, so Relay starts it through a Runner with one fixed command. Planning, scheduling, limits, verification, review and reports stay the same.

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
  parse: ({ stdout, stderr, exitCode, output }) => ({ result: {}, usage: null }),
};
```

| Part | Contract |
| --- | --- |
| `command` | Returns a program and its arguments. Relay starts it without a shell, in the workspace, and writes the task to its standard input. |
| `writes` | `true` only for a specialist that may edit. Pass it to the program's own sandbox. |
| `schemaFile` | A JSON Schema of the result. The task text contains it too. |
| `outputFile` | A path that the program may use for its result. `parse` gets the content as `output`. |
| `parse` | Returns the result object, and `usage` with `model`, `input`, `output`, `cache_write`, `cache_read`, `tool_calls` and `cost_usd`. Use `null` for values that you do not know. Throw an error when there is no result. |

## Install a provider

1. Run `/relay:doctor` and read the path of the data folder.
2. Copy the file to `providers/` in that folder.
3. In `/config`, set the model of a Relay tier to `<id>:<model>`, for example `codex:<model>`.
4. Run `/relay:doctor` again. It lists the provider, or says why the file did not load.
5. Try it with `/relay:look` in a copy of a project.

The Runner always needs a Claude model, because it uses Claude Code's Bash tool. Keep `economy` on Claude, or give `agents.runner.tier` a tier that uses Claude. The Boss can use another provider only if the file lists the role `boss`.

A repository cannot install or select a provider. A provider runs a program with your rights and sends code to another service, so only you can enable it.

## Example: Codex

[examples/codex.mjs](../examples/codex.mjs) is a starting point. **It is not a supported integration.** Its command options match `codex exec --help` of codex-cli 0.180.0, and a test checks the file against Relay's interface. Nobody has run it against the Codex service yet.

## Differences from Claude agents

| Topic | Claude agent | External agent |
| --- | --- | --- |
| Each tool call checked before it runs | Yes | No. Only the program's own sandbox applies. |
| Changes outside the task | Refused | Found afterwards, also after a crash. Relay stops the run, names the files and keeps them. |
| New commits | Not possible | Found afterwards. Relay stops the run. |
| Reading credential files | Refused | Depends on the program |
| Tool call and token limits | Enforced | Only the time limit |
| Cost | Estimated from list prices | Unknown, unless `parse` returns it. The cost limit then does not count it. |
| Git | Recommended | Required, because Relay compares the workspace through Git. It does not see changes to files that Git ignores. |

Claude Code limits a Bash command to ten minutes, so a longer external task fails as a timeout.
