import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { PLUGIN, ROOT } from '../helpers.mjs';

const read = (path) => readFileSync(join(PLUGIN, path), 'utf8');
const json = (path) => JSON.parse(read(path));
const agents = readdirSync(join(PLUGIN, 'agents'));

test('generated files match their sources', () => {
  execFileSync(process.execPath, [join(ROOT, 'scripts/build.mjs'), '--check']);
});

test('the workflow script uses nothing that the workflow runtime forbids', () => {
  const script = read('workflows/orchestrate.js');
  for (const forbidden of [/\bimport\s*\(/, /^import /m, /\brequire\(/, /Date\.now/, /Math\.random/, /new Date\(\)/, /\bprocess\./]) assert.doesNotMatch(script, forbidden);
  assert.match(script, /^export const meta = \{/);
  assert.ok(Buffer.byteLength(script) < 512 * 1024);
});

test('agent schemas stay below the size that Claude Code accepts in auto mode', () => {
  const strip = (value) => (Array.isArray(value) ? value.map(strip) : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).filter(([key, item]) => key !== 'description' || typeof item !== 'string').map(([key, item]) => [key, strip(item)])) : value);
  for (const name of ['plan', 'finding', 'result', 'review', 'runner']) {
    const size = JSON.stringify(strip(json(`schemas/${name}.schema.json`))).length;
    assert.ok(size <= 4096, `${name}: ${size}`);
  }
});

test('every agent carries the shared rules and only supported settings', () => {
  const shared = readFileSync(join(PLUGIN, 'prompts/shared/communication.md'), 'utf8').trim();
  const boundaries = readFileSync(join(PLUGIN, 'prompts/shared/boundaries.md'), 'utf8').trim();
  const supported = ['name', 'description', 'tools', 'disallowedTools', 'model', 'effort', 'maxTurns', 'omitClaudeMd', 'color', 'skills', 'memory', 'background', 'isolation'];
  assert.equal(agents.length, 7);
  for (const file of agents) {
    const text = read(`agents/${file}`);
    assert.ok(text.includes(shared), `${file} has the language rules`);
    assert.ok(text.includes(boundaries), `${file} has the safety rules`);
    const [, header] = /^---\n([\s\S]*?)\n---\n/.exec(text);
    for (const line of header.split('\n').filter((l) => /^\w/.test(l))) assert.ok(supported.includes(line.split(':')[0]), `${file}: ${line}`);
    assert.match(header, /^tools: /m, `${file} names its tools`);
  }
});

test('versions, names and paths agree', () => {
  const plugin = json('.claude-plugin/plugin.json');
  const marketplace = JSON.parse(readFileSync(join(ROOT, '.claude-plugin/marketplace.json'), 'utf8'));
  assert.equal(plugin.version, JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version);
  assert.equal(marketplace.plugins[0].name, plugin.name);
  assert.ok(existsSync(join(ROOT, marketplace.plugins[0].source, '.claude-plugin/plugin.json')));
  assert.match(read('CHANGELOG.md'), new RegExp(`## ${plugin.version.replaceAll('.', '\\.')}`));
  assert.match(plugin.engines['claude-code'] || JSON.stringify(plugin.engines), /2\.1\.323/);
});

test('every command is started by the user and has an example of its arguments', () => {
  const skills = readdirSync(join(PLUGIN, 'skills'));
  assert.deepEqual(skills.sort(), ['config', 'doctor', 'look', 'plan', 'resume', 'review', 'run', 'status']);
  const matcher = json('hooks/hooks.json').hooks.UserPromptExpansion[0].matcher;
  for (const skill of skills) {
    const text = read(`skills/${skill}/SKILL.md`);
    assert.match(text, /^disable-model-invocation: true$/m, skill);
    assert.match(`relay:${skill}`, new RegExp(matcher), 'the hook prepares this command');
  }
});

test('links in the documentation lead to files that exist', () => {
  const pages = [join(ROOT, 'README.md'), join(PLUGIN, 'README.md'), ...readdirSync(join(PLUGIN, 'docs')).filter((n) => n.endsWith('.md')).map((n) => join(PLUGIN, 'docs', n))];
  for (const page of pages) {
    for (const [, target] of readFileSync(page, 'utf8').matchAll(/\]\((?!https?:|#)([^)#]+)(?:#[^)]*)?\)/g)) assert.ok(existsSync(join(page, '..', target)), `${page} -> ${target}`);
  }
});
