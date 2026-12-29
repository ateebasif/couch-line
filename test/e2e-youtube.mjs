// End-to-end test of YouTube inside the extension's player tab: real Chrome
// (throwaway profile, normal autoplay rules), real YouTube, and a pretend host.
// The parts don't depend on each other, so they run at the same time.
//   node test/e2e-youtube.mjs <out-dir> [sync|controls|autoplay|tabs]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import WebSocket from 'ws';
import { createRoomServer } from '../src/main/roomServer.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = process.argv[2] || os.tmpdir();
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const VIDEO = process.env.YT_VIDEO || 'aqz-KE-bpKQ';           // Big Buck Bunny (Creative Commons)
const UNAVAILABLE = process.env.YT_UNAVAILABLE || 'AAAAAAAAAAA'; // doesn't exist, so it can't be embedded
const PARTS = ['sync', 'controls', 'autoplay', 'tabs'];
const part = process.argv[3];
if (!part) {
  const codes = await Promise.all(PARTS.map((p) => new Promise((resolve) => {
    const c = spawn(process.execPath, [fileURLToPath(import.meta.url), outDir, p]);
    let out = '';
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
    c.on('close', (code) => { console.log(`--- ${p}\n${out.trim()}`); resolve(code); });
  })));
  process.exit(codes.some(Boolean) ? 1 : 0);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, extra = '') => { results.push(Boolean(ok)); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? '  ' + extra : ''}`); };
const until = async (fn, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(200); } return false; };

// Chrome lets extension pages play sound without a click, but not every
// browser does. A copy of the extension that acts like a stricter one:
let extDir = path.join(root, 'extension');
if (part === 'autoplay') {
  extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-ext-yt-'));
  fs.cpSync(path.join(root, 'extension'), extDir, { recursive: true });
  const f = path.join(extDir, 'yt-embed.js');
  fs.writeFileSync(f, `{ const p = HTMLMediaElement.prototype, play = p.play;
    p.play = function () { return this.muted || navigator.userActivation.hasBeenActive ? play.call(this) : Promise.reject(new DOMException('', 'NotAllowedError')); }; }
` + fs.readFileSync(f, 'utf8'));
}

const room = createRoomServer();
const port = await room.listen();
const host = new WebSocket(`ws://127.0.0.1:${port}/ws`);
let playback = null, members = [], lastControl = null;
const say = (m) => host.send(JSON.stringify(m));
host.on('open', () => say({ type: 'hello', key: room.secret, name: 'Host', hostToken: room.hostToken }));
host.on('message', (d) => {
  const m = JSON.parse(d);
  if (m.type === 'members') members = m.members;
  if (m.playback) playback = m.playback;
  if (m.type === 'playback') lastControl = m;
  if (m.type === 'media') say({ type: 'status', ready: true, watching: true });
});
const roomTime = () => playback.position + (playback.playing ? Math.max(0, Date.now() - playback.updatedAt) / 1000 : 0);
const ben = () => members.find((m) => m.name === 'Ben') || {};

const browser = await puppeteer.launch({
  executablePath: CHROME, headless: 'new', pipe: true, defaultViewport: { width: 1200, height: 720 },
  userDataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cl-chrome-yt-')),
  ignoreDefaultArgs: ['--disable-extensions'],
  args: ['--enable-unsafe-extension-debugging', '--no-first-run', '--no-default-browser-check', '--mute-audio', '--window-size=1200,800'],
});
try {
  const cdp = await browser.target().createCDPSession();
  const { id } = await cdp.send('Extensions.loadUnpacked', { path: extDir });
  await until(() => members.length === 1);
  const page = await browser.newPage();
  page.on('console', (m) => { if (process.env.DEBUG) console.log('  page:', m.text()); });
  page.on('pageerror', (e) => console.log('  page error:', e.message));
  await page.goto(`chrome-extension://${id}/player.html#join=${encodeURIComponent(`http://127.0.0.1:${port}/join/${room.secret}`)}&name=Ben`);
  check('Ben joined', await until(() => ben().id));
  const shot = (n) => page.screenshot({ path: path.join(outDir, `yt-${part}-${n}.png`) });
  const frame = () => page.frames().find((f) => f.url().includes('youtube.com/embed/'));
  const vid = () => frame()?.evaluate(() => { const v = document.querySelector('video'); return v && { t: v.currentTime, paused: v.paused, muted: v.muted, volume: v.volume, w: v.videoWidth, rate: v.playbackRate }; }).catch(() => null);
  const msg = () => page.evaluate(() => (document.getElementById('stageMsg').classList.contains('hidden') ? '' : document.getElementById('msgText').textContent));
  const drift = async () => { const v = await vid(); return v ? v.t - roomTime() : NaN; };

  say({ type: 'load', url: `https://www.youtube.com/watch?v=${VIDEO}`, title: 'YouTube test' });
  const ready = await until(() => ben().watching && ben().ready, 30000);
  await shot('ready');
  check('YouTube loads inside the player tab', ready && (await vid())?.w > 0, JSON.stringify(await vid()));
  if (!ready) console.log('  frame says:', await frame()?.evaluate(() => document.body.innerText.slice(0, 300)).catch((e) => e.message));
  check('it starts by itself once everyone is ready', await until(() => playback.playing, 5000));

  if (part === 'autoplay') {
    // No click on the page yet, so Chrome refuses to play with sound.
    check('asks for a click when Chrome blocks sound', await until(async () => (await msg()) === 'Click to start watching', 6000), await msg());
    check('a blocked friend doesn\'t pause the room', playback.playing);
    await shot('blocked');
    await page.mouse.click(400, 300);
  }
  check('plays with sound', await until(async () => { const v = await vid(); return v && !v.paused && !v.muted && v.t > 1; }), JSON.stringify(await vid()));
  if (part === 'autoplay') { await sleep(1500); check('that click didn\'t pause the room', playback.playing && (await msg()) === ''); }

  check('the picture isn\'t covered', await until(() => page.evaluate(() => document.elementFromPoint(400, 300)?.className === 'yt-frame'), 3000));

  if (part === 'sync') {
  const t0 = Date.now();
  check('catches up with the room', await until(async () => Math.abs(await drift()) < 0.2, 15000), `after ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  const ds = []; for (let i = 0; i < 10; i++) { ds.push(Math.abs(await drift())); await sleep(300); }
  check('stays in sync with the room', Math.max(...ds) < 0.35, `worst ${Math.max(...ds).toFixed(2)}s`);
  await shot('playing');

  say({ type: 'control', action: 'pause', position: roomTime() });
  check('host pauses, Ben pauses', await until(async () => (await vid())?.paused, 3000) && Math.abs(await drift()) < 0.6, `${(await drift()).toFixed(2)}s apart`);
  await sleep(1500);
  check('it stays paused', !playback.playing && (await vid()).paused);
  say({ type: 'control', action: 'seek', position: 200 });
  check('host skips, Ben follows', await until(async () => Math.abs((await vid()).t - 200) < 0.6, 6000));
  say({ type: 'control', action: 'play', position: 200 });
  check('host plays, Ben plays', await until(async () => !(await vid()).paused, 5000));
  await sleep(4000);
  check('back in sync after the skip', Math.abs(await drift()) < 0.35, `${(await drift()).toFixed(2)}s`);

  }

  if (part === 'controls') {
  // YouTube's own title and links must never sit under our title and controls.
  const inset = () => page.evaluate(() => document.querySelector('.yt-frame').getBoundingClientRect().top - document.getElementById('stage').getBoundingClientRect().top);
  const ytShowing = () => frame().evaluate(() => Number(getComputedStyle(document.querySelector('.player-controls-background')).opacity) > 0);
  check('the video fills the stage while playing', await until(async () => (await inset()) === 0 && !(await ytShowing()), 12000));
  let clash = false;
  for (let i = 0; i < 8; i++) { await page.mouse.move(300 + i * 20, 300); await sleep(100); if (await ytShowing()) clash = true; }
  check('moving the mouse doesn\'t bring up YouTube\'s overlay', !clash);
  await page.mouse.click(400, 300); // on the video itself
  check('Ben clicks the video, the room pauses', await until(() => !playback.playing && lastControl.by === 'Ben', 3000));
  check('paused, YouTube\'s overlay is clear of our controls', await until(async () => (await inset()) > 60, 1500));
  await page.keyboard.press('k'); // focus is inside YouTube's frame now
  check('keyboard shortcuts work after clicking the video', await until(() => playback.playing && lastControl.by === 'Ben', 3000));
  await sleep(1000);
  await shot('resumed');
  check('still clear of them just after playing again', !(await ytShowing()) || (await inset()) > 60);
  check('back to full size once it\'s gone', await until(async () => (await inset()) === 0, 12000));
  await page.click('#playBtn');
  check('the pause button works', await until(() => !playback.playing && lastControl.by === 'Ben', 3000));
  await page.click('#playBtn');
  check('the play button works', await until(() => playback.playing && lastControl.by === 'Ben', 3000));
  await page.keyboard.press('l');
  check('+10s shortcut reaches the room', await until(() => lastControl.action === 'seek' && lastControl.by === 'Ben', 3000));
  await page.keyboard.press('m');
  check('mute works', await until(async () => (await vid()).muted, 2000));
  await page.keyboard.press('m');
  await page.evaluate(() => { const v = document.getElementById('volume'); v.value = '0.4'; v.oninput(); });
  check('volume slider works', await until(async () => { const v = await vid(); return !v.muted && Math.abs(v.volume - 0.4) < 0.02; }, 2000), JSON.stringify(await vid()));

  }

  if (part === 'tabs') {
  // An open YouTube tab must not be taken over while the player tab plays it.
  const yt = await browser.newPage();
  await yt.goto('https://www.youtube.com/', { waitUntil: 'domcontentloaded' });
  await yt.waitForFunction(() => document.getElementById('couchline-root'), { timeout: 15000 });
  await page.bringToFront();
  say({ type: 'load', url: `https://youtu.be/${VIDEO}`, title: 'Again' });
  check('a second video loads', await until(() => ben().ready && playback.playing, 30000));
  check('an open YouTube tab is left alone', !yt.url().includes('/watch'), yt.url());

  say({ type: 'load', url: `https://www.youtube.com/watch?v=${UNAVAILABLE}`, title: 'Not embeddable' });
  const fell = await until(() => page.evaluate(() => !document.getElementById('stageNetflix').classList.contains('hidden')), 30000);
  check('a video that can\'t be embedded offers a YouTube tab', fell, await page.evaluate(() => document.getElementById('nfSub').textContent));
  check('the room doesn\'t wait for it', await until(() => !ben().watching, 3000));
  await shot('fallback');
  }
} catch (e) {
  check('no crash', false, e.stack);
} finally {
  await browser.close();
  room.close();
}
console.log(`${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
