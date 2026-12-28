#!/bin/bash
# Runs one Relay command in a real `claude -p` session, in a throw-away copy of a project.
#
# Usage: tests/live/run.sh <project> <output.jsonl> <permission mode> <prompt> [claude options...]
# RELAY_PLUGIN selects another plugin folder or .zip. An empty value loads no plugin.
# RELAY_WORKSPACE continues in an existing workspace.
# Prints the workspace path on the last line. Uses your Claude Code sign-in and spends real tokens.
set -euo pipefail
here=$(cd "$(dirname "$0")/../.." && pwd)
project=$1 output=$2 mode=$3 prompt=$4
shift 4
workspace=${RELAY_WORKSPACE:-}
if [ -z "$workspace" ]; then
  workspace=$(mktemp -d "${TMPDIR:-/tmp}/relay-live.XXXXXX")
  cp -R "$project/." "$workspace"
  git -C "$workspace" init -q
  git -C "$workspace" add -A
  git -C "$workspace" -c user.name=relay-test -c user.email=relay-test@example.invalid commit -qm "Fixture"
fi
echo "$workspace"
# A session started from inside another Claude Code session must not inherit its variables.
for name in $(env | grep -oE '^CLAUDE[A-Z_]*' | grep -v '^CLAUDE_CONFIG_DIR$'); do unset "$name"; done
cd "$workspace"
plugin=${RELAY_PLUGIN-$here/relay}
claude -p "$prompt" ${plugin:+--plugin-dir "$plugin"} --setting-sources project --permission-mode "$mode" \
  --output-format stream-json --verbose "$@" > "$output" 2> "$output.err" < /dev/null
