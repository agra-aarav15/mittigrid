// MittiGrid v0.8 — tensor-parallel prototype (pure math, zero dependencies).
//
// The idea being tested, in plain words: pipeline-parallel (what MittiGrid
// does today) puts whole layers on different devices, so one token's pass
// still walks device 1 -> device 2 -> device 3 one after another. Tensor-
// parallel instead cuts ONE layer's matrix across devices, so every device
// multiplies at the same time and the partial answers are pasted back
// together. This module is the math part of that idea:
//
//   splitRows(matrix, parts)      cut a matrix into contiguous row-strips
//   matvecRows(matrix, x, a, b)   compute output rows [a, b) of matrix*x
//   mergePartials(partials)       paste the strips' outputs back in order
//   matvec(matrix, x)             the whole thing in one process (baseline)
//
// Every function is deterministic — the same numbers in give the same
// numbers out, bit for bit. Row splitting has a lovely property: output
// coordinate i depends only on row i, and the summation order inside each
// dot product never changes, so the merged result is EXACTLY equal to the
// single-process result (not approximately). test/tensor-parallel.test.mjs
// proves that.
//
// Honest note: this is the shape of tensor parallelism, not a replacement
// for llama.cpp's CUDA/metal kernels. scripts/bench-tensor-parallel.mjs
// measures what the split+transport costs on THIS machine, over loopback.
// What it cannot measure is what it cannot measure — see docs/SPEED-RESEARCH.md.

// Deterministic small PRNG (mulberry32) — same seed, same numbers, forever.
// Used so benchmark matrices are identical on every device without shipping
// megabytes of weights around.
function mulberry32(seed) {
  let a = (seed >>> 0) || 1;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// A rows x cols matrix of numbers in [-1, 1). Same inputs -> same matrix,
// on any machine, in any process.
export function makeMatrix(rows, cols, seed) {
  const next = mulberry32(seed);
  const matrix = new Array(rows);
  for (let i = 0; i < rows; i++) {
    const row = new Array(cols);
    for (let k = 0; k < cols; k++) row[k] = next() * 2 - 1;
    matrix[i] = row;
  }
  return matrix;
}

// A vector of n numbers in [-1, 1), same determinism.
export function makeVector(n, seed) {
  const next = mulberry32(seed);
  const vector = new Array(n);
  for (let i = 0; i < n; i++) vector[i] = next() * 2 - 1;
  return vector;
}

// Cut a matrix into `parts` contiguous row-strips. Uneven row counts are
// spread fairly (the first strips get one extra row, like shard assignment
// elsewhere in MittiGrid). parts > rows yields empty strips — legal, and
// matvecRows returns an empty array for them.
export function splitRows(matrix, parts) {
  const n = matrix.length;
  const strips = [];
  const per = Math.floor(n / parts);
  let extra = n % parts; // the first `extra` strips get one more row
  let start = 0;
  for (let p = 0; p < parts; p++) {
    const size = per + (extra > 0 ? 1 : 0);
    if (extra > 0) extra--;
    strips.push(matrix.slice(start, start + size));
    start += size;
  }
  return strips;
}

// Output rows [start, end) of matrix * x. Row i is the dot product of
// matrix[i] and x. out[start..end) in a fresh array.
export function matvecRows(matrix, x, start = 0, end = matrix.length) {
  const out = new Array(Math.max(0, end - start));
  let w = 0;
  for (let i = start; i < end; i++) {
    const row = matrix[i];
    let sum = 0;
    for (let k = 0; k < x.length; k++) sum += row[k] * x[k];
    out[w++] = sum;
  }
  return out;
}

// Paste partial outputs back together in order. A missing/empty partial
// contributes nothing — never an exception.
export function mergePartials(partials) {
  const out = [];
  for (const part of partials || []) {
    if (!Array.isArray(part)) continue;
    for (const v of part) out.push(v);
  }
  return out;
}

// The whole matrix * x in one process — the baseline the split is compared
// against (and the correctness oracle for tests).
export function matvec(matrix, x) {
  return matvecRows(matrix, x, 0, matrix.length);
}
