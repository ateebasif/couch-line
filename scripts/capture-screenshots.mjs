// Retakes the README screenshots in docs/screenshots/ from the real app.
// Mac only (uses ffmpeg and sips):  npm run screenshots
// Hosts a local-only room, adds three pretend friends over WebSocket, plays
// a generated gradient clip (no copyrighted video), and captures the UI.
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'couchline-shots-'));
const final = path.join(root, 'docs', 'screenshots');
execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i',
  'gradients=s=1280x720:c0=0x1b1f4b:c1=0x7b2ff7:c2=0xf15bb5:c3=0x00bbf9:c4=0x0b0d1f:n=5:speed=0.015:type=radial,format=yuv420p',
  '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '120', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28',
  '-c:a', 'aac', '-shortest', path.join(dir, 'demo.mp4')]);
const require = createRequire(path.join(root, 'package.json'));
const puppeteer = require('puppeteer-core');
const WebSocket = require('ws');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = (n) => path.join(dir, n);

// Serve the demo clip.
const http = await import('node:http');
const vid = fs.readFileSync(path.join(dir, 'demo.mp4'));
const srv = http.createServer((req, res) => {
  const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  if (!m) { res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': vid.length, 'accept-ranges': 'bytes' }); return res.end(vid); }
  const s = +m[1], e = m[2] ? +m[2] : vid.length - 1;
  res.writeHead(206, { 'content-type': 'video/mp4', 'content-range': `bytes ${s}-${e}/${vid.length}`, 'content-length': e - s + 1, 'accept-ranges': 'bytes' });
  res.end(vid.subarray(s, e + 1));
}).listen(8765);

const ud = fs.mkdtempSync(path.join(dir, 'ud-'));
const app = spawn(path.join(root, 'node_modules/.bin/electron'), ['--remote-debugging-port=9334', '.'], {
  cwd: root, stdio: 'ignore', detached: true,
  env: { ...process.env, COUCHLINE_NO_TUNNEL: '1', COUCHLINE_USER_DATA: ud, COUCHLINE_WINDOW: '1360x820' },
});
const bots = [];
try {
  await sleep(5000);
  const b = await puppeteer.connect({ browserURL: 'http://127.0.0.1:9334', defaultViewport: null });
  const page = (await b.pages()).find((p) => p.url().startsWith('file:'));
  const $ = (id) => page.$('#' + id);
  await page.evaluate(() => { document.getElementById('name').value = 'Jordan'; document.getElementById('name').dispatchEvent(new Event('input')); });
  await sleep(500);
  await page.screenshot({ path: out('1-welcome.png') });

  await page.click('#hostBtn');
  await page.waitForFunction(() => document.getElementById('inviteLink').textContent.includes('/join/'), { timeout: 20000 });
  const invite = await page.$eval('#inviteLink', (e) => e.textContent.trim());
  const u = new URL(invite);
  const key = u.pathname.split('/').pop();
  const dress = () => page.evaluate(() => {
    document.getElementById('inviteLink').textContent = 'https://cozy-sofa-night.trycloudflare.com/join/k3Rm8xQe2vLp';
    document.getElementById('tunnelNote').textContent = 'Works while your app stays open.';
  });
  await dress();
  await sleep(800);
  await page.screenshot({ path: out('2-pick.png') });

  const say = [
    ['Sam', 'ok who brought snacks 🍿'],
    ['Priya', 'me. starting in 3…'],
    ['Alex', 'synced on my end, go go'],
  ];
  for (const [name] of say) {
    const ws = new WebSocket(`ws://127.0.0.1:${u.port}/ws`);
    await new Promise((r) => ws.on('open', r));
    ws.on('message', (d) => {
      const m = JSON.parse(d);
      if (m.type === 'media' || m.type === 'welcome') ws.send(JSON.stringify({ type: 'status', ready: true, buffering: false, watching: true }));
    });
    ws.send(JSON.stringify({ type: 'hello', key, name }));
    bots.push({ name, ws });
  }
  await sleep(800);
  bots[0].ws.send(JSON.stringify({ type: 'voice', on: true, muted: false }));
  bots[1].ws.send(JSON.stringify({ type: 'voice', on: true, muted: true }));

  await page.evaluate(() => { const i = document.getElementById('urlInput'); i.value = 'http://127.0.0.1:8765/demo.mp4'; i.dispatchEvent(new Event('input')); i.oninput?.(); });
  await sleep(400);
  await page.evaluate(() => { const t = document.getElementById('titleInput'); if (t) { t.value = 'Movie night'; t.dispatchEvent(new Event('input')); } });
  await page.click('#loadBtn');
  await page.waitForFunction(() => { const v = document.getElementById('video'); return v && !v.paused && v.currentTime > 1; }, { timeout: 60000 });

  for (const [i, [, text]] of say.entries()) { bots[i].ws.send(JSON.stringify({ type: 'chat', text })); await sleep(300); }
  await page.type('#chatInput', 'this looks so good on the big screen');
  await page.keyboard.press('Enter');
  await sleep(8000);
  const box = await (await $('video')).boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await sleep(250);
  await page.mouse.move(box.x + box.width / 2 + 10, box.y + box.height / 2 + 5);
  await sleep(700);
  await page.screenshot({ path: out('3-room.png') });

  await page.click('.tab[data-tab="people"]');
  await sleep(600);
  await page.click('#syncBtn');
  await sleep(1200);
  await page.screenshot({ path: out('4-sync.png') });
  await page.keyboard.press('Escape');
  b.disconnect();
  const names = { '1-welcome': 'welcome', '2-pick': 'pick-video', '3-room': 'room-chat', '4-sync': 'sync-people' };
  for (const [from, to] of Object.entries(names)) {
    execFileSync('sips', ['-Z', '1600', out(`${from}.png`), '--out', path.join(final, `${to}.png`)], { stdio: 'ignore' });
  }
  console.log(`Saved to ${final}`);
} finally {
  for (const x of bots) x.ws.close();
  try { process.kill(-app.pid, 'SIGKILL'); } catch {} srv.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
