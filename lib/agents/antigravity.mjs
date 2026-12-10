// Antigravity CLI agent (`agy`). Uses the signed-in Google Antigravity plan; never an API key.
//
//   interactive: agy [--model M] [--conversation ID] [--add-dir D…] -i <prompt>
//   headless:    agy -p <prompt> --output-format stream-json [--model M] [--conversation ID]
//                --dangerously-skip-permissions --add-dir <cwd> [--add-dir <repo>/.role-router] …
//
// Headless events (agy 1.5): one JSON object per line, keyed by `event`:
//   init         { conversation_id, init: { model, cwd, tools, permission_mode } }
//   step_update  { step_update: { step_index, state: 'ACTIVE'|'DONE', step_type: 'user_input'|'agent_response'|'tool',
//                                 text_delta?, tool_name?, tool_info?, usage? } }
//   result       { result: { status: 'SUCCESS'|'ERROR', response, error?, num_turns, usage, finished_reason? } }
// Agent text arrives as text_delta chunks on agent_response steps; a step's text is final at state DONE.
//
// One Antigravity sign-in has two separate quota pools, "Gemini Models" and "Claude and GPT models",
// each with a weekly and a five-hour window (`agy usage`). Role Router pauses per account, so configure
// one account per pool: a used-up Claude pool must not pause the Gemini profiles. Every profile names
// its model, because agy's default model draws from the Gemini pool whatever account it sits in. On a usage limit the
// reset time comes from `agy usage` for the pool of the model that ran, when the message carries none.

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { LIMIT_RE, TRANSIENT_RE, UNAVAILABLE_RE, checkInstalled, parseResetFromText, tailOf } from './util.mjs';

const run = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 30_000 });

/** `agy usage` rows: "Gemini Models\tWeekly Limit Remaining\t90%\t2026-12-16T18:26:06Z". */
export function parseUsage(text) {
  const rows = [];
  for (const line of (text ?? '').split('\n')) {
    const cols = line.split('\t').map((c) => c.trim());
    if (cols.length < 4) continue;
    const remaining = Number(cols[2].replace('%', ''));
    const resetAt = new Date(cols[3]);
    if (Number.isNaN(remaining) || Number.isNaN(resetAt.getTime())) continue;
    rows.push({ pool: cols[0], window: cols[1], remaining, resetAt });
  }
  return rows;
}

export const POOLS = { gemini: 'Gemini Models', claudeGpt: 'Claude and GPT models' };

/** The quota pool a model id or display name draws from; null when no model is known. */
export function poolOf(model) {
  if (!model) return null;
  return /^(gemini|orchestrator)\b/i.test(model) ? POOLS.gemini : POOLS.claudeGpt;
}

/**
 * When the model's pool is usable again: the latest reset among its used-up windows. Null when no
 * window reads 0% (a stale reading must not pause the account until the weekly reset): the caller
 * falls back to the configured cooldown.
 */
export function poolResetAt(rows, model) {
  const pool = poolOf(model);
  const empty = rows.filter((r) => r.pool === pool && r.remaining <= 0);
  return empty.length ? new Date(Math.max(...empty.map((r) => r.resetAt.getTime()))) : null;
}

/** Signed in when `agy usage` answers with at least one quota row. */
export function signedInFrom(result) {
  return Boolean(result && !result.error && result.status === 0 && parseUsage(result.stdout).length);
}

const readUsage = () => {
  const r = run('agy', ['usage']);
  return !r.error && r.status === 0 ? parseUsage(r.stdout) : [];
};

/** @type {import('./types.mjs').Agent} */
export const antigravity = {
  executable: 'agy',

  launch(profile, account, prompt, { mode, cwd, resume, repoRoot, addDirs = [] }) {
    const model = profile.model ? ['--model', profile.model] : [];
    const again = resume ? ['--conversation', resume] : [];
    const dirs = addDirs.flatMap((d) => ['--add-dir', d]);
    if (mode === 'interactive') return { command: 'agy', args: [...again, ...model, ...dirs, '-i', prompt] };
    return {
      command: 'agy',
      // The main checkout's .role-router (board, escalations) must be writable from a task worktree too.
      args: ['-p', prompt, '--output-format', 'stream-json', ...again, ...model, '--dangerously-skip-permissions', '--add-dir', cwd,
        ...(repoRoot && repoRoot !== cwd ? ['--add-dir', path.join(repoRoot, '.role-router')] : []), ...dirs],
    };
  },

  /** @param {{ usage?: () => Array<{ pool: string, window: string, remaining: number, resetAt: Date }> }} [opts] */
  classifier(now = () => new Date(), { usage = readUsage } = {}) {
    const messages = [];
    const steps = new Map(); // step_index → text so far
    let result = null;
    let sessionId;
    let model;
    return {
      onLine(line) {
        let ev;
        try { ev = JSON.parse(line); } catch { return; }
        if (ev.event === 'init') {
          sessionId = ev.conversation_id || sessionId;
          model = ev.init?.model ?? model;
        } else if (ev.event === 'step_update') {
          const s = ev.step_update ?? {};
          if (s.conversation_id) sessionId = s.conversation_id;
          if (s.step_type !== 'agent_response') return;
          const text = (steps.get(s.step_index) ?? '') + (s.text_delta ?? '');
          steps.set(s.step_index, text);
          if (s.state === 'DONE') { if (text.trim()) messages.push(text); steps.delete(s.step_index); }
        } else if (ev.event === 'result') {
          result = ev.result ?? {};
          if (result.conversation_id) sessionId = result.conversation_id;
        }
      },
      finish(exitCode) {
        const common = { tail: tailOf(messages), sessionId: sessionId || undefined };
        const u = result?.usage;
        const usageFields = { turns: result?.num_turns, tokens: u ? (u.input_tokens ?? 0) + (u.output_tokens ?? 0) : undefined };
        if (result?.status === 'SUCCESS' && exitCode === 0) {
          return { kind: 'ok', summary: result.response || messages.at(-1), ...common, ...usageFields };
        }
        if (result?.status === 'ERROR' || result?.error) {
          const text = result.error || result.response || 'antigravity run failed';
          if (LIMIT_RE.test(text) || /resource.?exhausted|exhausted your/i.test(text)) {
            let resetAt = parseResetFromText(text, now());
            if (!resetAt) { try { resetAt = poolResetAt(usage(), model); } catch { /* fall back to the cooldown */ } }
            if (resetAt && resetAt <= now()) resetAt = null;
            return { kind: 'usage_limit', message: text, resetAt: resetAt ?? undefined, ...common };
          }
          if (UNAVAILABLE_RE.test(text)) return { kind: 'unavailable', message: text, ...common };
          return { kind: TRANSIENT_RE.test(text) ? 'rate_limited' : 'crashed', message: text, ...common };
        }
        if (result?.status === 'SUCCESS') return { kind: 'crashed', message: `agy reported success but exited ${exitCode}`, ...common };
        if (exitCode === 0) return { kind: 'rate_limited', message: 'agy ended without a result (treated as transient)', ...common };
        return { kind: 'crashed', message: `agy exited ${exitCode} without a result`, ...common };
      },
    };
  },

  preflight(_account, _profile, { runner = run, installed = checkInstalled } = {}) {
    const missing = installed('agy');
    if (missing) return missing;
    // `agy usage` only answers for a signed-in account; it reads quota, never a credential.
    if (signedInFrom(runner('agy', ['usage']))) return null;
    return 'Antigravity CLI is not signed in; run `agy` once and sign in with Google';
  },
};
