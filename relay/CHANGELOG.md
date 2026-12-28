# Changelog

## 0.2.0 (2026-12-28)

- Added built-in Codex CLI support for editors, analysts, reviewers and Scouts. All tiers still default to Claude.
- Added CLI version and sign-in checks to `/relay:doctor` when a tier uses Codex.
- Counted Codex tokens separately from the Claude Runner in reports, status and resumed runs. The cost limit excludes Codex work.
- Closed a configuration loophole where a Claude fallback could hide a repository's selection of an external model.
- Stopped retries after an external program crashes with edits in the workspace. Kept credential files out of external task backups and diffs.
- Replaced the example adapter with the [built-in provider](src/providers/codex.mjs). See [testing](docs/testing.md#codex-in-version-020) for live coverage.

## 0.1.0 (2026-12-28)

First version.

- Commands: run, plan, look, review, resume, status, config and doctor.
- Agents: Boss, Scout, Scout with web access, Editor, Analyst, Runner and Reviewer.
- A workflow script that schedules tasks, limits resources, retries, corrects and reports.
- Hooks that enforce each agent's tools, paths, commands and limits.
- A cache of checked findings, project memory and resumable runs.
- An interface for other providers. Version 0.1.0 includes only Claude.
