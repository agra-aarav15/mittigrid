// MittiGrid v0.8 — tensor-parallel lab benchmark (honest, reproducible).
//
// The question: MittiGrid moves activations between devices as JSON over
// HTTP. If we cut ONE layer's matrix across two devices (tensor-parallel
// style), the math splits in half — but we pay a round-trip plus JSON
// serialization between them. At what matrix size does the split start to
// win on this machine?
//
// Method, per size N:
//   1. baseline: one process computes the full N x N matvec (median of reps)
//   2. 2-way:    two worker processes each serve half the rows; this script
//                sends the activation vector to both in parallel, waits for
//                both partials, pastes them together (median of reps)
//   3. ping:     one loopback round-trip to a worker, for the overhead floor
//
// What this IS: a real measurement of compute + this grid's real transport
// shape (HTTP + JSON, the same as a shard hop) on this machine.
// What this is NOT: a measurement of llama.cpp, of GGUF quant math, or of
// Wi-Fi latency between actual devices. Those need their own lab — see
// docs/SPEED-RESEARCH.md for the plan and the honest limits.
//
// usage: node scripts/bench-tensor-parallel.mjs [sizes...]
//   default sizes: 512 2048 3072

import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeMatrix, makeVector, matvec, mergePartials } from '../lib/tensor-parallel.js';

const workerPath = fileURLToPath(new URL('./bench-worker.mjs', import.meta.url));
const sizes = process.argv.slice(2).map(Number).filter((n) => Number.isInteger(n) && n >= 64);
const SIZE_LIST = sizes.length ? sizes : [512, 2048, 3072];
const SEED = 1234567;
const BASE_PORT = 7601;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

async function waitForWorker(port, timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/ping`, { method: 'POST', signal: AbortSignal.timeout(1000) });
      if (r.ok) return true;
    } catch { /* not up yet */ }
    await sleep(100);
  }
  return false;
}

function spawnWorker(port, seed, n, start, end) {
  const child = spawn(process.execPath, [workerPath, String(port), String(seed), String(n), String(n), String(start), String(end)], {
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  return child;
}

async function callMatvec(port, x) {
  const r = await fetch(`http://127.0.0.1:${port}/matvec`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ x }),
  });
  return (await r.json()).partial;
}

async function callPing(port) {
  const r = await fetch(`http://127.0.0.1:${port}/ping`, { method: 'POST' });
  await r.json();
}

console.log(`lab: ${os.cpus()[0] ? os.cpus()[0].model : 'unknown CPU'} | ${os.cpus().length} logical CPUs | ${os.totalmem() / 1e9 >= 1 ? (os.totalmem() / 1e9).toFixed(1) : '?'} GB RAM`);
console.log(`lab: node ${process.version} | ${new Date().toISOString()} | transport: HTTP + JSON over 127.0.0.1 (the same shape as a shard hop)`);
console.log('');

const workers = [];
for (let i = 0; i < SIZE_LIST.length; i++) {
  const n = SIZE_LIST[i];
  const reps = n <= 1024 ? 200 : n <= 2048 ? 50 : 30;
  const portA = BASE_PORT + i * 10;
  const portB = portA + 1;
  const half = Math.floor(n / 2);

  const matrix = makeMatrix(n, n, SEED);
  const x = makeVector(n, SEED + 1);

  // ---- baseline: one process, full matvec -------------------------------
  for (let i = 0; i < Math.min(20, reps); i++) matvec(matrix, x);
  const baseTimes = [];
  for (let i = 0; i < reps; i++) {
    const t0 = performance.now();
    matvec(matrix, x);
    baseTimes.push(performance.now() - t0);
  }
  const baseMs = median(baseTimes);
  matrix.length = 0; // let the baseline matrix go before the split phase

  // ---- 2-way: two workers, one round-trip, merged ------------------------
  const a = spawnWorker(portA, SEED, n, 0, half);
  const b = spawnWorker(portB, SEED, n, half, n);
  workers.push(a, b);
  const upA = await waitForWorker(portA);
  const upB = await waitForWorker(portB);
  if (!upA || !upB) {
    console.log(`${n} x ${n}: workers did not come up — skipping this size`);
    continue;
  }

  // warm up connections and verify the split matches the baseline exactly
  const full = matvec(makeMatrix(n, n, SEED), x);
  const [pA, pB] = await Promise.all([callMatvec(portA, x), callMatvec(portB, x)]);
  const merged = mergePartials([pA, pB]);
  const exact = merged.length === full.length && merged.every((v, i) => Object.is(v, full[i]));
  if (!exact) console.log(`${n} x ${n}: WARNING — split output differs from single-process output (this should be bit-exact)`);

  for (let i = 0; i < Math.min(10, reps); i++) await Promise.all([callMatvec(portA, x), callMatvec(portB, x)]);
  const splitTimes = [];
  for (let i = 0; i < reps; i++) {
    const t0 = performance.now();
    const [pa, pb] = await Promise.all([callMatvec(portA, x), callMatvec(portB, x)]);
    mergePartials([pa, pb]);
    splitTimes.push(performance.now() - t0);
  }
  const splitMs = median(splitTimes);

  // ---- overhead floor ----------------------------------------------------
  for (let i = 0; i < 10; i++) await callPing(portA);
  const pingTimes = [];
  for (let i = 0; i < 30; i++) {
    const t0 = performance.now();
    await callPing(portA);
    pingTimes.push(performance.now() - t0);
  }
  const pingMs = median(pingTimes);

  const speedup = baseMs / splitMs;
  console.log(
    `${String(n).padStart(4)} x ${String(n).padStart(4)} | ` +
      `baseline ${baseMs.toFixed(2)} ms | ` +
      `2-way ${splitMs.toFixed(2)} ms | ` +
      `speedup ${speedup.toFixed(2)}x | ` +
      `1 ping ${pingMs.toFixed(2)} ms | ` +
      `reps ${reps} | split-exact ${exact ? 'yes' : 'NO'}`
  );
}

for (const w of workers) {
  try { w.kill(); } catch { /* already gone */ }
}
console.log('');
console.log('read it like this: when baseline is near the ping floor the math is');
console.log('too small to split; the 2-way column only wins when compute per');
console.log('layer clearly exceeds one round-trip. see docs/SPEED-RESEARCH.md.');
