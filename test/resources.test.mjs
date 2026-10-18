// MittiGrid v0.6 — unit tests for lib/resources.js (resource probe parsers).
// The parsers are pure: they turn raw command output into numbers, never touch
// hardware, never throw. Run: node --test test/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  probeResources,
  parseWmicGpu,
  gpuVendor,
  pickGpu,
  parseWmicFreeSpace,
  parseNetSpeed,
} from '../lib/resources.js';

test('probeResources returns the documented shape', async () => {
  const r = await probeResources();
  assert.ok(r);
  assert.equal(typeof r.cpuCores, 'number');
  assert.ok(r.cpuCores > 0, 'this machine has at least one logical CPU');
  // every other field is a number or null — never a guess, never a crash
  assert.ok(r.gpu === null || (typeof r.gpu === 'object' &&
    typeof r.gpu.vendor === 'string' && typeof r.gpu.name === 'string' &&
    (r.gpu.vramGB === null || typeof r.gpu.vramGB === 'number')));
  assert.ok(r.diskFreeGB === null || typeof r.diskFreeGB === 'number');
  assert.ok(r.networkMbps === null || typeof r.networkMbps === 'number');
});

test('parseWmicGpu: one wmic /format:value block -> one controller', () => {
  const out = parseWmicGpu(
    'AdapterRAM=2147483648\nName=NVIDIA GeForce MX150\n\n',
  );
  assert.deepEqual(out, [{ name: 'NVIDIA GeForce MX150', adapterRam: 2147483648 }]);
});

test('parseWmicGpu: adapter RAM missing -> adapterRam absent, name kept', () => {
  const out = parseWmicGpu('Name=Microsoft Basic Render Driver\n\n');
  assert.deepEqual(out, [{ name: 'Microsoft Basic Render Driver' }]);
});

test('parseWmicGpu: multiple blocks -> all of them', () => {
  const out = parseWmicGpu(
    'AdapterRAM=1073741824\nName=Intel(R) UHD Graphics 620\n\n' +
    'AdapterRAM=2147483648\nName=NVIDIA GeForce MX150\n\n',
  );
  assert.deepEqual(out, [
    { name: 'Intel(R) UHD Graphics 620', adapterRam: 1073741824 },
    { name: 'NVIDIA GeForce MX150', adapterRam: 2147483648 },
  ]);
});

test('parseWmicGpu: garbage or empty -> null', () => {
  assert.equal(parseWmicGpu('not wmic output at all'), null);
  assert.equal(parseWmicGpu(''), null);
  assert.equal(parseWmicGpu(null), null);
});

test('gpuVendor: known prefixes', () => {
  assert.equal(gpuVendor('NVIDIA GeForce MX150'), 'NVIDIA');
  assert.equal(gpuVendor('AMD Radeon RX 6600'), 'AMD');
  assert.equal(gpuVendor('Intel(R) UHD Graphics 620'), 'Intel');
  assert.equal(gpuVendor('Microsoft Basic Render Adapter'), 'Microsoft');
});

test('gpuVendor: unknown adapter -> first word', () => {
  assert.equal(gpuVendor('S3 Savage4'), 'S3');
});

test('gpuVendor: empty or missing -> null', () => {
  assert.equal(gpuVendor(''), null);
  assert.equal(gpuVendor('   '), null);
  assert.equal(gpuVendor(null), null);
});

test('pickGpu: returns the adapter with the most VRAM', () => {
  const controllers = [
    { name: 'Intel(R) UHD Graphics 620', adapterRam: 1073741824 },
    { name: 'NVIDIA GeForce MX150', adapterRam: 2147483648 },
  ];
  const gpu = pickGpu(controllers);
  assert.equal(gpu.name, 'NVIDIA GeForce MX150');
  assert.equal(gpu.vendor, 'NVIDIA');
  assert.equal(gpu.vramGB, 2.1); // 2147483648 bytes = 2.147 GB -> 2.1 (rounded)
});

test('pickGpu: adapter without RAM still wins if it is the only one', () => {
  const gpu = pickGpu([{ name: 'Microsoft Basic Render Driver', adapterRam: 0 }]);
  assert.equal(gpu.name, 'Microsoft Basic Render Driver');
  assert.equal(gpu.vramGB, null);
});

test('pickGpu: null or empty -> null', () => {
  assert.equal(pickGpu(null), null);
  assert.equal(pickGpu([]), null);
});

test('parseWmicFreeSpace: bytes -> free disk', () => {
  assert.equal(parseWmicFreeSpace('FreeSpace=3160330240\nSize=255191937024\n\n'), 3160330240);
});

test('parseWmicFreeSpace: missing or garbage -> null', () => {
  assert.equal(parseWmicFreeSpace('Size=255191937024\n\n'), null);
  assert.equal(parseWmicFreeSpace('FreeSpace=notanumber\n\n'), null);
  assert.equal(parseWmicFreeSpace(''), null);
});

test('parseNetSpeed: max bits-per-second across adapters -> Mbps', () => {
  assert.equal(parseNetSpeed(
    'Speed=1000000000\nName=Ethernet\n\n' +
    'Speed=72000000\nName=Wi-Fi\n\n',
  ), 1000);
});

test('parseNetSpeed: zero-speed adapters are ignored', () => {
  assert.equal(parseNetSpeed('Speed=0\nName=Bluetooth\n\n'), null);
});

test('parseNetSpeed: missing or garbage -> null', () => {
  assert.equal(parseNetSpeed(''), null);
  assert.equal(parseNetSpeed('Speed=abc\n\n'), null);
  assert.equal(parseNetSpeed(null), null);
});
