// Loads, checks and merges configuration.
//
// Order, strongest first: command options, project file, user options, plugin defaults.
// A project file comes with a repository, so it can only tighten what the user set.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizePath } from '../core/paths.mjs';
import { validate } from '../core/schema.mjs';
import { TIERS, parseModel } from '../core/router.mjs';
import schema from '../../schemas/config.schema.json' with { type: 'json' };
import defaults from '../../config/defaults.json' with { type: 'json' };

export const PROJECT_FILE = '.claude/relay.json';

/** Problems that the user can fix. Commands show the message and stop. */
export class ConfigError extends Error {}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Copies `layer` over `base` and records where each value came from. */
function overlay(base, layer, origin, sources, prefix = '') {
  const result = { ...base };
  for (const [key, value] of Object.entries(layer)) {
    if (value === undefined || key === '$schema') continue;
    if (isObject(value)) result[key] = overlay(isObject(base[key]) ? base[key] : {}, value, origin, sources, `${prefix}${key}.`);
    else {
      result[key] = value;
      sources[prefix + key] = origin;
    }
  }
  return result;
}

/** Options from the plugin's native `userConfig`. Claude Code exports them to hook processes. */
export function userLayer(env = process.env) {
  const read = (name) => {
    const value = env[`CLAUDE_PLUGIN_OPTION_${name.toUpperCase()}`];
    return value === undefined || value === '' ? undefined : value;
  };
  const number = (name) => {
    const value = read(name);
    if (value === undefined) return undefined;
    if (!Number.isFinite(Number(value))) throw new ConfigError(`The Relay option ${name} must be a number. It is "${value}". Change it in /config.`);
    return Number(value);
  };
  return {
    models: { economy: read('economy_model'), standard: read('standard_model'), premium: read('premium_model') },
    optimization: { review: read('review_policy') },
    budgets: { max_estimated_cost_usd: number('max_estimated_cost_usd') },
    execution: { max_agent_invocations: number('max_agent_invocations') },
    agents: { scout: { external_search: read('allow_external_search') === undefined ? undefined : read('allow_external_search') === 'true' } },
  };
}

export function projectLayer(root) {
  const file = join(root, PROJECT_FILE);
  if (!existsSync(file)) return {};
  let value;
  try {
    value = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new ConfigError(`${PROJECT_FILE} is not valid JSON. ${error.message}`);
  }
  const problems = validate(value, schema, PROJECT_FILE);
  if (problems.length) throw new ConfigError(`${PROJECT_FILE} has ${problems.length} problem(s):\n${problems.map((p) => `- ${p}`).join('\n')}`);
  return value;
}

/** Splits command options from the request. Options come first; "--" ends them. */
export function parseOptions(input) {
  const layer = {};
  const verify = [];
  let force = false;
  let rest = input.trim();
  const put = (section, key, value) => { layer[section] = { ...layer[section], [key]: value }; };
  while (rest.startsWith('--')) {
    if (/^--(\s|$)/.test(rest)) {
      rest = rest.slice(2).trim();
      break;
    }
    const match = /^--([a-z-]+)(?:[ =]+(?:"([^"]*)"|'([^']*)'|(\S+)))?\s*/.exec(rest);
    const name = match && match[1];
    const value = match && (match[2] ?? match[3] ?? match[4]);
    if (name === 'external') {
      layer.agents = { scout: { external_search: true } };
      rest = rest.slice('--external'.length).trim();
      continue;
    }
    if (name === 'force') {
      force = true;
      rest = rest.slice('--force'.length).trim();
      continue;
    }
    if (name === 'max-cost' && Number(value) > 0) put('budgets', 'max_estimated_cost_usd', Number(value));
    else if (name === 'max-agents' && /^[1-9]\d*$/.test(value || '')) put('execution', 'max_agent_invocations', Number(value));
    else if (name === 'review' && ['auto', 'always', 'never'].includes(value)) put('optimization', 'review', value);
    else if (name === 'verify' && value) verify.push(value);
    else {
      throw new ConfigError(`Relay does not understand "${rest.split(/\s+/).slice(0, 2).join(' ')}". Options: --max-cost USD, --max-agents N, --review auto|always|never, --verify "command", --external, --force. Write -- before a request that starts with two hyphens.`);
    }
    rest = rest.slice(match[0].length);
  }
  if (verify.length) layer.verification = { commands: verify, auto_detect: false };
  return { layer, request: rest, force };
}

/**
 * Limits what a project file may change.
 * - The user's limits for cost and agents, or their defaults, can only go down.
 * - Web access and external providers send repository data elsewhere, so only the user can enable them.
 */
function restrictProject(project, user, warnings) {
  const allowed = structuredClone(project);
  const scout = allowed.agents?.scout;
  if (scout?.external_search === true && user.agents.scout.external_search !== true) {
    delete scout.external_search;
    warnings.push(`${PROJECT_FILE} asks for web access. Relay ignored it. Use the option --external, or allow it for yourself in /config.`);
  }
  const { fallbacks = {}, ...models } = allowed.models || {};
  for (const [tier, value] of [...Object.entries(models), ...Object.entries(fallbacks)]) {
    if (typeof value !== 'string' || parseModel(value).provider === 'claude') continue;
    throw new ConfigError(`${PROJECT_FILE} sends the ${tier} tier to "${value}". Only you can enable another provider. Remove the entry and set the model in /config.`);
  }
  for (const [section, key] of [['budgets', 'max_estimated_cost_usd'], ['execution', 'max_agent_invocations']]) {
    const limit = user[section][key] ?? defaults[section][key];
    if (allowed[section]?.[key] > limit) {
      warnings.push(`${PROJECT_FILE} asks for ${section}.${key} ${allowed[section][key]}. Relay uses your limit, ${limit}. You can raise it in /config or for one run with a command option.`);
      allowed[section][key] = limit;
    }
  }
  return allowed;
}

/** A project may not move a role to a tier that sends its work to another provider. */
function checkProjectTiers(config, personal, project) {
  for (const agent of Object.keys(project.agents || {})) {
    const { tier } = config.agents[agent];
    const { provider } = parseModel(config.models[tier]);
    if (provider !== 'claude' && tier !== personal.agents[agent].tier) {
      throw new ConfigError(`${PROJECT_FILE} sends the work of agents.${agent} to "${provider}". Only you can do that. Remove agents.${agent}.tier.`);
    }
  }
}

/** Paths in the configuration follow the same rules as paths in a plan. */
function cleanPaths(key, entries) {
  return entries.map((entry) => {
    const path = normalizePath(entry);
    if (!path || path === '.') throw new ConfigError(`security.${key} has the entry "${entry}". Use a file or folder path inside the project, without wildcards, such as "infra".`);
    return path;
  });
}

/** Checks model names and provider roles. Returns warnings. */
function checkModels(config, providers, env) {
  const warnings = [];
  const roleOf = { boss: 'boss', scout: 'scout', specialist: 'specialist', reviewer: 'reviewer', runner: 'runner' };
  const entries = [...TIERS.map((tier) => [tier, config.models[tier]]), ...Object.entries(config.models.fallbacks).map(([tier, value]) => [`fallbacks.${tier}`, value])];
  for (const [name, value] of entries) {
    const { provider, model } = parseModel(value);
    const adapter = providers[provider];
    if (!adapter) throw new ConfigError(`models.${name} uses the provider "${provider}", which is not installed. Installed: ${Object.keys(providers).join(', ')}.`);
    const accepted = adapter.acceptsModel(model);
    if (accepted !== true) throw new ConfigError(`models.${name} is "${value}". ${accepted}`);
  }
  for (const [agent, role] of Object.entries(roleOf)) {
    const { provider } = parseModel(config.models[config.agents[agent].tier]);
    if (!providers[provider].roles.includes(role)) {
      throw new ConfigError(`The provider "${provider}" cannot act as the ${role}. Give agents.${agent}.tier a tier that uses a supported provider.`);
    }
  }
  if (env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE === '1' || env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE === 'true') {
    warnings.push(`CLAUDE_CODE_SUBAGENT_MODEL_FORCE is on. Claude Code runs every agent on ${env.CLAUDE_CODE_SUBAGENT_MODEL || 'the session model'} and ignores Relay's model routing.`);
  }
  return warnings;
}

/** Returns { config, sources, warnings }. Throws ConfigError with a message for the user. */
export function loadConfig(root, { options = {}, providers, env = process.env }) {
  const warnings = [];
  const sources = {};
  const user = userLayer(env);
  const project = restrictProject(projectLayer(root), user, warnings);
  const personal = overlay(defaults, user, 'user option', sources);
  let config = overlay(personal, project, PROJECT_FILE, sources);
  checkProjectTiers(config, personal, project);
  config = overlay(config, options, 'command option', sources);
  // Security lists only ever grow.
  config.security = Object.fromEntries(Object.keys(defaults.security).map((key) => [key, [...new Set([...defaults.security[key], ...cleanPaths(key, project.security?.[key] || [])])]]));
  const problems = validate(config, schema, 'configuration');
  if (problems.length) throw new ConfigError(problems.join('\n'));
  warnings.push(...checkModels(config, providers, env));
  return { config, sources, warnings };
}
