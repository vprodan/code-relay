// Deterministic repository operations: listing, search, symbols, hashes and diffs.
// These replace model calls wherever plain code gives a reliable answer.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isSecretPath } from './redact.mjs';
import { hash } from './store.mjs';

const MAX_TEXT_BYTES = 512 * 1024;
const SKIP_DIRECTORIES = new Set(['.git', 'node_modules', 'dist', 'build', 'target', 'vendor', '.venv', 'venv', '__pycache__', '.next', 'coverage']);
const GENERATED = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|go\.sum|composer\.lock)$|\.(min\.js|map|snap)$/;
const LANGUAGES = {
  '.js': 'JavaScript', '.mjs': 'JavaScript', '.cjs': 'JavaScript', '.jsx': 'JavaScript', '.ts': 'TypeScript', '.tsx': 'TypeScript', '.py': 'Python',
  '.go': 'Go', '.rs': 'Rust', '.java': 'Java', '.kt': 'Kotlin', '.swift': 'Swift', '.rb': 'Ruby', '.php': 'PHP', '.c': 'C', '.h': 'C', '.cc': 'C++',
  '.cpp': 'C++', '.hpp': 'C++', '.cs': 'C#', '.sh': 'Shell', '.sql': 'SQL', '.html': 'HTML', '.css': 'CSS', '.scala': 'Scala', '.ex': 'Elixir', '.zig': 'Zig',
};

export function git(root, args, options = {}) {
  try {
    return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], ...options });
  } catch {
    return null;
  }
}

/** False also for a folder that an outer repository ignores, because Git sees no file there. */
export const isGit = (root) => (git(root, ['rev-parse', '--is-inside-work-tree']) || '').trim() === 'true' && git(root, ['check-ignore', '-q', '.']) === null;

/**
 * Resolves a path that an agent used to a workspace-relative path.
 * Follows symbolic links, including links in the parent of a file that does not exist yet.
 * Uses the real spelling of each name, because ".GIT" and ".git" can be the same folder.
 * Returns null when the real location is outside the workspace.
 */
export function insideWorkspace(root, path, cwd = root) {
  if (typeof path !== 'string' || !path || path.includes('\0')) return null;
  if (path.startsWith('~') || path !== path.trim()) return null; // Claude Code may read such a path in another way.
  const realRoot = realpathSync.native(root);
  let current = isAbsolute(path) ? resolve(path) : resolve(cwd, path);
  const missing = [];
  for (;;) {
    let info = null;
    try {
      info = lstatSync(current);
    } catch { /* The path does not exist yet, so its parent decides. */ }
    if (info) {
      let real;
      try {
        real = realpathSync.native(current);
      } catch {
        return null; // A broken link could later point anywhere.
      }
      const result = relative(realRoot, join(real, ...missing));
      if (result === '..' || result.startsWith(`..${sep}`) || isAbsolute(result)) return null;
      return result.split(sep).join('/') || '.';
    }
    const parent = dirname(current);
    if (parent === current) return null;
    missing.unshift(basename(current));
    current = parent;
  }
}

export function fileHash(root, path) {
  try {
    return hash(readFileSync(join(root, path)));
  } catch {
    return null;
  }
}

export function readText(root, path) {
  try {
    const file = join(root, path);
    if (statSync(file).size > MAX_TEXT_BYTES) return null;
    const text = readFileSync(file, 'utf8');
    return text.includes('\0') ? null : text;
  } catch {
    return null;
  }
}

function walk(root, dir = '', found = []) {
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    if (found.length >= 20000) break;
    const path = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!SKIP_DIRECTORIES.has(entry.name)) walk(root, path, found);
    } else if (entry.isFile()) found.push(path);
  }
  return found;
}

/** Every file Relay may consider. Ignored files are left out. */
export function listFiles(root, useGit = isGit(root)) {
  if (!useGit) return walk(root).sort();
  const listed = git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']) || '';
  return [...new Set(listed.split('\0').filter(Boolean))].filter((path) => existsSync(join(root, path))).sort();
}

/** Files with uncommitted changes, including new files. Paths are relative to `root`. */
export function dirtyFiles(root) {
  const changed = git(root, ['diff', '--name-only', '--relative', '-z', 'HEAD', '--', '.'])
    ?? git(root, ['ls-files', '-z', '--cached']) ?? '';
  const added = git(root, ['ls-files', '-z', '--others', '--exclude-standard']) || '';
  return [...new Set([...changed.split('\0'), ...added.split('\0')])].filter(Boolean).sort();
}

export const hashFiles = (root, paths) => Object.fromEntries(paths.map((path) => [path, fileHash(root, path)]));

export function languagesOf(files) {
  const counts = {};
  for (const file of files) {
    const language = LANGUAGES[extname(file).toLowerCase()];
    if (language) counts[language] = (counts[language] || 0) + 1;
  }
  return Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([language]) => language);
}

const STOP_WORDS = new Set(('about after again also before being below between both could does doing down during each from further have having here into itself just make '
  + 'more most need needs only other over same should some such than that their them then there these they this those through under until very want what when where '
  + 'which while with would your using used uses implement implementation support supports including include change update file files code please find fix add create new '
  + 'remove work working project repository current existing').split(' '));

/** Splits a request into search terms. Identifiers and paths weigh more than ordinary words. */
export function searchTerms(text) {
  const terms = new Map();
  const add = (term, weight) => { if (term.length >= 3) terms.set(term, Math.max(weight, terms.get(term) || 0)); };
  for (const word of text.match(/[A-Za-z_$][\w$./-]*/g) || []) {
    const clean = word.replace(/[./-]+$/, '');
    if (/[_./$-]|[a-z][A-Z]/.test(clean)) add(clean, 3);
    for (const part of clean.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/)) {
      if (part.length < 4 || STOP_WORDS.has(part)) continue;
      const stem = part.replace(/(?:ations?|ments?|ings?|able|ies|ed|es|s)$/, '');
      add(stem.length >= 4 ? stem : part, 1);
    }
  }
  return [...terms].map(([term, weight]) => ({ term, weight })).sort((a, b) => b.weight - a.weight).slice(0, 10);
}

/** Map of path to match count for one term. */
function countMatches(root, term, files, useGit) {
  const counts = new Map();
  if (useGit) {
    const output = git(root, ['grep', '-I', '-i', '-c', '-z', '-F', '--untracked', '--exclude-standard', '-e', term, '--', '.']) || '';
    for (const line of output.split('\n')) {
      const cut = line.lastIndexOf('\0');
      if (cut > 0) counts.set(line.slice(0, cut), Number(line.slice(cut + 1)));
    }
    return counts;
  }
  for (const file of files.slice(0, 3000)) {
    const text = readText(root, file);
    const count = text ? text.toLowerCase().split(term.toLowerCase()).length - 1 : 0;
    if (count) counts.set(file, count);
  }
  return counts;
}

const SYMBOL = /^\s*(?:export\s+)?(?:default\s+)?(?:pub(?:\([^)]*\))?\s+)?(?:public\s+|private\s+|protected\s+|static\s+|abstract\s+|async\s+|unsafe\s+)*(?:(?:function\*?|class|interface|type|enum|struct|trait|fn|def|func|module|record)\s+(?:\([^)]*\)\s*)?([A-Za-z_$][\w$]*)|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=)/gm;

export function symbolsIn(text) {
  const topLevel = [];
  for (const match of text.matchAll(SYMBOL)) {
    if (!/^\n*\s{2,}/.test(match[0]) || /\b(class|def|fn|func|function)\b/.test(match[0])) topLevel.push(match[1] || match[2]);
  }
  return [...new Set(topLevel)].slice(0, 8);
}

/** Ranks files by how well their path and content match a request. */
export function rankFiles(root, request, files, { limit = 15, useGit = isGit(root), secretPaths = [] } = {}) {
  const usable = files.filter((file) => !isSecretPath(file, secretPaths) && !GENERATED.test(file));
  const allowed = new Set(usable);
  const scores = new Map();
  for (const { term, weight } of searchTerms(request)) {
    const matches = countMatches(root, term, usable, useGit);
    // A term that appears almost everywhere says little about any one file.
    const rarity = Math.log(1 + usable.length / (1 + matches.size));
    const lower = term.toLowerCase();
    for (const file of usable) {
      const inPath = file.toLowerCase().includes(lower) ? 3 : 0;
      const inText = Math.sqrt(Math.min(matches.get(file) || 0, 9));
      if (inPath + inText > 0) scores.set(file, (scores.get(file) || 0) + weight * rarity * (inPath + inText));
    }
  }
  return [...scores].filter(([file]) => allowed.has(file)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit)
    .map(([path]) => ({ path, symbols: symbolsIn(readText(root, path) || '') }));
}

/** Finds commands that check the project. Claude Code still asks before it runs them. */
export function detectVerification(root) {
  const commands = [];
  let manifest = {};
  try {
    manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  } catch { /* Not a JavaScript project, or an invalid manifest. */ }
  const scripts = manifest.scripts && typeof manifest.scripts === 'object' ? manifest.scripts : {};
  const manager = [['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lock', 'bun'], ['bun.lockb', 'bun']].find(([file]) => existsSync(join(root, file)))?.[1] || 'npm';
  for (const name of ['typecheck', 'type-check', 'lint', 'test']) {
    if (typeof scripts[name] !== 'string' || /no test specified/.test(scripts[name])) continue;
    commands.push(name === 'test' && manager !== 'bun' ? `${manager} test` : `${manager} run ${name}`);
  }
  if (existsSync(join(root, 'Cargo.toml'))) commands.push('cargo test');
  if (existsSync(join(root, 'go.mod'))) commands.push('go test ./...');
  const pyproject = readText(root, 'pyproject.toml') || '';
  if (existsSync(join(root, 'pytest.ini')) || /\[tool\.pytest/.test(pyproject)) commands.push('python -m pytest -q');
  if (!commands.length && /^test\s*:/m.test(readText(root, 'Makefile') || '')) commands.push('make test');
  return commands;
}

/**
 * Unified diff between a stored original and the current file.
 * Returns { text, added, removed }. `text` is null when Git is not available or the file is binary.
 */
export function diffFile(original, root, path) {
  const current = join(root, path);
  const result = spawnSync('git', ['diff', '--no-index', '--no-color', '--no-ext-diff', '-U4', '--', original || '/dev/null', existsSync(current) ? current : '/dev/null'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (result.error || ![0, 1].includes(result.status) || /^Binary files/m.test(result.stdout)) return { text: null, added: null, removed: null };
  const start = result.stdout.indexOf('\n@@');
  const body = start < 0 ? '' : result.stdout.slice(start + 1);
  const count = (mark) => body.split('\n').filter((line) => line.startsWith(mark)).length;
  return {
    text: body ? `--- ${original ? `a/${path}` : '/dev/null'}\n+++ ${existsSync(current) ? `b/${path}` : '/dev/null'}\n${body}` : '',
    added: count('+'), removed: count('-'),
  };
}
