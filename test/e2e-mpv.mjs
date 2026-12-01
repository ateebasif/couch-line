// End-to-end: two real (headless) mpv players kept in sync through a room.
// Host shares a local video file via the room's stream proxy, just like a
// Stremio stream. Run: node test/e2e-mpv.mjs /path/to/video.mp4
import http from 'node:http';
import fs from 'node:fs';
import WebSocket from 'ws';
import { createRoomServer } from '../src/main/roomServer.js';
import { Mpv } from '../src/main/mpv.js';
import { binaryStatus } from '../src/main/binaries.js';
import { Clock, SyncEngine } from '../src/renderer/sync.js';

const file = process.argv[2];
if (!file) { console.error('usage: node test/e2e-mpv.mjs video.mp4'); process.exit(2); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Fake Stremio streaming server (static file with Range support)
const size = fs.statSync(file).size;
const stremio = http.createServer((req, res) => {
  const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const s = m ? Number(m[1]) : 0, e = m && m[2] ? Number(m[2]) : size - 1;
  res.writeHead(m ? 206 : 200, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': e - s + 1, ...(m ? { 'content-range': `bytes ${s}-${e}/${size}` } : {}) });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file, { start: s, end: e }).pipe(res);
});
await new Promise((r) => stremio.listen(0, '127.0.0.1', r));

const room = createRoomServer();
const port = await room.listen();
const base = `http://127.0.0.1:${port}`;
const bins = binaryStatus();

function makeClient(name, isHost) {
  const mpv = new Mpv({ mpvPath: bins.mpv, extraArgs: ['--vo=null', '--ao=null', '--force-window=no'] });
  const clock = new Clock();
  const ws = new WebSocket(base.replace('http', 'ws') + '/ws');
  const send = (m) => ws.readyState === 1 && ws.send(JSON.stringify(m));
  const engine = new SyncEngine({ player: mpv, clock, sendControl: (action, position) => send({ type: 'control', action, position }), log: (m) => console.log(`  [${name}] ${m}`) });
  const c = { name, mpv, engine, send, loaded: null };
  mpv.on('event', (ev) => {
    if (ev.type === 'ready') { engine.setReady(true); console.log(`  [${name}] player ready`); }
    if (ev.type === 'pause') engine.onLocalPause(ev.value);
    if (ev.type === 'user-seek') { console.log(`  [${name}] user seek -> ${ev.time.toFixed(1)}`); engine.onLocalSeek(ev.time); }
  });
  ws.on('open', () => { send({ type: 'hello', key: room.secret, name, hostToken: isHost ? room.hostToken : undefined }); for (let i = 0; i < 5; i++) setTimeout(() => send({ type: 'ping', t: Date.now() }), i * 100); });
  ws.on('message', (d) => {
    const m = JSON.parse(d);
    if (m.type === 'pong') clock.sample(m.t, m.serverTime);
    if ((m.type === 'welcome' || m.type === 'media') && m.media && m.media.version !== c.loaded) {
      c.loaded = m.media.version; engine.playback = m.playback; engine.setReady(false);
      mpv.load(m.media.shared ? base + m.media.path : m.media.url, m.media.title);
    }
    if (m.type === 'playback') engine.setPlayback(m.playback);
  });
  c.timer = setInterval(() => engine.tick(), 500);
  c.ws = ws;
  return c;
}

const host = makeClient('host', true);
const friend = makeClient('friend', false);
await sleep(800);

async function positions(label) {
  const [a, b] = await Promise.all([host.mpv.getState(), friend.mpv.getState()]);
  const diff = Math.abs(a.time - b.time);
  console.log(`${label}: host ${a.time?.toFixed(2)}s ${a.paused ? 'paused' : 'playing'} | friend ${b.time?.toFixed(2)}s ${b.paused ? 'paused' : 'playing'} | diff ${diff.toFixed(3)}s`);
  return { a, b, diff };
}

const results = [];
const check = (name, ok) => { results.push([name, ok]); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`); };

host.send({ type: 'load', url: `http://127.0.0.1:${stremio.address().port}/stream/0`, title: 'Test', shared: true, autoStart: false });
await sleep(2500);
host.engine.requestPlayPause();
await sleep(4000);
let p = await positions('after play');
check('both playing and within 0.3s', !p.a.paused && !p.b.paused && p.diff < 0.3 && p.a.time > 2);

friend.engine.requestSeek(60);
await sleep(3500);
p = await positions('after friend seeks to 60 (app button)');
check('both near 60+ and within 0.3s', p.a.time > 60 && p.diff < 0.3);

await friend.mpv.command('seek', 90, 'absolute');  // user drags the bar in the mpv window
await sleep(3500);
p = await positions('after friend seeks to 90 in mpv window');
check('host followed the mpv-window seek', p.a.time > 90 && p.diff < 0.3);

await host.mpv.setPause(true);  // user presses space in the host's mpv window
await sleep(2000);
p = await positions('after host pauses in mpv window');
check('both paused, within 0.3s', p.a.paused && p.b.paused && p.diff < 0.3);

// Drift: knock the friend 1s off and let speed-nudging fix it without a seek
host.engine.requestPlayPause();
await sleep(2000);
await friend.mpv.command('set_property', 'speed', 1.5); await sleep(1000); await friend.mpv.setSpeed(1);
friend.engine.speed = 0; // force engine to re-apply speed
let before = await positions('friend knocked ahead');
await sleep(8000);
p = await positions('8s later');
check('drift corrected below 0.15s', p.diff < 0.15);

for (const c of [host, friend]) { clearInterval(c.timer); c.ws.close(); c.mpv.quit(); }
await room.close(); stremio.close();
const failed = results.filter(([, ok]) => !ok).length;
console.log(failed ? `${failed} FAILED` : 'ALL PASSED');
setTimeout(() => process.exit(failed ? 1 : 0), 700);
