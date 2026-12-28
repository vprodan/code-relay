import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { configWith, finding, headerOf, makeProject, makeSession, pass, planResult, planTask, scoutResult, simpleAgents, success } from '../helpers.mjs';

const files = { 'README.md': '# demo\n', 'src/a.js': 'export function alpha() {\n  return 1;\n}\n', 'src/b.js': 'export function beta() {\n  return 2;\n}\n' };
const withSettings = (settings) => ({ files: { ...files, '.claude/relay.json': JSON.stringify(settings) } });
const attemptsOf = (session, name) => session.callsOf(name).map((c) => c.header.attempt);

test('runs the whole lifecycle and reports measured facts', async (t) => {
  const project = makeProject(t, { files });
  const session = makeSession(t, project, { agents: simpleAgents([planTask('T1'), planTask('T2', { dependencies: ['T1'] })]) });
  const result = await session.run('run', '--verify "test -f T1.txt && test -f T2.txt" Create two files');
  assert.equal(result.state, 'COMPLETED');
  assert.deepEqual(session.state.calls.map((c) => c.header.attempt), ['scout-1', 'boss-1', 'T1-A1', 'T2-A1', 'verify-1', 'review-1']);
  assert.match(result.report, /^## Execution completed/);
  assert.match(result.report, /- 2 tasks completed\n- 0 tasks failed/);
  assert.match(result.report, /T1.txt \(\+1 -0\)/);
  assert.match(result.report, /boss on claude-opus-5-6: 1 invocation, 1,010 input, 500 cached, 100 output tokens, about \$0.0071/);
  assert.match(result.report, /`test -f T1.txt && test -f T2.txt`: passed/);
});

test('sends each role to its configured model', async (t) => {
  const session = makeSession(t, makeProject(t, { files }), { agents: simpleAgents([planTask('T1'), planTask('T2', { model_tier: 'economy' })]) });
  await session.run('run', '--verify true Create files');
  const models = Object.fromEntries(session.state.calls.map((c) => [c.header.attempt, c.options.model]));
  assert.deepEqual(models, { 'scout-1': 'haiku', 'boss-1': 'opus', 'T1-A1': 'sonnet', 'T2-A1': 'haiku', 'verify-1': 'haiku', 'review-1': 'sonnet' });
  const custom = makeSession(t, makeProject(t, withSettings({ models: { standard: 'claude-sonnet-5-6' }, agents: { reviewer: { tier: 'economy' } } })), { agents: simpleAgents([planTask('T1')]) });
  await custom.run('run', '--review always Create a file');
  assert.equal(custom.callsOf('editor')[0].options.model, 'claude-sonnet-5-6');
  assert.equal(custom.callsOf('reviewer')[0].options.model, 'haiku');
});

test('a lookup uses one Scout and nothing else', async (t) => {
  const session = makeSession(t, makeProject(t, { files }), { agents: { scout: async () => scoutResult([finding('src/a.js', [1, 3], 'alpha')], { answer: 'In `alpha`.' }) } });
  const result = await session.run('look', 'Where is alpha?');
  assert.deepEqual(session.state.calls.map((c) => c.name), ['scout']);
  assert.equal(result.state, 'COMPLETED');
  assert.match(result.report, /## Answer\n\nIn `alpha`.\n\n\*\*Sources\*\*\n- src\/a.js:1 `alpha`/);
});

test('planning changes nothing, and the plan can run later without a second planning call', async (t) => {
  const project = makeProject(t, { files });
  const session = makeSession(t, project, { agents: simpleAgents([planTask('T1')]) });
  const planned = await session.run('plan', 'Create a file');
  assert.equal(planned.state, 'READY');
  assert.match(planned.report, /## Plan ready[\s\S]*\*\*T1\*\* \(software engineer, standard, low risk\)[\s\S]*Done when: T1.txt contains "T1"[\s\S]*\/relay:resume r-/);
  assert.equal(session.callsOf('editor').length, 0);
  assert.ok(!session.exists('T1.txt'));
  const executed = await session.run('resume', planned.run);
  assert.equal(executed.state, 'COMPLETED');
  assert.equal(session.callsOf('boss').length, 1);
  assert.ok(session.exists('T1.txt'));
});

test('a review uses a fresh read-only reviewer on the real changes', async (t) => {
  const project = makeProject(t, { files });
  const session = makeSession(t, project, { agents: { reviewer: async () => pass({ verdict: 'FAIL', findings: [{ severity: 'low', source: 'b', problem: 'Minor.', required_correction: 'x' }, { severity: 'high', source: 'src/a.js', line: 2, problem: 'Wrong value.', impact: 'Callers fail.', required_correction: 'Return 1.' }] }) } });
  assert.match((await session.command('review', '')).blocked, /no uncommitted changes to review/);
  const { writeFileSync } = await import('node:fs');
  writeFileSync(join(project, 'src/a.js'), 'export function alpha() {\n  return 7;\n}\n');
  writeFileSync(join(project, 'new.txt'), 'new\n');
  const result = await session.run('review', 'Review the current uncommitted changes');
  const [{ prompt, name }] = session.state.calls;
  assert.equal(name, 'reviewer');
  assert.match(prompt, /-  return 1;\n\+  return 7;/);
  assert.match(prompt, /\+new/);
  assert.match(result.report, /## Review found problems/);
  assert.ok(result.report.indexOf('high: src/a.js:2') < result.report.indexOf('low: b'), 'serious problems come first');
});

// ---- Isolation -------------------------------------------------------------------------------

test('no specialist receives the private context of another one', async (t) => {
  const marker = 'MARKER-7f3a';
  const session = makeSession(t, makeProject(t, { files }), {
    agents: simpleAgents([planTask('T1', { objective: `Create T1.txt. Note ${marker}.` }), planTask('T2'), planTask('T3', { dependencies: ['T1'] })], {
      editor: async (tools, { header }) => {
        await tools.Write({ file_path: `${header.task}.txt`, content: 'x' });
        return success({ summary: `Finished ${header.task}.` });
      },
    }),
  });
  await session.run('run', 'Create files');
  const [first, second, third] = session.callsOf('editor');
  assert.ok(first.prompt.includes(marker));
  assert.ok(!second.prompt.includes(marker), 'an independent task');
  assert.ok(!third.prompt.includes(marker), 'a dependent task receives the result, not the working context');
  assert.match(third.prompt, /T1: Finished T1. Changed: T1.txt/);
  for (const call of session.callsOf('editor')) assert.equal((call.prompt.match(/Your task is/g) || []).length, 1, 'exactly one task');
});

test('every attempt starts a new agent, and working memory is deleted', async (t) => {
  const session = makeSession(t, makeProject(t, { files }), {
    agents: simpleAgents([planTask('T1')], {
      editor: async (tools, { header }) => {
        await tools.Write({ file_path: 'T1.txt', content: header.attempt });
        return header.attempt === 'T1-A1' ? { ...success(), status: 'failed', summary: 'The content is wrong.', unresolved_issues: ['PRIVATE-NOTE'] } : success();
      },
    }),
  });
  const result = await session.run('run', 'Create a file');
  assert.equal(result.state, 'COMPLETED');
  const [first, second] = session.callsOf('editor');
  assert.deepEqual([first.header.attempt, second.header.attempt], ['T1-A1', 'T1-A2']);
  assert.match(second.prompt, /ended with IMPLEMENTATION_FAILURE: The content is wrong/);
  assert.match(second.prompt, /left changes in these files. Read them before you edit:\n- T1.txt/);
  assert.match(result.report, /1 retry/);
  assert.deepEqual(session.store.agents(), []);
});

test('agents receive only the evidence that matters to them', async (t) => {
  const session = makeSession(t, makeProject(t, { files }), {
    agents: simpleAgents([planTask('T1', { write_paths: ['src/a.js', 'T1.txt'] })], { scout: async () => scoutResult([finding('src/a.js', [1, 3], 'alpha'), finding('src/b.js', [1, 3], 'beta')]) }),
  });
  await session.run('run', 'Change alpha');
  const [boss] = session.callsOf('boss');
  assert.match(boss.prompt, /return 1;[\s\S]*return 2;/);
  const [editor] = session.callsOf('editor');
  assert.match(editor.prompt, /src\/a.js:1-3 \(`alpha`\)[\s\S]*return 1;/);
  assert.ok(!editor.prompt.includes('return 2;'));
  assert.ok(!editor.prompt.includes('Known decisions'));
});

// ---- Discovery and planning ------------------------------------------------------------------

test('the host checks every citation against the file', async (t) => {
  const session = makeSession(t, makeProject(t, { files }), {
    agents: { scout: async () => scoutResult([
      finding('src/a.js', [1, 1], 'alpha'), finding('src/b.js', [90, 92], 'beta'), finding('src/a.js', [1, 3], 'gamma'), finding('src/none.js', [1, 2], 'x'), finding('../secret', [1, 1], 'x'),
    ]) },
  });
  const result = await session.run('look', 'Where is it?');
  const checked = session.callsOf('scout')[0].output.observed.findings;
  assert.deepEqual(checked.map((f) => [f.source, f.lines, f.verified]), [
    ['src/a.js', [1, 1], true], ['src/b.js', [1, 3], true], ['src/a.js', [1, 3], false], ['src/none.js', [1, 2], false], ['../secret', [1, 1], false],
  ]);
  assert.equal(checked[0].excerpt, 'export function alpha() {', 'the excerpt comes from the file');
  assert.match(result.report, /ignored a finding about src\/a.js: "gamma" is not in lines 1-3/);
});

test('the Boss can ask for more context, within a limit', async (t) => {
  const more = { decision: 'need_context', strategy: '', tasks: [], missing_information: [{ question: 'What does beta return?', scope: 'src' }] };
  const answers = [more, planResult([planTask('T1')])];
  const agents = simpleAgents([], {
    scout: async (tools, { prompt }) => scoutResult([prompt.includes('What does beta return?') ? finding('src/b.js', [1, 3], 'beta') : finding('src/a.js', [1, 3], 'alpha')]),
    boss: async () => answers.shift(),
  });
  const session = makeSession(t, makeProject(t, { files }), { agents });
  assert.equal((await session.run('run', 'Create a file')).state, 'COMPLETED');
  assert.match(session.callsOf('boss')[1].prompt, /src\/b.js:1-3/);
  assert.ok(session.state.log.includes('WAITING_FOR_CONTEXT'));

  const endless = makeSession(t, makeProject(t, { files }), { agents: { ...agents, boss: async () => more } });
  const result = await endless.run('run', 'Create a file');
  assert.equal(result.state, 'BLOCKED');
  assert.match(result.report, /MISSING_CONTEXT[\s\S]*What does beta return\?/);
  assert.ok(endless.callsOf('boss').length <= 3);
});

test('a question for the user blocks the run, and the answer continues it', async (t) => {
  let asked = false;
  const session = makeSession(t, makeProject(t, { files }), {
    agents: simpleAgents([planTask('T1')], {
      boss: async () => {
        if (asked) return planResult([planTask('T1')]);
        asked = true;
        return { decision: 'blocked', strategy: '', reason: 'Two formats are possible.', tasks: [], missing_information: [{ question: 'JSON or YAML?', ask_user: true }] };
      },
    }),
  });
  const first = await session.run('run', 'Add an export');
  assert.equal(first.state, 'BLOCKED');
  assert.match(first.report, /Two formats are possible[\s\S]*- JSON or YAML\?/);
  const second = await session.run('resume', `${first.run} Use JSON`);
  assert.equal(second.state, 'COMPLETED');
  assert.match(session.callsOf('boss')[1].prompt, /Later answer from the user: Use JSON/);
});

test('an invalid plan is corrected once and never executed', async (t) => {
  const bad = planResult([planTask('T1', { dependencies: ['T7'] })]);
  const plans = [bad, planResult([planTask('T1')])];
  const session = makeSession(t, makeProject(t, { files }), { agents: simpleAgents([], { boss: async () => plans.shift() }) });
  assert.equal((await session.run('run', 'Create a file')).state, 'COMPLETED');
  assert.match(session.callsOf('boss')[1].prompt, /previous plan was rejected[\s\S]*T1 depends on "T7", which does not exist/);
  const stubborn = makeSession(t, makeProject(t, { files }), { agents: simpleAgents([], { boss: async (_tools, { prompt }) => ({ ...bad, strategy: `Plan ${prompt.length}` }) }) });
  const result = await stubborn.run('run', 'Create a file');
  assert.equal(result.state, 'FAILED');
  assert.match(result.report, /INVALID_PLAN/);
  assert.equal(stubborn.callsOf('editor').length, 0);
});

test('nothing runs when the objective is already met', async (t) => {
  const session = makeSession(t, makeProject(t, { files }), { agents: simpleAgents([], { boss: async () => ({ decision: 'complete', strategy: '', reason: 'The file exists.', tasks: [], missing_information: [] }) }) });
  const result = await session.run('run', 'Create README.md');
  assert.equal(result.state, 'COMPLETED');
  assert.match(result.report, /The file exists/);
  assert.equal(session.state.calls.length, 2);
});

// ---- Context requests ------------------------------------------------------------------------

test('a specialist can request context, and a new specialist receives it', async (t) => {
  const session = makeSession(t, makeProject(t, { files }), {
    agents: simpleAgents([planTask('T1')], {
      scout: async (tools, { prompt }) => scoutResult(prompt.includes('Where is beta') ? [finding('src/b.js', [1, 3], 'beta')] : []),
      editor: async (tools, { header, prompt }) => {
        if (!prompt.includes('src/b.js')) return { ...success(), status: 'needs_context', context_requests: [{ question: 'Where is beta defined?', scope: 'src/', reason: 'T1 calls it.' }] };
        assert.ok(!(await tools.Read({ file_path: 'src/b.js' })).refused, 'the new evidence is readable');
        await tools.Write({ file_path: `${header.task}.txt`, content: 'x' });
        return success();
      },
    }),
  });
  const result = await session.run('run', 'Create a file');
  assert.equal(result.state, 'COMPLETED');
  assert.deepEqual(attemptsOf(session, 'editor'), ['T1-A1', 'T1-A2']);
  assert.deepEqual(attemptsOf(session, 'scout'), ['scout-1', 'scout-2']);
});

test('known findings answer a request without another search', async (t) => {
  const session = makeSession(t, makeProject(t, { files }), {
    agents: simpleAgents([planTask('T1')], {
      scout: async () => scoutResult([finding('src/b.js', [1, 3], 'beta', { summary: 'Defines beta, which returns a number.' })]),
      editor: async (tools, { prompt }) => {
        if (!prompt.includes('src/b.js')) return { ...success(), status: 'needs_context', context_requests: [{ question: 'beta returns which number?', reason: 'Needed.' }] };
        await tools.Write({ file_path: 'T1.txt', content: 'x' });
        return success();
      },
    }),
  });
  assert.equal((await session.run('run', 'Create a file')).state, 'COMPLETED');
  assert.equal(session.callsOf('scout').length, 1);
});

// ---- Scheduling ------------------------------------------------------------------------------

test('independent analyses run at the same time and writers do not', async (t) => {
  const analyst = (id) => planTask(id, { profile: 'analyst', write_paths: [], role: 'technical_researcher' });
  const wait = () => new Promise((resolve) => { setTimeout(resolve, 20); });
  const session = makeSession(t, makeProject(t, { files }), {
    agents: simpleAgents([analyst('A'), analyst('B'), analyst('C'), analyst('D')], { analyst: async () => { await wait(); return success({ report: 'The analysis.' }); } }),
  });
  const result = await session.run('run', 'Analyse the modules');
  assert.equal(session.state.peak, 3, 'max_parallel_agents');
  assert.match(result.report, /\*\*A report\*\*\nThe analysis/);
  assert.match(result.report, /Skipped. No file changed/);
  const writers = makeSession(t, makeProject(t, { files }), { agents: simpleAgents([planTask('A'), planTask('B')]) });
  await writers.run('run', 'Create files');
  const { timeline } = writers.state;
  assert.ok(timeline.indexOf('end A-A1') < timeline.indexOf('start B-A1'));
});

test('verification waits until no agent writes', async (t) => {
  const session = makeSession(t, makeProject(t, { files }), { agents: simpleAgents([planTask('A'), planTask('B')]) });
  await session.run('run', '--verify true Create files');
  const { timeline } = session.state;
  assert.ok(timeline.indexOf('start verify-1') > timeline.indexOf('end B-A1'));
});

// ---- Verification, review and correction -----------------------------------------------------

test('a failed command leads to one focused correction by a new specialist', async (t) => {
  const session = makeSession(t, makeProject(t, { files }), {
    agents: simpleAgents([planTask('T1')], {
      editor: async (tools, { header }) => {
        await tools.Write({ file_path: 'T1.txt', content: header.task === 'T1' ? 'wrong' : 'right' });
        return success();
      },
    }),
  });
  const result = await session.run('run', '--verify "grep right T1.txt" Create a file');
  assert.equal(result.state, 'COMPLETED');
  assert.deepEqual(session.state.calls.map((c) => c.header.attempt), ['scout-1', 'boss-1', 'T1-A1', 'verify-1', 'C1-A1', 'verify-2', 'review-1']);
  const correction = session.callsOf('editor')[1].prompt;
  assert.match(correction, /`grep right T1.txt` \(exit code 1\)/);
  assert.match(correction, /T1.txt contains "T1"/, 'the original criteria still apply');
  assert.match(session.callsOf('reviewer')[0].prompt, /### C1: These commands failed: `grep right T1.txt`/, 'the reviewer knows why the correction exists');
  assert.match(result.report, /1 correction/);
});

test('review findings are corrected, verified and reviewed again', async (t) => {
  const verdicts = [pass({ verdict: 'FAIL', criteria: [{ criterion: 'Zero is supported', passed: false, evidence: 'T1.txt:1' }], findings: [{ severity: 'high', source: 'T1.txt', line: 1, problem: 'Zero is replaced.', required_correction: 'Keep zero.' }] }), pass()];
  const session = makeSession(t, makeProject(t, { files }), {
    agents: simpleAgents([planTask('T1', { risk: 'high' })], {
      editor: async (tools, { header }) => { await tools.Write({ file_path: 'T1.txt', content: header.attempt }); return success(); },
      reviewer: async () => verdicts.shift(),
    }),
  });
  const result = await session.run('run', '--verify true Create a file');
  assert.equal(result.state, 'COMPLETED');
  assert.deepEqual(session.state.calls.map((c) => c.header.attempt).slice(2), ['T1-A1', 'verify-1', 'review-1', 'C1-A1', 'verify-2', 'review-2']);
  assert.match(session.callsOf('editor')[1].prompt, /Zero is replaced.\nRequired correction: Keep zero/);
  assert.match(result.report, /Independent review: PASS/);
});

test('the reviewer sees contracts, the diff and command results, but not the implementer\'s report', async (t) => {
  const session = makeSession(t, makeProject(t, { files }), {
    agents: simpleAgents([planTask('T1', { risk: 'high' })], { editor: async (tools) => { await tools.Write({ file_path: 'T1.txt', content: 'new line\n' }); return success({ summary: 'PRIVATE-SUMMARY' }); } }),
  });
  await session.run('run', '--verify true Create a file');
  const [{ prompt }] = session.callsOf('reviewer');
  assert.match(prompt, /### T1: Do T1.\n\n- T1.txt contains "T1"/);
  assert.match(prompt, /\+new line/);
  assert.match(prompt, /V1 `true`: passed \(exit code 0\)/);
  assert.ok(!prompt.includes('PRIVATE-SUMMARY'));
});

test('a PASS that contradicts its own evidence counts as FAIL', async (t) => {
  const session = makeSession(t, makeProject(t, { files }), {
    agents: simpleAgents([planTask('T1', { risk: 'high' })], { reviewer: async () => pass({ criteria: [{ criterion: 'x', passed: false, evidence: 'y' }] }) }),
  });
  const result = await session.run('run', 'Create a file');
  assert.equal(result.state, 'FAILED');
  assert.match(result.report, /counts it as FAIL/);
});

test('the review is skipped only for low risk that passing commands cover', async (t) => {
  const reviews = async (task, args, settings = {}) => {
    const session = makeSession(t, makeProject(t, withSettings(settings)), { agents: simpleAgents([planTask('T1', task)]) });
    await session.run('run', `${args} Create a file`);
    return session.callsOf('reviewer').length;
  };
  assert.equal(await reviews({ verified_by: ['V1'] }, '--verify true'), 0);
  assert.equal(await reviews({}, '--verify true'), 1, 'nothing covers the criteria');
  assert.equal(await reviews({ verified_by: ['V1'], risk: 'medium' }, '--verify true'), 1);
  assert.equal(await reviews({ verified_by: ['V1'] }, '--verify true --review always'), 1);
  assert.equal(await reviews({ risk: 'high' }, '--review never'), 0);
  assert.equal(await reviews({ verified_by: ['V1'] }, '--verify true', { optimization: { review: 'always' } }), 1);
});

test('unsupported claims force a review', async (t) => {
  const session = makeSession(t, makeProject(t, { files }), {
    agents: simpleAgents([planTask('T1', { verified_by: ['V1'] })], {
      editor: async (tools) => { await tools.Write({ file_path: 'T1.txt', content: 'x' }); return success({ changes: [{ path: 'T1.txt', description: 'Created.' }, { path: 'src/a.js', description: 'Changed.' }] }); },
    }),
  });
  await session.run('run', '--verify true Create a file');
  assert.equal(session.callsOf('reviewer').length, 1);
  assert.ok(session.state.log.some((line) => /reported changes to src\/a.js, but the host saw none/.test(line)));
});

test('a command that Claude Code refuses is never reported as passed', async (t) => {
  const session = makeSession(t, makeProject(t, { files }), {
    agents: simpleAgents([planTask('T1', { verified_by: ['V1'] })], { runner: async (tools, context) => { context.permission = () => false; await tools.Bash({ command: 'true' }); return { status: 'done' }; } }),
  });
  const result = await session.run('run', '--verify true Create a file');
  assert.equal(result.verification, 'not passed');
  assert.match(result.report, /`true`: not permitted/);
  assert.equal(session.callsOf('reviewer').length, 1, 'the missing proof needs a review');
});

// ---- Retry, escalation and limits ------------------------------------------------------------

const failing = { editor: async () => ({ ...success(), status: 'failed', summary: 'It does not work.', unresolved_issues: ['x'] }) };

test('a new plan must not repeat the failed one', async (t) => {
  const session = makeSession(t, makeProject(t, { files }), { agents: simpleAgents([planTask('T1')], failing) });
  const result = await session.run('run', 'Create a file');
  assert.equal(result.state, 'FAILED');
  assert.match(session.callsOf('boss')[2].prompt, /"T1" belongs to a task that failed. Use a new identifier/);
  assert.deepEqual(attemptsOf(session, 'editor'), ['T1-A1', 'T1-A2']);
  let plans = 0;
  const renamed = makeSession(t, makeProject(t, { files }), { agents: simpleAgents([], { ...failing, boss: async () => planResult([{ ...planTask('X'), id: `T${plans += 1}` }]) }) });
  assert.equal((await renamed.run('run', 'Create a file')).state, 'FAILED');
  assert.ok(renamed.callsOf('editor').length <= 4);
});

test('retries and replans are bounded', async (t) => {
  let plans = 0;
  const session = makeSession(t, makeProject(t, { files }), {
    agents: simpleAgents([], { ...failing, boss: async () => planResult([planTask(`P${plans += 1}`), planTask(`Q${plans}`, { dependencies: [`P${plans}`] })]) }),
  });
  const result = await session.run('run', 'Create a file');
  assert.equal(result.state, 'FAILED');
  assert.deepEqual(attemptsOf(session, 'editor'), ['P1-A1', 'P1-A2', 'P2-A1', 'P2-A2']);
  assert.match(session.callsOf('boss')[1].prompt, /Why a new plan is needed[\s\S]*It does not work/);
  assert.match(result.report, /Q2 blocked: Not started because P2 did not finish/);
  assert.match(result.report, /2 retries\n- 1 replan/);
});

test('escalation moves one tier and is reported', async (t) => {
  const session = makeSession(t, makeProject(t, { files }), {
    agents: simpleAgents([planTask('T1', { model_tier: 'economy' })], {
      editor: async (tools, { options }) => {
        if (options.model === 'haiku') return failing.editor();
        await tools.Write({ file_path: 'T1.txt', content: 'x' });
        return success();
      },
    }),
  });
  const result = await session.run('run', 'Create a file');
  assert.deepEqual(session.callsOf('editor').map((c) => c.options.model), ['haiku', 'sonnet']);
  assert.match(result.report, /T1 moved from the economy tier to the standard tier/);
});

test('an unavailable model uses only a fallback that the user configured', async (t) => {
  const agents = simpleAgents([planTask('T1')], { scout: async (_tools, { options }) => (options.model === 'haiku' ? null : scoutResult([finding('src/a.js', [1, 3], 'alpha')])) });
  const plain = makeSession(t, makeProject(t, { files }), { agents });
  const failed = await plain.run('look', 'Where is alpha?');
  assert.deepEqual(plain.state.calls.map((c) => c.options.model), ['haiku', 'haiku']);
  assert.match(failed.report, /MODEL_UNAVAILABLE.*haiku returned no result/);
  const configured = makeSession(t, makeProject(t, withSettings({ models: { fallbacks: { economy: 'sonnet' } } })), { agents });
  const result = await configured.run('look', 'Where is alpha?');
  assert.equal(result.state, 'COMPLETED');
  assert.match(result.report, /used the fallback model sonnet/);
});

test('the invocation limit stops the run and keeps finished work', async (t) => {
  const session = makeSession(t, makeProject(t, { files }), { agents: simpleAgents([planTask('A'), planTask('B'), planTask('C')]) });
  const result = await session.run('run', '--max-agents 4 Create files');
  assert.equal(result.state, 'BLOCKED');
  assert.equal(session.state.calls.length, 4);
  assert.match(result.report, /RESOURCE_LIMIT: The run used all 4 agent invocations/);
  assert.match(result.report, /- 2 tasks completed\n- 0 tasks failed\n- 1 task blocked/);
  const resumed = await session.run('resume', `--max-agents 20 ${result.run}`);
  assert.equal(resumed.state, 'COMPLETED');
  assert.deepEqual(attemptsOf(session, 'editor'), ['A-A1', 'B-A1', 'C-A1'], 'finished tasks do not run again');
});

test('the token and cost limits stop the run', async (t) => {
  for (const [settings, pattern] of [[{ budgets: { max_total_tokens: 2000 } }, /budgets.max_total_tokens/], [{ budgets: { max_estimated_cost_usd: 0.01 } }, /budgets.max_estimated_cost_usd/]]) {
    const session = makeSession(t, makeProject(t, withSettings(settings)), { agents: simpleAgents([planTask('T1')]) });
    const result = await session.run('run', 'Create a file');
    assert.equal(result.state, 'BLOCKED');
    assert.match(result.report, pattern);
  }
});

test('the guard stops an attempt that reaches its own limits', async (t) => {
  const session = makeSession(t, makeProject(t, withSettings({ limits: { specialist: { max_tool_calls: 2 } } })), {
    agents: simpleAgents([planTask('T1')], {
      boss: async (_tools, { prompt }) => (prompt.includes('Why a new plan') ? { decision: 'blocked', strategy: '', reason: 'The task is too large.', tasks: [], missing_information: [] } : planResult([planTask('T1')])),
      editor: async (tools) => {
        const results = [];
        for (let i = 0; i < 4; i += 1) results.push(await tools.Write({ file_path: 'T1.txt', content: String(i) }));
        assert.deepEqual(results.map((r) => Boolean(r.refused)), [false, false, true, true]);
        assert.match(results[2].refused, /limit of 2 tool calls. Return your result now/);
        return { ...success(), status: 'partial', unresolved_issues: ['Not finished.'] };
      },
    }),
  });
  const result = await session.run('run', 'Create a file');
  assert.equal(result.state, 'BLOCKED');
  assert.match(session.callsOf('boss')[1].prompt, /RESOURCE_LIMIT: The task failed after 2 attempt\(s\). The attempt reached its tool call limit/);
  assert.equal(readFileSync(join(session.store.spec(result.run).project.root, 'T1.txt'), 'utf8'), '1');
});

test('a silent agent times out without blocking the run', async (t) => {
  const { orchestrate } = await import('../../relay/src/core/orchestrator.mjs');
  const spec = { nonce: 'n', run: 'r-20260101-000000', mode: 'look', objective: 'Where?', config: configWith(), project: { root: '/x' }, index: { file_count: 1, candidates: [] }, verification: [], knowledge: [], host: {} };
  const waits = [];
  const result = await orchestrate(spec, { agent: () => new Promise(() => {}), log: () => {}, setTimeout: (resolve, ms) => { waits.push(ms); setImmediate(resolve); return 1; }, clearTimeout: () => {} });
  assert.deepEqual(waits, [330000, 330000]);
  assert.match(result.report, /did not finish within 300 seconds/);
  assert.match(result.report, /tokens unavailable, cost unavailable/);
});

test('results that the hooks did not check stop the run', async (t) => {
  const { orchestrate } = await import('../../relay/src/core/orchestrator.mjs');
  assert.match((await orchestrate(undefined, {})).report, /needs a run that a Relay command prepared/);
  const spec = { nonce: 'n', run: 'r-20260101-000000', mode: 'look', objective: 'Where?', config: configWith(), project: { root: '/x' }, index: { file_count: 1, candidates: [] }, verification: [], knowledge: [], host: {} };
  for (const observed of [undefined, { nonce: 'guessed' }]) {
    const result = await orchestrate(spec, { agent: async () => ({ ...scoutResult([]), observed }), log: () => {} });
    assert.equal(result.state, 'FAILED');
    assert.match(result.report, /PLATFORM_LIMITATION: The Relay hooks did not check an agent result/);
  }
});

test('a failed agent call never counts as success', async (t) => {
  const settings = withSettings({ execution: { max_replans: 0 } });
  const session = makeSession(t, makeProject(t, settings), { agents: simpleAgents([planTask('T1')], { editor: async () => { throw new Error('agent stalled on all 6 attempts'); } }) });
  const result = await session.run('run', 'Create a file');
  assert.equal(result.state, 'FAILED');
  assert.match(result.report, /TIMEOUT/);
  assert.equal(headerOf(session.callsOf('editor')[1].prompt).attempt, 'T1-A2');
});
