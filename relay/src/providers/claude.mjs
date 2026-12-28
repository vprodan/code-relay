// The built-in provider. Claude agents run inside Claude Code, so there is no command to build.

const ALIASES = ['haiku', 'sonnet', 'opus', 'fable'];

export default {
  id: 'claude',
  roles: ['boss', 'scout', 'specialist', 'reviewer', 'runner'],
  acceptsModel: (model) => ALIASES.includes(model) || /^(claude-|anthropic\.|[a-z]{2,6}\.anthropic\.)[\w.:[\]-]+$/.test(model)
    || `Use an alias (${ALIASES.join(', ')}) or a full Claude model ID.`,
};
