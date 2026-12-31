import test from 'node:test';
import assert from 'node:assert/strict';
import { Clock, SyncEngine, expectedPosition } from '../src/renderer/sync.js';

function fakePlayer(init) {
  const p = { time: 0, paused: true, speed: 1, buffering: false, seeks: [], ...init };
  return Object.assign(p, {
    getState: async () => ({ time: p.time, paused: p.paused, buffering: p.buffering, idle: false }),
    setPause: async (v) => { p.paused = v; },
    seek: async (t) => { p.seeks.push(t); p.time = t; },
    setSpeed: async (s) => { p.speed = s; },
  });
}

function setup(playerInit, now = 100_000) {
  const t = { now };
  const clock = new Clock(() => t.now);
  const player = fakePlayer(playerInit);
  const sent = [];
  const engine = new SyncEngine({ player, clock, now: () => t.now, sendControl: (a, p) => sent.push([a, p]) });
  engine.ready = true;
  return { t, clock, player, sent, engine };
}

test('expectedPosition advances only while playing', () => {
  assert.equal(expectedPosition({ playing: false, position: 10, updatedAt: 0 }, 5000), 10);
  assert.equal(expectedPosition({ playing: true, position: 10, updatedAt: 0 }, 5000), 15);
});

test('clock uses lowest-latency sample', () => {
  let n = 0;
  const c = new Clock(() => n);
  c.sample(0, 1000, 400);  // rtt 400, offset 800
  c.sample(1000, 2050, 1020); // rtt 20, offset 1040
  assert.equal(c.offset, 1040);
});

test('far behind -> seeks to room position and unpauses', async () => {
  const { t, player, engine } = setup({ time: 0, paused: true });
  await engine.setPlayback({ playing: true, position: 30, updatedAt: t.now - 2000 });
  assert.equal(player.paused, false);
  assert.equal(player.seeks.length, 1);
  assert.ok(Math.abs(player.seeks[0] - 32) < 0.01);
});

test('small drift -> speed nudge, no seek', async () => {
  const { t, player, engine } = setup({ time: 9.5, paused: false });
  await engine.setPlayback({ playing: true, position: 10, updatedAt: t.now });
  assert.equal(player.seeks.length, 0);
  assert.ok(player.speed > 1 && player.speed <= 1.05, `speed ${player.speed}`);
  player.time = 10; // caught up
  await engine.tick();
  assert.equal(player.speed, 1);
});

test('user pause in mpv is broadcast; pause from sync is not', async () => {
  const { t, player, sent, engine } = setup({ time: 50, paused: false });
  engine.playback = { playing: true, position: 50, updatedAt: t.now };
  player.paused = true;
  await engine.onLocalPause(true);
  assert.deepEqual(sent, [['pause', 50]]);
  // Now the room says paused; the echo of our own pause must not be resent.
  await engine.onLocalPause(true);
  assert.equal(sent.length, 1);
});

test('user seek is broadcast, tiny seek ignored', () => {
  const { t, sent, engine } = setup({ time: 50 });
  engine.playback = { playing: false, position: 50, updatedAt: t.now };
  engine.onLocalSeek(50.4);
  assert.equal(sent.length, 0);
  engine.onLocalSeek(120);
  assert.deepEqual(sent, [['seek', 120]]);
});

test('does not hard-seek while buffering', async () => {
  const { t, player, engine } = setup({ time: 0, paused: false, buffering: true });
  await engine.setPlayback({ playing: true, position: 60, updatedAt: t.now });
  assert.equal(player.seeks.length, 0);
});

test('resync jumps straight to the room position and keeps play state', async () => {
  const { t, player, engine } = setup({ time: 10, paused: false });
  engine.playback = { playing: true, position: 42, updatedAt: t.now };
  player.speed = 1.04;
  assert.equal(await engine.resync(), true);
  assert.equal(player.seeks.at(-1), 42);
  assert.equal(player.speed, 1);
  assert.equal(player.paused, false);
});

test('engine options: quicker jump and firmer nudge for buffered players', async () => {
  const seeks = [];
  const player = { speed: 1, time: 10, async getState() { return { running: true, ready: true, time: this.time, paused: false, buffering: false }; },
    async setPause() {}, async seek(t) { seeks.push(t); this.time = t; }, async setSpeed(s) { this.speed = s; } };
  const clock = { now: () => 1000000 };
  const { SyncEngine } = await import('../src/renderer/sync.js');
  const pb = (pos) => ({ playing: true, position: pos, updatedAt: 1000000 });
  // 1.2s behind: the default engine nudges (2s limit); the tuned one jumps.
  const gentle = new SyncEngine({ player, clock, sendControl() {} });
  gentle.setReady(true); await gentle.setPlayback(pb(11.2));
  assert.equal(seeks.length, 0); assert.ok(player.speed <= 1.05);
  player.speed = 1; player.time = 10;
  const quick = new SyncEngine({ player, clock, sendControl() {}, seekThreshold: 1.0, maxSpeedDelta: 0.08 });
  quick.setReady(true); await quick.setPlayback(pb(11.2));
  assert.equal(seeks.length, 1, 'jumps when 1.2s off');
  // 0.5s behind: nudged harder than 5%, never more than 8%.
  player.time = 10; await quick.setPlayback(pb(10.5));
  assert.ok(player.speed > 1.05 && player.speed <= 1.08, `speed ${player.speed}`);
});

// A player like Netflix on a slow connection: every jump takes `loadMs` to load.
async function watchSlowly({ loadMs, maxLead, seconds, behind }) {
  const t = { now: 100_000 };
  const clock = new Clock(() => t.now);
  const p = { time: 100 - behind, paused: false, speed: 1, seeks: 0, loadedAt: 0 };
  const player = {
    getState: async () => ({ time: p.time, paused: p.paused, buffering: t.now < p.loadedAt, idle: false }),
    setPause: async (v) => { p.paused = v; }, setSpeed: async (s) => { p.speed = s; },
    seek: async (x) => { p.seeks += 1; p.time = x; p.loadedAt = t.now + loadMs; },
  };
  const engine = new SyncEngine({ player, clock, now: () => t.now, sendControl: () => {}, maxSpeedDelta: 0.1, slowSeeks: { maxLead: () => maxLead } });
  engine.ready = true;
  await engine.setPlayback({ playing: true, position: 100, updatedAt: t.now });
  for (let i = 0; i < seconds * 2; i++) {
    t.now += 500;
    if (!p.paused && t.now >= p.loadedAt) p.time += 0.5 * p.speed;
    await engine.tick();
  }
  return { p, engine, t, drift: Math.abs(engine.expected() - p.time) };
}

test('slow to load after a jump: catches up without jumping over and over', async () => {
  for (const loadMs of [1000, 4000, 7000]) {
    const { p, drift } = await watchSlowly({ loadMs, maxLead: 8, seconds: 60, behind: 10 });
    assert.ok(p.seeks <= 2, `${loadMs}ms: ${p.seeks} jumps`);
    assert.ok(drift < 0.3, `${loadMs}ms: ${drift.toFixed(2)}s off`);
  }
});

test('slow to load: pausing and playing in place is no reason to jump, a real skip is', async () => {
  const { p, engine, t } = await watchSlowly({ loadMs: 4000, maxLead: 2, seconds: 60, behind: 10 });
  const seeks = p.seeks;
  p.time -= 1; // a bit behind
  const position = engine.expected();
  await engine.setPlayback({ playing: false, position, updatedAt: t.now });
  await engine.setPlayback({ playing: true, position, updatedAt: t.now });
  assert.equal(p.seeks, seeks);
  await engine.setPlayback({ playing: true, position: 900, updatedAt: t.now });
  assert.equal(p.seeks, seeks + 1);
});
