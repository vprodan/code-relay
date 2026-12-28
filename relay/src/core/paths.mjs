// Path rules shared by plan validation, scheduling and the permission guard.
// Every path is relative to the workspace root and uses forward slashes.

// Files that no agent may change, whatever a plan says. The names count in every folder,
// because a nested project has its own .git and .claude.
const PROTECTED_NAMES = ['.git', '.claude', '.mcp.json', '.gitmodules'];
const PROTECTED_PATHS = ['.claude-plugin'];

/**
 * Returns the path in canonical form, or null when it is not a safe relative path.
 * Accepts a trailing "/", "/*" or "/**" as a way to name a directory.
 */
export function normalizePath(input) {
  if (typeof input !== 'string') return null;
  let path = input.trim().replaceAll('\\', '/');
  if (!path || path.startsWith('/') || path.startsWith('~') || /^[A-Za-z]:/.test(path) || /[\0\r\n]/.test(path)) return null;
  path = path.replace(/\/\*{1,2}$/, '');
  if (/[*?{}]/.test(path)) return null; // Square brackets are common in route files, such as app/[id]/page.tsx.
  const parts = path.split('/').filter((part) => part && part !== '.');
  if (parts.includes('..')) return null;
  return parts.join('/') || '.';
}

/** True when `path` is `scope` itself or lies inside it. */
export function covers(scope, path) {
  return scope === '.' || path === scope || path.startsWith(`${scope}/`);
}

export const coveredBy = (scopes, path) => scopes.some((scope) => covers(scope, path));

export const overlaps = (a, b) => a.some((x) => b.some((y) => covers(x, y) || covers(y, x)));

// Case-insensitive because macOS and Windows file systems usually are: ".GIT" reaches ".git".
const hasPart = (path, names) => path.toLowerCase().split('/').some((part) => names.includes(part));

export const isGitInternal = (path) => hasPart(path, ['.git']);

export const isProtected = (path, extra = []) => hasPart(path, PROTECTED_NAMES)
  || coveredBy([...PROTECTED_PATHS, ...extra].map((p) => p.toLowerCase()), path.toLowerCase());
