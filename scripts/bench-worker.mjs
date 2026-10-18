// MittiGrid v0.8 — one worker for the tensor-parallel lab benchmark.
//
// Hosts a slice of a deterministic matrix and answers POST /matvec with
// its partial output. Weights are built once at boot and stay resident —
// exactly like a real device would keep its shard of the model — only the
// activation vector travels over the wire.
//
// usage: node scripts/bench-worker.mjs <port> <seed> <rows> <cols> <start> <end>
//
// POST /matvec  {"x":[numbers]}  ->  {"partial":[numbers]}
// POST /ping                     ->  {"ok":true}    (transport overhead probe)

import http from 'node:http';
import { makeMatrix, matvecRows } from '../lib/tensor-parallel.js';

const [port, seed, rows, cols, start, end] = process.argv.slice(2).map(Number);
if (![port, seed, rows, cols, start, end].every(Number.isFinite)) {
  console.error('usage: node scripts/bench-worker.mjs <port> <seed> <rows> <cols> <start> <end>');
  process.exit(2);
}

// Deterministic: every worker builds the SAME full matrix from (seed, rows,
// cols) and then serves only its [start, end) slice — so the two halves
// really are two halves of one matrix.
const matrix = makeMatrix(rows, cols, seed);

http
  .createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/ping') {
      const body = JSON.stringify({ ok: true });
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      res.end(body);
      return;
    }
    if (req.method === 'POST' && req.url === '/matvec') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let x = null;
        try { x = JSON.parse(body).x; } catch { /* answered below */ }
        if (!Array.isArray(x) || x.length !== cols) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end('{"error":"x must be an array of ' + cols + ' numbers"}');
          return;
        }
        const out = JSON.stringify({ partial: matvecRows(matrix, x, start, end) });
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(out) });
        res.end(out);
      });
      return;
    }
    res.writeHead(404);
    res.end();
  })
  .listen(port, () => console.log(`[bench-worker] slice [${start},${end}) of ${rows}x${cols} on :${port}`));
