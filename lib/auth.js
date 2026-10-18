// MittiGrid v0.7 — grid auth (one shared secret, constant-time check).
// Zero dependencies, node built-ins only. Pure helpers: no sockets, no HTTP.
//
// The model, in plain words:
//   - The coordinator makes ONE grid secret (a long random hex token) the
//     first time it starts, saves it to state/grid-secret, and prints it.
//   - Every device is given that secret: node agent.js --token <secret>
//     (or the MITTI_TOKEN env var).
//   - Every request that can change the grid or spend compute carries it in
//     the x-mitti-token header. Requests without it are rejected with a
//     clear error.
//   - The dashboard and the read-only status pages stay open on your LAN:
//     they show the same information either way. Everything that costs
//     compute or changes state needs the secret.
//   - The comparison is constant-time, so a stranger cannot guess the token
//     by clocking how long a wrong guess takes to fail.
//
// This is a home grid, not a bank: one token protects everyone. Per-device
// keys (so one leaked device can be revoked alone) are the honest next step,
// noted in the README roadmap.

import crypto from 'node:crypto';

export const TOKEN_HEADER = 'x-mitti-token';

// A fresh random secret: 32 bytes -> 64 hex characters.
export function newSecret() {
  return crypto.randomBytes(32).toString('hex');
}

// True when the provided token is exactly the expected secret.
// Constant-time compare; missing or empty values are simply false, never an
// exception. Length is checked first because timingSafeEqual requires it.
export function tokensMatch(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  if (provided.length === 0 || expected.length === 0) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// Pull the token out of request headers (works for node:http incoming
// headers and for plain objects). Missing header -> null, never throws.
export function tokenFromHeaders(headers) {
  if (!headers || typeof headers !== 'object') return null;
  const raw = headers[TOKEN_HEADER];
  const token = Array.isArray(raw) ? raw[0] : raw;
  return typeof token === 'string' && token.length ? token : null;
}

// The one auth check used by the coordinator and by every agent's shard
// server. Returns null when the request may pass, or a plain-word error
// string (safe to show the user) when it may not.
export function authError(providedToken, expectedSecret) {
  if (tokensMatch(providedToken, expectedSecret)) return null;
  return 'grid secret required — this grid is protected. Pass it as the ' +
    'x-mitti-token header (agents: --token <secret> or the MITTI_TOKEN env var).';
}
