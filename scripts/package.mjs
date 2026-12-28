// Creates dist/relay-<version>.zip for `claude --plugin-dir` and for sharing.
// The archive holds the plugin folder's content at its root.

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const { version } = JSON.parse(readFileSync(join(root, 'relay/.claude-plugin/plugin.json'), 'utf8'));
const target = join(root, `dist/relay-${version}.zip`);

execFileSync(process.execPath, [join(root, 'scripts/build.mjs')], { stdio: 'inherit' });
mkdirSync(join(root, 'dist'), { recursive: true });
rmSync(target, { force: true });
execFileSync('zip', ['-q', '-r', '-X', target, '.', '-x', '.DS_Store', '*/.DS_Store'], { cwd: join(root, 'relay') });
console.log(`Packaged ${target}`);
