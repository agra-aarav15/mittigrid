// The daily job's rules, pinned: when it is owed, when it is not, and what the
// record says. Pure functions — no coordinator, no ports, no clock of their own.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  dailyConfig,
  localDateStamp,
  dueLabel,
  isDue,
  chunksForDevices,
  summarizeRun,
  DAILY_MAX_CHUNKS,
} from '../lib/daily.js';

test('the schedule defaults to 09:00 and reads the environment', () => {
  assert.deepEqual(
    [dailyConfig({}).hour, dailyConfig({}).minute],
    [9, 0],
    'default is 09:00 local'
  );
  const env = dailyConfig({ MITTI_DAILY_HOUR: '21', MITTI_DAILY_MINUTE: '30' });
  assert.deepEqual([env.hour, env.minute], [21, 30]);
  // nonsense is ignored, not obeyed
  const bad = dailyConfig({ MITTI_DAILY_HOUR: '99', MITTI_DAILY_MINUTE: '-5' });
  assert.deepEqual([bad.hour, bad.minute], [23, 0], 'values are clamped to a real clock');
  assert.equal(dailyConfig({ MITTI_DAILY_START: '5000000', MITTI_DAILY_END: '10' }).end > 5_000_000, true,
    'end can never end up below start');
  assert.equal(dailyConfig({}).deadlineMs, 180_000, 'three minutes by default');
  assert.equal(dailyConfig({ MITTI_DAILY_DEADLINE_MS: '600000' }).deadlineMs, 600_000, 'the deadline can be raised');
  assert.equal(dailyConfig({ MITTI_DAILY_DEADLINE_MS: '5' }).deadlineMs, 60_000, 'and never below one minute');
});

test('a run is owed once a day, after the set time, and never twice', () => {
  const morning = new Date(2026, 11, 10, 8, 59); // 10 Dec 2026, 08:59 local
  const after = new Date(2026, 11, 10, 9, 1);
  const noon = new Date(2026, 11, 10, 12, 0);

  assert.equal(isDue({ date: morning, hour: 9, minute: 0, lastRunDate: null }), false, 'too early');
  assert.equal(isDue({ date: after, hour: 9, minute: 0, lastRunDate: null }), true, 'owed after 09:00');
  assert.equal(isDue({ date: noon, hour: 9, minute: 0, lastRunDate: null }), true, 'late is still owed');
  assert.equal(
    isDue({ date: noon, hour: 9, minute: 0, lastRunDate: localDateStamp(noon) }),
    false,
    'already ran today'
  );
  assert.equal(
    isDue({ date: noon, hour: 9, minute: 0, lastRunDate: '2026-12-09' }),
    true,
    'yesterday does not count'
  );
});

test('the day stamp and the label are local and stable', () => {
  assert.equal(localDateStamp(new Date(2026, 0, 5, 23, 59)), '2026-01-05');
  assert.equal(dueLabel({ hour: 7, minute: 5 }), '07:05');
});

test('parts are one per awake device, capped', () => {
  assert.equal(chunksForDevices(0), 0, 'no device, no work');
  assert.equal(chunksForDevices(1), 1);
  assert.equal(chunksForDevices(3), 3);
  assert.equal(chunksForDevices(50), DAILY_MAX_CHUNKS, 'the cap holds');
});

test('the run record counts what really finished, per device', () => {
  const started = 1_000;
  const ended = 4_100;
  const run = summarizeRun({
    date: '2026-12-10',
    startedAt: started,
    endedAt: ended,
    tasks: [
      { agent: 'laptop', ok: true, ms: 900 },
      { agent: 'laptop', ok: true, ms: 1100 },
      { agent: 'phone', ok: true, ms: 600 },
      { agent: 'phone', ok: false, ms: 300, error: 'timeout' },
    ],
  });

  assert.equal(run.chunks, 4);
  assert.equal(run.ok, 3);
  assert.equal(run.failed, 1);
  assert.equal(run.deviceCount, 2);
  assert.equal(run.wallMs, 3100);
  assert.equal(run.status, 'partial');
  assert.equal(run.fastest, 'phone', 'fastest is time per finished part, not total time');
  assert.match(run.line, /3 of 4 part\(s\) finished/);
  assert.match(run.line, /Fastest: phone/);
  const laptop = run.devices.find((d) => d.agent === 'laptop');
  assert.deepEqual([laptop.chunks, laptop.ok, laptop.ms], [2, 2, 2000]);
});

test('a clean run says so, and an empty one admits it', () => {
  const clean = summarizeRun({
    date: '2026-12-10',
    startedAt: 0,
    endedAt: 2500,
    tasks: [
      { agent: 'pc', ok: true, ms: 1200 },
      { agent: 'pc', ok: true, ms: 1300 },
    ],
  });
  assert.equal(clean.status, 'done');
  assert.match(clean.line, /1 computer\(s\) finished 2 part\(s\) in 2\.5 s/);
  assert.match(clean.line, /Fastest: pc/);

  const empty = summarizeRun({ date: '2026-12-10', startedAt: 0, endedAt: 0, tasks: [] });
  assert.equal(empty.status, 'empty');
  assert.equal(empty.fastest, null);
  assert.match(empty.line, /nothing to do/);
});
