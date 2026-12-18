# MittiGrid — every device you own, one brain.

MittiGrid pools the idle compute of every device on your network into one grid. The phone in the drawer, the laptop that never sleeps, the old PC by the TV — together they run jobs no single one of them could.

## The vision

Every home already has a datacenter hiding in plain sight: processors sitting idle most of the day in devices you already own. MittiGrid's goal is simple to say and hard to do: **every device connected to one network — your LAN, or a Tailscale mesh — connects and pools its resources, so small devices together run large jobs.** No cloud bill, no e-waste, no rentals. Your hardware, your network, your data, your rules.

## Start it in one command

Two ways, no build step and no dependencies (Node 20 or newer, nothing to install):

- **No git:** download `mittigrid-v0.1.0-poc.zip` from the [v0.1.0 release](https://github.com/agra-aarav15/mittigrid/releases/tag/v0.1.0), unzip, then `node coordinator.js`.
- **With git:** `git clone https://github.com/agra-aarav15/mittigrid && cd mittigrid && node coordinator.js`.

The coordinator prints the dashboard address and the grid password, and serves http://localhost:7400. Everything below builds on that one command.

## Quickstart — the real thing, end to end

```
# 1. start the coordinator (the laptop) — the first run prints the grid
#    secret and saves it to state/grid-secret
node coordinator.js

# 2. join devices — every device needs that secret
#    laptop / any PC (on the coordinator machine it is found automatically):
node agent.js
#    from other machines (same LAN: no address needed — discovery finds it):
node agent.js --token <secret>
#    to pin the coordinator explicitly (or over Tailscale):
node agent.js --coord http://<pc-ip>:7400 --token <secret>
#    every Android phone (Termux) — asks two questions, does everything else:
sh scripts/onboard-phone.sh

# 3. copy the llama-server command the coordinator generates from the live
#    pool (dashboard REAL MODEL section, or):
curl "http://localhost:7400/llama/command?model=gemma-3n-E2B-it-Q4_K_M.gguf"

# 4. run that command on the laptop (llama.cpp + the model: docs/REAL-MODELS.md)

# 5. open grid chat — real answers, real tokens/sec, per-device split:
#    http://localhost:7400/chat
```

Model download, exact commands, and the honest speed table: [docs/REAL-MODELS.md](docs/REAL-MODELS.md).

## What v0.9 adds — one job a day, by itself

The grid had no reason to stay on: every job waited for a person to submit it. Now it runs one job a day on its own, and the dashboard shows what happened.

- **A daily run at 09:00 local** (`MITTI_DAILY_HOUR` / `MITTI_DAILY_MINUTE` to change it). The coordinator asks whatever devices are awake for a fixed, small prime count, one part per awake computer (at most 8), then records what came back: how many computers took part, how many parts finished, how long it took, and which was fastest per part.
- **It waits instead of wasting the day.** An empty grid is not a run: if no computer is awake at 09:00, the run stays owed and starts as soon as one joins. A coordinator that was off all morning still does the day's run when it starts.
- **Once a day means once.** The last run's date is saved, so a restart cannot start a second run the same day. A run interrupted by a restart is resumed, not repeated — its parts go back to the queue.
- **It cannot hang the grid.** The run has a deadline (3 minutes; `MITTI_DAILY_DEADLINE_MS` to change it, floor 1 minute). A part still missing at that point is recorded as one that did not come back, never as finished.
- **You can see it:** the dashboard has an EVERY DAY, BY ITSELF table (last 7 runs), `GET /daily.json` has the raw record, and `POST /daily/run` (with the grid password) runs it now.
- **Measured, not assumed** (this machine, one real agent): a hand-requested run finished 1 part on 1 computer in 3.8 s; with no request at all and the hour due, it started when the device joined and finished in 3.2 s; after a restart it showed 1 run, `due=false`, and did not start another; with the device killed mid-run and a 60 s deadline, it closed at 60.2 s as `partial` — *"0 of 1 part(s) finished in 60.2 s — 1 did not come back."* `npm test`: 82 tests / 82 pass / 0 fail.

## What v0.4 adds (honest)

v0.4 kills the demo scripts and puts the real model front and center:

- **GRID CHAT** — `http://localhost:7400/chat`, same monochrome design as the dashboard. Type a prompt, get a real answer from Gemma 3n through llama.cpp. Every answer shows **tokens/sec taken only from llama-server's own timings** (`predicted_per_second`) — or, if timings are missing, a wall-clock calculation clearly labeled **measured**. It never invents a number. It also shows the **device split**: each device's share of the tensor-split the command generator produced.
- **`GET /api/llama/chat-config`** — probes llama-server live (`/health`) and reports `{llamaUrl, model, workers, command}`. When no llama-server is up, `llamaUrl` is empty and the page says so honestly, printing the exact command to run.
- **`POST /api/llama/chat`** — proxies `{messages}` to llama-server's OpenAI endpoint (`/v1/chat/completions`, non-streaming) and returns `{content, tokensPerSecond, tokensPerSecondSource, tokens, deviceSplit}`.
- **Phone onboarding** — `scripts/onboard-phone.sh`, a one-shot Termux script that asks for the coordinator's address, installs Node.js, builds rpc-server (reusing the build on re-runs), starts it, and joins the grid — every step explained in plain words for someone who has never used a terminal.
- **The runbook** — [docs/REAL-MODELS.md](docs/REAL-MODELS.md) is now the real path: exact llama.cpp release download for Windows, exact Gemma 3n E2B/E4B GGUF commands, the generated llama-server command explained, and the honest tok/s table.

What v0.4 does **not** do: make phones speed up tokens (RPC pooling is capacity, not speed), authentication, persistence (coordinator state is in-memory).

## What v0.1 actually does (honest)

v0.1 is a proof of concept, not the vision. Here is exactly what works:

- **One-command agent join** from any device on the network: `node agent.js --coord http://<pc-ip>:7400`
- **Live in-browser dashboard** — agents, jobs, and stats, auto-refreshing, plain dark design
- **Distributed CPU jobs proven across 2+ devices** — prime counting and word frequency, split into chunks and executed in parallel by whichever agents show up. Submit with `POST /job {"type":"primes","start":1,"end":1600000,"chunks":8} (or let the daily run do it: SEE `v0.9` below)` and watch the jobs table (or `POST /job {"type":"wordcount","text":"...","chunks":4}`).

What v0.1 does **not** do: model inference, automatic device discovery, authentication, or persistence (coordinator state is in-memory). The agent sandbox is `node:vm` isolation, not a security boundary.

## What v0.2 adds (honest)

v0.2 keeps every v0.1 feature and adds the first real piece of the vision: **a model's layers, divided across your devices.**

- **Layer-sharded toy model** — a fixed 12-layer model (seeded deterministic weights, 8-dim activations, tanh per layer, 8-to-4 head, argmax token) is split into contiguous layer ranges balanced across shard-capable agents: 2 agents host 6+6 layers, 3 agents host 4+4+4. Rebalanced on every join and leave.
- **Activations hop device-to-device** — `POST /model/infer` starts the pass at the first shard-holder; each agent computes its layers and forwards the activations over HTTP **directly to the next agent** (next hop learned from the coordinator), until the holder of the last layer applies the head and returns the final vector. The coordinator records the total ms and a per-hop trace; the dashboard's PULSE MAP replays it.
- **Each device keeps its normal work** — an agent hosting layers still heartbeats and still executes primes/wordcount jobs. The shard runs in the background on a tiny per-agent HTTP server (port 7410+ by default, `--port` to pin it).
- **Fault tolerance proven** — if a shard-holder is unreachable (connection error or 2s timeout), the coordinator reassigns its layers to a surviving agent in memory (`shard <range> moved <from> -> <to>`) and retries the pass once. The final vector comes out identical, because the sharded math is deterministic.
- **Honest label** — the toy model is **untrained**. It proves shard assignment, the activation pipeline, and failover — not the quality. Real weights are v0.3's job (below).

What v0.2 does **not** do yet: real model weights or GPU work, parallel inference (one forward pass at a time), authentication, or persistence (coordinator state is in-memory). The shard endpoint and the `node:vm` sandbox are isolation, not a security boundary.

## What v0.3 adds (honest)

v0.3 keeps every v0.1 + v0.2 feature and points the grid at real models: **llama.cpp RPC worker discovery, battery-aware participation, and a live pulse map.**

- **Battery-aware participation** — every heartbeat carries `{battery, standby, ramGB, rpc}`. A device reading below 30% while discharging flips to **standby**: the coordinator pulls its model layers (they move to survivors through the existing failover path) and drops it from the llama RPC pool, but keeps it joined — and it recovers automatically once it charges. On Termux the agent reads the real battery; anywhere else, simulate one: `MITTI_FAKE_BATTERY='{"level":22,"charging":false}'`.
- **RPC advertisement** — an agent that finds a local llama.cpp `rpc-server` (env `MITTI_RPC_PORT`, else a one-time 1s TCP probe of `127.0.0.1:50052` at boot) advertises `{rpc:{host,port}}` plus its RAM (`os.totalmem`, 1 decimal) to the coordinator.
- **One command for pooled RAM** — `GET /llama/command?model=<file.gguf>` returns a ready-to-run `llama-server` command using only live, charged workers (`--rpc` biggest-RAM-first, `--tensor-split` proportional to each worker's RAM). `GET /llama/status` shows the pool; 404 with a clean error when nobody has joined.

What v0.3 does **not** do: load GGUF weights itself (it orchestrates `llama-server` via `--rpc`), make tokens faster (RPC pooling is capacity, not speed), authentication, or persistence.

## Real models (llama.cpp RPC)

With a llama.cpp `rpc-server` running on each device (one-command build for Termux, full runbook: [docs/REAL-MODELS.md](docs/REAL-MODELS.md)), the coordinator turns your devices into one shared memory pool for llama.cpp:

```
curl "http://<coordinator-ip>:7400/llama/command?model=gemma-3n-E2B-it-Q4_K_M.gguf"
# -> llama-server -m gemma-3n-E2B-it-Q4_K_M.gguf --rpc 192.168.1.20:50052,192.168.1.10:50052 --tensor-split 16,8 --host 0.0.0.0 --port 8080 -ngl 99
```

Honest limits (full list in the runbook):

- **Capacity, not speed** — you fit bigger models across devices; tokens still hop device-to-device. E2B on a laptop CPU alone: measured 5-10 tok/s; adding phones does not raise that number, it raises what fits.
- **rpc-server has NO authentication** — trusted LAN or Tailscale only. Never expose it to the internet.
- **Phones thermal-throttle** — plugged in, cool, and screen-off is the good citizen.

**Battery rule:** a device holds model shards and joins the RPC pool only while above 30% battery or charging. Below that it goes standby — kept joined, layers moved to survivors, excluded from generated commands — and reappears automatically once it charges.

## Architecture

```
 [agent phone]    [agent laptop]    [agent old PC]
       |                |                |
       +---- join / poll / result -------+
                        |
              [ coordinator :7400 ]
                        |
        [ dashboard  http://<pc>:7400/  |  grid chat /chat ]

 real model — one llama-server command pools every device's RAM:

 [llama-server on laptop] --rpc--> [phone A rpc-server :50052]
        |  --rpc--> [phone B rpc-server :50052]
        +  --tensor-split proportional to each device's RAM

 v0.2 toy model — one forward pass through the sharded pipeline:

 [coordinator] --input--> [agent A  layers 0-6] --activations--> [agent B  layers 6-12]
      ^                                                                        |
      +----------------------------- final vector -----------------------------+
```

Agents heartbeat and pull work; the coordinator splits jobs into chunks and stitches results. Shard assignments ride the same heartbeat channel as control messages on poll (`{type:'shard', start, end}`) — no new endpoints on the agent side, no extra config. Zero npm dependencies — Node built-ins only.

## Run it

Two terminals on the laptop to see it alive; one more per device you join:

```
node coordinator.js          # terminal 1 — dashboard at http://localhost:7400, chat at /chat
node agent.js                # terminal 2 — joins as <hostname>:<pid>, hosts layers
```

Join from another device on the LAN (the grid secret came from the coordinator's first start; it lives in `state/grid-secret`):

```
node agent.js --coord http://<pc-ip>:7400 --name old-phone-1 --token <secret>
```

Options: `agent.js --name <name> --coord <url> --port <shard-port> --token <secret>` (or `MITTI_TOKEN`) · coordinator port: `PORT=7400` · llama-server target for chat: `MITTI_LLAMA_HOST` / `MITTI_LLAMA_PORT`.

Endpoints: `POST /model/infer {"input":[8 numbers]}` runs one toy-model pass · `GET /model/status` shows the shard map and last trace · `GET /llama/status` · `GET /llama/command?model=<file.gguf>` (RPC worker pool) · `GET /api/llama/chat-config` and `POST /api/llama/chat {"messages":[...]}` (grid chat bridge) · `POST /job` for distributed CPU tasks.

## Windows: join on boot (first-class agent)

v0.5, so far, is about being a first-class citizen on Windows — this section is the first piece.

A Windows PC should join the grid on its own — not sit in a terminal someone has to keep open. Zero npm dependencies, Windows built-ins only: one Task Scheduler task (`schtasks`-style, registered through PowerShell's `Register-ScheduledTask` — same Windows Task Scheduler, but paths with spaces survive), a tray icon built from the WinForms that ship with Windows, and the agent's own `--windows-service` mode.

Install (from the mittigrid folder), two questions asked:

```
powershell -ExecutionPolicy Bypass -File scripts\install-windows-service.ps1
```

What it does: finds Node.js (needs 20+), asks for the coordinator's address (Enter = `http://localhost:7400`, same forgiving format as the phone onboarding — `192.168.1.5` alone works, `http://` and `:7400` are filled in), asks for the grid token (found automatically in `state\grid-secret` when this PC runs the coordinator), checks the coordinator answers (a warning if not — the agent retries every 3s forever, so writing the address now is not a point of failure), registers the task, and starts the tray + agent right away.

What you get:

- **A tray icon next to the clock** — visible proof the grid is running, with a menu: open dashboard, open grid chat, start/stop the agent, view the log. Right-click → **Stop agent** to leave the grid; **Exit tray** only closes the icon.
- **No terminal left open** — the agent runs hidden under `--windows-service`. Everything it prints also lands in `logs\agent.log` (readable from the tray menu; rotated to `agent.old.log` past 1 MB).
- **Joins at logon, survives reboot** — the task triggers at logon, so after a reboot the PC re-joins as soon as you log on. While the PC is locked the agent keeps running (the session survives lock). Honest note: a PC sitting at the login screen *before* you log on is not joined yet.
- **One device row, not one per boot** — in service mode the default agent name is just the hostname (`--name` still works), so every reboot shows the same device with a fresh `lastSeen` instead of piling up `hostname:pid` rows.
- **No admin rights needed** — the task belongs to your user, not the system.

Remove it when you want:

```
powershell -ExecutionPolicy Bypass -File scripts\install-windows-service.ps1 -Remove
```

Honest Windows notes:

- **Battery standby does not trigger on Windows** — the battery reader is Termux-only, so a Windows laptop on 10% keeps full participation. Unplug responsibly.
- **llama.cpp's `rpc-server` binary itself is still unauthenticated** — MittiGrid's coordinator and shard servers now check the grid secret, but rpc-server is a stock llama.cpp program. Trusted LAN/Tailscale only, as always.
- **Manual CLI is the same command, plus the token**: `node agent.js --token <secret>` (on the coordinator machine the token is found automatically); `--windows-service` is additive (log file + pid file + stable name, nothing more).

## What v0.6 adds (honest)

v0.6 advertises real hardware instead of only RAM — `curl http://localhost:7400/status.json` shows it per agent and the dashboard renders it:

- **cpuCores** — logical CPU count (`os.cpus().length`)
- **gpu** — `{vendor, name, vramGB}`: the adapter with the most VRAM, probed once at boot via Windows built-ins (`wmic`, PowerShell CIM fallback). `null` when undetectable — never guessed.
- **diskFreeGB** — free space on the system drive, GB
- **networkMbps** — fastest enabled adapter link speed, Mbps hint. `null` on builds that expose no adapter class — honestly absent, never invented.

Probed once at boot (lib/resources.js) and carried with every 3s heartbeat, so an idling device costs the grid almost nothing. On Windows probe once at boot via built-ins (`wmic`/PowerShell CIM), not on every heartbeat. The coordinator stores the snapshot in each agent record and renders it in the agents table (`gpu`, `vram gb`, `disk gb`, `net mbps`).

## What v0.7 adds (honest)

v0.7 gives the grid a lock. Until now anyone reaching port 7400 could join and take jobs; now every route that changes the grid or spends compute requires one shared secret:

- **The coordinator makes the secret on its first start** (64 random hex characters, `crypto.randomBytes`), prints it once, and keeps it in `state/grid-secret`. No accounts, no sign-up — one token, like a Wi-Fi password.
- **Devices join with it**: `node agent.js --token <secret>` or `MITTI_TOKEN`. On the coordinator machine the agent finds `state/grid-secret` automatically. The Windows installer and the phone onboarding ask for it and remember it (the phone keeps it in `~/.mittigrid-token`, chmod 600).
- **Protected**: `/join`, `/poll`, `/result`, `/job`, `/model/infer`, `/model/next`, `POST /api/llama/chat`, and every agent's `POST /shard/run` (hops carry the secret too). Missing or wrong token → HTTP 401 with a plain-word error.
- **Open (read-only)**: the dashboard `/`, chat page `/chat`, `/status.json`, `/model/status`, `/llama/status`, `/llama/command`, `/api/llama/chat-config`, `/shard/status`. They show the same information the dashboard shows anyway; nothing there changes state or spends compute.
- **Constant-time comparison** — a stranger cannot learn the token by measuring how long wrong guesses take to fail (`crypto.timingSafeEqual`).
- **Not yet per-device keys**: one leaked device leaks the shared secret and means re-keying the fleet. Per-device identities with a ban list are the honest next step (roadmap).

What v0.7 does **not** do: encrypt traffic (still HTTP on your LAN) or protect llama.cpp's own `rpc-server` binary (state surviving restarts arrived in v0.8).

## What v0.8 adds (honest)

**The coordinator forgets nothing anymore.** `state/coordinator-state.json` keeps every device the grid has seen, the job history, the shard map and the last generated llama command. Restart the coordinator and `/status.json` still shows them: devices that are gone stay visible but offline — the honest picture — and flip back online on their next heartbeat. Jobs that were mid-flight go back to the queue. The write is tmp+rename every couple of seconds when something changed (node:fs only, no database), and the file is gitignored along with the grid secret.

**Agents find the coordinator by themselves.** The coordinator broadcasts a small UDP beacon every 2 seconds (`lib/discovery.js`, port 7411). An agent started without `--coord` listens for it and joins whoever answers:

```
node agent.js --token <secret>
```

On a quiet network (or when a firewall eats UDP) the agent says so plainly and falls back to `http://localhost:7400` — it never invents an address. `--coord` always wins when given. Windows may ask for firewall permission for UDP 7411 the first time; allow it if you want zero-flag joining on that PC.

**Speed research, measured not promised.** `docs/SPEED-RESEARCH.md` explains the three ways multi-device compute can make one model faster (pipeline, tensor-parallel, GPU offload) and reports the first real experiment: `scripts/bench-tensor-parallel.mjs` splits a matvec across two processes over HTTP loopback. Measured on the lab laptop (i7-8550U): 512x512 → 0.12x (splitting loses badly), 2048x2048 → 0.84x, 3072x3072 → 1.16-1.20x — bit-for-bit exact, but only worth it when the math dwarfs one round-trip. The honest conclusion and the next measurements (real llama.cpp, real Wi-Fi) are in the doc.

## Tailscale tip

Install [Tailscale](https://tailscale.com) on every device, then point agents at the coordinator's Tailscale IP:

```
node agent.js --coord http://100.x.y.z:7400
```

The mesh works across the internet and stays private — no ports forwarded, no cloud in the middle.

## Roadmap

- [x] ~~Coordinator persistence and UDP auto-discovery~~ (v0.8) — agents find the coordinator with zero flags
- [x] ~~First speed measurement~~ (v0.8, docs/SPEED-RESEARCH.md) — tensor-split crossover measured; real llama.cpp + Wi-Fi benchmarks next
- [ ] Measure the real thing: generated llama-server command, 1 vs 2 vs 3 devices, tokens/sec on the LAN (needs a real GGUF download)
- [ ] Per-device keys with a ban list — revoke one leaked device without re-keying the fleet
- [ ] Streaming answers in grid chat (tokens as they arrive)
- [ ] WebGPU devices — phones and laptops contributing their GPUs
- [ ] Sandbox hardening — beyond `node:vm`, real isolation per job
- [ ] Job retry when an agent disappears mid-task

## License

AGPL-3.0 — see [LICENSE](LICENSE).
