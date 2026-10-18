// MittiGrid v0.8 — tests for lib/tensor-parallel.js (pure math).
// The important claim: row-splitting a matvec is not "close enough" — it is
// bit-for-bit identical to the single-process result, because output row i
// depends only on matrix row i and the summation order never changes.
// Run: node --test test/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeMatrix, makeVector, splitRows, matvecRows, mergePartials, matvec } from '../lib/tensor-parallel.js';

test('makeMatrix / makeVector: deterministic and in range [-1, 1)', () => {
  const m1 = makeMatrix(4, 5, 7);
  const m2 = makeMatrix(4, 5, 7);
  assert.deepEqual(m1, m2, 'same seed, same matrix');
  const m3 = makeMatrix(4, 5, 8);
  assert.notDeepEqual(m1, m3, 'different seed, different matrix');
  for (const row of m1) {
    assert.equal(row.length, 5);
    for (const v of row) assert.ok(v >= -1 && v < 1, `value in range: ${v}`);
  }
  assert.deepEqual(makeVector(3, 9), makeMatrix(1, 3, 9)[0], 'a vector is a single-row matrix from the same generator');
  assert.equal(makeVector(5, 2).length, 5);
});

test('splitRows: contiguous, fair, and lossless', () => {
  const m = makeMatrix(10, 3, 1);
  const parts = splitRows(m, 3);
  assert.equal(parts.length, 3);
  assert.deepEqual(parts.map((p) => p.length), [4, 3, 3], 'first parts get the extra rows');
  assert.deepEqual([...parts[0], ...parts[1], ...parts[2]], m, 'strips rebuild the original');
});

test('splitRows: more parts than rows is legal (empty strips, no exception)', () => {
  const m = makeMatrix(2, 3, 1);
  const parts = splitRows(m, 4);
  assert.equal(parts.length, 4);
  assert.deepEqual(parts.map((p) => p.length), [1, 1, 0, 0]);
  assert.deepEqual(matvecRows([], [1, 2, 3], 0, 0), [], 'empty strip -> empty partial');
});

test('split matvec + merge equals the single-process matvec, bit for bit', () => {
  const m = makeMatrix(37, 11, 42);
  const x = makeVector(11, 43);
  const full = matvec(m, x);
  for (const parts of [2, 3, 5, 8]) {
    const strips = splitRows(m, parts);
    let offset = 0;
    const partials = strips.map((strip) => {
      const p = matvecRows(m, x, offset, offset + strip.length);
      offset += strip.length;
      return p;
    });
    const merged = mergePartials(partials);
    assert.equal(merged.length, full.length);
    for (let i = 0; i < full.length; i++) {
      assert.ok(Object.is(merged[i], full[i]), `bit-exact at row ${i} with ${parts} parts: ${merged[i]} vs ${full[i]}`);
    }
  }
});

test('mergePartials: order is preserved, junk is ignored, never throws', () => {
  assert.deepEqual(mergePartials([[1, 2], [3], []]), [1, 2, 3]);
  assert.deepEqual(mergePartials([[3], [1, 2]]), [3, 1, 2], 'order is caller order, not sorted');
  assert.deepEqual(mergePartials([null, [5], undefined, 'x', [6]]), [5, 6]);
  assert.deepEqual(mergePartials([]), []);
  assert.deepEqual(mergePartials(undefined), []);
});
