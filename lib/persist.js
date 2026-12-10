// MittiGrid v0.8 — coordinator state persistence (a plain JSON file).
// Zero dependencies, node built-ins only. Pure functions: no file I/O here —
// the coordinator does the reading and writing, these just pack and unpack.
//
// What is saved: every device the grid has seen, the job history, the shard
// map, and the last generated llama command. (The grid secret lives in its
// own file, state/grid-secret — see lib/auth.js and coordinator.js.)
//
// Why: restarting the coordinator used to wipe everything. Now it loads this
// file on boot, so /status.json still shows the devices and jobs that existed
// before the restart. Devices that are gone stay visible but offline — the
// honest picture — and flip online the moment their next heartbeat arrives.

export const STATE_VERSION = 1;

// Serialize coordinator state to one JSON string. Maps come in as
// [key, value] pairs so plain JSON can carry them.
export function packState({ agents, jobs, shards, lastLlamaCommand, dailyRuns, dailyActive }) {
  return JSON.stringify({
    version: STATE_VERSION,
    savedAt: Date.now(),
    agents: Array.isArray(agents) ? agents : [],
    jobs: Array.isArray(jobs) ? jobs : [],
    shards: Array.isArray(shards) ? shards : [],
    lastLlamaCommand: lastLlamaCommand && typeof lastLlamaCommand === 'object' ? lastLlamaCommand : null,
    // v0.9: the daily run's history and the one in flight, so a restart neither
    // forgets that today ran nor starts a second one.
    dailyRuns: Array.isArray(dailyRuns) ? dailyRuns : [],
    dailyActive: dailyActive && typeof dailyActive === 'object' ? dailyActive : null,
  });
}

// Parse a packed state file back into usable structures. Any damage — wrong
// version, not JSON, missing fields — resolves null (start clean), never an
// exception. Individual corrupt entries are dropped, the rest is kept.
export function unpackState(text) {
  let raw;
  try {
    raw = JSON.parse(String(text));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || raw.version !== STATE_VERSION) return null;

  const agents = (Array.isArray(raw.agents) ? raw.agents : [])
    .filter((pair) => Array.isArray(pair) && typeof pair[0] === 'string' && pair[0] &&
                       pair[1] && typeof pair[1] === 'object')
    .map(([id, record]) => [id, record]);

  const jobs = (Array.isArray(raw.jobs) ? raw.jobs : [])
    .filter((j) => j && typeof j === 'object' && typeof j.id === 'string' && j.id);

  const shards = (Array.isArray(raw.shards) ? raw.shards : [])
    .filter((pair) => Array.isArray(pair) && typeof pair[0] === 'string' && pair[0] &&
                      Array.isArray(pair[1]) && pair[1].length === 2 &&
                      Number.isFinite(Number(pair[1][0])) && Number.isFinite(Number(pair[1][1])) &&
                      Number(pair[1][0]) < Number(pair[1][1]))
    .map(([id, range]) => [id, [Number(range[0]), Number(range[1])]]);

  const lastLlamaCommand = raw.lastLlamaCommand && typeof raw.lastLlamaCommand === 'object'
    ? raw.lastLlamaCommand
    : null;

  // A run record is only usable if it says what day it was and how it ended.
  const dailyRuns = (Array.isArray(raw.dailyRuns) ? raw.dailyRuns : [])
    .filter((r) => r && typeof r === 'object' && typeof r.date === 'string' && r.date);
  const dailyActive = raw.dailyActive && typeof raw.dailyActive === 'object' &&
    typeof raw.dailyActive.batch === 'string' && typeof raw.dailyActive.date === 'string'
    ? raw.dailyActive
    : null;

  return {
    agents,
    jobs,
    shards,
    lastLlamaCommand,
    dailyRuns,
    dailyActive,
    savedAt: Number.isFinite(Number(raw.savedAt)) ? Number(raw.savedAt) : null,
  };
}
