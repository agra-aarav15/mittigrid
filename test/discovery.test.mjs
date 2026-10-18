// MittiGrid v0.8 — tests for lib/discovery.js (UDP beacon auto-discovery).
// Three layers:
//   1. pure packet encode/decode tests
//   2. a real beacon and a real listener talking over UDP on this machine
//   3. end-to-end: a spawned agent with NO --coord finds a spawned
//      coordinator through the beacon and joins it (the v0.8 done-criterion)
// Run: node --test test/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beaconPacket, parseBeacon, startBeacon, discover, BEACON_MAGIC } from '../lib/discovery.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TEST_SECRET = 'test-secret-discovery-0123456789abcdef01234567';

// ports used only by this file
const UDP_PORT = 7453;
const UDP_SILENT_PORT = 7454;
const UDP_E2E_PORT = 7456;
const COORD_PORT = 7457;
const AGENT_PORT = 7458;

test('beaconPacket -> parseBeacon round-trips port and name', () => {
  const packet = beaconPacket({ port: 7400, name: 'laptop' });
  const parsed = parseBeacon(packet);
  assert.deepEqual(parsed, { port: 7400, name: 'laptop' });
  assert.ok(packet.includes(BEACON_MAGIC));
});

test('parseBeacon: anything that is not our beacon is null, never an exception', () => {
  assert.equal(parseBeacon('not json'), null);
  assert.equal(parseBeacon('{}'), null);
  assert.equal(parseBeacon(JSON.stringify({ magic: 'someone-else' })), null);
  assert.equal(parseBeacon(JSON.stringify({ magic: BEACON_MAGIC })), null, 'missing port');
  assert.equal(parseBeacon(JSON.stringify({ magic: BEACON_MAGIC, port: 0 })), null);
  assert.equal(parseBeacon(JSON.stringify({ magic: BEACON_MAGIC, port: 70000 })), null);
  assert.equal(parseBeacon(JSON.stringify({ magic: BEACON_MAGIC, port: 'x' })), null);
  assert.equal(parseBeacon(''), null);
});

test('a real beacon is discovered over UDP on this machine', async () => {
  const beacon = startBeacon({ port: 7777, name: 'test-coordinator', intervalMs: 150, udpPort: UDP_PORT });
  try {
    const found = await discover({ timeoutMs: 4000, udpPort: UDP_PORT });
    assert.ok(found, 'beacon should be heard within the timeout');
    assert.equal(found.port, 7777);
    assert.equal(found.name, 'test-coordinator');
    assert.equal(typeof found.host, 'string');
    assert.ok(found.host.length > 0);
  } finally {
    beacon.close();
  }
});

test('discover resolves null when nothing is beaconing', async () => {
  const found = await discover({ timeoutMs: 300, udpPort: UDP_SILENT_PORT });
  assert.equal(found, null);
});

test('end-to-end: an agent with no --coord finds and joins a beaconing coordinator', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mittigrid-test-'));
  const coord = spawn(process.execPath, ['coordinator.js'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PORT: String(COORD_PORT),
      MITTI_TOKEN: TEST_SECRET,
      MITTI_STATE_DIR: stateDir,
      MITTI_DISCOVERY_PORT: String(UDP_E2E_PORT),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let agent = null;
  t.after(() => {
    if (agent) { try { agent.kill(); } catch { /* already gone */ } }
    try { coord.kill(); } catch { /* already gone */ }
    try { fs.rmSync(stateDir, { recursive: true, force: true }); } catch { /* fine */ }
  });

  // the coordinator must be beaconing before the agent starts listening,
  // otherwise the agent could hear a stale beacon from some other grid
  const base = `http://127.0.0.1:${COORD_PORT}`;
  let coordUp = false;
  for (let i = 0; i < 40 && !coordUp; i++) {
    try {
      coordUp = (await fetch(`${base}/status.json`, { signal: AbortSignal.timeout(1000) })).ok;
    } catch { await sleep(250); }
  }
  assert.ok(coordUp, 'test coordinator did not come up');

  // NOTE: no --coord anywhere — discovery is the only way to find the grid
  agent = spawn(process.execPath, ['agent.js', '--name', 'disco-agent', '--port', String(AGENT_PORT), '--token', TEST_SECRET], {
    cwd: repoRoot,
    env: {
      ...process.env,
      MITTI_DISCOVERY_PORT: String(UDP_E2E_PORT),
      MITTI_DISCOVERY_MS: '8000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let agentOut = '';
  agent.stdout.on('data', (c) => { agentOut += String(c); });

  let joined = false;
  for (let i = 0; i < 60 && !joined; i++) {
    try {
      const st = await (await fetch(`${base}/status.json`, { signal: AbortSignal.timeout(1000) })).json();
      joined = (st.agents || []).some((a) => a.id === 'disco-agent');
    } catch { /* keep waiting */ }
    if (!joined) await sleep(250);
  }
  assert.ok(joined, 'agent did not join through discovery');
  assert.ok(agentOut.includes('discovered the coordinator'), `agent should say it discovered: ${agentOut}`);
});
