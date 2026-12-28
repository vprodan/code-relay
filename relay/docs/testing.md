# Testing and benchmark

These commands run in the repository root, the folder that contains `relay/`.

## Develop locally

```bash
npm run build                                  # after a change in src/core, schemas or prompts
npm test                                       # offline tests
npm run validate                               # Claude Code's own plugin validation
claude --plugin-dir ./relay                    # try the plugin in a new session
npm run package                                # writes dist/relay-<version>.zip
```

`workflows/orchestrate.js` and `agents/*.md` are generated. Do not edit them. `/reload-plugins` loads changed skills, agents and hooks into a running session.

## Offline tests

The tests cost nothing. They run the **built** workflow script, the real hooks and the real file system. Only the model is replaced: each mock agent is a function that calls tools, and each call goes through the real guard. `Date.now` and `Math.random` throw an error, as in Claude Code.

| File | Subject |
| --- | --- |
| `tests/unit/core.test.mjs` | Schemas, states, paths, scheduling, routing, budget, failure classes, context packages, language checks |
| `tests/unit/plan.test.mjs` | Plan validation: cycles, unknown references, unsafe paths, vague criteria |
| `tests/unit/build.test.mjs` | Generated files, forbidden functions, schema sizes, agent files, versions, links |
| `tests/integration/orchestration.test.mjs` | Whole runs: isolation, routing, parallel work, correction, review, limits, failures |
| `tests/integration/recovery.test.mjs` | Interrupted runs, resume, cache, project memory |
| `tests/integration/security.test.mjs` | Tools, write scope, links, credentials, embedded instructions, unrelated sessions |
| `tests/integration/regression.test.mjs` | Defects that an independent review found before version 0.1.0 |
| `tests/integration/provider.test.mjs` | An external agent, simulated by a small program |
| `tests/integration/host.test.mjs` | Configuration, search, cost calculation, status, doctor, review scope |

Offline tests show that Relay builds the right prompt and refuses the right calls. They cannot show that Claude Code really starts a new conversation. The live checks do that.

## Live checks

A live check uses your sign-in and spends tokens. It works in a temporary copy of a project.

```bash
tests/live/run.sh demo/retry-app /tmp/run.jsonl auto \
  '/relay:run --verify "npm test" Make the number of retries configurable. Zero retries must still send the first request.' --model haiku
node tests/live/isolation.mjs /tmp/run.jsonl
```

`isolation.mjs` reads the transcripts that Claude Code wrote. For each agent it shows the model, the tools and whether the conversation was new. It fails when text or tool calls of one agent appear in another one. With `--marker <text>` it lists every agent whose conversation contains that text.

### Results for version 0.1.0

Checked on 2026-12-28 with Claude Code 2.1.358 on macOS.

| Check | Result |
| --- | --- |
| Models | Boss on Opus 5.6, Scout and Runner on Haiku 5.5, specialists and Reviewer on Sonnet 5.6. For a one-line comment, the Boss chose Haiku for the specialist. |
| New conversation per agent | Yes, for all 46 agents of 11 runs, including corrections and resumed runs |
| Contamination test | Two independent tasks with a unique marker each. Each marker reached the Scout and its own task, not the other task. |
| Demo | Completed. Tests and review passed. Zero retries sent one request. |
| Failing verification | A hidden check failed twice. Two new specialists corrected one problem each, and the third verification passed. |
| Plan, then resume in a new session | Completed with one implementation task and one test task, without a second planning call |
| Review of a planted defect | FAIL, with the exact line and the correction |
| Default permission mode without a user | Stopped with PERMISSION_DENIED. No file changed. After permission was given, `/relay:resume` did the task without a new search or plan. |
| Command that ends with exit code 1, such as `grep` without a match | Reported as failed |
| Marker in an `.env` file | In no transcript and no stored file |
| Reported cost | Equal to Claude Code's own totals, apart from the session that started the run |

## Benchmark

The benchmark gives the same objective to one Opus agent, one Sonnet agent and Relay. Each run gets a new copy of the project. Hidden acceptance checks measure correctness, and no agent sees them.

```bash
node benchmark/run.mjs --repeat 3                 # live, spends real tokens
node benchmark/run.mjs --tasks retry --approaches sonnet,relay
node benchmark/simulate.mjs                       # arithmetic only, free
```

`run.mjs` takes cost and tokens from Claude Code's own result, not from Relay. It writes every value to `benchmark/results/`: tokens by type, cost by model, time, agents, retries, corrections, checks passed and the largest context of each agent. The cost of Relay includes the session that starts it.

To add a task, create `benchmark/tasks/<name>/` with `task.json` and `accept.mjs`.

### Measured results

Live runs on 2026-12-28 with Claude Code 2.1.358. Three runs per approach, so read the numbers as a rough guide. Each value is the median, with the range in brackets. The raw data is in `benchmark/results/`.

| Task | Approach | Hidden checks passed | Cost, USD | Of that, Opus | Time, s | Largest context, tokens |
| --- | --- | --- | --- | --- | --- | --- |
| Small: one option, three files | One Sonnet agent | 18 of 18 | 0.078 (0.071-0.083) | 0 | 17 (14-18) | 24k |
| | One Opus agent | 18 of 18 | 0.159 (0.154-0.176) | 0.159 | 18 (16-20) | 25k |
| | Relay, 5 agents | 18 of 18 | 0.169 (0.165-0.179) | 0.040 | 81 (76-81) | 15k |
| Larger: three features, six or more files | One Sonnet agent | 39 of 39 | 0.132 (0.126-0.136) | 0 | 36 (35-39) | 29k |
| | One Opus agent | 39 of 39 | 0.269 (0.269-0.288) | 0.269 | 45 (45-49) | 29k |
| | Relay, 5 to 6 agents | 39 of 39 | 0.305 (0.303-0.309) | 0.087 | 140 (139-173) | 20k |

Verification passed in all 18 runs. There were no retries and no corrections.

**What this means**

- **Relay did not save money on these tasks.** It cost about 2.2 times as much as one Sonnet agent and 6 to 13 percent more than one Opus agent. It took 4 to 5 times as long as one Sonnet agent.
- All approaches were equally correct. These tasks were too easy to show a difference.
- Relay used about 70 percent less Opus than one Opus agent. This matters when Opus use is what you run out of.
- Relay's price includes an independent review, a separate check by commands and a recorded plan. The single agents had no reviewer.

**When Relay is unnecessary overhead**

- Small changes, known files, and questions that one file answers
- Work that you check closely yourself
- Anything where speed matters more than an independent check

**When it can be worth its price**

- Changes where a missed defect costs more than some cents
- Objectives that would fill one conversation, or that you need to stop and resume
- Runs that must stay within firm limits for cost, files and commands

The defaults limit this overhead. The Boss plans as few tasks as possible, low-risk work that a passing command covers gets no review, and `/relay:look` never uses the Boss.

### Simulation

`simulate.mjs` calculates how cost might grow with the number of features. **This is arithmetic with assumed token counts, not a measurement.** The script lists its assumptions, and you can change each one.

| Features | One Sonnet agent, USD | One Opus agent, USD | Relay, USD | Relay without review, USD |
| --- | --- | --- | --- | --- |
| 1 | 0.06 | 0.13 | 0.16 | 0.11 |
| 3 | 0.15 | 0.30 | 0.33 | 0.24 |
| 12 | 0.62 | 1.25 | 1.12 | 0.86 |
| 48 | 3.73 | 7.46 | 4.26 | 3.34 |

Under these assumptions, Relay becomes cheaper than one Opus agent at about six features, and stays more expensive than one Sonnet agent up to about 48. The order changes with the assumptions. With more reading per feature, Relay is cheaper than one Sonnet agent from about twelve features. No live run has confirmed either point.
