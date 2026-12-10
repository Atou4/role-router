import './helpers/isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { codex } from '../lib/agents/codex.mjs';
import { claude } from '../lib/agents/claude.mjs';
import { opencode } from '../lib/agents/opencode.mjs';
import { parseResetFromText } from '../lib/agents/util.mjs';

const fixture = (p) => readFileSync(new URL(`./fixtures/${p}`, import.meta.url), 'utf8').trim().split('\n');
function classify(agent, lines, exit = 0, now = () => new Date('2026-10-04T12:00:00Z')) {
  const c = agent.classifier(now);
  for (const l of lines) c.onLine(l);
  return c.finish(exit);
}

test('codex: real successful run is ok and warnings do not count as failures', () => {
  const r = classify(codex, fixture('codex/ok.jsonl'));
  assert.equal(r.kind, 'ok');
  assert.equal(r.summary, 'OK');
  assert.ok(r.tokens > 0);
});

test('codex: usage limit on turn.failed carries a reset time', () => {
  const r = classify(codex, [
    '{"type":"turn.started"}',
    `{"type":"turn.failed","error":{"message":"You've hit your usage limit. Try again in 1 day 2 hours 30 minutes."}}`,
  ], 1);
  assert.equal(r.kind, 'usage_limit');
  assert.equal(r.resetAt.toISOString(), '2026-10-05T14:30:00.000Z');
});

test('codex: transient 429 retries, other failures crash', () => {
  assert.equal(classify(codex, ['{"type":"error","message":"429 Too Many Requests"}'], 1).kind, 'rate_limited');
  assert.equal(classify(codex, ['{"type":"error","message":"boom"}'], 1).kind, 'crashed');
  assert.equal(classify(codex, [], 1).kind, 'crashed');
  assert.equal(classify(codex, [], 0).kind, 'rate_limited');
});

test('reset text parsing', () => {
  const now = new Date('2026-10-04T12:00:00');
  assert.equal(parseResetFromText('limit reached · resets 5pm', now).getHours(), 17);
  assert.equal(parseResetFromText('nothing useful here', now), null);
});

test('claude: real successful run is ok with cost and turns; allowed rate_limit_event is ignored', () => {
  const r = classify(claude, fixture('claude/ok.jsonl'));
  assert.equal(r.kind, 'ok');
  assert.equal(r.summary, 'OK');
  assert.ok(r.costUsd > 0);
});

test('claude: a rejected rate_limit_event is a usage limit with the epoch reset', () => {
  const r = classify(claude, [
    '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":1791144600,"rateLimitType":"five_hour"}}',
    '{"type":"result","is_error":true,"subtype":"success","result":"You\'ve hit your limit"}',
  ], 1);
  assert.equal(r.kind, 'usage_limit');
  assert.equal(r.resetAt.getTime(), 1791144600 * 1000);
});

test('claude: overageStatus rejected alone is not a plan limit', () => {
  const r = classify(claude, [
    '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","overageStatus":"rejected"}}',
    '{"type":"result","is_error":false,"result":"done","total_cost_usd":0.1,"num_turns":2,"usage":{"input_tokens":1,"output_tokens":1}}',
  ]);
  assert.equal(r.kind, 'ok');
});

test('opencode: 429 retries, quota text is a usage limit, clean exit is ok', () => {
  const err = (msg, status) => `{"type":"error","error":{"name":"APIError","data":{"message":"${msg}","statusCode":${status},"isRetryable":true}}}`;
  assert.equal(classify(opencode, [err('Rate limit exceeded', 429)], 1).kind, 'rate_limited');
  assert.equal(classify(opencode, [err('You have exceeded your plan quota. Try again in 3 hours', 429)], 1).kind, 'usage_limit');
  assert.equal(classify(opencode, ['{"type":"text","part":{"text":"hi"}}']).kind, 'ok');
});

test('account-level failures are "unavailable" on every agent, not crashes', () => {
  const oc = (msg, status) => `{"type":"error","error":{"name":"APIError","data":{"message":"${msg}","statusCode":${status}}}}`;
  assert.equal(classify(opencode, [oc('Upstream request failed: An active OpenCode Go subscription is required to use Go models.', 500)], 1).kind, 'unavailable');
  assert.equal(classify(opencode, [oc('nope', 401)], 1).kind, 'unavailable');
  assert.equal(classify(codex, ['{"type":"turn.failed","error":{"message":"401 Unauthorized"}}'], 1).kind, 'unavailable');
  assert.equal(classify(claude, ['{"type":"result","is_error":true,"result":"Invalid API key · Please run /login"}'], 1).kind, 'unavailable');
  assert.equal(classify(codex, ['{"type":"turn.failed","error":{"message":"segfault"}}'], 1).kind, 'crashed');
});

test('an agent that exits 0 without producing a result is transient (retried), a non-zero exit is a crash', () => {
  assert.equal(classify(claude, ['{"type":"system","subtype":"init","session_id":"s"}'], 0).kind, 'rate_limited');
  assert.equal(classify(claude, ['{"type":"system","subtype":"init","session_id":"s"}'], 1).kind, 'crashed');
  assert.equal(classify(codex, ['{"type":"thread.started","thread_id":"t"}'], 0).kind, 'rate_limited');
  assert.equal(classify(codex, ['{"type":"thread.started","thread_id":"t"}'], 1).kind, 'crashed');
});

test('E: a Claude run that finished successfully is ok even if a window was reported rejected', () => {
  const r = classify(claude, [
    '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":1791144600,"rateLimitType":"seven_day_opus"}}',
    '{"type":"result","is_error":false,"result":"done","total_cost_usd":0.1,"num_turns":1,"usage":{"input_tokens":1,"output_tokens":1}}',
  ], 0);
  assert.equal(r.kind, 'ok');
});

test('F: a Codex turn that completed is ok even after a non-fatal error event', () => {
  const r = classify(codex, [
    '{"type":"error","message":"stream disconnected, retrying"}',
    '{"type":"item.completed","item":{"type":"agent_message","text":"done"}}',
    '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}',
  ], 0);
  assert.equal(r.kind, 'ok');
  assert.equal(classify(codex, ['{"type":"turn.failed","error":{"message":"You\'ve hit your usage limit."}}'], 1).kind, 'usage_limit');
});

test('codex launch: the main checkout board is writable and network is on, in exec, resume and interactive', () => {
  const p = { model: 'gpt-6-luna' };
  for (const opts of [{ mode: 'headless' }, { mode: 'interactive' }, { mode: 'headless', resume: 'sess' }]) {
    const { args } = codex.launch(p, {}, 'go', { cwd: '/repo/.role-router/worktrees/TASK-001', repoRoot: '/repo', ...opts });
    const joined = args.join(' ');
    assert.match(joined, /sandbox_workspace_write\.writable_roots=\["\/repo\/\.role-router"\]/);
    assert.match(joined, /sandbox_workspace_write\.network_access=true/);
  }
});

// Antigravity (agy 1.5): fixtures are a real stream-json run and a real invalid-model error.
test('antigravity: real successful run is ok, with the joined final text, turns, tokens and conversation id', async () => {
  const { antigravity } = await import('../lib/agents/antigravity.mjs');
  const r = classify(antigravity, fixture('antigravity/ok.jsonl'));
  assert.equal(r.kind, 'ok');
  assert.match(r.summary, /^I have created the implementation plan/);
  assert.equal(r.turns, 1);
  assert.equal(r.tokens, 22920 + 302);
  assert.equal(r.sessionId, '306499ed-d102-4b9a-84a5-64ec2f79d22d');
  assert.match(r.tail, /implementation plan in \[implementation_plan\.md\]\(file:\/\/\/Users\/me\//);
});

test('antigravity: a bad model id is a crash (a config problem), not a limit', async () => {
  const { antigravity } = await import('../lib/agents/antigravity.mjs');
  const r = classify(antigravity, fixture('antigravity/invalid-model.jsonl'), 1);
  assert.equal(r.kind, 'crashed');
  assert.match(r.message, /invalid model selection/);
});

test('antigravity: a quota error pauses until the pool of the model that ran resets, from agy usage', async () => {
  const { antigravity } = await import('../lib/agents/antigravity.mjs');
  const now = () => new Date('2026-12-10T12:00:00Z');
  const usage = () => [
    { pool: 'Gemini Models', window: 'Five Hour Limit Remaining', remaining: 40, resetAt: new Date('2026-12-10T13:00:00Z') },
    { pool: 'Claude and GPT models', window: 'Weekly Limit Remaining', remaining: 30, resetAt: new Date('2026-12-17T07:52:15Z') },
    { pool: 'Claude and GPT models', window: 'Five Hour Limit Remaining', remaining: 0, resetAt: new Date('2026-12-10T12:52:15Z') },
  ];
  const run = (model, error) => {
    const c = antigravity.classifier(now, { usage });
    c.onLine(JSON.stringify({ event: 'init', conversation_id: 'c1', init: { model } }));
    c.onLine(JSON.stringify({ event: 'result', result: { conversation_id: 'c1', status: 'ERROR', response: '', error } }));
    return c.finish(1);
  };
  const claudePool = run('claude-opus-5-5-high', 'RESOURCE_EXHAUSTED: You have exhausted your quota for this model.');
  assert.equal(claudePool.kind, 'usage_limit');
  assert.equal(claudePool.resetAt.toISOString(), '2026-12-10T12:52:15.000Z');
  assert.equal(claudePool.sessionId, 'c1');
  // A reset time in the message wins over the usage table.
  assert.equal(run('gemini-4-carbon-low', 'Quota exceeded. Try again in 2 hours').resetAt.toISOString(), '2026-12-10T14:00:00.000Z');
  assert.equal(run('gemini-4-carbon-low', 'unauthenticated: not signed in').kind, 'unavailable');
  assert.equal(run('gemini-4-carbon-low', '429 Too Many Requests').kind, 'rate_limited');
});

test('antigravity: agy usage parsing and pool mapping', async () => {
  const { parseUsage, poolOf, poolResetAt } = await import('../lib/agents/antigravity.mjs');
  const rows = parseUsage('Gemini Models\tWeekly Limit Remaining\t90%\t2026-12-16T18:26:06Z\nGemini Models\tFive Hour Limit Remaining\t0%\t2026-12-10T13:30:12Z\nnoise line\n');
  assert.equal(rows.length, 2);
  assert.equal(rows[1].remaining, 0);
  assert.equal(poolOf('gemini-4-neon-high'), 'Gemini Models');
  assert.equal(poolOf('gemini-pro-orchestrator'), 'Gemini Models');
  assert.equal(poolOf('claude-sonnet-5-5-medium'), 'Claude and GPT models');
  assert.equal(poolResetAt(rows, 'gemini-4-neon-low').toISOString(), '2026-12-10T13:30:12.000Z');
  assert.equal(poolResetAt(rows, 'claude-opus-5-5-high'), null);
});

test('antigravity launch: headless streams JSON, skips prompts, and can write the main checkout board; resume uses --conversation', async () => {
  const { antigravity } = await import('../lib/agents/antigravity.mjs');
  const h = antigravity.launch({ model: 'gemini-4-carbon-low' }, {}, 'do it', { mode: 'headless', cwd: '/r/.worktrees/T1', repoRoot: '/r', addDirs: ['/other'] });
  assert.equal(h.command, 'agy');
  assert.deepEqual(h.args.slice(0, 4), ['-p', 'do it', '--output-format', 'stream-json']);
  for (const want of ['--dangerously-skip-permissions', '/r/.worktrees/T1', '/r/.role-router', '/other', 'gemini-4-carbon-low']) assert.ok(h.args.includes(want), want);
  const r = antigravity.launch({}, {}, 'go on', { mode: 'headless', cwd: '/r', repoRoot: '/r', resume: 'c1' });
  assert.deepEqual(r.args.slice(r.args.indexOf('--conversation'), r.args.indexOf('--conversation') + 2), ['--conversation', 'c1']);
  assert.ok(!r.args.includes('--model'), 'no model = the plan default');
  const i = antigravity.launch({ model: 'm' }, {}, 'hi', { mode: 'interactive', cwd: '/r' });
  assert.deepEqual(i.args.slice(-2), ['-i', 'hi']);
  assert.ok(!i.args.includes('--dangerously-skip-permissions'));
});

test('antigravity preflight: signed in when agy usage reports quota', async () => {
  const { antigravity } = await import('../lib/agents/antigravity.mjs');
  const ok = antigravity.preflight({}, {}, { installed: () => null, runner: () => ({ status: 0, stdout: 'Gemini Models\tWeekly Limit Remaining\t90%\t2026-12-16T18:26:06Z\n' }) });
  assert.equal(ok, null);
  const out = antigravity.preflight({}, {}, { installed: () => null, runner: () => ({ status: 1, stdout: '' }) });
  assert.match(out, /not signed in/);
  assert.match(antigravity.preflight({}, {}, { installed: () => 'agy is not installed or not executable' }), /not installed/);
});

// Review of PR #10: no guessed pool, no week-long pause from a stale reading, honest exit messages.
test('antigravity: an unknown model has no pool, and a pool with no used-up window gives no reset (cooldown applies)', async () => {
  const { antigravity, poolOf, poolResetAt } = await import('../lib/agents/antigravity.mjs');
  assert.equal(poolOf(undefined), null);
  assert.equal(poolOf('Orchestrator (Neon)'), 'Gemini Models');
  const rows = [{ pool: 'Gemini Models', window: 'Weekly Limit Remaining', remaining: 5, resetAt: new Date('2026-12-16T18:26:06Z') }];
  assert.equal(poolResetAt(rows, 'gemini-4-neon-high'), null);
  assert.equal(poolResetAt(rows, undefined), null);
  const c = antigravity.classifier(() => new Date('2026-12-10T12:00:00Z'), { usage: () => rows });
  c.onLine(JSON.stringify({ event: 'init', conversation_id: 'c2', init: { model: 'gemini-4-neon-high' } }));
  c.onLine(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'quota exhausted' } }));
  const r = c.finish(1);
  assert.equal(r.kind, 'usage_limit');
  assert.equal(r.resetAt, undefined);
});

test('antigravity: a SUCCESS result with a non-zero exit says so', async () => {
  const { antigravity } = await import('../lib/agents/antigravity.mjs');
  const c = antigravity.classifier();
  c.onLine(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'done' } }));
  const r = c.finish(2);
  assert.equal(r.kind, 'crashed');
  assert.equal(r.message, 'agy reported success but exited 2');
});
