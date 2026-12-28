#!/bin/sh
# Runs before every tool call while the plugin is enabled, so it must cost almost nothing.
# Only events that mention "relay:" reach Node.js. Everything else passes through untouched.
input=$(cat)
case "$input" in
  *relay:*) ;;
  *) exit 0 ;;
esac
if ! command -v node >/dev/null 2>&1; then
  case "$input" in
    *'"agent_type":"relay:'* | *'"command_name":"relay:'*)
      echo "Relay needs Node.js 20.10 or later, but \"node\" is not on your PATH." >&2
      exit 2 ;;
  esac
  exit 0
fi
printf '%s' "$input" | node "$CLAUDE_PLUGIN_ROOT/src/host/relay.mjs" hook
