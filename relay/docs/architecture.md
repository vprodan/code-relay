# Architecture

Relay has three parts:

- **The workflow script** (`workflows/orchestrate.js`) is the orchestrator. It runs in Claude Code's native dynamic workflow runtime and is ordinary JavaScript. It schedules agents, validates their results, counts resources and decides on retries.
- **The host** (`src/host/`) is a Node.js program that Claude Code starts through hooks. A workflow script cannot read files or run commands, so the host does that. It prepares each run, checks every tool call of Relay's agents and measures what they really did.
- **The agents** (`agents/`) are seven small definitions. Each one lists its tools and its instructions.

```mermaid
flowchart TB
  user([User]) -->|"/relay:run"| prepare
  subgraph host["Host: Node.js hooks, no model"]
    prepare["Prepare<br/>configuration, file index,<br/>cache, checkpoint"]
    guard["Guard<br/>tools, paths, commands, limits"]
    observe["Observe<br/>changes, exit codes, citations, tokens"]
    store[("Data folder<br/>runs, cache, memory")]
    prepare --> store
    observe --> store
  end
  subgraph script["Orchestrator: workflow script, no model"]
    schedule["Schedule, validate, route,<br/>budget, retry, report"]
  end
  subgraph agents["Agents: one new conversation each"]
    boss["Boss<br/>Opus, no tools"]
    scout["Scout<br/>Haiku, read-only"]
    specialist["Specialist<br/>Sonnet, one task"]
    runner["Runner<br/>Haiku, approved commands"]
    reviewer["Reviewer<br/>Sonnet, read-only"]
  end
  prepare -->|"run specification"| schedule
  schedule -->|"one task each"| agents
  agents -->|"tool call"| guard
  agents -->|"result"| observe
  observe -->|"result + measured facts"| schedule
  schedule -->|"report"| user
```

## Lifecycle of a run

```mermaid
sequenceDiagram
  actor U as User
  participant H as Host (hooks)
  participant O as Orchestrator (script)
  participant S as Scout (Haiku)
  participant B as Boss (Opus)
  participant T as Specialist (Sonnet)
  participant R as Runner (Haiku)
  participant V as Reviewer (Sonnet)
  U->>H: /relay:run objective
  H->>H: Load configuration, rank files, look in the cache
  H->>O: Run specification
  O->>S: Find the code, its callers, configuration and tests
  S->>H: Findings with file and lines
  H->>O: Checked findings with the exact source text
  O->>B: Objective and findings
  B->>O: Plan with tasks, files, criteria and dependencies
  O->>O: Validate the plan, refuse cycles and unsafe paths
  loop Each task, when its dependencies are done
    O->>T: One task and only the evidence it needs
    T->>H: Edits, checked one by one
    H->>O: Result and the real diff
  end
  O->>R: Run the approved commands
  R->>H: Command output
  H->>O: Exit codes
  opt Risky or insufficiently tested
    O->>V: Criteria, diff and command results
    V->>O: PASS, FAIL or NEEDS_INFORMATION
  end
  opt A command or the review failed
    O->>T: One correction task in a new conversation
    O->>R: Run the commands again
  end
  O->>U: Report with evidence and cost
```

The run states are CREATED, DISCOVERING, PLANNING, READY, RUNNING, WAITING_FOR_CONTEXT, RETRYING, VERIFYING, REVIEWING, REPLANNING, BLOCKED, COMPLETED, FAILED and CANCELLED. `src/core/machine.mjs` lists the allowed changes between them.

## Roles

**Boss.** Receives the objective and the Scout's findings. Returns a plan, asks for more information, or says that nothing is left to do. It has no tools, so it cannot read files or change anything.

**Scout.** Answers one question with source references. The host opens every cited file, checks the lines and copies the text. A citation that does not match is dropped or corrected, so later agents never work from an invented excerpt.

**Specialist.** Does one task. The `editor` profile may change the files that the plan names. The `analyst` profile only reads. The plan also names an expertise, such as test engineer. Relay uses it in the instructions, not for permissions.

**Runner.** Copies approved commands into the Bash tool. The orchestrator reads the exit codes from the host, not from the Runner's text.

**Reviewer.** Gets the acceptance criteria, the real diff and the command results. It does not get the implementer's explanation as evidence. The orchestrator counts a PASS as FAIL when the reviewer's own list has an unmet criterion or a serious finding.

**Orchestrator.** Plain code. It never asks a model for a decision that a rule can make.

## Scheduling

- Tasks form a graph. Relay refuses cycles, unknown dependencies and duplicate names before anything starts.
- Up to three agents work at the same time. You can change this number.
- Editors run one at a time. Readers wait while an editor changes the files they read.
- A task starts only after its dependencies succeed. If one fails, only the tasks that depend on it stop.

Relay does not use Git worktrees. Claude Code creates them from the default branch, so they would miss your uncommitted work.

## Model routing

| Operation | Role | Tier | Default model |
| --- | --- | --- | --- |
| Search | Scout | economy | Haiku |
| Plan, new plan | Boss | premium | Opus |
| Implement, analyse, correct | Specialist | standard | Sonnet |
| Run commands | Runner | economy | Haiku |
| Review | Reviewer | standard | Sonnet |
| Schedule, validate, hash, count, diff | Host and orchestrator | none | No model |

- The Boss may give a simple task the economy tier. It cannot give a task the premium tier unless you allow that.
- After a failed implementation, the next attempt moves up one tier when the configuration allows it. The report says so.
- `/relay:look` and `/relay:review` never start the Boss.
- When a model is not available, Relay uses the fallback that you configured. Without one, it tries the same model once more and then reports the problem. It never picks another model silently.

## Verification and review

Relay runs the verification commands once after the last change, and again only after a new change. It then decides about the review:

| Policy | The reviewer runs |
| --- | --- |
| `auto` | When a task has medium or high risk, when no passing command covers a task, or when a specialist's claims do not match the observed changes |
| `always` | After every change |
| `never` | Never |

## Recovery

The orchestrator names each failure from facts and picks a bounded step:

| Failure | Next step |
| --- | --- |
| MISSING_CONTEXT, INVALID_CONTEXT | Search again, then start a new specialist. At most 2 rounds. |
| IMPLEMENTATION_FAILURE | New specialist, one tier higher if allowed. At most 1 retry. |
| An editor that does not answer in time | Stop. The editor could still change files later. |
| Other TIMEOUT, RESOURCE_LIMIT of one attempt, CONFLICT, UNKNOWN_FAILURE | New attempt on the same tier. At most 1 retry. |
| VERIFICATION_FAILURE | One correction task with the failing output, then verify again. At most 2 corrections. |
| INVALID_PLAN | Return the errors to the Boss once |
| MODEL_UNAVAILABLE | Configured fallback, or one more attempt |
| A task that failed for good | One new plan for the remaining work. If the Boss sees nothing left to do, the commands and the review still decide. |
| PERMISSION_DENIED, USER_DECISION_REQUIRED, DEPENDENCY_FAILURE, PLATFORM_LIMITATION, CANCELLED, limits of the whole run | Stop, keep the finished work and report |

The numbers are defaults. Every retry is a new agent. It receives a short description of the failure and the names of changed files, never the earlier conversation.

**Resume.** Each attempt is saved when it ends. `/relay:resume` rebuilds the state from those records and the files on disk. It keeps finished tasks, passes on partial changes, and tells you about files that changed after the stop. It repeats a finished task only when its changes are gone from the project. It does not reuse old verification results.

## Source layout

| Path | Content |
| --- | --- |
| `src/core/` | Orchestrator logic without file access. The build bundles it into `workflows/orchestrate.js`. |
| `src/host/` | Hooks, guard, observation, storage, configuration and views |
| `src/providers/` | The provider interface, native Claude routing and the Codex CLI adapter |
| `schemas/` | JSON Schemas for plans, findings, results, reviews, tasks and configuration |
| `prompts/` | Role instructions and shared rules. The build writes `agents/` from them. |
| `skills/` | The eight commands |
| `hooks/` | Hook registration and the shell filter |
| `config/` | Default settings and list prices |
