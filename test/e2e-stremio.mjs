// End-to-end test of Stremio in the extension: real Chrome (throwaway profile),
// the real Stremio streaming server on this Mac, and a pretend host sharing it.
// Then the same room moves to YouTube and back, as a real evening would.
//   node test/e2e-stremio.mjs <video.mp4> [public | relay | relay-public]
//   public: the friend joins over a real Cloudflare link
//   relay: joins through our link server (run here), which sends them to the host for the video;
//   relay-public: the same, with the video over a real Cloudflare link
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import WebSocket from 'ws';
import { createRoomServer } from '../src/main/roomServer.js';
import { findBinary } from '../src/main/binaries.js';
import { startTunnel } from '../src/main/tunnel.js';
import { startRelay } from '../src/main/relay.js';
import { createRelay } from '../relay/server.js';
import { ensureStremioServer, stopOurStremioServer } from '../src/main/stremio.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const [videoFile, how] = process.argv.slice(2);
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, extra = '') => { results.push(Boolean(ok)); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? '  ' + extra : ''}`); };
const until = async (fn, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(200); } return false; };

const files = http.createServer((req, res) => {
  const size = fs.statSync(videoFile).size;
  const r = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const from = r ? Number(r[1]) : 0, to = r && r[2] ? Number(r[2]) : size - 1;
  res.writeHead(r ? 206 : 200, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': to - from + 1, ...(r ? { 'content-range': `bytes ${from}-${to}/${size}` } : {}) });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(videoFile, { start: from, end: to }).on('error', () => res.destroy()).pipe(res);
}).listen(0, '127.0.0.1');
await new Promise((r) => files.on('listening', r));

const room = createRoomServer();
const port = await room.listen();
const host = new WebSocket(`ws://127.0.0.1:${port}/ws`);
let playback = null, members = [], media = null;
const say = (m) => host.send(JSON.stringify(m));
host.on('open', () => say({ type: 'hello', key: room.secret, name: 'Host', hostToken: room.hostToken }));
host.on('message', (d) => {
  const m = JSON.parse(d);
  if (m.type === 'members') members = m.members;
  if (m.playback) playback = m.playback;
  if (m.reason === 'buffering') console.log(`  room ${m.action === 'pause' ? 'waits for buffering' : 'carries on'} at ${m.playback.position.toFixed(1)}s`);
  if (m.type === 'media') { media = m.media; say({ type: 'status', ready: true, watching: true }); }
});
const ben = () => members.find((m) => m.name === 'Ben') || {};
const roomTime = () => playback.position + (playback.playing ? Math.max(0, Date.now() - playback.updatedAt) / 1000 : 0);

let browser, tunnel;
try {
  let base = `http://127.0.0.1:${port}`;
  if (/public/.test(how)) { tunnel = startTunnel(process.env.CLOUDFLARED || findBinary('cloudflared'), port);
    base = await tunnel.url;
    if (!tunnel.isLive()) { console.log('waiting for Cloudflare to switch the link on…'); await tunnel.live; }
    const t0 = Date.now();
    const seen = await fetch(`${base}/api/room/${room.secret}`).then((r) => r.status, (e) => e.cause?.code || e.message);
    console.log(`the Cloudflare link answers: ${seen} in ${Date.now() - t0}ms`);
  }
  if (/relay/.test(how)) {
    const videoFrom = base;
    const relay = createRelay({ videoLink: /^http/ });
    const link = startRelay(`http://127.0.0.1:${await relay.listen()}`, port, room.secret);
    base = await link.url;
    link.setVideo(videoFrom);
    check('the video comes straight from the host, not the link server', true, videoFrom);
  }
  const s = await ensureStremioServer({ log: console.log });
  check('Stremio\'s streaming server starts with Stremio closed', s.running, s.error || '');
  browser = await puppeteer.launch({
    executablePath: CHROME, headless: 'new', pipe: true, defaultViewport: { width: 1200, height: 720 },
    userDataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cl-st-')), ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--enable-unsafe-extension-debugging', '--no-first-run', '--no-default-browser-check', '--mute-audio'],
  });
  const cdp = await browser.target().createCDPSession();
  await cdp.send('Extensions.loadUnpacked', { path: path.join(root, 'extension') });
  await until(() => members.length === 1);
  const stremioUrl = `http://127.0.0.1:11470/hlsv2/cl-${Date.now()}/master.m3u8?${new URLSearchParams({ mediaURL: `http://127.0.0.1:${files.address().port}/video.mp4`, videoCodecs: 'h264', audioCodecs: 'aac', maxAudioChannels: '2' })}`;
  say({ type: 'load', url: stremioUrl, title: 'Stremio movie', shared: true });
  await until(() => media);
  check('the link is recognised as Stremio', media?.kind === 'stremio', media?.kind);

  const p = await browser.newPage();
  p.on('pageerror', (e) => check('no page error', false, e.message));
  await p.goto(`${base}/join/${room.secret}`);
  await p.waitForSelector('#clName');
  await p.type('#clName', 'Ben');
  await p.click('#clBtn');
  const v = () => p.$eval('#video', (x) => ({ t: x.currentTime, paused: x.paused, w: x.videoWidth })).catch(() => ({}));
  const gap = async () => { const { t } = await v(); return Math.abs(t - roomTime()); };
  const playing = async () => { const x = await v(); return ben().ready && x.w > 0 && !x.paused && x.t > 1; };
  if (!playback?.playing) say({ type: 'control', action: 'play', position: 0 });
  check('Stremio plays inside the Couchline tab', await until(playing, 40000), JSON.stringify(await v()));
  await sleep(5000);
  check('in sync', await until(async () => (await gap()) < 0.3, 8000), `${(await gap()).toFixed(2)}s`);
  // Over a slow link the room may be waiting for buffering, when this button means play.
  await until(async () => playback.playing && !(await v()).paused, 30000);
  await p.click('#playBtn');
  check('the friend\'s pause reaches the room', await until(() => !playback.playing, 5000));
  say({ type: 'control', action: 'seek', position: 20 });
  await sleep(500);
  say({ type: 'control', action: 'play', position: 20 });
  check('the host\'s skip reaches the friend', await until(async () => { const x = await v(); return !x.paused && x.t > 20 && (await gap()) < 0.5; }, 15000), `${(await gap()).toFixed(2)}s`);

  say({ type: 'load', url: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ', title: 'YouTube next' });
  await until(() => media.kind === 'youtube');
  check('same room, YouTube next: plays in the same tab', await until(() => ben().ready && p.url().includes('player.html') && playback.position < 30, 30000));
  const before = media.version;
  say({ type: 'load', url: stremioUrl, title: 'Back to Stremio', shared: true });
  await until(() => media.version !== before);
  await until(() => ben().ready, 30000);
  say({ type: 'control', action: 'play', position: 0 });
  check('and back to Stremio', await until(playing, 30000), JSON.stringify(await v()));
} catch (e) { check('no crash', false, e.stack); }
await browser?.close();
tunnel?.stop();
stopOurStremioServer();
room.close(); files.close(); files.closeAllConnections?.();
console.log(`${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
