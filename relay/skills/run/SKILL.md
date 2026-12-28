---
description: Carries out a development objective with Relay. It searches, plans, implements, verifies and reviews, then reports the result and its cost.
argument-hint: '[--max-cost USD] [--max-agents N] [--review auto|always|never] [--verify "command"] [--external] <objective>'
disable-model-invocation: true
allowed-tools: Workflow(relay:orchestrate)
---

# Run an objective with Relay

The Relay hook prepared this command. Its result is the context that starts with "Relay prepared the run".

1. If that context is missing, tell the user: "The Relay hooks did not run. Check that hooks are enabled, then run `/relay:doctor`." Then stop. Do not do the work yourself.
2. Call the Workflow tool once, with the workflow name and the args from that context. Pass nothing else.
3. Tell the user in one or two sentences that the run started, with its identifier. Include any warnings from the context. Mention that `/workflows` shows live progress. Then end your turn.
4. When the workflow finishes, your whole reply is the value of its `report` field, copied character for character. Claude Code shows it to you with `&lt;`, `&gt;` and `&amp;`: write `<`, `>` and `&` instead. Do not summarize, reorder, shorten or comment on it. The notification may also show diagnostics with the input of the run. They describe the state before the run, so they do not contradict the report. Only if the user writes in another language, translate its headings and prose, and keep identifiers, paths, commands and numbers.

Do not repeat the search, change files, run commands or start other agents for this request. If the run did not complete, let the user choose a next step from the report.
