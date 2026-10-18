// MittiGrid v0.7 — tests for lib/auth.js and the real auth wiring.
// Two layers:
//   1. pure unit tests for the auth helpers (fast, always runnable)
//   2. end-to-end checks that really spawn a coordinator and an agent and
//      prove: no token -> join and /shard/run are rejected with a clear
//      error; correct token -> everything works.
// Run: node --test test/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { newSecret, tokensMatch, tokenFromHeaders, authError, TOKEN_HEADER } from '../lib/auth.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const TEST_SECRET = 'test-secret-0123456789abcdef0123456789abcdef';
const COORD_PORT = 7451;
const AGENT_PORT = 7452;
const COORD = `http://127.0.0.1:${COORD_PORT}`;
const AGENT = `http://127.0.0.1:${AGENT_PORT}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- unit tests ------------------------------------------------------------

test('newSecret: 64 hex chars, and two secrets never match', () => {
  const a = newSecret();
  const b = newSecret();
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(a, b);
});

test('tokensMatch: true only for the exact same non-empty string', () => {
  assert.equal(tokensMatch('abc', 'abc'), true);
  assert.equal(tokensMatch('abc', 'abd'), false);
  assert.equal(tokensMatch('abc', 'abcd'), false, 'different lengths are false, never an exception');
  assert.equal(tokensMatch('', ''), false, 'empty is never a valid secret');
  assert.equal(tokensMatch(null, 'abc'), false);
  assert.equal(tokensMatch('abc', undefined), false);
});

test('tokenFromHeaders: reads the header, handles arrays and absence', () => {
  assert.equal(tokenFromHeaders({ [TOKEN_HEADER]: 'abc' }), 'abc');
  assert.equal(tokenFromHeaders({ [TOKEN_HEADER]: ['abc', 'def'] }), 'abc');
  assert.equal(tokenFromHeaders({ [TOKEN_HEADER]: '' }), null);
  assert.equal(tokenFromHeaders({}), null);
  assert.equal(tokenFromHeaders(null), null);
});

test('authError: null on match, plain-word message otherwise', () => {
  assert.equal(authError('right', 'right'), null);
  const msg = authError('wrong', 'right');
  assert.equal(typeof msg, 'string');
  assert.ok(msg.includes('grid secret'), `message should say what is missing: ${msg}`);
});

// ---- end-to-end: a real coordinator + a real agent --------------------------

test('a protected grid rejects joins and shard hops without the secret, and accepts them with it', async (t) => {
  // keep the spawned coordinator's state out of the real repo's state/ dir
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mittigrid-test-'));
  const coord = spawn(process.execPath, ['coordinator.js'], {
    cwd: repoRoot,
    env: { ...process.env, PORT: String(COORD_PORT), MITTI_TOKEN: TEST_SECRET, MITTI_STATE_DIR: stateDir, MITTI_DISCOVERY_PORT: '7459' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const agent = spawn(process.execPath, ['agent.js', '--name', 'auth-test-agent', '--coord', COORD, '--port', String(AGENT_PORT), '--token', TEST_SECRET], {
    cwd: repoRoot,
    env: { ...process.env, MITTI_TOKEN: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    try { agent.kill(); } catch { /* already gone */ }
    try { coord.kill(); } catch { /* already gone */ }
    try { fs.rmSync(stateDir, { recursive: true, force: true }); } catch { /* fine */ }
  });

  // wait for the coordinator to answer
  let coordUp = false;
  for (let i = 0; i < 40 && !coordUp; i++) {
    try {
      const r = await fetch(`${COORD}/status.json`, { signal: AbortSignal.timeout(1000) });
      coordUp = r.ok;
    } catch { await sleep(250); }
  }
  assert.ok(coordUp, 'coordinator did not come up');

  // wait for the agent's shard server to answer
  let agentUp = false;
  for (let i = 0; i < 40 && !agentUp; i++) {
    try {
      const r = await fetch(`${AGENT}/shard/status`, { signal: AbortSignal.timeout(1000) });
      agentUp = r.ok;
    } catch { await sleep(250); }
  }
  assert.ok(agentUp, 'agent shard server did not come up');

  // 1. join without a token -> rejected, with a clear error
  const joinNone = await fetch(`${COORD}/join`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'intruder' }),
  });
  assert.equal(joinNone.status, 401);
  const joinNoneBody = await joinNone.json();
  assert.equal(joinNoneBody.ok, false);
  assert.ok(joinNoneBody.error.includes('grid secret'), `clear error expected, got: ${joinNoneBody.error}`);

  // 2. join with the wrong token -> rejected too
  const joinWrong = await fetch(`${COORD}/join`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: 'not-the-secret' },
    body: JSON.stringify({ id: 'intruder' }),
  });
  assert.equal(joinWrong.status, 401);

  // 3. join with the right token -> accepted
  const joinOk = await fetch(`${COORD}/join`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: TEST_SECRET },
    body: JSON.stringify({ id: 'friend', info: { platform: 'test', cpus: 1 } }),
  });
  assert.equal(joinOk.status, 200);
  assert.equal((await joinOk.json()).ok, true);

  // 4. poll and job without a token -> rejected; with it -> work
  assert.equal((await fetch(`${COORD}/poll?id=friend`)).status, 401);
  const pollOk = await fetch(`${COORD}/poll?id=friend`, { headers: { [TOKEN_HEADER]: TEST_SECRET } });
  assert.equal(pollOk.status, 200);
  const jobNone = await fetch(`${COORD}/job`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'primes', start: 1, end: 100, chunks: 1 }),
  });
  assert.equal(jobNone.status, 401);

  // 5. /shard/run on the agent without a token -> rejected; with it -> served
  const shardNone = await fetch(`${AGENT}/shard/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input: [0, 0, 0, 0, 0, 0, 0, 0], startLayer: 0, endLayer: 12 }),
  });
  assert.equal(shardNone.status, 401);
  const shardNoneBody = await shardNone.json();
  assert.ok(shardNoneBody.error.includes('grid secret'), `clear error expected, got: ${shardNoneBody.error}`);

  const shardOk = await fetch(`${AGENT}/shard/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: TEST_SECRET },
    body: JSON.stringify({ input: [0, 0, 0, 0, 0, 0, 0, 0], startLayer: 0, endLayer: 12 }),
  });
  assert.equal(shardOk.status, 200);
  const shardOkBody = await shardOk.json();
  assert.equal(shardOkBody.ok, true);
  assert.ok(Array.isArray(shardOkBody.vector), 'a full-range pass returns the final vector');
});

test('an agent without any secret refuses to start, with a clear message', async () => {
  const child = spawn(process.execPath, ['agent.js', '--name', 'no-token'], {
    cwd: repoRoot,
    // no --token, no MITTI_TOKEN, and the same-machine shortcut switched off
    env: { ...process.env, MITTI_TOKEN: '', MITTI_IGNORE_LOCAL_SECRET: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += String(c); });
  const exitCode = await new Promise((resolve) => {
    let settled = false;
    child.on('exit', (code) => { settled = true; resolve(code); });
    setTimeout(() => { if (!settled) { try { child.kill(); } catch { /* ignore */ } resolve(null); } }, 8000);
  });
  assert.equal(exitCode, 2, 'expected exit code 2 (no secret anywhere)');
  assert.ok(stderr.includes('needs its secret'), `clear error expected on stderr, got: ${stderr}`);
});
