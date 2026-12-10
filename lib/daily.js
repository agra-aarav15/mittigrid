// MittiGrid v0.9 — the one job the grid runs by itself.
//
// The grid had no reason to be left running: every job needed a person to
// submit it. This module is the schedule and the summary for a single daily
// run — a fixed, small prime count split across whatever devices are awake.
// Pure functions only: no timers, no I/O, no globals, so the rules can be
// tested without starting a coordinator.
//
// The rules, in plain words:
//   - once a day, at a set time (09:00 local unless MITTI_DAILY_HOUR /
//     MITTI_DAILY_MINUTE say otherwise)
//   - only when at least one device is awake; if none is, it waits instead of
//     burning the day's run on an empty grid
//   - the day it last ran is the guard, so a restart cannot start a second run
//   - one run cannot hang the grid: it has a deadline and is recorded either
//     way, with the chunks that did finish

export const DAILY_DEFAULT_HOUR = 9;
export const DAILY_DEFAULT_MINUTE = 0;
export const DAILY_DEFAULT_START = 1_000_000;
export const DAILY_DEFAULT_END = 3_000_000;
export const DAILY_DEADLINE_MS = 180_000; // 3 minutes for the whole batch
export const DAILY_MAX_CHUNKS = 8;

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  if (!Number.isInteger(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** Read the schedule from the environment, falling back to the defaults. */
export function dailyConfig(env = {}) {
  const hour = clampInt(env.MITTI_DAILY_HOUR, 0, 23, DAILY_DEFAULT_HOUR);
  const minute = clampInt(env.MITTI_DAILY_MINUTE, 0, 59, DAILY_DEFAULT_MINUTE);
  const start = clampInt(env.MITTI_DAILY_START, 1, 1_000_000_000, DAILY_DEFAULT_START);
  // `end` must be above `start`, whatever the environment says.
  const end = clampInt(env.MITTI_DAILY_END, start + 1000, 1_000_000_000, Math.max(start + 1000, DAILY_DEFAULT_END));
  // A run must close even when a part never comes back. One minute is the floor:
  // below that a slow-but-healthy part would be written off as missing.
  const deadlineMs = clampInt(env.MITTI_DAILY_DEADLINE_MS, 60_000, 3_600_000, DAILY_DEADLINE_MS);
  return { hour, minute, start, end, deadlineMs, maxChunks: DAILY_MAX_CHUNKS };
}

/** Local calendar day as YYYY-MM-DD (the guard for "already ran today"). */
export function localDateStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** "09:00" — what the dashboard shows. */
export function dueLabel({ hour, minute }) {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/**
 * Is today's run owed? True once the clock has passed the scheduled time and
 * no run is recorded for today. Runs late rather than skipping: a coordinator
 * that boots at noon still does the day's run.
 */
export function isDue({ date = new Date(), hour, minute, lastRunDate } = {}) {
  const today = localDateStamp(date);
  if (lastRunDate === today) return false;
  return date.getHours() * 60 + date.getMinutes() >= hour * 60 + minute;
}

/** How many chunks to ask for: one per awake device, never more than the cap. */
export function chunksForDevices(count, maxChunks = DAILY_MAX_CHUNKS) {
  const n = Number(count);
  if (!Number.isFinite(n) || n < 1) return 0;
  return Math.min(maxChunks, Math.max(1, Math.floor(n)));
}

function fmtSeconds(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
}

/**
 * Turn one finished batch into the record the dashboard shows. `tasks` is one
 * entry per chunk: { agent, ok, ms, error }. Never throws and never invents a
 * number — a chunk with no timing contributes nothing to the totals.
 */
export function summarizeRun({ date, startedAt, endedAt, tasks } = {}) {
  const list = Array.isArray(tasks) ? tasks.filter((t) => t && typeof t === 'object') : [];
  const finished = list.filter((t) => t.ok === true);

  const perDevice = new Map();
  for (const t of list) {
    const agent = typeof t.agent === 'string' && t.agent ? t.agent : null;
    if (!agent) continue;
    const cur = perDevice.get(agent) || { agent, chunks: 0, ok: 0, ms: 0 };
    cur.chunks += 1;
    if (t.ok === true) cur.ok += 1;
    cur.ms += Number.isFinite(Number(t.ms)) ? Number(t.ms) : 0;
    perDevice.set(agent, cur);
  }
  const devices = [...perDevice.values()].sort((a, b) => b.ok - a.ok || a.ms - b.ms);

  // fastest = lowest time per finished chunk, so a device that did more work
  // is not punished for taking longer overall
  const perChunk = devices
    .filter((d) => d.ok > 0)
    .map((d) => ({ agent: d.agent, ms: d.ms / d.ok }))
    .sort((a, b) => a.ms - b.ms);

  const wallMs = Number.isFinite(Number(startedAt)) && Number.isFinite(Number(endedAt))
    ? Math.max(0, Number(endedAt) - Number(startedAt))
    : null;
  const failed = list.length - finished.length;

  let line;
  if (!list.length) {
    line = 'The run had nothing to do — no device was awake.';
  } else if (!failed) {
    line =
      `${devices.length || 1} computer(s) finished ${finished.length} part(s) in ${fmtSeconds(wallMs)}` +
      (perChunk.length ? `. Fastest: ${perChunk[0].agent}.` : '.');
  } else {
    line =
      `${finished.length} of ${list.length} part(s) finished in ${fmtSeconds(wallMs)}` +
      ` — ${failed} did not come back` +
      (perChunk.length ? `. Fastest: ${perChunk[0].agent}.` : '.');
  }

  return {
    date: typeof date === 'string' && date ? date : localDateStamp(),
    startedAt: Number.isFinite(Number(startedAt)) ? Number(startedAt) : null,
    endedAt: Number.isFinite(Number(endedAt)) ? Number(endedAt) : null,
    wallMs,
    chunks: list.length,
    ok: finished.length,
    failed,
    deviceCount: devices.length,
    devices,
    fastest: perChunk.length ? perChunk[0].agent : null,
    status: failed === 0 && list.length > 0 ? 'done' : list.length ? 'partial' : 'empty',
    line,
  };
}
