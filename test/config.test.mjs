import './helpers/isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../lib/config.mjs';

const write = (obj) => {
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'rr-cfg-')), 'config.json');
  writeFileSync(file, JSON.stringify(obj));
  return file;
};

test('v1 config upgrades to one profile and a one-entry chain per role', () => {
  const c = loadConfig(write({ version: 1, roles: {
    architect: { adapter: 'codex' },
    builder: { adapter: 'opencode', provider: 'zai-coding-plan', model: 'zai-coding-plan/glm-4.7', keyEnv: 'ZAI_API_KEY' },
  } }));
  assert.deepEqual(c.roles.architect, { chain: ['architect'], onTierDrop: 'ask' });
  assert.equal(c.profiles.architect.tier, 'top');
  assert.equal(c.profiles.builder.tier, 'lite');
  assert.equal(c.accounts['opencode-zai-coding-plan'].keyEnv, 'ZAI_API_KEY');
});

test('the shipped v2 example is valid', () => {
  const c = loadConfig(new URL('../config/role-router.v2.example.json', import.meta.url).pathname);
  assert.equal(c.roles.architect.chain[0], 'openai-top');
});

test('dangling references and unknown agents are rejected with a clear message', () => {
  assert.throws(() => loadConfig(write({ version: 2, accounts: { a: { agent: 'nope' } }, profiles: {}, roles: {} })), /unknown agent/);
  assert.throws(() => loadConfig(write({ version: 2, accounts: { a: { agent: 'codex' } }, profiles: {}, roles: { builder: { chain: ['x'] } } })), /unknown profile "x"/);
  assert.throws(() => loadConfig('/nonexistent/config.json'), /missing/);
});

test('an Antigravity account holds one quota pool; Gemini and Claude/GPT profiles need separate accounts', () => {
  const base = { version: 2, roles: { builder: { chain: ['g'], onTierDrop: 'auto' } } };
  const ok = loadConfig(write({ ...base, accounts: { ag: { agent: 'antigravity' }, ac: { agent: 'antigravity' } },
    profiles: { g: { account: 'ag', model: 'gemini-4-carbon-medium', tier: 'lite' }, gt: { account: 'ag', model: 'gemini-4-neon-high', tier: 'top' }, c: { account: 'ac', model: 'claude-opus-5-5-high', tier: 'top' } } }));
  assert.equal(ok.accounts.ag.agent, 'antigravity');
  assert.throws(() => loadConfig(write({ ...base, accounts: { ag: { agent: 'antigravity' } },
    profiles: { g: { account: 'ag', model: 'gemini-4-carbon-medium', tier: 'lite' }, c: { account: 'ag', model: 'claude-opus-5-5-high', tier: 'top' } } })), /mixes Antigravity quota pools/);
});

test('an Antigravity profile must name its model: agy\'s default draws from the Gemini pool on any account', () => {
  assert.throws(() => loadConfig(write({ version: 2, accounts: { ac: { agent: 'antigravity' } },
    profiles: { c: { account: 'ac', tier: 'top' } }, roles: { architect: { chain: ['c'], onTierDrop: 'ask' } } })), /uses Antigravity but has no model id/);
});
