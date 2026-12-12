#!/usr/bin/env node

// role-router fix "<bug>" | quick "<small change>" — no planning step, same safety net.
//
// Creates a quick task (.role-router/tasks/FIX-001.md or QUICK-001.md, never committed) whose
// spec is your description, then runs the normal loop on it: Builder (lite chain, fallback on
// limits) → review on another vendor → docs. A Builder that finds the work needs a design
// decision stops with human_needed and tells you to /plan it.
//
//   role-router fix "checkout total is wrong when a coupon is applied"
//   role-router quick "add a --json flag to the export command"
//   role-router fix --no-run "..."      only create the task (run it later with role-router next FIX-001)
//
// Exit codes match `next`: 0 passed · 1 failed · 2 needs you · 3 aborted · 75 every profile limited.

import { createQuickTask } from '../lib/board.mjs';
import { runNext } from '../lib/next.mjs';
import { baseFor, ensureWorktree } from '../lib/worktree.mjs';
import { repoRootFor } from '../lib/runs.mjs';
import { requireRepo } from '../lib/repos.mjs';
import { keepAwake } from '../lib/awake.mjs';

const [kind, ...rest] = process.argv.slice(2);
const noRun = rest.includes('--no-run');
const words = rest.filter((a) => a !== '--no-run');
const request = words.join(' ');

const usage = `Usage: role-router ${kind} [--no-run] "<${kind === 'fix' ? 'bug' : 'small change'} in quotes>"\n  Creates a ${kind} task from your description and runs Builder → review → docs on it.\n  --no-run   only create the task (run it later with: role-router next <ID>)`;
if (words.some((a) => a === '-h' || a === '--help')) { console.log(usage); process.exit(0); }
if (words[0]?.startsWith('-')) { console.error(`role-router: unknown option "${words[0]}" (no task created)\n${usage}`); process.exit(1); }

const EXIT = { passed: 0, drained: 0, human_needed: 2, gaps_found: 2, needs_choice: 2, disputed: 2, conflicts: 2, aborted: 3, waiting: 75, crashed: 1, stuck: 1 };
try {
  const root = requireRepo(process.cwd(), kind);
  const task = createQuickTask(root, kind, request);
  console.log(`${task.id} created: ${task.file}`);
  if (noRun) { console.log(`run it with: role-router next ${task.id}`); process.exit(0); }
  keepAwake();
  const result = await runNext({ root: ensureWorktree(repoRootFor(root), task.id, baseFor(root)), task: task.id, sync: false });
  const steps = result.steps.map((s) => `${s.role}:${s.status}${s.profiles.length ? `(${s.profiles.join('→')})` : ''}`).join('  ');
  console.log(`${task.id}  ${steps || '(no steps)'}\n  ${result.stop}: ${result.message}`);
  if (result.stop === 'human_needed') console.log(`  The Builder's reasoning is under Notes in ${task.file}. If it needs design work: role-router run architect "${request}"`);
  process.exit(EXIT[result.stop] ?? 1);
} catch (error) {
  console.error(`role-router: ${error.message}`);
  process.exit(1);
}
