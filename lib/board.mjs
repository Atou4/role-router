// Role Router — the task board (library form of what scripts/board.mjs exposes).
//
// Tasks come from three places and share one board:
// - Planned tasks (`TASK-…`): sections of PLAN.md written by the Architect and committed.
// - `.agent-board/tasks/*.md` files in the same section format (other files there are ignored).
//   When an id exists in both PLAN.md and .agent-board, PLAN.md wins.
// - Quick tasks (`FIX-…`, `QUICK-…`): one file each in `.role-router/tasks/` at the main
//   checkout, created by `role-router fix|quick` from a one-line description. Never committed.
// Both use the same section format: `## <ID> — <title>`, then `status:` / `depends:` lines
// above the first `###` subsection (`status:` is the *initial* status).
// Live status is runtime state in `.role-router/board/<ID>.json` at the main checkout, outside git,
// so every branch and worktree sees the same board and no status change dirties a working tree.
// A dependency may name another repo: `IncaCook:TASK-102` is TASK-102 on the board of the
// IncaCook repo (a sibling folder, or a repo role-router has seen). Status contract: docs/task-spec.md.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ensureStateDir, repoRootFor } from './runs.mjs';
import { resolveRepo } from './repos.mjs';

export const STATUSES = ['planned', 'building', 'review', 'passed', 'gaps_found', 'human_needed', 'done'];
export const QUICK_KINDS = { fix: 'FIX', quick: 'QUICK' };
const HEADING = /^##\s+((?:TASK|FIX|QUICK)-\S+)(?:\s*[—\-:]\s*(.*))?\s*$/;

/**
 * @typedef {object} Task
 * @property {string} id
 * @property {string} title
 * @property {string} status
 * @property {string[]} depends
 * @property {string} [kind]     'fix' | 'quick' for quick tasks
 * @property {string} file       where the task's spec lives
 * @property {string[]} lines    the task's own section
 */

export const planPath = (root) => path.join(root, 'PLAN.md');
export const quickTasksDir = (root) => path.join(repoRootFor(root), '.role-router', 'tasks');
// One file per task (`.role-router/board/<ID>.json`): parallel builders in fanout finish at the
// same time, and a single shared file would let one write erase the other.
const stateDir = (root) => path.join(repoRootFor(root), '.role-router', 'board');
const legacyState = (root) => path.join(repoRootFor(root), '.role-router', 'board.json');

function readState(root) {
  let state = {};
  try { state = JSON.parse(readFileSync(legacyState(root), 'utf8')); } catch { /* none */ }
  try {
    for (const f of readdirSync(stateDir(root))) {
      if (!f.endsWith('.json')) continue;
      try { state[f.slice(0, -5)] = JSON.parse(readFileSync(path.join(stateDir(root), f), 'utf8')); } catch { /* mid-write */ }
    }
  } catch { /* none yet */ }
  return state;
}

/** Every `## <ID>` section in one file. */
function parseSections(file) {
  const lines = readFileSync(file, 'utf8').split('\n');
  const heads = [];
  lines.forEach((line, i) => {
    const m = HEADING.exec(line);
    if (m) heads.push({ id: m[1], title: (m[2] || '').trim(), start: i });
  });
  return heads.map((h, k) => {
    const block = lines.slice(h.start, k + 1 < heads.length ? heads[k + 1].start : lines.length);
    const meta = (key) => {
      const re = new RegExp(`^\\s*[-*]?\\s*${key}:\\s*(.+?)\\s*$`, 'i');
      for (const l of block) {
        if (/^###\s/.test(l)) break;
        const m = re.exec(l);
        if (m) return m[1];
      }
      return null;
    };
    return {
      id: h.id, title: h.title, file, lines: block,
      status: (meta('status') || 'planned').toLowerCase(),
      depends: (meta('depends') || '').split(/[,\s]+/).map((s) => s.trim()).filter(Boolean),
      ...(meta('kind') && { kind: meta('kind').toLowerCase() }),
    };
  });
}

/** PLAN.md tasks plus quick tasks, with live statuses applied; null when there are none. */
export function loadBoard(root) {
  const files = [];
  if (existsSync(planPath(root))) files.push(planPath(root));
  const dirFiles = (dir) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.md')).sort().map((f) => path.join(dir, f)) : []);
  files.push(...dirFiles(path.join(root, '.agent-board', 'tasks')), ...dirFiles(quickTasksDir(root)));
  if (files.length === 0) return null;
  /** @type {Task[]} */
  const list = [];
  const seen = new Set();
  for (const t of files.flatMap(parseSections)) {
    if (seen.has(t.id)) continue; // first source wins: PLAN.md, then .agent-board, then quick tasks
    seen.add(t.id);
    list.push(t);
  }
  if (list.length === 0) return null;
  const live = readState(root);
  for (const t of list) if (live[t.id]?.status) t.status = live[t.id].status;
  return { root, list, byId: new Map(list.map((t) => [t.id, t])) };
}

/**
 * Status of a dependency: a local id, or `<repo>:<id>` on another repo's board.
 * Returns undefined when it cannot be found (treated as not done).
 */
export function depStatus(board, dep) {
  const m = /^([^:\s]+):((?:TASK|FIX|QUICK)-\S+)$/.exec(dep);
  if (!m) return board.byId.get(dep)?.status;
  const other = resolveRepo(m[1], repoRootFor(board.root));
  return other ? loadBoard(other)?.byId.get(m[2])?.status : undefined;
}

/** Buildable = `planned` with every dependency `done`. */
export const isBuildable = (task, board) => task.status === 'planned' && task.depends.every((d) => depStatus(board, d) === 'done');

/** Runnable = buildable, or rework (`gaps_found`) whose dependencies are done too; rework on an unmerged base only repeats the gap. */
export const isRunnable = (task, board) => isBuildable(task, board) || (task.status === 'gaps_found' && task.depends.every((d) => depStatus(board, d) === 'done'));

/** Record a task's live status in the shared board state (never edits a spec file). */
export function setStatus(root, id, status) {
  if (!STATUSES.includes(status)) throw new Error(`Unknown status "${status}". Use one of: ${STATUSES.join(', ')}`);
  const board = loadBoard(root);
  if (!board?.byId.get(id)) throw new Error(`Unknown task "${id}".`);
  ensureStateDir(repoRootFor(root));
  mkdirSync(stateDir(root), { recursive: true });
  const file = path.join(stateDir(root), `${id}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ status, updatedAt: new Date().toISOString() }, null, 2) + '\n');
  renameSync(tmp, file);
}

/** Acceptance criteria of a task: ticked `[x]` items are verified, unticked are still open. */
export function acceptance(root, id) {
  const task = loadBoard(root)?.byId.get(id);
  if (!task) return null;
  const done = [];
  const open = [];
  let inSection = false;
  for (const line of task.lines) {
    if (/^###\s/.test(line)) inSection = /acceptance criteria/i.test(line);
    else if (inSection) {
      const m = /^\s*[-*]\s*\[( |x|X)\]\s*(.+)$/.exec(line);
      if (m) (m[1] === ' ' ? open : done).push(m[2].trim());
    }
  }
  return { done, open };
}

const CRITERIA = {
  fix: [
    'the reported behaviour is reproduced by a test that fails before the fix',
    'that test passes after the fix, and the root cause is written under Notes',
    "the repo's full test suite passes",
  ],
  quick: [
    'the requested behaviour exists and a test covers it',
    "the repo's full test suite passes",
  ],
};

/**
 * Create a quick task from a one-line description: `.role-router/tasks/<ID>.md`.
 * @param {string} root
 * @param {'fix' | 'quick'} kind
 * @param {string} request
 * @returns {Task}
 */
export function createQuickTask(root, kind, request) {
  const prefix = QUICK_KINDS[kind];
  if (!prefix) throw new Error(`unknown quick task kind "${kind}"`);
  if (!request?.trim()) throw new Error(`describe the ${kind === 'fix' ? 'bug' : 'change'} in quotes`);
  ensureStateDir(repoRootFor(root));
  const dir = quickTasksDir(root);
  mkdirSync(dir, { recursive: true });
  const taken = new Set(loadBoard(root)?.list.map((t) => t.id) ?? []);
  // A deleted task can leave its state file behind (status, run history). Reusing that id would
  // hand the new task the old status (e.g. a stale human_needed), so those ids stay taken.
  try { for (const f of readdirSync(stateDir(root))) if (f.endsWith('.json')) taken.add(f.slice(0, -5)); } catch { /* no state yet */ }
  let n = 1;
  while (taken.has(`${prefix}-${String(n).padStart(3, '0')}`)) n++;
  const id = `${prefix}-${String(n).padStart(3, '0')}`;
  const oneLine = request.trim().replace(/\s+/g, ' ');
  const title = oneLine.length > 60 ? `${oneLine.slice(0, 57)}...` : oneLine;
  const file = path.join(dir, `${id}.md`);
  writeFileSync(file, `## ${id} — ${title}
- status: planned
- depends:
- kind: ${kind}
### Request
${request.trim()}
### Acceptance Criteria
${CRITERIA[kind].map((c) => `- [ ] ${c}`).join('\n')}
### Notes
(Builder: write what you understood${kind === 'fix' ? ', the reproduction and the root cause' : ' and the test seam you used'} here before changing code.)
`);
  return loadBoard(root).byId.get(id);
}

/**
 * Why each requested task cannot be built in a parallel batch right now (empty map = all fine):
 * unknown, not planned/gaps_found, a dependency not done, or depending on another task in the batch.
 * @returns {Map<string, string>}
 */
export function batchProblems(board, ids, { allow = ['planned', 'gaps_found'] } = {}) {
  const problems = new Map();
  for (const id of ids) {
    const t = board?.byId.get(id);
    if (!t) { problems.set(id, 'unknown task'); continue; }
    if (!allow.includes(t.status)) { problems.set(id, `status is ${t.status}`); continue; }
    if (t.status !== 'planned' && t.status !== 'gaps_found') continue; // resuming review/docs: dependencies already met
    const inBatch = t.depends.filter((d) => ids.includes(d));
    if (inBatch.length) { problems.set(id, `depends on ${inBatch.join(', ')} in the same batch; build that first`); continue; }
    const open = t.depends.filter((d) => depStatus(board, d) !== 'done');
    if (open.length) problems.set(id, `depends on ${open.join(', ')}, not done yet`);
  }
  return problems;
}
