import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { finding, makeProject, makeSession, planResult, planTask, scoutResult, simpleAgents, success, temporaryDirectory } from '../helpers.mjs';

const files = { 'src/a.js': 'export function alpha() {\n  return 1;\n}\n' };

/** Simulates a session that ends in the middle of task `at`, after a partial change. */
async function interruptedRun(t, { at = 'B' } = {}) {
  const project = makeProject(t, { files });
  const data = temporaryDirectory(t, 'relay-data-');
  let stop;
  const reached = new Promise((resolve) => { stop = resolve; });
  const agents = simpleAgents([planTask('A'), planTask('B'), planTask('C', { dependencies: ['B'] })], {
    editor: async (tools, { header }) => {
      await tools.Write({ file_path: `${header.task}.txt`, content: `partial ${header.task}` });
      if (header.task === at) {
        stop();
        return new Promise(() => {}); // The session ends, so this agent never returns.
      }
      return success({ summary: `Finished ${header.task}.` });
    },
  });
  const first = makeSession(t, project, { agents, session: 'first', data });
  const { run } = await first.command('run', '--verify true Create files');
  first.launch(run, { killed: true });
  await reached;
  return { project, data, run, first };
}

/** Makes a run look as if its session ended some minutes ago. */
function goQuiet({ store }, run) {
  store.save(run, 'launch.json', { ...store.read(run, 'launch.json'), time: 0 });
  const folder = dirname(store.agents()[0].transcript);
  for (const path of readdirSync(folder).map((name) => join(folder, name))) {
    const [head, ...rest] = readFileSync(path, 'utf8').split('\n');
    writeFileSync(path, [JSON.stringify({ ...JSON.parse(head), timestamp: new Date(1000).toISOString() }), ...rest].join('\n'));
    utimesSync(path, new Date(0), new Date(0));
  }
}

test('an interrupted run continues in a new session without repeating finished work', async (t) => {
  const { project, data, run, first } = await interruptedRun(t);
  goQuiet(first, run);

  const second = makeSession(t, project, { agents: simpleAgents([]), session: 'second', data });
  const prepared = await second.command('resume');
  assert.equal(prepared.run, run, 'the latest unfinished run is the default');
  assert.match(prepared.text, /Checkpoint: 1 of 3 tasks are complete/);
  const result = await second.launch(run);
  assert.equal(result.state, 'COMPLETED');
  assert.deepEqual(second.state.calls.map((c) => c.header.attempt), ['B-A2', 'C-A1', 'verify-1', 'review-1'], 'no new search, no new plan, and A does not repeat');
  assert.match(second.callsOf('editor')[0].prompt, /The run stopped before this attempt finished[\s\S]*Read them before you edit:\n- B.txt/);
  assert.match(result.report, /A completed: Finished A/);
  assert.match(result.report, /A.txt \(\+1 -0\)[\s\S]*B.txt[\s\S]*C.txt/);
  assert.match(result.report, /scout on claude-haiku-5-5: 1 invocation/, 'earlier use still counts');
});

test('a run that still works cannot be resumed or joined by a second run', async (t) => {
  const { project, data, run, first } = await interruptedRun(t);
  const second = makeSession(t, project, { session: 'second', data });
  assert.match((await second.command('resume')).blocked, /still working. Follow it in \/workflows/);
  assert.match((await second.command('run', 'Something else')).blocked, new RegExp(`${run} is still working in this project`));
  assert.ok((await second.command('look', 'Where is alpha?')).run, 'reading is always possible');
  // An agent that thinks or waits for a long command writes nothing, but it still works.
  goQuiet(first, run);
  const agentStarted = (ago) => {
    const { transcript } = first.store.agents()[0];
    const [head, ...rest] = readFileSync(transcript, 'utf8').split('\n');
    writeFileSync(transcript, [JSON.stringify({ ...JSON.parse(head), timestamp: new Date(Date.now() - ago).toISOString() }), ...rest].join('\n'));
    utimesSync(transcript, new Date(0), new Date(0));
  };
  agentStarted(400_000);
  assert.match((await second.command('run', 'Something else')).blocked, /still working in this project/);
  agentStarted(1_000_000);
  assert.ok((await second.command('run', 'Something else')).run, 'after its time limit it no longer counts');
});

test('the user can overrule the check for a working run', async (t) => {
  const { project, data, run } = await interruptedRun(t);
  const second = makeSession(t, project, { session: 'second', data });
  assert.ok((await second.command('resume', `--force ${run}`)).run);
});

test('two runs that were prepared together do not both start', async (t) => {
  const project = makeProject(t, { files });
  const data = temporaryDirectory(t, 'relay-data-');
  const sessions = ['one', 'two'].map((session) => makeSession(t, project, { session, data, agents: simpleAgents([planTask('A')]) }));
  const [first, second] = [await sessions[0].command('run', 'Create A'), await sessions[1].command('run', 'Create B')];
  await sessions[0].launch(first.run, { killed: true });
  assert.match((await sessions[1].launch(second.run)).denied, /still working in this project/);
});

test('a second resume still knows the interrupted attempt', async (t) => {
  const { project, data, run, first } = await interruptedRun(t);
  goQuiet(first, run);
  const second = makeSession(t, project, { agents: simpleAgents([]), session: 'second', data });
  await second.command('resume');
  await second.command('resume');
  await second.launch(run);
  assert.equal(second.state.calls[0].header.attempt, 'B-A2');
  assert.match(second.state.calls[0].prompt, /Read them before you edit:\n- B.txt/);
});

test('an answer to a blocked run reaches the next specialist', async (t) => {
  const project = makeProject(t, { files });
  const session = makeSession(t, project, { agents: simpleAgents([planTask('A')], {
    boss: async (_tools, { prompt }) => (prompt.includes('Why a new plan') ? { decision: 'blocked', strategy: '', reason: 'Which format?', tasks: [], missing_information: [] } : planResult([planTask('A')])),
    editor: async (tools, { prompt }) => {
      if (!prompt.includes('Use CSV')) return success({ status: 'blocked', summary: 'The format is open.', unresolved_issues: ['CSV or JSON?'] });
      await tools.Write({ file_path: 'A.txt', content: 'csv' });
      return success();
    },
  }) });
  const stopped = await session.run('run', '--verify true Create a file');
  assert.equal(stopped.state, 'BLOCKED');
  const { run, state } = await session.run('resume', `${stopped.run} Use CSV`);
  assert.deepEqual([run, state], [stopped.run, 'COMPLETED']);
  assert.match(session.callsOf('editor').at(-1).prompt, /Later answers from the user\n\n- Use CSV/);
});

test('a finished task runs again when the user removed its changes', async (t) => {
  const project = makeProject(t, { files });
  const session = makeSession(t, project, { agents: simpleAgents([planTask('A'), planTask('B')]) });
  const stopped = await session.run('run', '--max-agents 3 --verify true Create files');
  rmSync(join(project, 'A.txt'));
  const resumed = await session.command('resume', `--max-agents 20 ${stopped.run}`);
  assert.match(resumed.text, /The changes of A are no longer in the project/);
  assert.equal((await session.launch(stopped.run)).state, 'COMPLETED');
  assert.ok(existsSync(join(project, 'A.txt')));
});

test('changes made after the run stopped are kept and reported', async (t) => {
  const project = makeProject(t, { files });
  const session = makeSession(t, project, { agents: simpleAgents([planTask('A'), planTask('B')]) });
  const stopped = await session.run('run', '--max-agents 3 --verify true Create files');
  assert.equal(stopped.state, 'BLOCKED');
  writeFileSync(join(project, 'A.txt'), 'edited by the user\n');
  const resumed = await session.command('resume', `--max-agents 20 ${stopped.run}`);
  assert.match(resumed.text, /changed after the run stopped: A.txt/);
  await session.launch(stopped.run);
  assert.equal(readFileSync(join(project, 'A.txt'), 'utf8'), 'edited by the user\n');
});

test('resume refuses finished, unknown and missing runs', async (t) => {
  const session = makeSession(t, makeProject(t, { files }), { agents: simpleAgents([planTask('A')]) });
  assert.match((await session.command('resume')).blocked, /no unfinished Relay run/);
  const { run } = await session.run('run', '--verify true Create a file');
  assert.match((await session.command('resume', run)).blocked, /already complete/);
  assert.match((await session.command('resume', 'r-20200101-abcdef')).blocked, /has no run r-20200101-abcdef/);
});

test('a prepared run starts once, and only in its own session', async (t) => {
  const project = makeProject(t, { files });
  const data = temporaryDirectory(t, 'relay-data-');
  const session = makeSession(t, project, { agents: simpleAgents([planTask('A')]), data });
  const { run } = await session.command('run', 'Create a file');
  assert.match((await makeSession(t, project, { session: 'other', data }).launch(run)).denied, /no prepared run/);
  await session.launch(run);
  assert.match((await session.launch(run)).denied, /already started/);
  assert.match((await session.launch('../../etc')).denied, /no prepared run/);
});

// ---- Cache and memory ------------------------------------------------------------------------

const lookup = { scout: async () => scoutResult([finding('src/a.js', [1, 3], 'alpha')], { answer: 'In alpha.' }) };

test('a repeated question reuses checked findings until a source changes', async (t) => {
  const project = makeProject(t, { files });
  const session = makeSession(t, project, { agents: lookup });
  await session.run('look', 'Where is alpha?');
  const cached = await session.run('look', 'where is  alpha?');
  assert.equal(session.state.calls.length, 1);
  assert.match(cached.report, /In alpha[\s\S]*Reused 1 cached finding/);

  writeFileSync(join(project, 'src/a.js'), 'export function alpha() {\n  return 2;\n}\n');
  await session.run('look', 'Where is alpha?');
  assert.equal(session.state.calls.length, 2, 'the source changed');
  writeFileSync(join(project, 'src/new.js'), '');
  await session.run('look', 'Where is alpha?');
  assert.equal(session.state.calls.length, 3, 'a new file could hold a better answer');
  writeFileSync(join(project, '.claude-relay-unused'), '');
  await session.run('look', 'Where is beta?');
  assert.equal(session.state.calls.length, 4, 'another question');
});

test('incomplete or unchecked findings are not cached', async (t) => {
  const session = makeSession(t, makeProject(t, { files }), { agents: { scout: async () => scoutResult([finding('src/a.js', [1, 3], 'alpha'), finding('src/none.js', [1, 1], 'x')]) } });
  await session.run('look', 'Where is alpha?');
  await session.run('look', 'Where is alpha?');
  assert.equal(session.state.calls.length, 2);
});

test('caching can be turned off', async (t) => {
  const session = makeSession(t, makeProject(t, { files: { ...files, '.claude/relay.json': '{"optimization":{"result_caching":false}}' } }), { agents: lookup });
  await session.run('look', 'Where is alpha?');
  await session.run('look', 'Where is alpha?');
  assert.equal(session.state.calls.length, 2);
});

test('verification results are never reused after a change', async (t) => {
  const session = makeSession(t, makeProject(t, { files }), {
    agents: simpleAgents([planTask('T1')], { editor: async (tools, { header }) => { await tools.Write({ file_path: 'T1.txt', content: header.task === 'T1' ? 'a' : 'b' }); return success(); } }),
  });
  await session.run('run', '--verify "grep b T1.txt" Create a file');
  assert.equal(session.callsOf('runner').length, 2);
});

test('project memory keeps verified decisions and offers only relevant ones', async (t) => {
  const project = makeProject(t, { files: { ...files, '.claude/relay.json': '{"knowledge":[{"text":"Payments use integer cents.","source":"docs/money.md"},{"text":"Exports are written as CSV."}]}' } });
  const agents = simpleAgents([planTask('T1', { verified_by: ['V1'] })]);
  const boss = agents.boss;
  agents.boss = async (...args) => ({ ...(await boss(...args)), strategy: 'Store the export settings in T1.txt.' });
  const session = makeSession(t, project, { agents });
  await session.run('run', '--verify true Add export settings');
  assert.match(session.callsOf('boss')[0].prompt, /Exports are written as CSV/);
  assert.ok(!session.callsOf('boss')[0].prompt.includes('integer cents'), 'unrelated knowledge stays out');

  await session.command('plan', 'Change the export settings');
  await session.launch((await session.command('plan', 'Change the export settings again')).run);
  assert.match(session.callsOf('boss')[1].prompt, /Store the export settings in T1.txt. \[verified decision, T1.txt\]/);
  writeFileSync(join(project, 'T1.txt'), 'changed');
  await session.launch((await session.command('plan', 'Change the export settings now')).run);
  assert.match(session.callsOf('boss')[2].prompt, /earlier decision, files changed since/);
});

test('a run without proof does not enter project memory', async (t) => {
  const session = makeSession(t, makeProject(t, { files }), { agents: simpleAgents([planTask('T1')]) });
  await session.run('run', '--review never Add export settings');
  await session.launch((await session.command('plan', 'Change the export settings')).run);
  assert.ok(!session.callsOf('boss')[1].prompt.includes('Known decisions'));
});
