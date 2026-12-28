# Configuration

Relay works without configuration. `/relay:config` shows every value and where it comes from.

## Precedence

Strongest first:

1. Limits of Claude Code and your permission rules. Relay cannot change them.
2. Command options, such as `--max-cost 2`
3. The project file `.claude/relay.json`
4. Your own options in `/config`
5. Defaults in `config/defaults.json`

A project file comes with a repository, and you may not have written it. For that reason it **cannot**:

- raise the cost limit or the agent limit, neither yours nor the default
- turn on web access
- select an external provider, or move a role to a tier that uses one
- remove a protected or secret path. Security lists only grow.

Relay shows a warning when a project file tries one of the first two. It refuses to start when the file selects an external provider or has an unknown setting.

## Your options

Set these in `/config`, or with `claude plugin configure relay@code-relay`.

| Option | Default | Meaning |
| --- | --- | --- |
| `economy_model` | `haiku` | Model for searches and commands |
| `standard_model` | `sonnet` | Model for specialists and the reviewer |
| `premium_model` | `opus` | Model for planning |
| `review_policy` | `auto` | `auto`, `always` or `never` |
| `max_estimated_cost_usd` | 10 | Cost limit per run, excluding Codex |
| `max_agent_invocations` | 24 | Agent limit per run |
| `allow_external_search` | off | Web access for Scouts in every run |

## Project file

Create `.claude/relay.json` with only the values that you want to change:

```json
{
  "verification": { "commands": ["npm run lint", "npm test"] },
  "optimization": { "review": "always" },
  "security": { "protected_paths": ["infra", "migrations"] },
  "knowledge": [
    { "text": "Amounts are integer cents.", "source": "docs/money.md" }
  ]
}
```

| Setting | Default | Meaning |
| --- | --- | --- |
| `models.economy`, `.standard`, `.premium` | `haiku`, `sonnet`, `opus` | Alias or full Claude model ID |
| `models.fallbacks.<tier>` | none | Model to use when the tier's model gives no result |
| `agents.<role>.tier` | see [routing](architecture.md#model-routing) | Tier of `boss`, `scout`, `specialist`, `reviewer` or `runner` |
| `agents.<role>.effort` | `medium`; Scout and Runner `low` | Reasoning effort |
| `agents.scout.allowed_domains` | `[]` (all) | Domains that a Scout may fetch when web access is on |
| `execution.max_parallel_agents` | 3 | Agents at the same time |
| `execution.max_tasks` | 12 | Tasks per run |
| `execution.max_agent_invocations` | 24 | Agents per run |
| `execution.max_retries` | 1 | Retries per task |
| `execution.max_corrections` | 2 | Correction tasks per run |
| `execution.max_replans` | 1 | New plans per run |
| `execution.max_context_rounds` | 2 | Extra searches per task or plan |
| `limits.<role>.max_tokens` | 40,000 to 120,000 | New tokens per attempt |
| `limits.<role>.max_tool_calls` | 5 to 40 | Tool calls per attempt |
| `limits.<role>.timeout_seconds` | 300 to 900 | Time per attempt |
| `budgets.max_total_tokens` | 600,000 | New tokens per run |
| `budgets.max_estimated_cost_usd` | 10 | Estimated cost per run |
| `context.max_tokens.<role>` | 12,000 to 24,000 | Size of the task package for `boss`, `specialist` or `reviewer` |
| `context.strict_read_scope` | `true` | Editors read only the files of their task |
| `verification.commands` | `[]` | Commands that prove the result |
| `verification.auto_detect` | `true` | Look for the project's checks when `commands` is empty |
| `optimization.review` | `auto` | See [verification and review](architecture.md#verification-and-review) |
| `optimization.result_caching` | `true` | Reuse checked findings |
| `optimization.automatic_model_escalation` | `true` | Retry a failed task one tier higher |
| `optimization.allow_premium_specialists` | `false` | Let specialists use the premium tier |
| `memory.project_memory` | `true` | Use decisions of earlier runs |
| `memory.max_entries_per_run` | 8 | Decisions and facts per plan |
| `communication.checks` | `true` | Count wording problems |
| `security.secret_paths` | `[]` | More files or folders that agents must not read. No wildcards. |
| `security.protected_paths` | `[]` | More files or folders that agents must not change. No wildcards. |
| `knowledge` | `[]` | Facts about the project that planning should know |

"New tokens" are uncached input, cache writes and output. Relay lists cache reads separately.

`execution.max_parallel_writers` exists and accepts only `1`. See [scheduling](architecture.md#scheduling).

Relay detects these checks: the npm, pnpm, yarn or bun scripts `typecheck`, `type-check`, `lint` and `test`; `cargo test`; `go test ./...`; pytest; and `make test`.

## Models

Every tier accepts an alias (`haiku`, `sonnet`, `opus`, `fable`) or a full Claude model ID. An ID starts with `claude-`, `anthropic.` or a region such as `us.anthropic.`, so the names of Amazon Bedrock and Google Cloud also work. Your account decides which models work. `/relay:doctor` warns when your `availableModels` setting leaves one out.

If `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` is set, Claude Code ignores Relay's routing. Relay shows a warning.

### Codex

Set `standard_model` in your own `/config` to `codex:<model>` to use Codex for standard-tier tasks and review. Use a model ID available to your Codex account. Leave `premium_model` and the Runner on Claude. See [Providers](providers.md#use-codex) for Scout routing and setup.

Only the user's options may select Codex. Keep external models out of `.claude/relay.json`, including `models.fallbacks`. A project can move the Runner to another Claude tier.

**The cost limit and `--max-cost` exclude Codex work.** Each Codex task uses two agent slots, including the Claude Runner. The time limit applies. Reported Codex tokens count towards `budgets.max_total_tokens` before the next dispatch. Relay cannot enforce `max_tokens` or `max_tool_calls` inside the CLI.

## Spend less

- Start the session with a small model. The session that starts Relay only launches the workflow and prints the report, but your current conversation is part of each of its requests.
- Use `/relay:look` for questions. It costs well under one cent on a small project.
- Give `--verify`. A passing command that covers a low-risk task makes the review unnecessary.
- For small changes, do not use Relay. See the [benchmark](testing.md#benchmark).
