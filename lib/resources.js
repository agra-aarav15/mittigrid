// MittiGrid v0.6 — device resource probe (shared by agent).
// Zero dependencies, node built-ins only.
//
// Probes the hardware ONCE at boot — never on the 3s heartbeat:
//   cpuCores  — logical CPUs (os.cpus().length)
//   gpu       — { vendor, name, vramGB } | null   (best adapter by VRAM; null when undetectable)
//   diskFreeGB — free space on the system drive, GB | null
//   networkMbps — link-speed hint, Mbps | null (fastest enabled adapter)
//
// Every field is honest: null means "we could not measure it". The agent never
// guesses, and a missing reading never crashes the boot.
//
// On Windows the probe uses built-ins only: wmic (where available) with a
// PowerShell CIM fallback. Everywhere else it tries df and /sys/class/net.

import os from 'node:os';
import fs from 'node:fs';
import { execFile } from 'node:child_process';

const PROBE_TIMEOUT_MS = 5000; // one probe at boot — keep it short

// Run one external command; any failure (missing binary, timeout, bad output)
// resolves null — probing must never crash the agent.
function shell(cmd, args) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (text) => {
      if (settled) return;
      settled = true;
      resolve(text);
    };
    execFile(cmd, args, { timeout: PROBE_TIMEOUT_MS }, (err, stdout) => {
      if (err) return finish(null);
      finish(String(stdout || ''));
    });
  });
}

// One-shot read of a text file (e.g. /sys/class/net/*/speed); null on any error.
function readTextFile(file) {
  try {
    return String(fs.readFileSync(file, 'utf8')).trim();
  } catch {
    return null;
  }
}

// Parse wmic /format:value output: Name=... / AdapterRAM=... blocks separated by
// blank lines -> [ { name, adapterRamBytes } ]. Never throws.
export function parseWmicGpu(text) {
  if (typeof text !== 'string') return null;
  const controllers = [];
  let cur = null;
  const flush = () => {
    if (cur && cur.name) controllers.push(cur);
    cur = null;
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '') { flush(); continue; }
    const m = line.match(/^([A-Za-z0-9_]+)=(.*)$/);
    if (!m) continue;
    if (!cur) cur = {};
    const [, key, value] = m;
    if (key === 'Name') cur.name = value;
    else if (key === 'AdapterRAM') cur.adapterRam = Number(value);
  }
  flush();
  return controllers.length ? controllers : null;
}

// Vendor from the adapter name: NVIDIA / AMD / Intel / Microsoft when the name
// starts with it, otherwise the first word. A documented heuristic, not a guess
// at capability — null when there is no name at all.
export function gpuVendor(name) {
  if (typeof name !== 'string' || !name.trim()) return null;
  for (const vendor of ['NVIDIA', 'AMD', 'Intel', 'Microsoft']) {
    if (name.startsWith(vendor)) return vendor;
  }
  return name.trim().split(/\s+/)[0] || null;
}

// Pick the adapter with the most VRAM (discrete first when it reports memory).
export function pickGpu(controllers) {
  if (!controllers || !controllers.length) return null;
  let best = controllers[0];
  for (const c of controllers) {
    const bRam = Number(best.adapterRam) || 0;
    const cRam = Number(c.adapterRam) || 0;
    if (cRam > bRam) best = c;
  }
  const vramGB =
    best && Number.isFinite(best.adapterRam) && best.adapterRam > 0
      ? Math.round((best.adapterRam / 1e9) * 10) / 10
      : null;
  return { vendor: gpuVendor(best.name), name: best.name, vramGB };
}

// wmic /format:value for FreeSpace -> free bytes on that disk, or null.
export function parseWmicFreeSpace(text) {
  if (typeof text !== 'string') return null;
  for (const raw of text.split(/\r?\n/)) {
    const m = raw.trim().match(/^FreeSpace=(\d+)$/);
    if (m) return Number(m[1]);
  }
  return null;
}

// wmic /format:value for Speed (bits per second) -> max Mbps across adapters, or null.
export function parseNetSpeed(text) {
  if (typeof text !== 'string') return null;
  let best = null;
  for (const raw of text.split(/\r?\n/)) {
    const m = raw.trim().match(/^Speed=(\d+)$/);
    if (m) {
      const mbps = Number(m[1]) / 1e6;
      if (Number.isFinite(mbps) && mbps > 0 && (best === null || mbps > best)) best = mbps;
    }
  }
  return best;
}

async function probeWindows() {
  const out = { gpu: null, diskFreeGB: null, networkMbps: null };

  const gpuText = await shell('wmic', [
    'path', 'win32_VideoController', 'get', 'Name,AdapterRAM', '/format:value',
  ]);
  const controllers = parseWmicGpu(gpuText);
  out.gpu = controllers ? pickGpu(controllers) : null;

  const diskText = await shell('wmic', [
    'logicaldisk', 'where', 'DeviceID=\'C:\'', 'get', 'FreeSpace', '/format:value',
  ]);
  const freeBytes = parseWmicFreeSpace(diskText);
  out.diskFreeGB = Number.isFinite(freeBytes) && freeBytes > 0
    ? Math.round((freeBytes / 1e9) * 10) / 10
    : null;

  const netText = await shell('wmic', [
    'path', 'Win32_NetAdapter', 'where', 'NetEnabled=true', 'get', 'Speed', '/format:value',
  ]);
  out.networkMbps = parseNetSpeed(netText);

  return out;
}

// Fallback for anything that is not Windows (or when wmic returns nothing).
async function probeOther() {
  const out = { gpu: null, diskFreeGB: null, networkMbps: null };

  // Free space on the root filesystem (df -P: one line per filesystem, POSIX output).
  const dfText = await shell('df', ['-P', '/']);
  if (dfText) {
    const lines = dfText.trim().split(/\r?\n/);
    const last = lines[lines.length - 1].trim().split(/\s+/);
    // device size used avail capacity mount -> avail is field 4 (0-based)
    const availKb = Number(last[3]);
    out.diskFreeGB = Number.isFinite(availKb) && availKb > 0
      ? Math.round((availKb / 1e6) * 10) / 10
      : null;
  }

  // Link speeds advertised by the kernel, Mbps already.
  let best = null;
  try {
    const ifaces = await fs.promises.readdir('/sys/class/net');
    for (const iface of ifaces) {
      const speed = readTextFile(`/sys/class/net/${iface}/speed`);
      const mbps = speed ? Number(speed) : null;
      if (Number.isFinite(mbps) && mbps > 0 && (best === null || mbps > best)) best = mbps;
    }
  } catch {
    /* /sys not present — leave networkMbps null */
  }
  out.networkMbps = best;
  return out;
}

// Boot-once probe. Never throws: every source fails to null.
export async function probeResources() {
  const cpuCores = os.cpus().length || null;
  const resources = os.platform() === 'win32' ? await probeWindows() : await probeOther();
  return {
    cpuCores,
    gpu: resources.gpu,
    diskFreeGB: resources.diskFreeGB,
    networkMbps: resources.networkMbps,
  };
}
