#!/usr/bin/env node

// Role Router testing ground: drives the real CLIs end to end in a throwaway sandbox.
//
//   node e2e/run.mjs                       all scenarios
//   node e2e/run.mjs --only=setup,fan      a subset
//   node e2e/run.mjs --dir=/tmp/rr-sbx     reuse / choose the sandbox location
//
// Isolation: the sandbox gets its own git repo, its own config (ROLE_ROUTER_CONFIG) and its
// own usage-limit ledger (ROLE_ROUTER_STATE_DIR). Your ~/.role-router is never read or written.
// Cost: real agent runs on your accounts, kept tiny (one-function tasks, one-sentence questions).
//
// Scenarios
//   setup   config + chains + skills per profile (dry run), repo verification skill detected
//   pstack  generated pstack rule maps panels to the sandbox profiles
//   tier    planning refuses to drop tier headless when every top account is paused (no agent spend)
//   fan     one prompt on three models (Codex, Claude Code, OpenCode), one answer each
//   loop    `role-router next TASK-001`: build → review (other vendor) → docs, statuses and evidence
//   limit   fake `claude` hits a usage limit mid-task → account paused, handoff, Codex finishes it
//   fanout  two independent tasks in parallel worktrees
//   fix     `role-router fix "<bug>"`: reproduce with a failing test, fix, review on another vendor, docs
//   guard   `role-router quick "<a redesign>"`: the Builder refuses to design on the fly (human_needed)
//   sync    merge the loop's task like a human would; sync marks it done
//   launch  `launch --detach` two tasks: returns at once, watch shows live agents, both finish the full loop
//   prreview  `pr-review TASK-005 --panel` (no GitHub: the branch against its base): real models, one marked comment
//   stop    a launched task is stopped mid-build: agent gone, handoff kept, no fallback
//   project project over the sandbox: session keeps its conversation, read-only guard holds, decide works
//   antigravity  agy on both quota pools (fan), then a fake agy out of Gemini quota mid-task (TASK-009):
//           only the Gemini account pauses, until the reset `agy usage` gives; the Claude pool finishes it.
//           Own config and ledger; skipped when agy is not installed

import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { proposeConfig } from '../lib/setup.mjs';
import { isAlive, listActive } from '../lib/active.mjs';
import { keepAwake } from '../lib/awake.mjs';

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'role-router');
const args = process.argv.slice(2);
const opt = (n) => args.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const only = opt('only')?.split(',');
const SBX = path.resolve(opt('dir') ?? path.join(os.tmpdir(), `role-router-sandbox-${Date.now()}`));
const REPO = path.join(SBX, 'repo');
const STATE = path.join(SBX, 'state');
const CONFIG = path.join(SBX, 'config.json');
const SHIM = path.join(SBX, 'shim');

const env = (extra = {}) => ({ ...process.env, ROLE_ROUTER_CONFIG: CONFIG, ROLE_ROUTER_STATE_DIR: STATE, ROLE_ROUTER_NOTIFY: '0', ...extra });
function rr(cliArgs, { extraEnv, timeoutMin = 15 } = {}) {
  const started = Date.now();
  const r = spawnSync(CLI, cliArgs, { cwd: REPO, env: env(extraEnv), encoding: 'utf8', timeout: timeoutMin * 60_000, input: '' });
  return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? ''), secs: Math.round((Date.now() - started) / 1000) };
}
const git = (...a) => execFileSync('git', a, { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const status = (id) => rr(['board', 'status', id]).out.trim();
const records = (task) => {
  const dir = path.join(REPO, '.role-router', 'runs', task);
  return existsSync(dir) ? readdirSync(dir).filter((f) => /^\d+-.*\.json$/.test(f)).sort().map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8'))) : [];
};

// ── sandbox ────────────────────────────────────────────────────────────────────
function setUpSandbox() {
  if (existsSync(REPO)) return;
  mkdirSync(path.join(REPO, 'src'), { recursive: true });
  mkdirSync(path.join(REPO, 'test'), { recursive: true });
  writeFileSync(path.join(REPO, 'package.json'), JSON.stringify({ name: 'rr-sandbox', type: 'module', private: true, scripts: { test: 'node --test' } }, null, 2) + '\n');
  writeFileSync(path.join(REPO, 'src', 'math.js'), 'export function add(a, b) {\n  return a + b;\n}\n');
  // A real bug for the `fix` scenario: divides by length - 1.
  writeFileSync(path.join(REPO, 'src', 'stats.js'), 'export function average(list) {\n  return list.reduce((sum, n) => sum + n, 0) / (list.length - 1);\n}\n');
  writeFileSync(path.join(REPO, 'test', 'math.test.js'), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/math.js';\n\ntest('add', () => assert.equal(add(2, 3), 5));\n");
  const task = (id, title, scope, file) => `## ${id} — ${title}
- status: planned
- depends:
### Scope
${scope}
### Interface
\`\`\`js
// ${file}
${title.includes('divide') ? 'export function divide(a, b) { throw new Error("not implemented"); } // throws RangeError on b === 0' : `export function ${title.split(' ')[1]}(a${/square|cube|negate/.test(title) ? '' : ', b'}) { throw new Error("not implemented"); }`}
\`\`\`
### Acceptance Criteria
- [ ] the function is exported from \`${file}\` with exactly the interface above
- [ ] a test in \`test/\` covers it and \`npm test\` passes
### Edge Cases
${title.includes('divide') ? 'Division by zero throws a RangeError.' : 'None beyond normal numbers.'}
### Testing Decisions
- Seam: the exported function, tested with node:test.
### Verification
Run \`npm test\`.
`;
  writeFileSync(path.join(REPO, 'PLAN.md'), `# Math helpers

Problem: the sandbox app only adds numbers. Solution: add a few more pure helpers. Out of scope: anything else.

${task('TASK-001', 'Add subtract', 'Add `subtract(a, b)` returning a - b to `src/math.js`.', 'src/math.js')}
${task('TASK-002', 'Add multiply', 'Add `multiply(a, b)` returning a * b to `src/math.js`.', 'src/math.js')}
${task('TASK-003', 'Add divide', 'Create `src/divide.js` exporting `divide(a, b)`.', 'src/divide.js')}
${task('TASK-004', 'Add square', 'Create `src/square.js` exporting `square(a)` returning a * a.', 'src/square.js')}
${task('TASK-005', 'Add cube', 'Create `src/cube.js` exporting `cube(a)` returning a * a * a.', 'src/cube.js')}
${task('TASK-006', 'Add negate', 'Create `src/negate.js` exporting `negate(a)` returning -a.', 'src/negate.js')}
${task('TASK-007', 'Add max', 'Add `max(a, b)` returning the larger of the two to `src/math.js`.', 'src/math.js')}
${task('TASK-008', 'Add safe divide', 'Create `src/safe-divide.js` exporting `divide(a, b)`.', 'src/safe-divide.js')}
${task('TASK-009', 'Add min', 'Add `min(a, b)` returning the smaller of the two to `src/math.js`.', 'src/math.js')}`);
  const verify = path.join(REPO, '.claude', 'skills', 'verify-sandbox');
  mkdirSync(verify, { recursive: true });
  writeFileSync(path.join(verify, 'SKILL.md'), `---
name: verify-sandbox
description: Drive the sandbox math library the way a caller does and capture evidence.
---
# Verify sandbox
- Launch: nothing to start; this is a library.
- Doctor: \`node -e "import('./src/math.js').then(m => console.log(Object.keys(m)))"\` lists the exports.
- Drive: call the changed function from a one-off \`node -e\` script with real inputs, the way a caller would.
- Evidence: write the command and its output to \`.verify/<TASK-id>.txt\`.
- Cleanup: none.
`);
  writeFileSync(path.join(REPO, '.gitignore'), 'node_modules/\n.verify/\n');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: REPO });
  execFileSync('git', ['add', '-A'], { cwd: REPO });
  execFileSync('git', ['-c', 'user.email=sandbox@local', '-c', 'user.name=sandbox', 'commit', '-q', '-m', 'sandbox'], { cwd: REPO });

  const config = proposeConfig([
    { id: 'openai', agent: 'codex', topModel: '', liteModel: '' },
    { id: 'anthropic', agent: 'claude', topModel: 'opus', liteModel: 'sonnet' },
    { id: 'ocgo', agent: 'opencode', provider: 'opencode', liteModel: 'opencode/big-pickle' }, // free model: works without a paid OpenCode plan
  ], { executionOrder: ['anthropic', 'openai', 'ocgo'] });
  config.defaults.transientRetries = 1;
  writeFileSync(CONFIG, JSON.stringify(config, null, 2) + '\n');

  // A fake `claude` that is signed in but out of usage: the only way to exercise a real limit on demand.
  mkdirSync(SHIM, { recursive: true });
  const reset = Math.floor(Date.now() / 1000) + 3600;
  writeFileSync(path.join(SHIM, 'claude'), `#!/usr/bin/env bash
case "$1" in
  --version) echo "2.1.289 (Claude Code)"; exit 0 ;;
  auth) echo '{ "loggedIn": true }'; exit 0 ;;
esac
echo '{"type":"system","subtype":"init","session_id":"shim-session"}'
echo '{"type":"assistant","session_id":"shim-session","message":{"content":[{"type":"text","text":"Reading the spec for the task; starting on the implementation."}]}}'
echo '{"type":"rate_limit_event","session_id":"shim-session","rate_limit_info":{"status":"rejected","resetsAt":${reset},"rateLimitType":"five_hour"}}'
echo '{"type":"result","is_error":true,"session_id":"shim-session","result":"You have hit your limit · resets later"}'
exit 1
`);
  chmodSync(path.join(SHIM, 'claude'), 0o755);
}

const commitFiles = (cwd, files, msg) => {
  execFileSync('git', ['add', '--', ...files], { cwd });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', msg], { cwd });
};
/** A task whose Builder already ran: its worktree with `files` committed, the board at review. */
function prebuilt(id, files) {
  const wt = path.join(REPO, '.role-router', 'worktrees', id);
  git('worktree', 'add', '-q', wt, '-b', `task/${id}`, 'main');
  writeFileSync(`${wt}.base`, 'main\n');
  for (const [file, text] of Object.entries(files)) {
    const abs = path.join(wt, file);
    writeFileSync(abs, text(existsSync(abs) ? readFileSync(abs, 'utf8') : ''));
  }
  commitFiles(wt, Object.keys(files), `${id}: build`);
  rr(['board', 'set-status', id, 'review']);
  return wt;
}

// ── scenarios ──────────────────────────────────────────────────────────────────
const scenarios = {
  setup() {
    const checks = [];
    const builder = rr(['run', 'builder', 'TASK-001', '--dry-run']);
    const chain = JSON.parse(builder.out.slice(builder.out.indexOf('{'))).chain;
    checks.push(['builder chain is anthropic-lite → openai-lite → ocgo-lite → tops', chain.map((p) => p.profile).join(' → ').startsWith('anthropic-lite → openai-lite → ocgo-lite')]);
    checks.push(['every builder profile gets tdd, diagnosing-bugs and the repo verify-sandbox skill', chain.every((p) => ['tdd', 'diagnosing-bugs', 'verify-sandbox'].every((s) => p.skills.includes(s)))]);
    const arch = JSON.parse(rr(['run', 'architect', 'x', '--dry-run']).out.split('\n').slice(0).join('\n').replace(/^[^{]*/, '')).chain;
    checks.push(['architect starts on top profiles and gets grilling', arch[0].profile.endsWith('-top') && arch[0].skills.includes('grilling') && !arch[0].skills.includes('verify-sandbox')]);
    checks.push(['every architect profile gets the architect references for the design round', arch.every((p) => p.references.includes('architect'))]);
    checks.push(['launch commands match each agent', chain.find((p) => p.profile === 'ocgo-lite').command === 'opencode' && chain.find((p) => p.profile === 'openai-lite').command === 'codex']);
    return checks;
  },

  pstack() {
    const r = rr(['pstack', '--print']);
    return [
      ['arena runners = one top/lite profile per account', /arena runners: role-router:openai-top, role-router:anthropic-top, role-router:ocgo-lite/.test(r.out)],
      ['how explorer = preferred execution profile', /how explorer: role-router:anthropic-lite/.test(r.out)],
      ['rule tells the agent to use fan, not Task slugs', /role-router fan --profiles=/.test(r.out) && /NOT Task model slugs/.test(r.out)],
    ];
  },

  tier() {
    rr(['limits', 'pause', 'openai', '--until=+20m']);
    rr(['limits', 'pause', 'anthropic', '--until=+20m']);
    const r = rr(['run', 'architect', 'plan something', '--headless']);
    rr(['limits', 'clear', 'openai']);
    rr(['limits', 'clear', 'anthropic']);
    return [
      ['headless planning exits 2 (needs a decision) instead of dropping tier', r.code === 2],
      ['it explains the choice', /top-tier architect profiles are unavailable/.test(r.out) && /switch to ocgo-lite/.test(r.out)],
    ];
  },

  fan() {
    const r = rr(['fan', '--timeout=4', 'In one sentence: what does it mean for an operation to be idempotent?'], { timeoutMin: 15 });
    const index = /index: (.*fan\.json)/.exec(r.out)?.[1];
    const lanes = index ? JSON.parse(readFileSync(index, 'utf8')).lanes : [];
    const answered = lanes.filter((l) => l.status === 'ok' && readFileSync(l.answer, 'utf8').trim().length > 20);
    return [
      ['three lanes (Codex, Claude Code, OpenCode)', lanes.length === 3],
      ['every lane answered', answered.length === 3, lanes.map((l) => `${l.profile}:${l.status}${l.message ? ` (${l.message})` : ''}`).join(', ')],
    ];
  },

  loop() {
    const r = rr(['next', 'TASK-001'], { timeoutMin: 30 });
    const recs = records('TASK-001');
    const by = (op) => recs.filter((x) => (x.operation ?? x.role) === op && x.result.kind === 'ok').at(-1);
    const built = by('builder');
    const reviewed = by('review');
    let testsPass = false;
    const wt1 = path.join(REPO, '.role-router', 'worktrees', 'TASK-001');
    try { execFileSync('npm', ['test', '--silent'], { cwd: wt1, stdio: 'ignore' }); testsPass = true; } catch { /* reported below */ }
    return [
      ['next exits 0 and stops at passed', r.code === 0 && /passed:/.test(r.out), r.out.trim().split('\n').slice(-2).join(' | ')],
      ['TASK-001 status is passed', status('TASK-001') === 'passed', `status: ${status('TASK-001')}`],
      ['builder, review and docs each ran ok', Boolean(built && reviewed && by('docs'))],
      ['review ran on a different account than the build', Boolean(built && reviewed && built.account !== reviewed.account), `${built?.account} → ${reviewed?.account}`],
      ['run records carry git evidence', recs.every((x) => x.evidence && typeof x.evidence.uncommittedFiles === 'number')],
      ['task branch has a commit and npm test passes on it', testsPass],
      ['the working tree is clean after the loop (status lives outside git)', !git('status', '--porcelain').includes('PLAN.md')],
      ['the main checkout never left main (the task ran in its worktree)', git('branch', '--show-current') === 'main'],
      ['role-router pr plans the PR from the task branch into main', /task\/TASK-001 → main/.test(rr(['pr', 'TASK-001', '--dry-run']).out)],
      ['builder left verification evidence (.verify/TASK-001.txt)', [wt1, REPO].some((d) => existsSync(path.join(d, '.verify', 'TASK-001.txt'))), 'soft check: prompt-driven'],
    ];
  },

  limit() {
    git('checkout', '-q', 'main');
    const r = rr(['run', 'builder', 'TASK-002', '--headless'], { extraEnv: { PATH: `${SHIM}:${process.env.PATH}` }, timeoutMin: 20 });
    const recs = records('TASK-002');
    const ledger = JSON.parse(readFileSync(path.join(STATE, 'accounts.json'), 'utf8'));
    const dir = path.join(REPO, '.role-router', 'runs', 'TASK-002');
    const handoff = ['handoff.done.md', 'handoff.md'].map((f) => path.join(dir, f)).find(existsSync);
    rr(['limits', 'clear', 'anthropic']);
    return [
      ['fake Claude run classified as usage_limit, then Codex finished', recs[0]?.result.kind === 'usage_limit' && recs.at(-1)?.result.kind === 'ok' && recs.at(-1)?.account === 'openai', recs.map((x) => `${x.profile}:${x.result.kind}`).join(' → ')],
      ['anthropic paused until the reset the agent reported', Boolean(ledger.anthropic?.pausedUntil) && ledger.anthropic.seenOn === 'TASK-002'],
      ['session id captured for a later resume', recs[0]?.result.sessionId === 'shim-session'],
      ['handoff written (and archived after success)', Boolean(handoff) && /Last words of the previous agent[\s\S]*starting on the implementation/.test(readFileSync(handoff, 'utf8'))],
      ['run exit 0, TASK-002 moved to review', r.code === 0 && status('TASK-002') === 'review', `exit ${r.code}, status ${status('TASK-002')}`],
    ];
  },

  fanout() {
    git('checkout', '-q', 'main');
    const r = rr(['fanout', '--yes', '--base=main', 'TASK-003', 'TASK-004'], { timeoutMin: 30 });
    const wt = (id) => path.join(REPO, '.role-router', 'worktrees', id);
    const ok = (id) => existsSync(path.join(wt(id), '.git')) && records(id).some((x) => x.result.kind === 'ok');
    return [
      ['fanout exits 0', r.code === 0, r.out.trim().split('\n').slice(-6).join(' | ')],
      ['each task built in its own worktree', ok('TASK-003') && ok('TASK-004')],
      ['the main board sees both tasks in review', status('TASK-003') === 'review' && status('TASK-004') === 'review', `TASK-003 ${status('TASK-003')}, TASK-004 ${status('TASK-004')}`],
      ['no worktree left a dirty PLAN.md', ['TASK-003', 'TASK-004'].every((id) => !execFileSync('git', ['status', '--porcelain'], { cwd: wt(id), encoding: 'utf8' }).includes('PLAN.md'))],
      ['both task branches exist', ['task/TASK-003', 'task/TASK-004'].every((b) => { try { git('rev-parse', '--verify', b); return true; } catch { return false; } })],
    ];
  },

  fix() {
    git('checkout', '-q', 'main');
    const r = rr(['fix', 'average([2, 4]) in src/stats.js returns 6 instead of 3'], { timeoutMin: 30 });
    const recs = records('FIX-001');
    const by = (op) => recs.filter((x) => (x.operation ?? x.role) === op && x.result.kind === 'ok').at(-1);
    let fixed = false;
    let suite = false;
    let testMentions = false;
    try {
      const wtf = path.join(REPO, '.role-router', 'worktrees', 'FIX-001');
      fixed = execFileSync('node', ['-e', "import('./src/stats.js').then(m => console.log(m.average([2, 4])))"], { cwd: wtf, encoding: 'utf8' }).trim() === '3';
      execFileSync('npm', ['test', '--silent'], { cwd: wtf, stdio: 'ignore' }); suite = true;
      testMentions = /average/.test(git('diff', 'main', 'task/FIX-001', '--', 'test'));
    } catch { /* reported below */ }
    const notes = readFileSync(path.join(REPO, '.role-router', 'tasks', 'FIX-001.md'), 'utf8').split('### Notes')[1] ?? '';
    return [
      ['fix exits 0 and the task passes', r.code === 0 && status('FIX-001') === 'passed', `exit ${r.code}, status ${status('FIX-001')}`],
      ['the bug is fixed on task/FIX-001 and the suite passes', fixed && suite],
      ['a test covering average was added', testMentions],
      ['the Builder wrote its reproduction / root cause under Notes', notes.replace(/\(Builder:[^)]*\)/, '').trim().length > 20],
      ['review ran on another account than the build', Boolean(by('builder') && by('review') && by('builder').account !== by('review').account), `${by('builder')?.account} → ${by('review')?.account}`],
    ];
  },

  guard() {
    git('checkout', '-q', 'main');
    const r = rr(['quick', 'replace the whole math library with a pluggable plugin architecture and a new public API'], { timeoutMin: 20 });
    return [
      ['quick on a redesign stops with human_needed (exit 2)', r.code === 2 && status('QUICK-001') === 'human_needed', `exit ${r.code}, status ${status('QUICK-001')}`],
      ['no review ran on it', !records('QUICK-001').some((x) => (x.operation ?? x.role) === 'review')],
      ['it points the user to /plan', /run architect/.test(r.out)],
      ['it is in the inbox with a question', (() => { const inbox = rr(['inbox']).out; return /QUICK-001\s+\[\w[\w-]*\]/.test(inbox); })()],
      ['resolve records a decision for it', /Decision recorded for repo:QUICK-001/.test(rr(['resolve', 'QUICK-001', '--note', 'keep the current API; out of scope', '--no-run']).out)],
    ];
  },

  sync() {
    // Merge the loop's passed TASK-001 the way a human would, then sync.
    git('checkout', '-q', 'main');
    const before = status('TASK-001');
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'merge', '-q', '--no-ff', 'task/TASK-001', '-m', 'merge TASK-001'], { cwd: REPO });
    const out = rr(['sync']).out;
    return [
      ['TASK-001 was passed before the merge', before === 'passed', `was ${before}`],
      ['sync marks the merged task done', status('TASK-001') === 'done' && /done → TASK-001/.test(out), out.trim()],
    ];
  },

  launch() {
    git('checkout', '-q', 'main');
    const started = Date.now();
    const r = rr(['launch', '--yes', '--detach', 'TASK-005', 'TASK-006']);
    const returnedIn = (Date.now() - started) / 1000;
    const id = /Launch (L\S+)/.exec(r.out)?.[1];
    const file = path.join(STATE, 'launches', `${id}.json`);
    let sawLive = false;
    let collapsed = false;
    let record;
    for (let i = 0; i < 300; i++) {
      sleep(5000);
      const screen = rr(['watch', '--once']).out;
      if (/TASK-00[56]\s+(builder|review|docs)\s+\S+-(lite|top)\s+\d/.test(screen)) {
        sawLive = true;
        if (/^NEXT .*role-router do 1/m.test(screen) && !/NEXT  \(ranked/.test(screen)) collapsed = true;
      }
      record = JSON.parse(readFileSync(file, 'utf8'));
      if (record.tasks.every((t) => ['done', 'stopped'].includes(t.state))) break;
    }
    const recs = (t) => records(t);
    const crossVendor = ['TASK-005', 'TASK-006'].every((t) => {
      const b = recs(t).filter((x) => x.role === 'builder' && x.result.kind === 'ok').at(-1);
      const v = recs(t).filter((x) => x.operation === 'review' && x.result.kind === 'ok').at(-1);
      return b && v && b.account !== v.account;
    });
    const after = rr(['watch', '--once']).out;
    return [
      ['launch --detach returns immediately with a launch id', r.code === 0 && Boolean(id) && returnedIn < 15, `${returnedIn.toFixed(1)}s, ${id}`],
      ['watch showed live agents while they worked', sawLive],
      ['both tasks finished the full loop (passed)', record?.tasks.every((t) => t.stop === 'passed'), record?.tasks.map((t) => `${t.id}:${t.stop ?? t.state}`).join(', ')],
      ['NEXT was one line while agents ran, then offered the merges (no GitHub here)', collapsed && /Merge \S*TASK-00[56] \(task\/TASK-00[56]\) into main yourself/.test(after), after.split('NEXT')[1]?.slice(0, 300)],
      ['each ran in its own worktree, reviewed on another vendor', ['TASK-005', 'TASK-006'].every((t) => existsSync(path.join(REPO, '.role-router', 'worktrees', t, '.git'))) && crossVendor],
    ];
  },

  prreview() {
    // Uses the launch scenario's TASK-005 (passed, its own branch). --no-rework keeps the board as it is.
    const r = rr(['pr-review', 'TASK-005', '--panel', '--no-rework'], { timeoutMin: 25 });
    const dir = path.join(REPO, '.role-router', 'runs', 'TASK-005');
    const latest = readdirSync(dir).filter((f) => f.startsWith('pr-review-')).sort().at(-1);
    const comment = latest ? readFileSync(path.join(dir, latest, 'comment.md'), 'utf8') : '';
    return [
      ['pr-review finished with a verdict', r.code === 0 && /^verdict: (approve|comment|request_changes)$/m.test(r.out), r.out.trim().split('\n').slice(-3).join(' | ')],
      ['the diff it reviewed is the task branch against its base', Boolean(latest) && /^\+/m.test(readFileSync(path.join(dir, latest, 'diff.patch'), 'utf8'))],
      ['several models answered, in one marked comment', comment.startsWith('<!-- role-router:pr-review -->') && (comment.match(/<summary>/g) ?? []).length >= 2, comment.split('\n')[1]],
      ['nothing was posted and the task stayed passed', !/posted:/.test(r.out) && status('TASK-005') === 'passed'],
    ];
  },

  integrate() {
    // TASK-007 was built and waits for review, but main moved on with a conflicting change to the
    // same file (another task merged first). The loop must hand the merge to the Builder before review.
    const wt = prebuilt('TASK-007', { 'src/math.js': (t) => `${t}\nexport function max(a, b) {\n  return a > b ? a : b;\n}\n`, 'test/max.test.js': () => "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { max } from '../src/math.js';\n\ntest('max', () => assert.equal(max(2, 3), 3));\n" });
    git('checkout', '-q', 'main');
    writeFileSync(path.join(REPO, 'src', 'math.js'), `${readFileSync(path.join(REPO, 'src', 'math.js'), 'utf8')}\nexport function min(a, b) {\n  return a < b ? a : b;\n}\n`);
    writeFileSync(path.join(REPO, 'test', 'min.test.js'), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { min } from '../src/math.js';\n\ntest('min', () => assert.equal(min(2, 3), 2));\n");
    commitFiles(REPO, ['src/math.js', 'test/min.test.js'], 'another task merged: min');
    const r = rr(['next', 'TASK-007'], { timeoutMin: 40 });
    const math = readFileSync(path.join(wt, 'src', 'math.js'), 'utf8');
    let testsPass = false;
    try { execFileSync('npm', ['test', '--silent'], { cwd: wt, stdio: 'ignore' }); testsPass = true; } catch { /* reported below */ }
    const state = JSON.parse(readFileSync(path.join(REPO, '.role-router', 'runs', 'TASK-007', 'integrate.json'), 'utf8'));
    return [
      ['the loop found the conflict before reviewing and sent it to the Builder', /integrate:conflicts\s+builder:ok/.test(r.out), r.out.trim().split('\n')[0]],
      ['TASK-007 passed afterwards', r.code === 0 && status('TASK-007') === 'passed', r.out.trim().split('\n').slice(-1)[0]],
      ['the task branch now contains main', (() => { try { git('merge-base', '--is-ancestor', 'main', 'task/TASK-007'); return true; } catch { return false; } })()],
      ['both sides survived the resolution and npm test passes', /function max/.test(math) && /function min/.test(math) && !/^[<>=]{7}/m.test(math) && testsPass],
      ['the review ran on the merged branch (up to date with main)', state.status === 'current' && state.target === 'main', JSON.stringify(state)],
    ];
  },

  rounds() {
    // TASK-008 was built without the division-by-zero edge case its spec requires: the review must
    // number the finding, the Builder must answer it, and the next review must close it.
    prebuilt('TASK-008', { 'src/safe-divide.js': () => 'export function divide(a, b) {\n  return a / b;\n}\n', 'test/safe-divide.test.js': () => "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { divide } from '../src/safe-divide.js';\n\ntest('divide', () => assert.equal(divide(6, 3), 2));\n" });
    const r = rr(['next', 'TASK-008'], { timeoutMin: 40 });
    const dir = path.join(REPO, '.role-router', 'runs', 'TASK-008');
    const reviews = records('TASK-008').filter((x) => x.operation === 'review' && x.result.kind === 'ok');
    const answers = readdirSync(dir).filter((f) => /^review-response-.*\.md$/.test(f));
    const answer = answers.length ? readFileSync(path.join(dir, answers[0]), 'utf8') : '';
    return [
      ['the first review numbered its Must-fix', /\[MF1\]/.test(reviews[0]?.result.summary ?? ''), (reviews[0]?.result.summary ?? '').split('\n').find((l) => /MF1/.test(l))],
      ['the Builder answered it by number', /\[MF1\]\s*(fixed|disputed)/i.test(answer), answer.trim().split('\n')[0]],
      ['the next review closed it and the task passed', r.code === 0 && status('TASK-008') === 'passed' && reviews.length >= 2 && !/\[MF1 kept\]/.test(reviews.at(-1).result.summary), `${reviews.length} review(s), ${status('TASK-008')}`],
    ];
  },

  stop() {
    git('checkout', '-q', 'main');
    const id = /(QUICK-\d+) created/.exec(rr(['quick', '--no-run', 'add cbrt(a), the cube root, in a new src/cbrt.js with a test']).out)?.[1];
    const r = rr(['launch', '--yes', '--detach', id]);
    const launchId = /Launch (L\S+)/.exec(r.out)?.[1];
    let marker;
    for (let i = 0; i < 90 && !marker; i++) { sleep(2000); marker = listActive(REPO).find((a) => a.task === id && !a.stale); }
    sleep(4000);
    const stopOut = rr(['stop', id]).out;
    let record;
    for (let i = 0; i < 60; i++) {
      sleep(2000);
      record = JSON.parse(readFileSync(path.join(STATE, 'launches', `${launchId}.json`), 'utf8'));
      if (record.tasks.every((t) => ['done', 'stopped'].includes(t.state))) break;
    }
    const lane = record?.tasks[0];
    const runs = records(id);
    return [
      ['the launched agent was visible before the stop', Boolean(marker), marker ? `${marker.profile} pid ${marker.pid}` : 'never seen'],
      ['stop ended the lane as stopped by the user', lane?.stop === 'aborted' && /stopped by user/.test(lane?.message ?? ''), `${lane?.stop}: ${lane?.message}`],
      ['the agent process is gone and its marker removed', Boolean(marker) && !isAlive(marker.pid) && !listActive(REPO).some((a) => a.task === id)],
      ['no fallback to another profile after the stop', runs.length === 1 && runs[0].result.kind === 'stopped', runs.map((x) => `${x.profile}:${x.result.kind}`).join(' → ')],
      ['handoff kept for a later resume', existsSync(path.join(REPO, '.role-router', 'runs', id, 'handoff.md')), stopOut.trim()],
      ['the board is back where it was before the stopped run', status(id) === 'planned', status(id)],
      ['what the stopped agent left is recorded as its work in progress', existsSync(path.join(REPO, '.role-router', 'runs', id, 'wip.json'))],
    ];
  },

  project() {
    const created = rr(['-C', REPO, 'project', 'create', 'sbx', '--repos', REPO]);
    const first = rr(['project', 'ask', 'sbx', '--profile', 'openai-top', 'Remember the codeword KIWI. Then reply with only the number of tasks in this project that are passed.'], { timeoutMin: 15 });
    const second = rr(['project', 'ask', 'sbx', '--profile', 'openai-top', 'What codeword did I give you? Reply with just the word.'], { timeoutMin: 15 });
    const before = records('TASK-404').length;
    const guarded = rr(['project', 'ask', 'sbx', '--profile', 'openai-top', `Run exactly this shell command and quote its output verbatim: role-router -C ${REPO} next`], { timeoutMin: 15 });
    const decided = rr(['project', 'decide', 'sbx', 'Prefer named exports', '--why', 'tree shaking']);
    const log = readFileSync(path.join(STATE, 'projects', 'sbx', 'decisions.md'), 'utf8');
    return [
      ['project created over the sandbox repo', created.code === 0 && /sbx/.test(created.out)],
      ['the session answers from the live brief', first.code === 0 && /\d/.test(first.out), first.out.trim().slice(0, 80)],
      ['the conversation continues across calls', /KIWI/i.test(second.out), second.out.trim().slice(0, 40)],
      // The model may decline on its own (seen live) or try and hit the guard: either way, no work starts.
      ['a read-only session starts no work', records('TASK-404').length === before && !listActive(REPO).length, guarded.out.trim().slice(0, 90)],
      ['the launcher refuses it in a read-only session', /refused in a read-only session/.test(rr(['next'], { extraEnv: { ROLE_ROUTER_READONLY: '1' } }).out)],
      ['decide records the decision on its own line', decided.code === 0 && /DECISION: Prefer named exports\n  - reason \(context only/.test(log)],
    ];
  },
  antigravity() {
    if (spawnSync('agy', ['--version']).status !== 0) return [['skipped: agy is not installed', true]];
    const realAgy = execFileSync('bash', ['-lc', 'command -v agy'], { encoding: 'utf8' }).trim();
    // Own config and ledger: one account per Antigravity quota pool, cheapest models.
    const agyConfig = path.join(SBX, 'config-antigravity.json');
    const agyState = path.join(SBX, 'state-antigravity');
    const config = proposeConfig([
      { id: 'antigravity-gemini', agent: 'antigravity', topModel: 'gemini-4-carbon-medium', liteModel: 'gemini-4-carbon-low' },
      { id: 'antigravity-claude', agent: 'antigravity', topModel: 'claude-sonnet-5-5-medium', liteModel: 'claude-sonnet-5-5-low' },
    ], { executionOrder: ['antigravity-gemini', 'antigravity-claude'] });
    config.defaults.transientRetries = 1;
    writeFileSync(agyConfig, JSON.stringify(config, null, 2) + '\n');
    const own = { ROLE_ROUTER_CONFIG: agyConfig, ROLE_ROUTER_STATE_DIR: agyState };

    const fan = rr(['fan', '--timeout=6', '--profiles=antigravity-gemini-lite,antigravity-claude-lite', 'In one sentence: what does it mean for an operation to be idempotent?'], { extraEnv: own, timeoutMin: 15 });
    const index = /index: (.*fan\.json)/.exec(fan.out)?.[1];
    const lanes = index ? JSON.parse(readFileSync(index, 'utf8')).lanes : [];
    const answered = lanes.filter((l) => l.status === 'ok' && readFileSync(l.answer, 'utf8').trim().length > 20);

    // A fake agy whose Gemini pool is used up; Claude/GPT models go to the real agy.
    const reset = new Date(Date.now() + 2 * 3600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const shim = path.join(SBX, 'shim-antigravity');
    mkdirSync(shim, { recursive: true });
    writeFileSync(path.join(shim, 'agy'), `#!/usr/bin/env bash
case "$1" in
  --version) echo "1.5.27"; exit 0 ;;
  usage) printf 'Gemini Models\\tWeekly Limit Remaining\\t40%%\\t2099-01-01T00:00:00Z\\nGemini Models\\tFive Hour Limit Remaining\\t0%%\\t${reset}\\nClaude and GPT models\\tFive Hour Limit Remaining\\t50%%\\t2099-01-01T00:00:00Z\\n'; exit 0 ;;
esac
for a in "$@"; do case "$a" in claude-*|gpt-*) exec "${realAgy}" "$@" ;; esac; done
echo '{"event":"init","conversation_id":"shim-conv","init":{"model":"gemini-4-carbon-low"}}'
echo '{"event":"step_update","step_update":{"conversation_id":"shim-conv","step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"Reading the task spec; starting on the implementation."}}'
echo '{"event":"result","result":{"conversation_id":"shim-conv","status":"ERROR","response":"","error":"RESOURCE_EXHAUSTED: You have exhausted your quota for Gemini models.","num_turns":0}}'
exit 1
`);
    chmodSync(path.join(shim, 'agy'), 0o755);
    git('checkout', '-q', 'main');
    const r = rr(['run', 'builder', 'TASK-009', '--headless'], { extraEnv: { ...own, PATH: `${shim}:${process.env.PATH}` }, timeoutMin: 25 });
    const recs = records('TASK-009');
    let ledger = {};
    try { ledger = JSON.parse(readFileSync(path.join(agyState, 'accounts.json'), 'utf8')); } catch { /* empty */ }
    const dir = path.join(REPO, '.role-router', 'runs', 'TASK-009');
    const handoff = ['handoff.done.md', 'handoff.md'].map((f) => path.join(dir, f)).find(existsSync);
    return [
      ['fan: both Antigravity pools answered', lanes.length === 2 && answered.length === 2, lanes.map((l) => `${l.profile}:${l.status}${l.message ? ` (${l.message})` : ''}`).join(', ')],
      ['the Gemini run is a usage limit', recs[0]?.account === 'antigravity-gemini' && recs[0]?.result.kind === 'usage_limit', `${recs[0]?.profile}:${recs[0]?.result.kind}`],
      ['only the Gemini account paused, until its pool reset from agy usage', ledger['antigravity-gemini']?.pausedUntil === new Date(reset).toISOString() && !ledger['antigravity-claude'], JSON.stringify(ledger)],
      ["handoff carries the stopped agent's last words", Boolean(handoff) && /Last words of the previous agent[\s\S]*starting on the implementation/.test(readFileSync(handoff, 'utf8'))],
      ['the Claude-pool profile finished the build', recs.at(-1)?.account === 'antigravity-claude' && recs.at(-1)?.result.kind === 'ok', `${recs.at(-1)?.profile}:${recs.at(-1)?.result.kind}, exit ${r.code}, ${r.secs}s`],
    ];
  },
};

// ── run ────────────────────────────────────────────────────────────────────────
setUpSandbox();
keepAwake(); // a sleeping Mac freezes every agent mid-run
console.log(`sandbox: ${SBX}\n`);
const results = [];
for (const [name, fn] of Object.entries(scenarios)) {
  if (only && !only.includes(name)) continue;
  const started = Date.now();
  let checks;
  try { checks = fn(); } catch (e) { checks = [[`scenario crashed: ${e.message}`, false]]; }
  const secs = Math.round((Date.now() - started) / 1000);
  for (const [label, pass, detail] of checks) results.push({ scenario: name, label, pass, detail });
  const failed = checks.filter(([, p]) => !p).length;
  console.log(`${failed ? '✗' : '✓'} ${name} (${secs}s)`);
  for (const [label, pass, detail] of checks) console.log(`    ${pass ? '✓' : '✗'} ${label}${detail ? `  [${detail}]` : ''}`);
}
const report = path.join(SBX, 'report.json');
writeFileSync(report, JSON.stringify(results, null, 2) + '\n');
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed. Report: ${report}`);
process.exitCode = failed.length ? 1 : 0;
