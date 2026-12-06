# MittiGrid — handoff brief

Hand this whole file to your coding agent as the first message. It is for a fresh
agent on a free model that has never seen this repository.

---

## What this project is

MittiGrid pools the idle compute of every device you own into one grid over your
LAN or a Tailscale mesh — the phone in the drawer, the laptop that never sleeps,
the old PC by the TV. One coordinator splits work; agents join with one command,
heartbeat, and run whatever they are handed. Today it does two real things:
distributed CPU jobs (prime counting, word counting) and layer-sharded model
inference — first a deterministic toy model, then real llama.cpp GGUF models
through `--rpc` pooling. It is Node-only, zero npm dependencies, and every number
it shows comes from a real measurement. Owner: Aarav, 10th grade, Prayagraj,
India. Free for everyone, India-first.

---

## What exists today (be honest)

Version 0.4.0. Node >= 20, ESM, `"type": "module"`, zero npm dependencies
(`package.json` has no `dependencies`). Read `README.md` and `docs/REAL-MODELS.md`
for the full history; the code is the truth.

Real capabilities:

- **Coordinator** (`coordinator.js`, ~1260 lines): single-file HTTP server on
  port 7400 (`PORT` env) serving a monochrome dashboard at `/`, grid chat at
  `/chat`, and JSON at `/status.json`.
- **Agent** (`agent.js`, ~425 lines): `node agent.js [--name N] [--coord URL]
  [--port N]`, heartbeats every 3s via `POST /join`, polls `GET /poll` for jobs,
  runs them in a `node:vm` sandbox, posts `POST /result`. Also serves its model
  layers on a small shard server (port 7410+) at `POST /shard/run`.
- **Distributed CPU jobs**: `POST /job {"type":"primes","start":1,"end":1600000,
  "chunks":8}` or `{"type":"wordcount","text":"...","chunks":4}` — split into a
  batch, handed to whoever polls, results stitched.
- **Toy model sharding** (`model.js`): a deterministic 12-layer, 8-dim,
  seeded-weight model. Layers get contiguous balanced ranges across
  shard-capable agents; activations hop agent-to-agent; failover reassigns an
  unreachable holder's layers and retries once. Labelled untrained.
- **Real models + grid chat** (`lib/llama-command.js`, `lib/llama-chat.js`):
  agents advertise a local `rpc-server`; `GET /llama/command?model=<file.gguf>`
  returns a ready-to-run `llama-server ... --rpc ... --tensor-split ...` command,
  and `/chat` (`/api/llama/chat-config`, `POST /api/llama/chat`) proxies to a
  local llama-server's OpenAI endpoint reporting tokens/sec taken ONLY from its
  own `timings.predicted_per_second`, or a labelled wall-clock fallback. Never
  invents a number.
- **Battery-aware participation** (`lib/battery.js`): below 30% while
  discharging, a device goes standby — kept joined, layers pulled, dropped from
  the RPC pool, recovers on charge. Termux reads real battery; any machine can
  simulate with `MITTI_FAKE_BATTERY`.
- **Onboarding and tests**: `scripts/onboard-phone.sh` (one question, installs
  Node, builds rpc-server, joins) and `scripts/build-rpc-termux.sh`; `npm test`
  runs `node --test` over `test/{battery,llama-chat,llama-command}.test.mjs`.

Real limits — do not paper over these:

- **llama.cpp RPC pooling is capacity, not speed.** You fit a bigger model or a
  longer context across devices; tokens/sec does not rise — RPC is
  pipeline-parallel, each token hops device to device.
- **No authentication anywhere.** `rpc-server` has no auth; the coordinator
  accepts joins and jobs from anyone reaching port 7400. Trusted LAN or Tailscale
  only — never expose it to the internet. `node:vm` is isolation, not a security
  boundary.
- **Coordinator state is in-memory.** Restarting `node coordinator.js` loses all
  agents, jobs, shard maps and the last generated llama command.
- **No automatic discovery.** Every agent needs an explicit `--coord` URL.
- **Real LAN agents need the coordinator on all interfaces** (`server.listen(PORT)`, never `127.0.0.1`); loopback discovery on the same machine hides that.
- **Phones thermal-throttle.** Fast for two minutes, roughly half speed by minute
  ten. Plugged in, cool, screen-off is the good citizen.

---

## The vision

MittiGrid should be an **exo/OS for hardware** — think "Android or Windows, but a
resource-sharing system at least". Every device you own joins one grid and pools
its idle resources, so many low-end devices together provide the horsepower one
of them cannot. It must run models at **full speed and quality**, not only fit
bigger ones.

- **Windows is a required, first-class platform.** Aarav's devices are Windows
  PCs. Joining must be a real service or auto-start that survives reboot, not a
  terminal someone leaves open.
- **Many low-end devices** are the point: the drawer phone, the old laptop, the
  cheap mini-PC.
- **Full speed and quality** is the honest long-term target and a RESEARCH
  problem, not a promise. The honest path is named in Step 5 below —
  tensor-parallel / pipeline-parallel inference, advertising real GPU offload,
  KV-cache sharding. Until a measurement exists, claim nothing.
- **Free for everyone, forever. India-first.** No cloud bill, no accounts needed
  to use the core, no sign-up wall.

---

## The next milestone, in small steps

Do these in order. Each step names the files it touches and a done-criterion you
can check by running something. Run `npm test` and the real onboarding path on
real devices before calling any step done.

### Step 1 — First-class Windows agent (join on boot)

What to do: make `agent.js` auto-start on Windows so a PC joins the grid at boot,
with system-tray presence and clean start/stop — no terminal left open. No npm
dependency to lean on, so use Windows built-ins: a launcher `.cmd`/`.ps1` plus
Task Scheduler (`schtasks`, run at logon/startup) is the zero-dependency path.
Keep the manual CLI behaviour unchanged.

Files: `agent.js` (small additive `--windows-service` mode), new
`scripts/install-windows-service.ps1`, `README.md` (a Windows section).

Done-criterion: on a real Windows PC, run the installer, reboot, and the device
appears under AGENTS on `http://<pc-ip>:7400/` with a fresh `lastSeen`, without
anyone opening a terminal. `npm test` still passes.

### Step 2 — Advertise real resources, not just RAM

What to do: today the heartbeat carries `{battery, standby, ramGB, rpc}`. Extend
it to advertise CPU cores, GPU name/vendor and VRAM where detectable, free disk
and a network speed hint. Probe them in `agent.js`, carry them in `POST /join`,
store them in the coordinator's agent record, render them on the dashboard. On
Windows probe once at boot via built-in tools (`wmic`/PowerShell CIM), not on
every 3s heartbeat.

Files: `agent.js` (resource probe), `coordinator.js` (accept + store + render),
`README.md` (document the fields), `test/` (a pure parser for probe output).

Done-criterion: `curl http://localhost:7400/status.json` shows the new fields for
each online agent and the dashboard displays them; on a GPU machine the GPU name
and VRAM appear correctly. `npm test` passes.

### Step 3 — Real device identity and a shared secret / token auth

What to do: `rpc-server` and the coordinator have NO authentication today. Add a
grid secret: a token the user generates once and gives to every device. Agents
send it in `POST /join`, `/poll`, `/result` and to `/shard/run`; the coordinator
rejects anything without it. Ideally issue per-device identities so one leaked
device can be revoked without re-keying the fleet. Keep it simple — a home grid,
not a certificate authority.

Files: `coordinator.js` (auth on every route), `agent.js` (`--token` / env
`MITTI_TOKEN`), `scripts/onboard-phone.sh`, new `lib/auth.js` (pure, unit-tested),
`README.md` and `docs/REAL-MODELS.md` (safety checklist).

Done-criterion: `npm test` covers the auth check; with no token a join and a
`/shard/run` are rejected with a clear error; with the correct token everything
works end-to-end on two machines.

### Step 4 — Coordinator persistence and auto-discovery

What to do: coordinator state (agents seen, job history, shard map, last llama
command, grid secret) must survive a restart. Persist to a plain JSON file with
`node:fs` — no database, no dependency. Separately add auto-discovery so an agent
finds the coordinator with zero flags: a UDP broadcast beacon on the LAN is the
natural zero-dependency choice. Keep the explicit `--coord` override working.

Files: `coordinator.js` (load on boot, save on change), `agent.js` (beacon +
fallback), new `lib/persist.js` and `lib/discovery.js` (pure, unit-tested),
`README.md`, `.gitignore` (ignore the state file).

Done-criterion: restart the coordinator and previously seen agents, job history
and the last llama command are still in `/status.json`; a fresh agent with no
`--coord` on the same LAN finds and joins the grid. `npm test` passes.

### Step 5 — RESEARCH: the honest path to true speed and quality

This step is research. Nothing here may be claimed as working until it is
measured on real hardware. Write the plan, then build the smallest honest
prototype and benchmark it.

What to do: document and then prototype the difference between today's
pipeline-parallel RPC (capacity) and real speedups. Investigate tensor-parallel
inference (split one layer's matmuls across devices so a token uses all of them
at once), pipeline parallelism with micro-batching, real GPU offload per device,
and KV-cache sharding. Also honest quality work: which GGUF quant fits which
device mix, and what it costs.

Files: new `docs/SPEED-RESEARCH.md` (plan and results), a `lib/` prototype
module, `test/` for any pure logic, README/roadmap updates.

Done-criterion: `docs/SPEED-RESEARCH.md` states a concrete hypothesis, a
reproducible benchmark method, and at least one measured result with its source
labelled — or an honest "measured, and it did not help yet". A number without a
measurement is a failure of this step, not a success.

---

## Standing rules (never break)

- **Monochrome UI only: black / white / grey.** The palette in the code is
  `#0a0a0a`, `#fafafa`, `#a3a3a3`, and `rgba(255,255,255,...)`. NO blue, NO
  colour accents, NO 3D, NO emojis anywhere in code, UI or docs. Non-negotiable.
- **Free for everyone, forever. India-first.** No cloud bill, no accounts to use
  the core. Never add a paid dependency or a sign-up wall around core features.
- **Zero npm dependencies — Node built-ins only.** `package.json` has none today
  and must stay that way unless a step truly requires otherwise, and then say in
  the commit/PR exactly why.
- **Honest numbers only.** Never invent tokens/sec. Every number comes from a
  real measurement, labelled with its source (as `lib/llama-chat.js` does with
  `tokensPerSecondSource`). Prefer "unavailable" over a guess.
- **Simple enough that a 10th-grader can read and maintain it.** Plain-word
  explanations in comments and docs, small functions, obvious names.
- **Work in small verified steps.** Run `npm test` and the real onboarding path
  on real devices before claiming a step done. Update `README.md` and
  `docs/REAL-MODELS.md` when behaviour changes.
- **Keep the README's honesty section current.** If a limit is fixed, say so; if
  a number changes, re-measure it.

---

## How to start

```
cd F:\Projects\mittigrid
npm test                         # all green before you change anything
node coordinator.js              # terminal 1 — dashboard http://localhost:7400, chat /chat
node agent.js                    # terminal 2 — joins as <hostname>:<pid>
```

Then open `http://localhost:7400/` and confirm the agent appears, and
`http://localhost:7400/chat` for grid chat. On Windows, `tools\llama-server.exe`
and `models\gemma-3n-E2B-it-Q4_K_M.gguf` are already present — the generated
`llama-server` command in the dashboard's REAL MODEL section is the real path to
an answer. Full runbook: `docs/REAL-MODELS.md`.

**First step to do: Step 1 — make `agent.js` a first-class Windows auto-start
agent that joins the grid on boot.** Read `agent.js` end to end first, plan the
smallest zero-dependency Task Scheduler installer, then verify by rebooting a
real Windows PC and watching the device appear on the dashboard.