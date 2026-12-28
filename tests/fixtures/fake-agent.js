// The "external agent" of the test provider. Its model name selects its behaviour.
const { execFileSync } = require('node:child_process');
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');

const { role, model, workspace, writes, schemaFile, outputFile } = JSON.parse(process.argv[2]);
const input = readFileSync(0, 'utf8');
appendFileSync(process.env.RELAY_FAKE_LOG, `${JSON.stringify({ role, model, writes, input, cwd: process.cwd(), schema: JSON.parse(readFileSync(schemaFile, 'utf8')), provider: process.env.FAKE_PROVIDER })}\n`);
const task = /"task":"([^"]+)"/.exec(input)?.[1] || 'T1';
if (model === 'wreck-1') writeFileSync(`${workspace}/src/a.js`, 'damaged\n');
if (model === 'commit-1') {
  writeFileSync(`${workspace}/${task}.txt`, 'committed\n');
  for (const args of [['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'x', '--no-verify']]) execFileSync('git', args, { cwd: workspace });
}
if (['crash-1', 'wreck-1'].includes(model)) {
  process.stdout.write('quota exceeded\n');
  process.exit(3);
}
if (role === 'editor') {
  writeFileSync(`${workspace}/${task}.txt`, `${task} by ${model}\n`);
  if (model === 'stray-1') writeFileSync(`${workspace}/stray.txt`, 'out of scope\n');
}
const results = {
  editor: { status: 'success', summary: 'The external agent wrote the file.', changes: [], unresolved_issues: [], context_requests: [] },
  reviewer: { verdict: 'PASS', criteria: [{ criterion: 'All', passed: true, evidence: 'T1.txt:1' }], findings: [] },
};
writeFileSync(outputFile, model === 'invalid-1' ? '{"status":"maybe"}' : JSON.stringify(results[role]));
