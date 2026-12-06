// MittiGrid v0.8 — LAN auto-discovery (a tiny UDP broadcast beacon).
// Zero dependencies, node built-ins only.
//
// The idea, in plain words:
//   - The coordinator announces itself on the local network every 2 seconds
//     with a small UDP packet: {"magic":"mittigrid-beacon-1","port":7400,...}
//   - An agent started without --coord listens for that packet for a few
//     seconds and joins whoever answered. Same Wi-Fi/LAN, zero flags typed.
//   - The explicit --coord flag always wins — discovery is only the fallback.
//
// Honest limits: Windows may ask for firewall permission for UDP 7411 the
// first time; corporate networks often block broadcasts; Tailscale meshes are
// often configured not to carry them. When no beacon is heard, the agent says
// so and falls back — it never invents an address.

import dgram from 'node:dgram';

export const DISCOVERY_PORT = 7411;
export const BEACON_MAGIC = 'mittigrid-beacon-1';

// The packet a coordinator sends. Pure string in, pure string out.
export function beaconPacket({ port, name }) {
  return JSON.stringify({ magic: BEACON_MAGIC, port: Number(port), name: String(name || '') });
}

// Parse one received packet. Anything that is not our beacon -> null.
export function parseBeacon(text) {
  let raw;
  try {
    raw = JSON.parse(String(text));
  } catch {
    return null;
  }
  if (!raw || raw.magic !== BEACON_MAGIC) return null;
  const port = Math.floor(Number(raw.port));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { port, name: typeof raw.name === 'string' ? raw.name : '' };
}

// Coordinator side: broadcast the beacon every intervalMs. Returns
// { close() }. Never throws — a network that forbids broadcast just means
// the packet does not go out, and discovery quietly stays unused.
export function startBeacon({ port, name, intervalMs = 2000, udpPort = DISCOVERY_PORT }) {
  const sock = dgram.createSocket('udp4');
  const packet = Buffer.from(beaconPacket({ port, name }));
  const send = () => {
    // the LAN broadcast, plus loopback so agents on THIS machine hear it too
    for (const address of ['255.255.255.255', '127.0.0.1']) {
      try { sock.send(packet, udpPort, address); } catch { /* keep beaconing */ }
    }
  };
  sock.bind(() => {
    try { sock.setBroadcast(true); } catch { /* network says no — fine */ }
    send(); // announce immediately, then on every interval
  });
  const timer = setInterval(send, intervalMs);
  timer.unref(); // the beacon must never keep the process alive on its own
  return {
    close: () => {
      clearInterval(timer);
      try { sock.close(); } catch { /* already closed */ }
    },
  };
}

// Agent side: resolve the first beacon heard within timeoutMs, or null.
// Loopback wins: on the machine that runs the coordinator, the LAN broadcast
// and the 127.0.0.1 unicast can both arrive, in either order. The broadcast
// carries the LAN address, which a firewall may refuse even locally, so keep
// it as a fallback and keep listening for the loopback one.
// Never throws; a missing network, a firewall, or silence all mean null.
export function discover({ timeoutMs = 5000, udpPort = DISCOVERY_PORT } = {}) {
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    let fallback = null;
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock.close(); } catch { /* already closed */ }
      resolve(result);
    };
    timer = setTimeout(() => finish(fallback), timeoutMs);
    sock.on('message', (msg, rinfo) => {
      const beacon = parseBeacon(msg.toString());
      if (!beacon) return;
      const found = { host: rinfo.address, port: beacon.port, name: beacon.name };
      const loopback = rinfo.address === '127.0.0.1' || rinfo.address === '::1';
      if (loopback) return finish(found);
      if (!fallback) fallback = found;
    });
    sock.on('error', () => finish(null));
    try {
      sock.bind(udpPort);
    } catch {
      finish(null);
    }
  });
}
