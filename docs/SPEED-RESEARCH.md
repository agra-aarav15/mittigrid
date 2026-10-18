# MittiGrid — speed research: making one real model faster with many devices

Status: v0.8. This document is the plan AND the first honest measurement.

The vision: pool many devices and run one real 7B-500B model at full quality
and full speed. There are exactly three ways computing gets shared, and they
solve different problems. This page explains each in plain words, then shows
what we actually measured on real hardware — and what we did not.

## The three ways, in plain words

**1. Pipeline-parallel — what MittiGrid does today.**
Whole layers live on different devices. Device A computes layers 0-6, sends
the activation vector to device B, which computes 6-12, and so on. Pros: it
is simple, and it lets a model far bigger than any single device's RAM run at
all. Con: one token's pass still walks device A -> B -> C one after another,
so a slow hop or a slow device is felt on every token. llama.cpp's `--rpc`
works this way: the main `llama-server` keeps the token loop and offloads
layer ranges to `rpc-server` processes. `--tensor-split 3,2,1` in the
generated MittiGrid command is llama.cpp's ratio dial: it splits the LAYER
RANGES between workers proportionally to fit their RAM — despite the name it
is not intra-layer tensor parallelism.

**2. Tensor-parallel — every device computes at the same time.**
Cut ONE layer's matrix across devices. Each device multiplies its own rows
during the same token; the partial answers are pasted back together before
the next layer. Latency per token drops toward "the slowest device", instead
of "the sum of all devices". Cost: after every layer the devices must
exchange small vectors (an all-reduce), so it only pays when the math per
layer is much slower than one round-trip. As of llama.cpp's current GGUF/RPC
design, this is not implemented — the promise is real, the support is not
there yet. That is why MittiGrid's roadmap treats it as research, not a
feature.

**3. GPU offload — the biggest lever inside ONE device.**
`-ngl 99` moves as many layers as VRAM allows onto the GPU of each device.
Arithmetic (not a measurement): a 7B model in Q4_K_M is roughly 4.4 GB, or
~0.14 GB per layer at 32 layers; the MX150 (2.1 GB) in the lab machine could
hold on the order of ten layers if all of that VRAM were free — it is not,
so expect fewer. The rest stays on CPU. This is already available on every
device that runs the generated command; it costs nothing new to implement.

## What we measured (the lab)

`scripts/bench-tensor-parallel.mjs` — a real two-process experiment, the
same transport shape MittiGrid uses for a shard hop (HTTP + JSON), except
over loopback instead of a LAN. One process computes a full N x N matvec;
two worker processes each compute half the rows in parallel; the script
sends the activation vector to both at once, waits for both partial answers
and pastes them back together. It also measures the round-trip floor
(`POST /ping`).

Run it yourself:

```
node scripts/bench-tensor-parallel.mjs        # default sizes 512, 2048, 3072
```

Machine: ASUS laptop — Intel Core i7-8550U (8 logical CPUs), 17.1 GB RAM,
Windows, Node v24.14.0. Two runs, 2026-10-18:

```
 512 x  512 | baseline 0.50 ms | 2-way 3.20 ms | speedup 0.15x | ping 0.58 ms | split-exact yes
2048 x 2048 | baseline 8.37 ms | 2-way 9.96 ms | speedup 0.84x | ping 0.62 ms | split-exact yes
3072 x 3072 | baseline 18.47 ms | 2-way 15.33 ms | speedup 1.20x | ping 0.57 ms | split-exact yes

 512 x  512 | baseline 0.29 ms | 2-way 2.46 ms | speedup 0.12x | ping 0.50 ms
2048 x 2048 | baseline 9.85 ms | 2-way 11.77 ms | speedup 0.84x | ping 0.86 ms
3072 x 3072 | baseline 22.44 ms | 2-way 19.40 ms | speedup 1.16x | ping 0.85 ms
```

(`split-exact yes` means the pasted-together answer is bit-for-bit identical
to the single-process answer — proven in `test/tensor-parallel.test.mjs`
across 2, 3, 5 and 8-way splits, not just "close".)

**What the numbers say.**
- The overhead floor is one hop: 0.5-0.9 ms on loopback with JSON.
- At 512 x 512 the math (0.3-0.5 ms) is far below that floor: splitting made
  it **7-9x slower**. Tiny layers should never be split.
- At 2048 x 2048 the math is ~9-10 ms: splitting breaks even to slightly
  worse (0.84x) — JSON + two hops eat the gain.
- At 3072 x 3072 the math is ~18-22 ms: splitting finally wins (1.16-1.20x).
  Why not 2x? JSON serialization of the vector, HTTP framing, the parent's
  merge, and shared memory bandwidth — all real costs of this transport.

**The rule of thumb that falls out of it:** tensor-splitting pays only when
the compute per piece clearly exceeds one round-trip plus serialization.
On this machine that crossover sits between 2048 and 3072 rows for a 2-way
split over loopback.

## What this does NOT prove (honest limits)

- **Not llama.cpp.** Our matvecs are JavaScript float64. llama.cpp does the
  same shapes in optimized C++ (SIMD, quantized int4/int8, GPU). Its compute
  per layer can be milliseconds OR microseconds depending on hardware — so
  the crossover row-count in real life is different, likely much higher on
  GPUs and much lower on fast interconnects (NVLink, PCIe).
- **Not a LAN.** Loopback round-trip is ~0.6 ms. Real Wi-Fi between two
  devices on a home network is typically 2-20 ms. That pushes the crossover
  up, i.e. makes tensor splitting across Wi-Fi LESS attractive, not more.
- **Not GGUF math.** Quantized inference is memory-bandwidth-bound: moving
  4.5 bytes/param shard weights costs differently than our float64 test.
- The lab machine is a 4-core/8-thread 2018 laptop; numbers on your devices
  will differ. That is fine — the method is the point, and it is one command
  to rerun.

## What this means for the roadmap (in order)

- [x] Prove row-split matvec is exact and measurable (this document + tests)
- [ ] Measure the real thing: generated `llama-server --rpc ...` command,
      1 vs 2 vs 3 devices, tokens/sec per count, on the LAN — needs a real
      GGUF download and devices (`docs/REAL-MODELS.md` is the runbook)
- [ ] Measure the Wi-Fi hop: same bench, transport across two real devices
      instead of loopback, to place the true crossover
- [ ] GPU offload first: add `-ngl` guidance per device to the generated
      command (how many layers fit in each device's free VRAM)
- [ ] Batching before splitting: llama-server processes several requests per
      pass; that is throughput on a pipeline grid and costs nothing to adopt
- [ ] Revisit true tensor-parallel only when llama.cpp ships intra-layer
      split support (track upstream; do not promise it before it exists)

## The honest summary

Pipeline-parallel (today): runs models bigger than any one device, pays a
hop per token. Tensor-parallel (researched): the only technique that makes a
SINGLE token faster with more devices, but needs compute much larger than
the transport per layer — proven measurable, not yet viable on JSON-over-LAN,
not yet supported by llama.cpp. GPU offload (immediate): the most speed for
free, limited by VRAM. In practice for MittiGrid the near-term levers are
GPU offload, batching and wired connections — with tensor-parallel parked
until its prerequisites are actually measured.
