// Runs a task's acceptance checks against the current folder and prints the result as JSON.
// Usage: node benchmark/accept.mjs <task>
const { default: checks } = await import(new URL(`./tasks/${process.argv[2]}/accept.mjs`, import.meta.url));
const failed = [];
for (const [name, check] of Object.entries(checks)) {
  try {
    await check();
  } catch (error) {
    failed.push(`${name}: ${String(error.message).split('\n')[0]}`);
  }
}
const total = Object.keys(checks).length;
console.log(JSON.stringify({ total, passed: total - failed.length, failed }));
process.exitCode = failed.length ? 1 : 0;
