// MittiGrid v0.8 — coordinator
// Zero dependencies, node built-ins only. Node >= 20.
//
// v0.1 routes (unchanged):
//   GET  /            -> single-file dark dashboard, auto-refresh every 3s
//   GET  /status.json -> { agents, jobs, stats:{online,queued,done}, model }
//   POST /join        -> { id, info, shardCapable, shardPort, shard }
//   GET  /poll?id=    -> { job } | { job: null } (+ control message, see below)
//   POST /result      -> { id, jobId, ok, result, error, ms }
//   POST /job         -> { type:'primes', start, end, chunks }
//                    or { type:'wordcount', text, chunks }
//
// v0.2 model routes:
//   POST /model/infer   { input: number[8] } -> ONE forward pass through the
//                       sharded pipeline: coordinator calls the FIRST
//                       shard-holder; agents hop activations to each other
//                       directly; the last holder returns the final vector.
//                       Returns { ok, vector, token, ms, attempts, trace }.
//   GET  /model/status  -> { layers, ready, shards:[{agent, range}], lastTrace }
//   GET  /model/next?from=N -> which agent holds layer N (agents use this to
//                       forward activations to the next hop)
//
// v0.3 llama.cpp routes (RPC worker pool for real models):
//   GET  /llama/status -> { workers:[{agent,host,port,ramGB,battery}], ready, command }
//   GET  /llama/command?model=<file.gguf> -> { ok, model, workers, command }
//                        (404 {error:'No RPC workers joined yet'} when empty)
//
// v0.4 grid chat routes (real model, real numbers — no demo anywhere):
//   GET  /chat                 -> grid chat page (same monochrome design)
//   GET  /api/llama/chat-config -> { ok, ready, llamaUrl, model, port,
//                                   workers, command }. llamaUrl is probed
//                                   live (/health) and EMPTY when no
//                                   llama-server is up; model comes from the
//                                   most recent generated llama command.
//   POST /api/llama/chat       -> { messages:[{role,content},...] } proxied
//                                   to llama-server's OpenAI endpoint
//                                   (/v1/chat/completions, non-streaming).
//                                   Returns { ok, content, tokens,
//                                   tokensPerSecond, tokensPerSecondSource,
//                                   deviceSplit, model, ms }. Tokens/sec comes
//                                   ONLY from llama-server's own timings
//                                   field (or a labeled wall-clock fallback) —
//                                   never invented. deviceSplit mirrors the
//                                   tensor-split proportions the command
//                                   generator stored.
//
// Battery awareness: /join heartbeats now carry {battery, standby, ramGB, rpc}.
// A standby (low-battery) agent stays joined but holds no shards and never
// appears in the llama pool — its layers move to survivors through the
// existing failover path, and it recovers automatically once it charges.
//
// Shard assignment travels to agents as a control message on /poll:
// { control: { type:'shard', start, end } }. Agents acknowledge it by sending
// their current range back on the next /join. (POST /shard/assign was the
// alternative; the poll channel needed no new endpoint and reuses heartbeats.)

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODEL_LAYERS, DIM, validInput } from './model.js';
import { batteryLow, normalizeBattery } from './lib/battery.js';
import { selectWorkers, buildLlamaCommand, tensorSplitShares } from './lib/llama-command.js';
import { chatConfig, chatResultFromUpstream, validChatMessages, DEFAULT_CHAT_MODEL } from './lib/llama-chat.js';
import { TOKEN_HEADER, authError, newSecret, tokenFromHeaders } from './lib/auth.js';
import { packState, unpackState } from './lib/persist.js';
import { startBeacon, DISCOVERY_PORT } from './lib/discovery.js';
import { dailyConfig, isDue, localDateStamp, dueLabel, chunksForDevices, summarizeRun } from './lib/daily.js';

const PORT = Number(process.env.PORT) || 7400;
const OFFLINE_MS = 15000; // agent is dimmed/offline when lastSeen is older than this
const HOP_TIMEOUT_MS = 2000; // hard cap on one shard hop (coordinator -> agent)
const SWEEP_MS = 3000; // periodic rebalance: drops agents that went offline

// ---- v0.7: grid secret -----------------------------------------------------
// One shared secret protects every route that changes the grid or spends
// compute (join, poll, result, job, model/infer, model/next, chat send).
// The secret comes from, in order: the MITTI_TOKEN env var, the
// state/grid-secret file, or it is freshly generated and saved to that file
// — in which case it is printed once so the owner can hand it to devices.
// The dashboard and read-only status pages stay open on your LAN: they show
// the same information either way.
const STATE_DIR = process.env.MITTI_STATE_DIR || fileURLToPath(new URL('./state/', import.meta.url));
const SECRET_PATH = path.join(STATE_DIR, 'grid-secret');

function loadOrCreateSecret() {
  const fromEnv = String(process.env.MITTI_TOKEN || '').trim();
  if (fromEnv) return { secret: fromEnv, source: 'MITTI_TOKEN env' };
  try {
    const saved = fs.readFileSync(SECRET_PATH, 'utf8').trim();
    if (saved) return { secret: saved, source: 'state/grid-secret' };
  } catch { /* first boot: generate below */ }
  const secret = newSecret();
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(SECRET_PATH, secret + '\n', { mode: 0o600 });
  return { secret, source: 'new — saved to state/grid-secret' };
}
const { secret: GRID_SECRET, source: SECRET_SOURCE } = loadOrCreateSecret();

// ---- v0.8: state that survives a restart -----------------------------------
// Devices seen, job history, the shard map and the last llama command are
// packed to state/coordinator-state.json a couple of seconds after anything
// changes (node:fs only — no database). The write is tmp+rename, so a crash
// mid-save can never leave a torn file. The grid secret already survives in
// its own file above.
const STATE_FILE = path.join(STATE_DIR, 'coordinator-state.json');
let stateDirty = false;
const markDirty = () => { stateDirty = true; };

function saveState() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const data = packState({
      agents: [...agents.entries()],
      jobs: jobs.slice(-200), // a long history is heavy; the last 200 are the useful ones
      shards: [...shards.entries()],
      lastLlamaCommand,
      // v0.9: without these a restart forgets that today already ran
      dailyRuns,
      dailyActive,
    });
    fs.writeFileSync(STATE_FILE + '.tmp', data);
    fs.renameSync(STATE_FILE + '.tmp', STATE_FILE);
    stateDirty = false;
  } catch (e) {
    console.log(`[state] could not save (${(e && e.message) || e}) — will retry; the grid keeps running`);
  }
}

// id -> { info:{platform,cpus,totalMem}, lastSeen, busy, jobsDone,
//         shardCapable, shardUrl, shardAcked,
//         v0.3: battery:{level,charging,mocked,low}|null, standby, ramGB,
//         rpc:{host,port}|null,
//         v0.6: resources:{cpuCores,gpu:{vendor,name,vramGB}|null,diskFreeGB,
//         networkMbps}|null }
const agents = new Map();
// { id, batch, type, payload, status:'queued'|'running'|'done', agent, result, error, ms }
const jobs = [];
let jobSeq = 0;
let batchSeq = 0;

// ---- v0.9: the one job the grid runs by itself ----------------------------
// A single small benchmark a day, split across whatever devices are awake. It
// needs no person: the coordinator submits it, watches the batch settle, and
// records what actually happened. An empty grid is not a run, so the day waits
// for a device instead of burning itself. `dailyRuns` and the in-flight
// `dailyActive` are both saved, so a restart neither loses nor repeats a run.
const DAILY = dailyConfig(process.env);
let dailyRuns = []; // newest last; finished runs only
let dailyActive = null; // { date, batch, startedAt, deadlineAt, chunks }

// ---- v0.2: model shard registry -----------------------------------------
// agentId -> [startLayer, endLayer). Contiguous ranges, balanced across
// shard-capable online agents: 2 agents -> 6+6, 3 -> 4+4+4, ...
const shards = new Map();
// agentId -> ts until which it may not hold shards: failover evicts dead
// holders so the periodic sweep cannot hand layers back to a corpse while its
// heartbeat still looks fresh. A live /join clears the eviction (revival).
const evicted = new Map();
let inferBusy = false; // an inference pass is in flight (route must not move)
let lastTrace = null; // per-hop trace of the last completed pass
let lastInferMs = null;
let passCount = 0; // completed inference passes since boot
const lastHopMs = new Map(); // agentId -> ms of its hop in the last pass

const now = () => Date.now();
const isOnline = (a) => now() - a.lastSeen < OFFLINE_MS;

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 10 * 1024 * 1024) {
        reject(new Error('body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

const parseJSON = (s) => {
  try { return JSON.parse(s); } catch { return null; }
};

function sendJSON(res, obj, code = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

// v0.7: true -> the request was answered with a 401 and the route must stop.
function requireAuth(req, res) {
  const err = authError(tokenFromHeaders(req.headers), GRID_SECRET);
  if (!err) return false;
  sendJSON(res, { ok: false, error: err }, 401);
  return true;
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function fetchErrText(e) {
  const cause = e && e.cause;
  return (cause && (cause.code || cause.message)) || (e && e.message) || 'unknown';
}

// Split a submitted job into N deterministic subtasks sharing one batch id.
function splitJob(body) {
  const type = body.type;
  const batch = 'b' + (++batchSeq);
  const tasks = [];

  if (type === 'primes') {
    const start = Math.max(1, Math.floor(Number(body.start) || 0));
    const end = Math.floor(Number(body.end) || 0);
    const chunks = Math.min(512, Math.max(1, Math.floor(Number(body.chunks) || 1)));
    const size = Math.ceil((end - start) / chunks);
    for (let i = 0; i < chunks; i++) {
      const s = start + i * size;
      const e = Math.min(end, s + size);
      if (s >= e) break;
      tasks.push({ type, payload: { start: s, end: e } });
    }
  } else if (type === 'wordcount') {
    const text = String(body.text || '');
    const chunks = Math.min(512, Math.max(1, Math.floor(Number(body.chunks) || 1)));
    const words = text.split(/\s+/).filter(Boolean);
    const per = Math.ceil(words.length / chunks);
    for (let i = 0; i < chunks; i++) {
      const slice = words.slice(i * per, (i + 1) * per);
      if (!slice.length) continue;
      tasks.push({ type, payload: { text: slice.join(' ') } });
    }
  } else {
    return null;
  }

  return tasks.length ? { batch, tasks } : null;
}

// One path for every queued batch: the /job route and the daily run both use
// it, so a scheduled run is split exactly like a submitted one.
function queueBatch(body) {
  const split = splitJob(body);
  if (!split) return null;
  for (const t of split.tasks) {
    jobs.push({
      id: 'j' + (++jobSeq),
      batch: split.batch,
      type: t.type,
      payload: t.payload,
      status: 'queued',
      agent: null,
      result: null,
      error: null,
      ms: null,
    });
  }
  markDirty(); // v0.8: new work — save the history
  return { batch: split.batch, tasks: split.tasks.length };
}

function publicJob(j) {
  return {
    id: j.id,
    batch: j.batch,
    type: j.type,
    status: j.status,
    agent: j.agent,
    ms: j.ms,
    error: j.error,
    // keep status.json light: don't ship the full text back out
    payload: j.type === 'wordcount' ? { text: `${(j.payload.text || '').length} chars` } : j.payload,
    result: j.result,
  };
}

// ---- v0.2: shard map management ------------------------------------------

// The agent's shard server is reached at the IP it connected from (guaranteed
// routable if it can reach us) plus the port it declared on /join.
function connHost(req) {
  let ra = (req.socket && req.socket.remoteAddress) || '127.0.0.1';
  if (ra.startsWith('::ffff:')) ra = ra.slice(7);
  if (ra === '::1') ra = '127.0.0.1';
  return ra;
}

function shardUrlFor(host, port) {
  const h = host.includes(':') ? `[${host}]` : host;
  return `http://${h}:${port}`;
}

function mapSig(m) {
  return [...m.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([id, r]) => `${id}:${r[0]}-${r[1]}`)
    .join(',');
}

// Recompute balanced contiguous ranges across online shard-capable agents.
// Called on join and on the periodic sweep (which is how a leave is noticed).
// Skipped while an inference pass is in flight — never yank the route
// mid-pipeline; activations are hopping between devices.
function rebalance(reason) {
  if (inferBusy) return;
  for (const [id, until] of evicted) if (until <= now()) evicted.delete(id);
  const ids = [...agents.entries()]
    .filter(([id, a]) => isOnline(a) && a.shardCapable && a.shardUrl && !evicted.has(id) && !a.standby)
    .map(([id]) => id)
    .sort((a, b) => (a < b ? -1 : 1));
  const next = new Map();
  if (ids.length) {
    const per = Math.floor(MODEL_LAYERS / ids.length);
    let extra = MODEL_LAYERS % ids.length; // first `extra` agents get one more layer
    let start = 0;
    for (const id of ids) {
      const size = per + (extra > 0 ? 1 : 0);
      if (extra > 0) extra--;
      next.set(id, [start, start + size]);
      start += size;
    }
  }
  const cur = mapSig(shards);
  const sig = mapSig(next);
  if (cur === sig) return;
  shards.clear();
  for (const [id, r] of next) shards.set(id, r);
  markDirty(); // v0.8: the shard map changed — save it
  console.log(
    `[shards] ${reason}: ` +
      (ids.length
        ? [...shards.entries()].map(([id, r]) => `${id} ${r[0]}-${r[1]}`).join(', ')
        : 'no shard-capable agents online — layers unassigned')
  );
}

// Fault tolerance: a holder is unreachable, so merge its layers into an
// adjacent survivor (keeps the map contiguous) and let the caller retry once.
function failover(fromId) {
  const range = shards.get(fromId);
  if (!range) return null;
  const ordered = [...shards.entries()].sort((a, b) => a[1][0] - b[1][0]);
  const idx = ordered.findIndex(([id]) => id === fromId);
  let toId = null;
  for (const cand of [ordered[idx - 1], ordered[idx + 1]]) {
    if (cand && cand[0] !== fromId) { toId = cand[0]; break; }
  }
  if (!toId) return null;
  const [s, e] = range;
  const [ts, te] = shards.get(toId);
  shards.set(toId, [Math.min(s, ts), Math.max(e, te)]);
  shards.delete(fromId);
  evicted.set(fromId, now() + OFFLINE_MS + 1000);
  markDirty(); // v0.8: the shard map changed — save it
  console.log(`[shards] shard ${s}-${e} moved ${fromId} -> ${toId} (unreachable)`);
  return toId;
}

// Ordered pipeline route from the current shard map. ready = the map covers
// layers 0..MODEL_LAYERS contiguously.
function buildRoute() {
  const route = [...shards.entries()]
    .map(([agent, [start, end]]) => {
      const a = agents.get(agent);
      return a && a.shardUrl ? { agent, url: a.shardUrl, start, end } : null;
    })
    .filter(Boolean)
    .sort((x, y) => x.start - y.start);
  let ready = route.length > 0 && route[0].start === 0 && route[route.length - 1].end === MODEL_LAYERS;
  for (let i = 1; i < route.length; i++) if (route[i].start !== route[i - 1].end) ready = false;
  return { route, ready };
}

function modelStatus() {
  const { route, ready } = buildRoute();
  return {
    layers: MODEL_LAYERS,
    ready,
    shards: route.map((r) => ({
      agent: r.agent,
      range: `${r.start}-${r.end}`,
      lastHopMs: lastHopMs.has(r.agent) ? lastHopMs.get(r.agent) : null,
    })),
    lastInferenceMs: lastInferMs,
    lastTrace,
    passCount,
  };
}

// ---- v0.3: llama.cpp RPC pool ---------------------------------------------
// Workers = online agents advertising a local rpc-server, minus standby
// (low-battery) devices. lib/llama-command.js owns eligibility, ordering
// (biggest ramGB first) and the generated command, so it stays unit-testable.

const LLAMA_MODEL_PLACEHOLDER = DEFAULT_CHAT_MODEL; // the model docs/REAL-MODELS.md installs

// ---- v0.4: grid chat state -------------------------------------------------
// Where the coordinator expects llama-server (the machine the generated
// command runs on — normally this same laptop). MITTI_LLAMA_HOST /
// MITTI_LLAMA_PORT override the defaults for split setups.
const LLAMA_HOST = String(process.env.MITTI_LLAMA_HOST || '127.0.0.1').trim() || '127.0.0.1';
const LLAMA_PORT_ENV = parseInt(process.env.MITTI_LLAMA_PORT, 10);
const LLAMA_PROBE_TIMEOUT_MS = 1500;
const CHAT_TIMEOUT_MS = 300000; // non-streaming generation can be slow on pooled phones

// The most recent llama-server command this coordinator's generator produced
// ({ model, command, port, workers, at }). /api/llama/chat-config and
// /api/llama/chat read it so the chat page reports the REAL tensor split and
// model — never a guess. Only GET /llama/command (an explicit generation)
// writes it.
let lastLlamaCommand = null;

function llamaPort() {
  // An explicit MITTI_LLAMA_PORT wins (that is what "override" means — it is
  // how you point the chat at a llama-server that runs somewhere else).
  if (Number.isInteger(LLAMA_PORT_ENV) && LLAMA_PORT_ENV > 0) return LLAMA_PORT_ENV;
  if (lastLlamaCommand && Number.isInteger(lastLlamaCommand.port) && lastLlamaCommand.port > 0) {
    return lastLlamaCommand.port;
  }
  return 8080; // llama.cpp's default --port, and what the generated command uses
}

// Live probe: is a llama-server listening? Any HTTP answer (even a 503 while
// the model loads) means something is there; connection refused/timeout means no.
async function probeLlama(port) {
  try {
    await fetch(`http://${LLAMA_HOST}:${port}/health`, { signal: AbortSignal.timeout(LLAMA_PROBE_TIMEOUT_MS) });
    return true;
  } catch {
    return false;
  }
}

function rememberLlamaCommand(model, command, workers) {
  const m = /--port (\d+)/.exec(command);
  lastLlamaCommand = {
    model,
    command,
    port: m ? Number(m[1]) : llamaPort(),
    workers, // the eligible pool as generated — deviceSplit reports THIS
    at: now(),
  };
  markDirty(); // v0.8: the last command survives a restart
}

// ---- v0.8: restore what survived the last run ------------------------------
(function restoreState() {
  let saved = null;
  try {
    saved = unpackState(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch { /* first boot, or the file is unreadable — start clean */ }
  if (!saved) return;
  for (const [id, rec] of saved.agents) agents.set(id, { ...rec, busy: false });
  // Jobs that were mid-flight when the coordinator died are honest work
  // again: they go back to the queue so some live device finishes them.
  for (const j of saved.jobs) {
    jobs.push(j.status === 'running' ? { ...j, status: 'queued', agent: null } : j);
  }
  for (const [id, range] of saved.shards) shards.set(id, range);
  if (saved.lastLlamaCommand) lastLlamaCommand = saved.lastLlamaCommand;
  // v0.9: an interrupted run is resumed, not repeated — its parts came back to
  // the queue above, so the run closes when they finish.
  if (Array.isArray(saved.dailyRuns)) dailyRuns = saved.dailyRuns.slice(-30);
  const da = saved.dailyActive;
  if (da && typeof da === 'object' && typeof da.batch === 'string' && typeof da.date === 'string') {
    dailyActive = da;
  }
  // id counters continue past everything loaded — restored ids never collide
  for (const j of jobs) {
    const jn = Number(String(j.id).replace(/^[a-z]+/, ''));
    if (Number.isInteger(jn) && jn > jobSeq) jobSeq = jn;
    const bn = Number(String(j.batch).replace(/^b/, ''));
    if (Number.isInteger(bn) && bn > batchSeq) batchSeq = bn;
  }
  console.log(
    `[state] restored: ${agents.size} device(s), ${jobs.length} job(s), ` +
      `${shards.size} shard assignment(s), last llama command ${lastLlamaCommand ? 'yes' : 'no'} — ` +
      'devices flip back online on their next heartbeat'
  );
})();

function llamaCandidates() {
  const out = [];
  for (const [id, a] of agents) {
    if (!isOnline(a)) continue;
    out.push({
      agent: id,
      host: a.rpc ? a.rpc.host : null,
      port: a.rpc ? a.rpc.port : null,
      ramGB: a.ramGB,
      battery: a.battery,
      standby: a.standby === true,
    });
  }
  return out;
}

function llamaStatus(model) {
  const workers = selectWorkers(llamaCandidates());
  return {
    workers: workers.map((w) => ({
      agent: w.agent,
      host: w.host,
      port: w.port,
      ramGB: w.ramGB,
      battery: w.battery
        ? { level: w.battery.level, charging: w.battery.charging, low: batteryLow(w.battery) }
        : null,
    })),
    ready: workers.length > 0,
    command: buildLlamaCommand(model, workers),
  };
}

// ---- v0.2: pipelined inference -------------------------------------------

// One inference at a time: simple promise lock (a chained queue).
let inferChain = Promise.resolve();
function runInference(input) {
  const pass = inferChain.then(() => doInference(input));
  inferChain = pass.then(() => undefined, () => undefined);
  return pass;
}

async function callShard(entry, input) {
  try {
    const res = await fetch(entry.url + '/shard/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [TOKEN_HEADER]: GRID_SECRET },
      body: JSON.stringify({ input, startLayer: entry.start, endLayer: entry.end }),
      signal: AbortSignal.timeout(HOP_TIMEOUT_MS),
    });
    const data = await res.json();
    if (!data || data.ok !== true) {
      const err = new Error((data && data.error) || `shard ${entry.agent} failed`);
      err.failedAgent = (data && data.failedAgent) || entry.agent;
      throw err;
    }
    return data;
  } catch (e) {
    if (e && e.failedAgent != null) throw e; // downstream failure, already attributed
    const err = new Error(`shard holder ${entry.agent} unreachable (${fetchErrText(e)})`);
    err.failedAgent = entry.agent;
    throw err;
  }
}

async function doInference(input) {
  inferBusy = true;
  const wall0 = Date.now();
  try {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const { route, ready } = buildRoute();
      if (!ready) {
        throw new Error(`model not ready: shard map must cover layers 0-${MODEL_LAYERS} contiguously (have ${route.length} shard(s))`);
      }
      try {
        const out = await callShard(route[0], input);
        const ms = Date.now() - wall0;
        lastTrace = out.hops || [];
        lastInferMs = ms;
        passCount++;
        for (const h of lastTrace) if (h && h.agent) lastHopMs.set(h.agent, h.ms);
        console.log(
          `[infer] ok in ${ms}ms (${lastTrace.length} hop(s): ` +
            lastTrace.map((h) => `${h.agent} ${h.layers} ${h.ms}ms`).join(' -> ') + ')'
        );
        return {
          ok: true,
          layers: MODEL_LAYERS,
          vector: out.vector,
          token: out.token ?? null,
          ms,
          attempts: attempt,
          trace: lastTrace,
        };
      } catch (e) {
        const failed = (e && e.failedAgent) || (route[0] && route[0].agent);
        if (attempt === 1 && failed && shards.has(failed)) {
          const to = failover(failed);
          if (to) continue; // retry the pass once with the repaired map
        }
        throw new Error(`inference failed: ${(e && e.message) || e}`);
      }
    }
    throw new Error('inference failed: retries exhausted');
  } finally {
    inferBusy = false;
  }
}

// ---- v0.9: daily run control -----------------------------------------------

/** Devices that can take work right now: awake, not resting on low battery. */
function awakeDevices() {
  return [...agents.values()].filter((a) => isOnline(a) && !a.standby).length;
}

function batchJobs(batch) {
  return jobs.filter((j) => j.batch === batch);
}

/** What the dashboard and /daily.json read — no timers, no side effects. */
function dailyView() {
  const lastRun = dailyRuns.length ? dailyRuns[dailyRuns.length - 1] : null;
  const date = new Date();
  const active = dailyActive ? batchJobs(dailyActive.batch) : [];
  return {
    hour: DAILY.hour,
    minute: DAILY.minute,
    at: dueLabel(DAILY),
    today: localDateStamp(date),
    due: isDue({ date, hour: DAILY.hour, minute: DAILY.minute, lastRunDate: lastRun ? lastRun.date : null }),
    awake: awakeDevices(),
    running: dailyActive
      ? {
          batch: dailyActive.batch,
          since: dailyActive.startedAt,
          chunks: active.length,
          finished: active.filter((j) => j.status === 'done').length,
        }
      : null,
    lastRun,
    runs: dailyRuns.slice(-7),
  };
}

/**
 * Close the active run. A part still queued or running at the deadline is
 * recorded as one that did not come back — never as finished.
 */
function finishDaily(reason) {
  if (!dailyActive) return;
  const tasks = batchJobs(dailyActive.batch).map((j) => ({
    agent: j.agent,
    ok: j.status === 'done' && !j.error,
    ms: j.ms,
    error: j.error,
  }));
  const run = summarizeRun({ date: dailyActive.date, startedAt: dailyActive.startedAt, endedAt: now(), tasks });
  if (reason) run.note = reason;
  dailyRuns.push(run);
  dailyRuns = dailyRuns.slice(-30);
  dailyActive = null;
  markDirty();
  console.log(`[daily] ${run.date}: ${run.line}`);
}

function startDailyRun(reason) {
  const awake = awakeDevices();
  if (!awake) return null;
  const queued = queueBatch({
    type: 'primes',
    start: DAILY.start,
    end: DAILY.end,
    chunks: chunksForDevices(awake, DAILY.maxChunks),
  });
  if (!queued) return null;
  dailyActive = {
    date: localDateStamp(),
    batch: queued.batch,
    startedAt: now(),
    deadlineAt: now() + DAILY.deadlineMs,
    chunks: queued.tasks,
  };
  markDirty();
  console.log(
    `[daily] ${dailyActive.date}: ${reason} — ${queued.tasks} part(s) across ${awake} awake computer(s)`
  );
  return queued;
}

/**
 * The scheduler. Called on the sweep timer, after every result, and once at
 * boot: starts the day's run when it is owed, closes it when the batch settles.
 */
function dailyTick() {
  if (dailyActive) {
    const active = batchJobs(dailyActive.batch);
    const pending = active.some((j) => j.status === 'queued' || j.status === 'running');
    if (!pending) return finishDaily(null);
    if (now() >= dailyActive.deadlineAt) return finishDaily('time ran out before every part came back');
    return;
  }
  if (!awakeDevices()) return; // an empty grid is not a run: wait for a device
  const date = new Date();
  const lastRunDate = dailyRuns.length ? dailyRuns[dailyRuns.length - 1].date : null;
  if (!isDue({ date, hour: DAILY.hour, minute: DAILY.minute, lastRunDate })) return;
  startDailyRun("the day's run started");
}

function statusPayload() {
  const agentList = [...agents.entries()].map(([id, a]) => ({
    id,
    info: a.info || {},
    busy: a.busy,
    jobsDone: a.jobsDone,
    lastSeenAgo: Math.round((now() - a.lastSeen) / 1000),
    online: isOnline(a),
    // v0.3 heartbeat fields, for /status.json consumers and the dashboard
    battery: a.battery || null,
    standby: a.standby === true,
    ramGB: a.ramGB ?? null,
    rpc: a.rpc || null,
    resources: a.resources || null,
  }));
  const stats = {
    online: agentList.filter((a) => a.online).length,
    queued: jobs.filter((j) => j.status === 'queued').length,
    done: jobs.filter((j) => j.status === 'done').length,
  };
  return {
    agents: agentList,
    jobs: jobs.map(publicJob),
    stats,
    model: modelStatus(),
    // v0.8: the last generated llama-server command survives restarts too
    lastLlamaCommand: lastLlamaCommand
      ? { model: lastLlamaCommand.model, command: lastLlamaCommand.command, at: lastLlamaCommand.at }
      : null,
    // v0.9: the daily run — what is owed, what is going, what happened
    daily: dailyView(),
  };
}

function dashboardHTML() {
  const st = statusPayload();
  const model = st.model;
  // copyable command uses a placeholder model name; /llama/command?model=... is authoritative
  const llama = llamaStatus(LLAMA_MODEL_PLACEHOLDER);

  // plain-words pass: the top of the page speaks simple words. The raw
  // hardware numbers moved one click away, into the "technical details" fold.
  const plainPlatform = (p) => p === 'win32' ? 'Windows PC'
    : p === 'darwin' ? 'Mac'
    : p === 'android' ? 'Android phone'
    : p === 'linux' ? 'Linux / Android'
    : (p || '?');
  const agentStatus = (a) => !a.online
    ? '<span class="dot off"></span><span class="mut">offline</span>'
    : a.standby
      ? '<span class="dot warn"></span><span class="s-warn">resting, low battery</span>'
      : a.busy
        ? '<span class="dot warn"></span><span class="s-warn">working</span>'
        : '<span class="dot ok"></span><span class="s-ok">connected</span>';
  const agentRows = st.agents.map((a) => `      <tr${a.online ? '' : ' class="dim"'}>
        <td>${esc(a.id)}</td>
        <td>${esc(plainPlatform(a.info && a.info.platform))}</td>
        <td>${agentStatus(a)}</td>
        <td class="num">${a.jobsDone}</td>
      </tr>`).join('\n') || '      <tr><td colspan="4" class="dim">nothing here yet — to add this computer, run: node agent.js</td></tr>';

  const agentDetailRows = st.agents.map((a) => {
    const mem = a.info && a.info.totalMem ? (a.info.totalMem / 1073741824).toFixed(1) : '?';
    const cpus = a.info && a.info.cpus != null ? a.info.cpus : '?';
    const plat = a.info && a.info.platform ? a.info.platform : '?';
    const res = a.resources || {};
    const gpuName = res.gpu ? esc(res.gpu.name) : '—';
    const gpuVram = res.gpu && res.gpu.vramGB != null ? res.gpu.vramGB : '—';
    const diskFree = res.diskFreeGB != null ? res.diskFreeGB : '—';
    const netMbps = res.networkMbps != null ? res.networkMbps.toFixed(0) : '—';
    const seen = a.online ? 'now' : `${a.lastSeenAgo}s ago`;
    return `      <tr${a.online ? '' : ' class="dim"'}>
        <td>${esc(a.id)}</td>
        <td>${esc(plat)}</td>
        <td class="num">${esc(cpus)}</td>
        <td class="num">${esc(mem)}</td>
        <td>${gpuName}</td>
        <td class="num">${gpuVram}</td>
        <td class="num">${diskFree}</td>
        <td class="num">${netMbps}</td>
        <td class="num">${seen}</td>
      </tr>`;
  }).join('\n') || '      <tr><td colspan="9" class="dim">no computers have joined yet</td></tr>';

  const shardRows = model.shards.map((s) => `      <tr>
        <td>${esc(s.agent)}</td>
        <td class="num">${esc(s.range)}</td>
        <td class="num">${s.lastHopMs != null ? s.lastHopMs : '—'}</td>
      </tr>`).join('\n') || '      <tr><td colspan="3" class="dim">no parts assigned yet — waiting for helpers to join</td></tr>';

  const plainJobType = (t) => t === 'primes' ? 'count primes'
    : t === 'wordcount' ? 'count words'
    : (t || '?');
  const plainJobStatus = (s) => s === 'done' ? 'finished' : s === 'running' ? 'working' : s === 'queued' ? 'waiting' : 'failed';
  const statusCls = (s) => (s === 'done' ? 's-ok' : s === 'running' ? 's-run' : s === 'queued' ? 'mut' : 's-err');
  const fmtMs = (ms) => ms == null ? '—' : ms >= 1000 ? (ms / 1000).toFixed(1) + ' s' : ms + ' ms';

  // v0.9: the daily run, in the same plain words as the rest of the page.
  const dv = st.daily;
  const dailyNote = dv.running
    ? `today's run is going: ${dv.running.finished} of ${dv.running.chunks} part(s) back so far`
    : dv.lastRun && dv.lastRun.date === dv.today
      ? `today's run is done — ${esc(dv.lastRun.line)}`
      : dv.awake
        ? `the next run starts by itself at <b>${esc(dv.at)}</b> &middot; to do it now: <b>POST /daily/run</b>`
        : `the next run is due at <b>${esc(dv.at)}</b> and waits for a computer to wake up — an empty grid is not a run`;
  const dailyRows = (dv.runs || []).slice().reverse().map((r) => `      <tr>
        <td>${esc(r.date)}</td>
        <td class="num">${r.deviceCount}</td>
        <td class="num">${r.ok}/${r.chunks}</td>
        <td class="num">${fmtMs(r.wallMs)}</td>
        <td class="mut">${esc(r.line)}${r.note ? ' (' + esc(r.note) + ')' : ''}</td>
      </tr>`).join('\n') || `      <tr><td colspan="5" class="dim">no run yet — the first one starts at ${esc(dv.at)} by itself</td></tr>`;

  const jobRows = st.jobs.map((j) => `      <tr>
        <td>${esc(j.id)}</td>
        <td>${esc(plainJobType(j.type))}</td>
        <td class="${statusCls(j.status)}"${j.error ? ` title="${esc(j.error)}"` : ''}>${plainJobStatus(j.status)}</td>
        <td>${esc(j.agent || '—')}</td>
        <td class="num">${fmtMs(j.ms)}</td>
      </tr>`).join('\n') || '      <tr><td colspan="5" class="dim">no jobs yet — nothing has been asked of the grid so far</td></tr>';

  // ---- v0.3: REAL MODEL section (llama.cpp RPC pool) ----
  const batteryChip = (b) => b == null
    ? '<span class="mut">—</span>'
    : b.low
      ? `<span class="chip warn" title="rests until charged">low ${esc(b.level)}%</span>`
      : `<span class="chip" title="${b.mocked ? 'mocked reading' : 'live reading'}">${b.charging ? 'charging' : 'ok'} ${esc(b.level)}%</span>`;
  const llamaRows = llama.workers.map((w) => `      <tr>
        <td>${esc(w.agent)}</td>
        <td class="num">${esc(w.ramGB)}</td>
        <td>${batteryChip(w.battery)}</td>
      </tr>`).join('\n') || '      <tr><td colspan="3" class="dim">no helpers yet — a computer that runs the big model joins automatically</td></tr>';
  const helperAddrNote = llama.workers.length
    ? `    <p class="stats mut">helper addresses: ${llama.workers.map((w) => `${esc(w.agent)} ${esc(w.host)}:${esc(w.port)}`).join(' &middot; ')}</p>`
    : '';
  const standbyAgents = st.agents.filter((a) => a.online && a.standby);
  const standbyNote = standbyAgents.length
    ? ` &middot; <span class="mut">resting (low battery): ${standbyAgents.map((a) => esc(a.id)).join(', ')}</span>`
    : '';
  const cmdBlock = llama.command
    ? `  <pre class="cmd">${esc(llama.command)}</pre>
  <p class="stats">copy this line into a terminal on the computer that will run the big model &middot; when it is running, open <a href="/chat">chat</a> to talk to it &middot; guide: <b>docs/REAL-MODELS.md</b></p>`
    : '  <p class="stats dim">waiting for helpers — full guide: docs/REAL-MODELS.md</p>';

  // ---- v0.3: PULSE MAP state (must survive the meta-refresh cycle) ----
  const pulse = {
    nodes: model.shards.map((s) => ({ agent: s.agent, range: s.range })),
    pass: model.lastTrace ? { ms: model.lastInferenceMs, hops: model.lastTrace } : null,
  };
  const pulseJSON = JSON.stringify(pulse).replace(/</g, '\\u003c');
  const pulseNote = model.lastTrace
    ? `last trip took <b>${esc(model.lastInferenceMs)} ms</b> across <b>${model.lastTrace.length}</b> computer(s) &middot; the animation replays on each refresh`
    : 'each dot is a computer holding a part of the big model — when a trip runs, you will see a pulse travel between them';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="refresh" content="3">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>MittiGrid</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { background:#0a0a0a radial-gradient(1200px 600px at 15% -10%, #1a1a1a, #0a0a0a 55%) no-repeat fixed; color:#fafafa; margin:0; padding:0; min-height:100vh;
         font:14px/1.5 -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; }
  .glass {
    position:relative;
    margin:32px auto; max-width:900px; padding:0 16px;
    background:rgba(255,255,255,0.04);
    backdrop-filter: blur(16px) saturate(1.2);
    -webkit-backdrop-filter: blur(16px) saturate(1.2);
    border:1px solid rgba(255,255,255,0.10);
    border-radius:16px;
    box-shadow: 0 24px 48px -12px rgba(0,0,0,0.55);
  }
  .glass::before {
    content:"";
    position:absolute; inset:0;
    border-radius:16px;
    padding:1px;
    background:linear-gradient(135deg, rgba(255,255,255,0.18), rgba(255,255,255,0.0));
    -webkit-mask: linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0);
    -webkit-mask-composite: destination-out;
    mask-composite: exclude;
    pointer-events:none;
  }
  h1 { font-size:24px; font-weight:700; letter-spacing:-0.02em; margin:24px 0 6px; padding-top:12px; }
  h1 span { color:#a3a3a3; font-weight:400; font-size:13px; letter-spacing:0; margin-left:10px; }
  .stats { color:#a3a3a3; margin:6px 0 14px; }
  .stats b { color:#fafafa; font-weight:600; }
  h2 { color:#a3a3a3; font-size:11px; font-weight:700; letter-spacing:.12em; margin:24px 0 10px; text-transform:uppercase; }
  table { border-collapse:separate; border-spacing:0; width:100%; }
  th, td { text-align:left; padding:10px 12px; border-bottom:1px solid rgba(255,255,255,0.08); white-space:nowrap; }
  th { color:#a3a3a3; font-size:11px; font-weight:700; letter-spacing:.08em; text-transform:uppercase; }
  tbody tr { transition:background .15s; }
  tbody tr:hover { background:rgba(255,255,255,0.05); }
  td.num, th.num { text-align:right; }
  .dim { opacity:.5; }
  .mut { color:#a3a3a3; }
  .dot { border-radius:50%; display:inline-block; height:9px; margin-right:8px; vertical-align:-1px; width:9px; }
  .dot.ok { background:#4ade80; box-shadow:0 0 9px rgba(74,222,128,.75); }
  .dot.warn { background:#fbbf24; box-shadow:0 0 9px rgba(251,191,36,.75); }
  .dot.off { background:#525252; }
  .s-ok { color:#4ade80; }
  .s-run, .s-warn { color:#fbbf24; font-weight:600; }
  .s-err { color:#f87171; font-weight:600; }
  details { background:rgba(255,255,255,0.03); border:1px solid rgba(255,255,255,0.10); border-radius:12px; margin:26px 0 8px; padding:2px 18px 10px; }
  summary { color:#a3a3a3; cursor:pointer; font-size:11px; font-weight:700; letter-spacing:.12em; list-style:none; padding:14px 0; text-transform:uppercase; }
  summary::-webkit-details-marker { display:none; }
  summary::before { content:"+ "; }
  details[open] summary::before { content:"- "; }
  .chip { border:1px solid rgba(255,255,255,0.2); border-radius:6px; font-size:11px; padding:2px 8px; white-space:nowrap; background:rgba(255,255,255,0.05); }
  .chip.warn { font-weight:700; }
  .cmd { background:rgba(0,0,0,0.45); border:1px solid rgba(255,255,255,0.12); font:12px/1.7 ui-monospace, "Cascadia Mono", Menlo, Consolas, monospace;
         margin:10px 0 4px; overflow-x:auto; padding:12px 14px; border-radius:10px; white-space:pre-wrap; word-break:break-all; box-shadow:0 4px 16px rgba(0,0,0,0.35); }
  #pulse { background:rgba(0,0,0,0.35); border:1px solid rgba(255,255,255,0.10); border-radius:10px; display:block; height:auto; max-width:100%; width:100%; box-shadow:inset 0 0 24px rgba(0,0,0,0.5); }
  footer { border-top:1px solid rgba(255,255,255,0.08); color:#a3a3a3; font-size:12px; margin:32px 0 40px; padding:16px 0; border-radius:0 0 16px 16px; }
  footer div + div { margin-top:6px; }
  a { color:#fafafa; text-decoration:none; }
  a:hover { opacity:.8; }
</style>
</head>
<body>
<div class="glass">
  <h1>MittiGrid <span>all your computers, working as one</span></h1>
  <p class="stats">connected <b>${st.stats.online}</b> of <b>${st.agents.length}</b> computers &middot; jobs waiting <b>${st.stats.queued}</b> &middot; finished <b>${st.stats.done}</b> &middot; password <b>set</b> &middot; <a href="/chat"><b>talk to the model</b></a></p>
  <h2>YOUR COMPUTERS</h2>
  <table>
    <thead><tr><th>computer</th><th>what it is</th><th>status</th><th class="num">jobs done</th></tr></thead>
    <tbody>
${agentRows}
    </tbody>
  </table>
  <h2>JOBS</h2>
  <table>
    <thead><tr><th>job</th><th>what it does</th><th>status</th><th>computer</th><th class="num">time</th></tr></thead>
    <tbody>
${jobRows}
    </tbody>
  </table>
  <h2>EVERY DAY, BY ITSELF</h2>
  <p class="stats">${dailyNote}</p>
  <table>
    <thead><tr><th>day</th><th class="num">computers</th><th class="num">parts</th><th class="num">took</th><th>what happened</th></tr></thead>
    <tbody>
${dailyRows}
    </tbody>
  </table>
  <h2>RUN A BIG MODEL</h2>
  <p class="stats">big models are too large for one computer, so the computers you add share the work &middot; <b>${llama.workers.length}</b> helper(s) ready &middot; ${llama.ready ? 'the big model can run now' : 'waiting for a helper'}${standbyNote}</p>
  <table>
    <thead><tr><th>computer</th><th class="num">memory gb</th><th>battery</th></tr></thead>
    <tbody>
${llamaRows}
    </tbody>
  </table>
${cmdBlock}
  <h2>THE MAP</h2>
  <canvas id="pulse" width="860" height="150"></canvas>
  <p class="stats">${pulseNote}</p>
  <script>
    const MITTI_STATE = ${pulseJSON};
    (() => {
      const cv = document.getElementById('pulse');
      if (!cv) return;
      const ctx = cv.getContext('2d');
      const W = cv.width, H = cv.height, CY = 70, PAD = 70;
      const nodes = (MITTI_STATE && MITTI_STATE.nodes) || [];
      const pass = (MITTI_STATE && MITTI_STATE.pass) || null;
      const index = new Map(nodes.map((n, i) => [n.agent, i]));
      const px = (i) => (nodes.length <= 1 ? W / 2 : PAD + (i * (W - 2 * PAD)) / (nodes.length - 1));
      // hop path as node indexes: skip agents that left the map, collapse repeats
      const hops = [];
      const trace = (pass && pass.hops) || [];
      for (let k = 0; k < trace.length; k++) {
        const i = index.get(trace[k].agent);
        if (i == null) continue;
        if (hops.length && hops[hops.length - 1] === i) continue;
        hops.push(i);
      }
      const SEG_MS = 550; // pulse travel time per hop
      const LEAD_MS = 500; // let the idle glow establish first
      const t0 = performance.now();
      const rgba = (a) => 'rgba(255,255,255,' + a + ')';
      // x position at segment-fraction c (0..hops.length-1)
      const segX = (c) => {
        const last = hops.length - 1;
        const v = Math.max(0, Math.min(c, last));
        const i0 = hops[Math.floor(v)];
        const i1 = hops[Math.min(Math.floor(v) + 1, last)];
        const f = v - Math.floor(v);
        return px(i0) + (px(i1) - px(i0)) * f;
      };
      function draw(nowMs) {
        const t = nowMs - t0;
        ctx.clearRect(0, 0, W, H);
        if (!nodes.length) {
          ctx.fillStyle = '#737373';
          ctx.font = '12px monospace';
          ctx.textAlign = 'center';
          ctx.fillText('no computers holding model parts yet - dots appear when helpers join', W / 2, CY);
          return; // nothing to animate; the next refresh carries new state
        }
        // link line
        ctx.strokeStyle = 'rgba(255,255,255,0.14)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(px(0), CY);
        for (let i = 1; i < nodes.length; i++) ctx.lineTo(px(i), CY);
        ctx.stroke();
        // soft idle breathing glow per node
        ctx.textAlign = 'center';
        for (let i = 0; i < nodes.length; i++) {
          const x = px(i);
          const breathe = Math.sin(t / 900 + i * 0.9);
          ctx.beginPath();
          ctx.arc(x, CY, 11 + breathe * 1.5, 0, Math.PI * 2);
          ctx.fillStyle = rgba(0.07 + (0.05 * (breathe + 1)) / 2);
          ctx.fill();
          ctx.beginPath();
          ctx.arc(x, CY, 4.5, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(250,250,250,0.9)';
          ctx.fill();
          ctx.font = '10px monospace';
          ctx.fillStyle = '#a3a3a3';
          ctx.fillText(nodes[i].agent, x, i % 2 ? CY + 44 : CY + 28);
          ctx.fillStyle = 'rgba(161,161,161,0.6)';
          ctx.fillText(nodes[i].range, x, CY - 20);
        }
        // bright pulse dot, node-to-node in hop order, with a fading trail
        if (hops.length) {
          const p = (t - LEAD_MS) / SEG_MS;
          if (p >= 0) {
            for (let k = 10; k >= 1; k--) {
              const tx = segX(p - k * 0.07);
              ctx.beginPath();
              ctx.arc(tx, CY, Math.max(1, 4 - k * 0.32), 0, Math.PI * 2);
              ctx.fillStyle = rgba(0.28 * (1 - k / 11));
              ctx.fill();
            }
            ctx.beginPath();
            ctx.arc(segX(p), CY, 5, 0, Math.PI * 2);
            ctx.fillStyle = '#ffffff';
            ctx.fill();
            const last = hops.length - 1;
            if (p > last) { // arrival flash on the final node
              const a = Math.max(0, 1 - (p - last) * 0.9);
              ctx.beginPath();
              ctx.arc(px(hops[last]), CY, 10 + (1 - a) * 14, 0, Math.PI * 2);
              ctx.strokeStyle = rgba(a);
              ctx.stroke();
            }
          }
        }
        requestAnimationFrame(draw);
      }
      requestAnimationFrame(draw);
    })();
  </script>
  <details>
    <summary>technical details</summary>
    <h2>EVERY COMPUTER, EVERY NUMBER</h2>
    <table>
      <thead><tr><th>computer</th><th>platform</th><th class="num">cpus</th><th class="num">ram gb</th><th>gpu</th><th class="num">vram gb</th><th class="num">disk gb free</th><th class="num">net mbps</th><th class="num">last seen</th></tr></thead>
      <tbody>
${agentDetailRows}
      </tbody>
    </table>
    <h2>MODEL PARTS</h2>
    <p class="stats"><b>${model.layers}</b> parts in the model &middot; <b>${model.shards.length}</b> computer(s) holding them &middot; ${model.ready ? 'ready' : 'waiting for helpers'}${model.lastInferenceMs != null ? ` &middot; last trip <b>${model.lastInferenceMs} ms</b>` : ''}${model.passCount ? ` &middot; <b>${model.passCount}</b> trip(s) run` : ''}</p>
    <table>
      <thead><tr><th>computer</th><th class="num">parts</th><th class="num">last hop ms</th></tr></thead>
      <tbody>
${shardRows}
      </tbody>
    </table>
${helperAddrNote}
    <p class="stats">programmers: run a test trip with <b>POST /model/infer</b> {"input":[8 numbers]} &middot; raw data: <a href="/status.json">/status.json</a> &middot; add computers with <b>node agent.js --token &lt;password&gt;</b></p>
  </details>
  <footer>
    <div>MittiGrid v0.9.0 &middot; this page refreshes every 3 seconds &middot; <a href="/chat">chat</a></div>
    <div>MittiGrid &middot; free &amp; open source &middot; pool every device you own</div>
  </footer>
</div>
</body>
</html>`;
}

// ---- v0.4: grid chat page --------------------------------------------------
// Same monochrome design language as the dashboard (same palette, same font
// stack, same uppercase letterspaced section labels). Interactive — no meta
// refresh here: the page talks to /api/llama/* with fetch, and the only
// numbers it ever shows are the ones the backend measured.
function chatHTML() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>MittiGrid — chat</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { background:#0a0a0a radial-gradient(1200px 600px at 15% -10%, #1a1a1a, #0a0a0a 55%) no-repeat fixed; color:#fafafa; margin:0; padding:0; min-height:100vh;
         font:14px/1.5 -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; }
  .glass { position:relative; margin:32px auto; max-width:900px; padding:0 16px;
    background:rgba(255,255,255,0.04); backdrop-filter: blur(16px) saturate(1.2); -webkit-backdrop-filter: blur(16px) saturate(1.2);
    border:1px solid rgba(255,255,255,0.10); border-radius:16px; box-shadow: 0 24px 48px -12px rgba(0,0,0,0.55); }
  .glass::before { content:""; position:absolute; inset:0; border-radius:16px; padding:1px;
    background:linear-gradient(135deg, rgba(255,255,255,0.18), rgba(255,255,255,0.0));
    -webkit-mask: linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0);
    -webkit-mask-composite: destination-out; mask-composite: exclude; pointer-events:none; }
  h1 { font-size:24px; font-weight:700; letter-spacing:-0.02em; margin:24px 0 6px; padding-top:12px; }
  h1 span { color:#a3a3a3; font-weight:400; font-size:13px; letter-spacing:0; margin-left:10px; }
  a { color:#fafafa; text-decoration:none; }
  a:hover { opacity:.8; }
  .stats { color:#a3a3a3; margin:6px 0 14px; }
  .stats b { color:#fafafa; font-weight:600; }
  h2 { color:#a3a3a3; font-size:11px; font-weight:700; letter-spacing:.12em; margin:24px 0 10px; text-transform:uppercase; }
  table { border-collapse:separate; border-spacing:0; width:100%; }
  th, td { text-align:left; padding:10px 12px; border-bottom:1px solid rgba(255,255,255,0.08); white-space:nowrap; }
  th { color:#a3a3a3; font-size:11px; font-weight:700; letter-spacing:.08em; text-transform:uppercase; }
  td.num, th.num { text-align:right; }
  .dim { opacity:.5; } .mut { color:#a3a3a3; }
  .notice { background:rgba(255,255,255,0.04); border:1px solid rgba(255,255,255,0.14); border-radius:12px; margin:10px 0; padding:14px 16px; }
  .cmd { background:rgba(0,0,0,0.45); border:1px solid rgba(255,255,255,0.12); font:12px/1.7 ui-monospace, "Cascadia Mono", Menlo, Consolas, monospace;
         margin:10px 0 4px; overflow-x:auto; padding:12px 14px; border-radius:10px; white-space:pre-wrap; word-break:break-all; box-shadow:0 4px 16px rgba(0,0,0,0.35); }
  .msg { background:rgba(255,255,255,0.04); border:1px solid rgba(255,255,255,0.10); border-radius:12px; margin:14px 0; padding:12px 16px; }
  .msg.user { background:rgba(255,255,255,0.09); border-color:rgba(255,255,255,0.20); }
  .msg .who { color:#a3a3a3; font-size:11px; font-weight:700; letter-spacing:.08em; text-transform:uppercase; }
  .msg p { margin:4px 0; white-space:pre-wrap; word-wrap:break-word; }
  #tokeninput { background:rgba(0,0,0,0.35); border:1px solid rgba(255,255,255,0.14); border-radius:8px; color:#fafafa;
                font-family:inherit; font-size:13px; padding:9px 12px; width:300px; }
  #tokeninput:focus { border-color:rgba(255,255,255,0.35); outline:none; }
  #prompt { background:rgba(0,0,0,0.35); border:1px solid rgba(255,255,255,0.14); border-radius:10px; color:#fafafa; display:block;
            font-family:inherit; font-size:14px; line-height:1.5; margin:10px 0; min-height:90px; padding:12px 14px; resize:vertical; width:100%; }
  #prompt:focus { border-color:rgba(255,255,255,0.35); outline:none; box-shadow:0 0 0 3px rgba(255,255,255,0.06); }
  button { background:rgba(255,255,255,0.06); border:1px solid rgba(255,255,255,0.24); border-radius:8px; color:#fafafa; cursor:pointer;
           font-family:inherit; font-size:11px; font-weight:700; letter-spacing:.08em; padding:9px 20px; text-transform:uppercase; transition:background .15s; }
  button:hover { background:rgba(255,255,255,0.12); }
  button:disabled { cursor:default; opacity:.4; }
  footer { border-top:1px solid rgba(255,255,255,0.08); color:#a3a3a3; font-size:12px; margin:32px 0 40px; padding:16px 0; border-radius:0 0 16px 16px; }
  footer div + div { margin-top:6px; }
</style>
</head>
<body>
<div class="glass">
  <h1>MittiGrid <span>chat &middot; a real model, real numbers</span></h1>
  <p class="stats"><a href="/">home</a> &middot; the answers come from the real model your computers share &middot; every speed number is <b>measured</b>, never guessed.</p>

  <div id="setup" class="notice dim">checking if the model is running…</div>

  <h2>CHAT</h2>
  <div id="log"></div>
  <textarea id="prompt" placeholder="type your message for the model, then press Enter"></textarea>
  <button id="send">SEND</button>
  <button id="clear">CLEAR</button>
  <span class="mut" id="hint"></span>

  <h2>HOW FAST IT ANSWERED</h2>
  <div id="realstats" class="stats dim">nothing yet — send a message.</div>
  <div id="splitwrap" hidden>
    <table>
      <thead><tr><th>WHICH COMPUTERS HELPED</th><th class="num">memory gb</th><th class="num">share</th></tr></thead>
      <tbody id="splitbody"></tbody>
    </table>
  </div>
  <p class="stats mut">honest expectation: on this laptop alone, Gemma 3n E2B answers at about <b>5-10 tokens per second</b> (measured on the development laptop; 7.3 tokens/s with helpers in the pool). computers that join add memory — bigger models, longer conversations — not raw speed.</p>

  <footer>
    <div>MittiGrid v0.8.0 &middot; chat &middot; <a href="/">home</a></div>
    <div>MittiGrid &middot; free &amp; open source &middot; pool every device you own</div>
  </footer>
</div>
  <script>
    (() => {
      const setup = document.getElementById('setup');
      const log = document.getElementById('log');
      const promptEl = document.getElementById('prompt');
      const sendBtn = document.getElementById('send');
      const clearBtn = document.getElementById('clear');
      const hint = document.getElementById('hint');
      const realstats = document.getElementById('realstats');
      const splitwrap = document.getElementById('splitwrap');
      const splitbody = document.getElementById('splitbody');
      const messages = [];
      let busy = false;

      const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

      function renderSetup(cfg) {
        if (!cfg || cfg.ok !== true) {
          setup.className = 'notice';
          setup.innerHTML = 'the main computer did not answer — is the coordinator still running?';
          return;
        }
        if (cfg.ready) {
          setup.className = 'notice';
          setup.innerHTML = 'the model is running: <b>' + esc(cfg.llamaUrl) + '</b>' +
            ' &middot; model <b>' + esc(cfg.model) + '</b>' +
            ' &middot; helpers in the pool: <b>' + cfg.workers + '</b>';
          return;
        }
        setup.className = 'notice';
        let html = '<b>the model is not running right now</b> — chat cannot answer until it starts.';
        if (cfg.command) {
          html += '<p class="stats mut">on the computer that will serve the model, run exactly this line' +
            ' (built from the ' + cfg.workers + ' helper(s) currently in the pool):</p>' +
            '<pre class="cmd">' + esc(cfg.command) + '</pre>' +
            '<p class="stats mut">when it is running, reload this page.</p>';
        } else {
          html += '<p class="stats mut">no helpers have joined the pool yet, so there is no line to run yet.' +
            ' to add this computer: <b>node agent.js</b>.' +
            ' on an Android phone (Termux): <b>sh scripts/onboard-phone.sh</b> — it walks you through everything.' +
            ' full guide: <b>docs/REAL-MODELS.md</b></p>';
        }
        setup.innerHTML = html;
      }

      function addMsg(role, text) {
        const div = document.createElement('div');
        div.className = 'msg ' + (role === 'user' ? 'user' : 'model');
        div.innerHTML = '<div class="who">' + (role === 'user' ? 'you' : 'model') + '</div><p></p>';
        div.querySelector('p').textContent = text;
        log.appendChild(div);
        div.scrollIntoView({ block: 'end' });
      }

      function renderReal(r) {
        realstats.className = 'stats';
        const tps = r.tokensPerSecond != null
          ? '<b>' + r.tokensPerSecond + '</b> tokens/sec'
          : '<b>unavailable</b> — the model did not report a speed';
        const took = r.ms >= 1000 ? (r.ms / 1000).toFixed(1) + ' s' : r.ms + ' ms';
        realstats.innerHTML =
          'speed: ' + tps +
          ' <span class="mut">(' + esc(r.tokensPerSecondSource || 'unknown') + ')</span><br>' +
          'answer length: <b>' + (r.tokens != null ? r.tokens : 'unknown') + '</b> tokens' +
          ' &middot; took: <b>' + took + '</b>' +
          ' &middot; model: <b>' + esc(r.model || '') + '</b>';
        splitwrap.hidden = false;
        splitbody.innerHTML = (r.deviceSplit && r.deviceSplit.length)
          ? r.deviceSplit.map((d) =>
              '<tr><td>' + esc(d.agent) + '</td><td class="num">' + d.ramGB + '</td><td class="num">' + d.pct + '%</td></tr>').join('')
          : '<tr><td colspan="3" class="dim">this answer ran on one computer — no helpers were in the pool</td></tr>';
      }

      function renderFail(data) {
        realstats.className = 'stats';
        let html = '<b>failed:</b> ' + esc(data && data.error ? data.error : 'unknown error');
        if (data && data.command) {
          html += '<pre class="cmd">' + esc(data.command) + '</pre>' +
            '<span class="mut">no model answered — start it with the line above, then send again.</span>';
        }
        realstats.innerHTML = html;
        splitwrap.hidden = true;
      }

      // v0.7: this grid is protected by a shared secret. The page keeps it
      // only in this browser (localStorage) and sends it with chat requests.
      let token = localStorage.getItem('mitti-token') || '';
      function showTokenBox() {
        realstats.className = 'stats';
        realstats.innerHTML = '<b>this grid is protected.</b> paste its password — it is printed on the ' +
          'main computer and kept in <b>state/grid-secret</b>. it is remembered only in this browser.' +
          '<div style="margin-top:8px"><input id="tokeninput" type="password" placeholder="password" autocomplete="off"> ' +
          '<button id="tokensave">SAVE</button></div>';
        const input = document.getElementById('tokeninput');
        document.getElementById('tokensave').addEventListener('click', () => {
          const v = input.value.trim();
          if (!v) return;
          token = v;
          localStorage.setItem('mitti-token', v);
          realstats.className = 'stats dim';
          realstats.textContent = 'password saved — press SEND again to ask the model.';
          promptEl.focus();
        });
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') { e.preventDefault(); document.getElementById('tokensave').click(); }
        });
        input.focus();
      }

      function send() {
        if (busy) return;
        const text = promptEl.value.trim();
        if (!text) return;
        messages.push({ role: 'user', content: text });
        addMsg('user', text);
        promptEl.value = '';
        busy = true;
        sendBtn.disabled = true;
        hint.textContent = 'waiting for the model — the first message also loads it into memory, so it takes longer';
        fetch('/api/llama/chat', {
          method: 'POST',
          headers: token ? { 'content-type': 'application/json', 'x-mitti-token': token } : { 'content-type': 'application/json' },
          body: JSON.stringify({ messages }),
        }).then((r) => r.json()).then((data) => {
          if (data && data.ok) {
            messages.push({ role: 'assistant', content: data.content });
            addMsg('model', data.content);
            renderReal(data);
            refreshConfig();
          } else {
            messages.pop(); // failed turn: no broken history, give the text back
            promptEl.value = text;
            if (data && /(password|grid secret)/i.test(String(data.error || ''))) showTokenBox();
            else renderFail(data);
          }
        }).catch((e) => {
          messages.pop();
          promptEl.value = text;
          renderFail({ error: 'coordinator unreachable: ' + ((e && e.message) || e) });
        }).then(() => {
          busy = false;
          sendBtn.disabled = false;
          hint.textContent = '';
        });
      }

      function refreshConfig() {
        fetch('/api/llama/chat-config')
          .then((r) => r.json())
          .then(renderSetup)
          .catch(() => renderSetup(null));
      }

      sendBtn.addEventListener('click', send);
      clearBtn.addEventListener('click', () => {
        messages.length = 0;
        log.innerHTML = '';
        realstats.className = 'stats dim';
        realstats.textContent = 'nothing yet — send a prompt.';
        splitwrap.hidden = true;
      });
      promptEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          send();
        }
      });
      refreshConfig();
    })();
  </script>
</body>
</html>`;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;
  try {
    if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
      const html = dashboardHTML();
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(html) });
      return res.end(html);
    }

    if (req.method === 'GET' && path === '/status.json') {
      return sendJSON(res, statusPayload());
    }

    if (req.method === 'POST' && path === '/join') {
      if (requireAuth(req, res)) return;
      const body = parseJSON(await readBody(req));
      if (!body || typeof body.id !== 'string' || !body.id) {
        return sendJSON(res, { ok: false, error: 'id required' }, 400);
      }
      const prev = agents.get(body.id);
      if (!prev) {
        console.log(`[join] ${body.id} (${(body.info && body.info.platform) || '?'}, ${(body.info && body.info.cpus) || '?'} cpus)`);
      }
      const shardPort = Math.floor(Number(body.shardPort)) || 0;
      const capable = body.shardCapable === true && shardPort > 0;
      evicted.delete(body.id); // a join is proof of life: clear any failover eviction

      // v0.3 heartbeat fields: battery, standby, ramGB, rpc. `low` is
      // recomputed here — the coordinator never trusts a client-computed flag.
      const batt = body.battery && typeof body.battery === 'object'
        ? normalizeBattery(body.battery, body.battery.mocked === true)
        : null;
      const standby = body.standby === true || (batt != null && batt.low);
      const ramGBn = Number(body.ramGB);
      const ramGB = Number.isFinite(ramGBn) && ramGBn > 0
        ? Math.round(ramGBn * 10) / 10
        : (body.info && body.info.totalMem ? Math.round((body.info.totalMem / 1e9) * 10) / 10 : null);
      const rpcPortN = Math.floor(Number(body.rpc && body.rpc.port));
      const rpcHost = body.rpc && typeof body.rpc.host === 'string' ? body.rpc.host.trim() : '';
      const rpc = rpcHost && Number.isInteger(rpcPortN) && rpcPortN > 0 && rpcPortN < 65536
        ? { host: rpcHost, port: rpcPortN }
        : null;

      const a = {
        info: body.info || (prev && prev.info) || {},
        lastSeen: now(),
        busy: prev ? prev.busy : false,
        jobsDone: prev ? prev.jobsDone : 0,
        // v0.2: this agent hosts model layers in the background
        shardCapable: capable,
        shardUrl: capable ? shardUrlFor(connHost(req), shardPort) : null,
        shardAcked: null,
        // v0.3: battery-aware participation + llama.cpp RPC advertisement
        battery: batt,
        standby,
        ramGB,
        rpc,
        // v0.6: real hardware snapshot the agent probed once at boot.
        // Store it verbatim (nulls allowed) — the dashboard renders it.
        resources: body.resources && typeof body.resources === 'object' && !Array.isArray(body.resources)
          ? body.resources
          : null,
      };
      const desired = shards.get(body.id);
      if (capable && desired && Array.isArray(body.shard) &&
          Number(body.shard[0]) === desired[0] && Number(body.shard[1]) === desired[1]) {
        a.shardAcked = [desired[0], desired[1]];
      }
      agents.set(body.id, a);
      markDirty(); // v0.8: a device was seen — save it
      // v0.3: a device that just went low-battery gives up its layers right
      // now via the existing failover path (rebalance below keeps it out of
      // future maps). Recovery is automatic: the next charged join clears the
      // eviction above, and the sweep re-shards normally.
      if (standby && !(prev && prev.standby)) {
        if (shards.has(body.id)) failover(body.id);
        else console.log(`[battery] ${body.id} low -> standby (recovers when charging)`);
      }
      if (capable) rebalance('join');
      return sendJSON(res, { ok: true });
    }

    if (req.method === 'GET' && path === '/poll') {
      if (requireAuth(req, res)) return;
      const id = url.searchParams.get('id');
      if (!id) return sendJSON(res, { job: null });
      let a = agents.get(id);
      if (!a) {
        a = { info: {}, lastSeen: now(), busy: false, jobsDone: 0, shardCapable: false, shardUrl: null, shardAcked: null };
        agents.set(id, a);
      }
      a.lastSeen = now();
      // v0.3: standby agents hold no shards — never hand them layer control
      const desired = a.standby ? null : shards.get(id);
      const control = desired && !(a.shardAcked && a.shardAcked[0] === desired[0] && a.shardAcked[1] === desired[1])
        ? { type: 'shard', start: desired[0], end: desired[1] }
        : null;
      // v0.3: a standby device (low battery) keeps its heartbeat but takes
      // no work — vm jobs heat the phone just like shards do.
      const job = a.standby ? null : jobs.find((j) => j.status === 'queued');
      if (job) {
        job.status = 'running';
        job.agent = id;
        a.busy = true;
        return sendJSON(res, control ? { job: { id: job.id, type: job.type, payload: job.payload }, control } : { job: { id: job.id, type: job.type, payload: job.payload } });
      }
      return sendJSON(res, control ? { job: null, control } : { job: null });
    }

    if (req.method === 'POST' && path === '/result') {
      if (requireAuth(req, res)) return;
      const body = parseJSON(await readBody(req));
      if (!body || !body.id || !body.jobId) {
        return sendJSON(res, { ok: false, error: 'id and jobId required' }, 400);
      }
      const job = jobs.find((j) => j.id === body.jobId);
      if (job) {
        job.status = 'done';
        job.agent = body.id;
        job.result = body.ok ? body.result ?? null : null;
        job.error = body.ok ? null : String(body.error || 'unknown error');
        job.ms = Number.isFinite(Number(body.ms)) ? Number(body.ms) : null;
        if (job.error) console.log(`[fail] ${job.id} by ${body.id}: ${job.error}`);
      }
      const a = agents.get(body.id);
      if (a) {
        a.busy = false;
        if (body.ok) a.jobsDone++;
      }
      markDirty(); // v0.8: job finished — save the history
      dailyTick(); // v0.9: this may have been the last part of the day's run
      return sendJSON(res, { ok: true });
    }

    if (req.method === 'POST' && path === '/job') {
      if (requireAuth(req, res)) return;
      const body = parseJSON(await readBody(req));
      if (!body) return sendJSON(res, { ok: false, error: 'invalid json' }, 400);
      const queued = queueBatch(body);
      if (!queued) return sendJSON(res, { ok: false, error: 'unknown job type or empty work' }, 400);
      console.log(`[job] batch ${queued.batch}: ${queued.tasks} ${body.type} task(s) queued`);
      return sendJSON(res, { ok: true, batch: queued.batch, tasks: queued.tasks });
    }

    // ---- v0.9 daily run routes ----
    // GET is read-only like the rest of the dashboard data; asking for a run by
    // hand spends compute, so it needs the grid password.

    if (req.method === 'GET' && path === '/daily.json') {
      return sendJSON(res, dailyView());
    }

    if (req.method === 'POST' && path === '/daily/run') {
      if (requireAuth(req, res)) return;
      if (dailyActive) {
        return sendJSON(res, { ok: false, error: 'the daily run is already going', ...dailyView() }, 409);
      }
      if (!awakeDevices()) {
        return sendJSON(res, { ok: false, error: 'no computer is awake — start node agent.js on one first' }, 409);
      }
      const queued = startDailyRun('run now (asked for by hand)');
      if (!queued) return sendJSON(res, { ok: false, error: 'could not queue the run' }, 500);
      return sendJSON(res, { ok: true, batch: queued.batch, tasks: queued.tasks });
    }

    // ---- v0.2 model routes ----

    if (req.method === 'POST' && path === '/model/infer') {
      if (requireAuth(req, res)) return;
      const body = parseJSON(await readBody(req));
      if (!body || !validInput(body.input)) {
        return sendJSON(res, { ok: false, error: `input must be an array of ${DIM} finite numbers` }, 400);
      }
      try {
        const out = await runInference(body.input.map(Number));
        return sendJSON(res, out);
      } catch (e) {
        return sendJSON(res, { ok: false, error: String((e && e.message) || e) }, 503);
      }
    }

    if (req.method === 'GET' && path === '/model/status') {
      return sendJSON(res, modelStatus());
    }

    if (req.method === 'GET' && path === '/model/next') {
      if (requireAuth(req, res)) return;
      const from = Number(url.searchParams.get('from'));
      if (!Number.isInteger(from) || from < 0) {
        return sendJSON(res, { ok: false, error: 'from (layer index) required' }, 400);
      }
      if (from >= MODEL_LAYERS) return sendJSON(res, { ok: true, next: null });
      const { route, ready } = buildRoute();
      if (!ready) return sendJSON(res, { ok: false, error: 'shards not ready' }, 503);
      const holder = route.find((r) => from >= r.start && from < r.end);
      if (!holder) return sendJSON(res, { ok: false, error: `no shard covers layer ${from}` }, 503);
      return sendJSON(res, { ok: true, next: { agent: holder.agent, url: holder.url, start: holder.start, end: holder.end } });
    }

    // ---- v0.3 llama.cpp routes ----

    if (req.method === 'GET' && path === '/llama/status') {
      const model = url.searchParams.get('model') || LLAMA_MODEL_PLACEHOLDER;
      return sendJSON(res, llamaStatus(model));
    }

    if (req.method === 'GET' && path === '/llama/command') {
      const workers = selectWorkers(llamaCandidates());
      if (!workers.length) {
        return sendJSON(res, { error: 'No RPC workers joined yet' }, 404);
      }
      const model = String(url.searchParams.get('model') || '').trim();
      if (!model) {
        return sendJSON(res, { ok: false, error: 'model query param required, e.g. /llama/command?model=gemma-3n-E2B-it-Q4_K_M.gguf' }, 400);
      }
      const command = buildLlamaCommand(model, workers);
      // v0.4: the chat reads this — model + port + the exact pool that was
      // generated, so deviceSplit reports what the command really encodes.
      rememberLlamaCommand(model, command, workers);
      console.log(`[llama] command for ${model} across ${workers.length} worker(s)`);
      return sendJSON(res, { ok: true, model, workers: workers.length, command });
    }

    // ---- v0.4 grid chat routes ----

    if (req.method === 'GET' && path === '/chat') {
      const html = chatHTML();
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(html) });
      return res.end(html);
    }

    if (req.method === 'GET' && path === '/api/llama/chat-config') {
      const port = llamaPort();
      const llamaUp = await probeLlama(port);
      const st = llamaStatus(lastLlamaCommand ? lastLlamaCommand.model : LLAMA_MODEL_PLACEHOLDER);
      return sendJSON(res, chatConfig({
        lastCommand: lastLlamaCommand,
        llamaUp,
        workers: st.workers.length,
        command: st.command,
        host: LLAMA_HOST,
        port,
      }));
    }

    if (req.method === 'POST' && path === '/api/llama/chat') {
      if (requireAuth(req, res)) return;
      const body = parseJSON(await readBody(req));
      const messages = validChatMessages(body && body.messages);
      if (!messages) {
        return sendJSON(res, {
          ok: false,
          error: 'messages must be [{role: "system"|"user"|"assistant", content: "string"}, ...] — at least one, none empty',
        }, 400);
      }
      const port = llamaPort();
      const base = `http://${LLAMA_HOST}:${port}/v1`;
      const payload = {
        model: (lastLlamaCommand && lastLlamaCommand.model) || LLAMA_MODEL_PLACEHOLDER,
        messages,
        stream: false,
      };
      if (body.temperature != null && Number.isFinite(Number(body.temperature))) {
        payload.temperature = Number(body.temperature);
      }
      if (body.max_tokens != null && Number.isFinite(Number(body.max_tokens)) && Number(body.max_tokens) > 0) {
        payload.max_tokens = Math.floor(Number(body.max_tokens));
      }
      const t0 = Date.now();
      try {
        const up = await fetch(base + '/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(CHAT_TIMEOUT_MS),
        });
        let data;
        try {
          data = await up.json();
        } catch {
          return sendJSON(res, { ok: false, error: `the model at ${base} answered with something unexpected (HTTP ${up.status})` }, 502);
        }
        const out = chatResultFromUpstream(data, Date.now() - t0);
        if (!out.ok) {
          console.log(`[chat] upstream rejected: ${out.error}`);
          return sendJSON(res, { ok: false, error: out.error }, 502);
        }
        // deviceSplit mirrors the tensor-split proportions the command
        // generator stored (the pool as it was when the running command was
        // produced); fall back to the current pool when nothing is stored.
        const pool = (lastLlamaCommand && lastLlamaCommand.workers && lastLlamaCommand.workers.length)
          ? lastLlamaCommand.workers
          : selectWorkers(llamaCandidates());
        const deviceSplit = tensorSplitShares(pool);
        console.log(`[chat] ok: ${out.tokens ?? '?'} tokens, ${out.tokensPerSecond ?? '?'} tok/s (${out.tokensPerSecondSource})`);
        return sendJSON(res, {
          ok: true,
          content: out.content,
          tokens: out.tokens,
          tokensPerSecond: out.tokensPerSecond,
          tokensPerSecondSource: out.tokensPerSecondSource,
          deviceSplit,
          model: payload.model,
          ms: Date.now() - t0,
        });
      } catch (e) {
        const workers = selectWorkers(llamaCandidates());
        const model = payload.model;
        console.log(`[chat] model unreachable at ${base} (${fetchErrText(e)})`);
        return sendJSON(res, {
          ok: false,
          error: `the model did not answer at ${base} (${fetchErrText(e)}). Start it on this machine with the line below, then send again.`,
          command: buildLlamaCommand(model, workers),
          workers: workers.length,
        }, 503);
      }
    }

    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  } catch (e) {
    if (!res.headersSent) sendJSON(res, { ok: false, error: String((e && e.message) || e) }, 500);
    else res.end();
  }
});

server.listen(PORT, () => {
  console.log(`[mittigrid] v0.9.0 coordinator listening on http://localhost:${PORT}`);
  console.log(`[mittigrid] password: on (${SECRET_SOURCE}) — add computers with --token; the dashboard stays open on your LAN`);
  if (SECRET_SOURCE.startsWith('new')) {
    console.log(`[mittigrid] your grid password: ${GRID_SECRET}`);
    console.log(`[mittigrid] give it to every computer:  node agent.js --token <password>   (kept in state/grid-secret)`);
  }
  console.log(`[mittigrid] state: saved to state/coordinator-state.json — survives restarts`);
  console.log(
    `[mittigrid] daily run: ${dueLabel(DAILY)} every day by itself (MITTI_DAILY_HOUR / MITTI_DAILY_MINUTE to change it) — ` +
      `GET /daily.json to read it`
  );
  console.log(`[mittigrid] discovery: beaconing on UDP ${DISCOVERY_UDP} — agents without --coord find this coordinator automatically`);
  console.log(`[mittigrid] dashboard: http://localhost:${PORT}/  |  chat: http://localhost:${PORT}/chat  |  status: http://localhost:${PORT}/status.json`);
  console.log(`[mittigrid] model: ${MODEL_LAYERS} layers, sharded across agents — POST /model/infer to run a pass`);
  console.log(`[mittigrid] llama: GET /llama/status | GET /llama/command?model=<file.gguf> (needs rpc-server on a device)`);
  console.log(`[mittigrid] chat: POST /api/llama/chat proxies to llama-server at ${LLAMA_HOST}:${llamaPort()} (probed live, never faked)`);
});

// Periodic rebalance: drops shard entries for agents whose heartbeats went
// stale (a "leave"), redistributes layers, and picks up any rebalance that
// was skipped while an inference pass was in flight.
setInterval(() => {
  rebalance('sweep');
  dailyTick(); // v0.9: the day's run starts and closes on this timer
}, SWEEP_MS);

// v0.8: flush state a couple of seconds after anything changed, and once
// more on Ctrl+C. The file is tiny; the write is tmp+rename (crash-safe).
setInterval(() => {
  if (stateDirty) saveState();
}, 2000);

// v0.8: announce the grid on the LAN so agents need no flags at all. The
// discovery socket is unref'd — it never keeps this process alive. The UDP
// port can be overridden (MITTI_DISCOVERY_PORT) to run two grids on one LAN.
const DISCOVERY_UDP = Number(process.env.MITTI_DISCOVERY_PORT) || DISCOVERY_PORT;
const beacon = startBeacon({ port: PORT, name: os.hostname(), udpPort: DISCOVERY_UDP });

process.on('SIGINT', () => {
  saveState();
  beacon.close();
  console.log('[mittigrid] state saved — bye');
  process.exit(0);
});
