// MittiGrid v0.8 — tests for lib/persist.js (coordinator state packing).
// Pure tests: pack a state, unpack it, prove the middle survives; prove that
// damaged files resolve to null (start clean) and corrupt single entries are
// dropped without losing the rest.
// Run: node --test test/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { packState, unpackState, STATE_VERSION } from '../lib/persist.js';

test('packState -> unpackState round-trips agents, jobs, shards, last llama command', () => {
  const packed = packState({
    agents: [['laptop', { platform: 'win32', jobsDone: 3, lastSeen: 111 }], ['phone', { platform: 'android' }]],
    jobs: [
      { id: 'j7', batch: 'b2', type: 'primes', status: 'done', agent: 'laptop' },
      { id: 'j8', batch: 'b2', type: 'words', status: 'running', agent: 'phone' },
    ],
    shards: [['laptop', [0, 6]], ['phone', [6, 12]]],
    lastLlamaCommand: { model: 'm.gguf', command: 'llama-server -m m.gguf', at: 123 },
  });
  const back = unpackState(packed);
  assert.equal(back.agents.length, 2);
  assert.equal(back.agents[0][0], 'laptop');
  assert.equal(back.agents[0][1].jobsDone, 3);
  assert.equal(back.jobs.length, 2);
  assert.equal(back.jobs[1].id, 'j8');
  assert.deepEqual(back.shards, [['laptop', [0, 6]], ['phone', [6, 12]]]);
  assert.equal(back.lastLlamaCommand.model, 'm.gguf');
  assert.ok(Number.isFinite(back.savedAt), 'savedAt is a real timestamp');
});

test('unpackState: wrong version, garbage, empty and non-objects all resolve null', () => {
  assert.equal(unpackState(JSON.stringify({ version: STATE_VERSION + 1, agents: [] })), null, 'future version');
  assert.equal(unpackState('not json at all'), null);
  assert.equal(unpackState(''), null);
  assert.equal(unpackState('null'), null);
  assert.equal(unpackState('[]'), null);
  assert.equal(unpackState('123'), null);
});

test('unpackState: corrupt entries are dropped, healthy ones kept', () => {
  const packed = JSON.stringify({
    version: STATE_VERSION,
    savedAt: 42,
    agents: [
      ['good', { cpus: 8 }],
      ['missing-record'],
      [7, { cpus: 4 }],        // id is not a string
      ['empty-id', null],      // no record
    ],
    jobs: [
      { id: 'j1', type: 'primes' },
      { type: 'primes' },      // no id
      null,
    ],
    shards: [
      ['good', [0, 6]],
      ['bad-range', [6, 6]],   // start >= end
      ['missing-end', [6]],
      ['nan', [0, 'x']],
    ],
    lastLlamaCommand: 'nope',
  });
  const back = unpackState(packed);
  assert.deepEqual(back.agents.map(([id]) => id), ['good']);
  assert.deepEqual(back.jobs.map((j) => j.id), ['j1']);
  assert.deepEqual(back.shards, [['good', [0, 6]]]);
  assert.equal(back.lastLlamaCommand, null);
  assert.equal(back.savedAt, 42);
});

test('unpackState: shard ranges become numbers even when saved as strings', () => {
  const packed = JSON.stringify({
    version: STATE_VERSION,
    shards: [['a', ['2', '9']]],
  });
  const back = unpackState(packed);
  assert.deepEqual(back.shards, [['a', [2, 9]]]);
});

test('packState: missing fields pack as empty state that unpacks cleanly', () => {
  const back = unpackState(packState({}));
  assert.deepEqual(back.agents, []);
  assert.deepEqual(back.jobs, []);
  assert.deepEqual(back.shards, []);
  assert.equal(back.lastLlamaCommand, null);
});
