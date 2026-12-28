// Checks a Scout's findings against the real files and attaches the exact source text.
// The excerpt always comes from the file, never from the model.

import { isGitInternal } from '../core/paths.mjs';
import { insideWorkspace, readText } from './repo.mjs';
import { isSecretPath, redact } from './redact.mjs';
import { hash } from './store.mjs';

const MAX_LINES = 160;

/** Finds the one line that holds `symbol`, preferring a definition. Returns null when it is ambiguous. */
function locate(lines, symbol) {
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const uses = lines.flatMap((line, i) => (new RegExp(`(^|[^\\w$])${escaped}($|[^\\w$])`).test(line) ? [i + 1] : []));
  const definitions = uses.filter((n) => new RegExp(`\\b(function|class|interface|type|enum|struct|trait|fn|def|func|const|let|var)\\b[^=(]*${escaped}`).test(lines[n - 1]));
  if (definitions.length === 1) return definitions[0];
  return uses.length === 1 ? uses[0] : null;
}

export function checkFinding(finding, { root, cwd, secretPaths = [], webAllowed = false, question = '' }) {
  const base = { question, kind: finding.kind, summary: redact(finding.summary), confidence: finding.confidence, symbol: finding.symbol || '' };
  const id = (parts) => `F-${hash(JSON.stringify(parts)).slice(0, 8)}`;

  if (/^https?:\/\//.test(finding.source)) {
    const result = { id: id([finding.source, finding.summary]), ...base, source: finding.source, lines: [0, 0], verified: false };
    return webAllowed ? result : { ...result, issue: 'Web sources are not enabled for this run.' };
  }
  const path = insideWorkspace(root, finding.source, cwd);
  const reject = (issue) => ({ id: id([finding.source, finding.lines]), ...base, source: path || String(finding.source), lines: finding.lines, verified: false, issue });
  if (!path) return reject('The path is outside the workspace.');
  if (isSecretPath(path, secretPaths)) return reject('The file may hold credentials.');
  if (isGitInternal(path)) return reject('Relay does not read Git internals.');
  const text = readText(root, path);
  if (text === null) return reject('The file does not exist or is not readable text.');

  const lines = text.replace(/\n$/, '').split('\n');
  let [first, last] = finding.lines.length === 2 ? finding.lines : [finding.lines[0] || 0, finding.lines[0] || 0];
  let corrected = false;
  const span = Math.max(0, last - first);
  const holds = (from, to) => !finding.symbol || lines.slice(Math.max(0, from - 1), to).some((line) => line.includes(finding.symbol));
  if (first < 1 || last < first || first > lines.length || !holds(first, last)) {
    const line = finding.symbol ? locate(lines, finding.symbol) : null;
    if (!line) return reject(finding.symbol ? `"${finding.symbol}" is not in lines ${finding.lines.join('-')}.` : `The file has ${lines.length} lines, so lines ${finding.lines.join('-')} do not exist.`);
    [first, last, corrected] = [line, line + span, true];
  }
  last = Math.min(last, lines.length, first + MAX_LINES - 1);
  return {
    id: id([path, first, last, finding.symbol || '']), ...base, source: path, lines: [first, last], verified: true, ...(corrected ? { corrected } : {}),
    sha256: hash(text), excerpt: redact(lines.slice(first - 1, last).join('\n')),
  };
}
