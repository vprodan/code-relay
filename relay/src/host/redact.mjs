// Keeps credentials out of agent context, logs and stored results.

import { basename } from 'node:path';

const SECRET_NAMES = [
  /^\.env(\..+)?$/, /\.(pem|key|p12|pfx|jks|keystore)$/, /^id_(rsa|dsa|ecdsa|ed25519)/, /^\.(npmrc|netrc|pypirc|git-credentials|pgpass|htpasswd)$/,
  /^credentials(\.\w+)?$/, /^secrets?\.(json|ya?ml|toml|ini)$/, /^service[-_]account.*\.json$/,
];
const SECRET_DIRECTORIES = /(^|\/)\.(ssh|aws|gnupg|azure|kube|docker)(\/|$)/;
const TEMPLATE = /\.(example|sample|template|dist)$/;

/** True for files that usually hold credentials. `extra` holds names or paths from the configuration. */
export function isSecretPath(path, extra = []) {
  const normal = path.replaceAll('\\', '/').toLowerCase();
  const name = basename(normal);
  if (extra.some((entry) => entry.toLowerCase() === name || normal === entry.toLowerCase() || normal.startsWith(`${entry.toLowerCase().replace(/\/$/, '')}/`))) return true;
  if (SECRET_DIRECTORIES.test(normal)) return true;
  return !TEMPLATE.test(name) && SECRET_NAMES.some((pattern) => pattern.test(name));
}

/** Removes lines and file names of credential files from a search result. */
export function withoutSecretFiles(response, extra = []) {
  // A line looks like "path:12:text", "path-12-text" or "path:3".
  const isSecretLine = (line) => [...line.slice(0, 400).matchAll(/[:-]/g)].some(({ index }) => isSecretPath(line.slice(0, index), extra));
  const result = { ...response };
  if (Array.isArray(response.filenames)) result.filenames = response.filenames.filter((name) => !isSecretPath(name, extra));
  if (typeof response.content === 'string') result.content = response.content.split('\n').filter((line) => !isSecretLine(line)).join('\n');
  return result;
}

// Only formats that cannot be ordinary code, because redaction also applies to source excerpts.
const SECRETS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{40,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}\b/g,
  /\bxox[abeprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /(?<=:\/\/[^\s:/@]+:)[^\s:/@]{6,}(?=@)/g,
];

export const REDACTED = '[redacted]';
export const redact = (text) => SECRETS.reduce((result, pattern) => result.replace(pattern, REDACTED), text);

/** Redacts every string inside a value and keeps the value's shape. */
export function redactDeep(value) {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactDeep(item)]));
  return value;
}
