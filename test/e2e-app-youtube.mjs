// End-to-end test of YouTube in the app: two real app windows (host and friend)
// and a friend in real Chrome with the extension, in one room, with real YouTube.
//   node test/e2e-app-youtube.mjs <out-dir>
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = process.argv[2] || os.tmpdir();
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const VIDEO = process.env.YT_VIDEO || 'aqz-KE-bpKQ'; // Big Buck Bunny (Creative Commons)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return true; } catch {} await sleep(200); } return false; };
const results = [];
const check = (name, ok, extra = '') => { results.push(Boolean(ok)); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? '  ' + extra : ''}`); };
const tmp = (n) => fs.mkdtempSync(path.join(os.tmpdir(), n));

const apps = [];
async function app(port) {
  const proc = spawn(path.join(root, 'node_modules/.bin/electron'), [`--remote-debugging-port=${port}`, '--mute-audio', '.'], {
    cwd: root, env: { ...process.env, COUCHLINE_NO_TUNNEL: '1', COUCHLINE_FAKE_MEDIA: '1', COUCHLINE_WINDOW: '1100x680', COUCHLINE_USER_DATA: tmp('cl-appyt-') },
  });
  apps.push(proc);
  let browser, page;
  await until(async () => { browser ||= await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null }); page = (await browser.pages()).find((p) => p.url().includes('index.html')); return page; }, 20000);
  page.on('pageerror', (e) => console.log('  page error:', e.message));
  return page;
}
const frame = (p) => p.frames().find((f) => f.url().includes('youtube.com/embed/'));
const vid = (p) => frame(p)?.evaluate(() => { const v = document.querySelector('video'); return v && { t: v.currentTime, at: Date.now(), paused: v.paused, muted: v.muted, w: v.videoWidth }; }).catch(() => null);
const apart = async (a, b) => { const [x, y] = await Promise.all([vid(a), vid(b)]); return Math.abs((x.t - (x.paused ? 0 : x.at / 1000)) - (y.t - (y.paused ? 0 : y.at / 1000))); };
const text = (p, id) => p.$eval(`#${id}`, (e) => (e.closest('.hidden') ? '' : e.textContent));
const load = (p, url) => p.evaluate((u) => {
  document.getElementById('newBtn').click();
  const i = document.getElementById('urlInput'); i.value = u; i.oninput();
  document.getElementById('titleInput').value = '';
  document.getElementById('loadForm').requestSubmit();
}, url);

let chrome;
try {
  const [host, ana] = await Promise.all([app(9461), app(9462)]);
  await host.evaluate(() => { document.getElementById('name').value = 'Host'; document.getElementById('hostBtn').click(); });
  let invite;
  await until(async () => { invite = await text(host, 'inviteLink'); return /\/join\//.test(invite); });
  if (process.env.COUCHLINE_RELAY_URL) check('the invite link is the link server\'s', invite.startsWith(process.env.COUCHLINE_RELAY_URL), invite);
  await ana.evaluate((l) => { document.getElementById('name').value = 'Ana'; document.getElementById('inviteInput').value = l; document.getElementById('joinBtn').click(); }, invite);
  chrome = await puppeteer.launch({
    executablePath: CHROME, headless: 'new', pipe: true, defaultViewport: { width: 1100, height: 680 }, userDataDir: tmp('cl-chrome-appyt-'),
    ignoreDefaultArgs: ['--disable-extensions'], args: ['--enable-unsafe-extension-debugging', '--no-first-run', '--no-default-browser-check', '--mute-audio'],
  });
  const { id } = await (await chrome.target().createCDPSession()).send('Extensions.loadUnpacked', { path: path.join(root, 'extension') });
  const ben = await chrome.newPage();
  await ben.goto(`chrome-extension://${id}/player.html#join=${encodeURIComponent(invite)}&name=Ben`);
  check('host, Ana (app) and Ben (Chrome) are in the room', await until(async () => (await text(host, 'peopleCount')) === '3', 20000));

  await load(host, `https://www.youtube.com/watch?v=${VIDEO}`);
  const all = [host, ana, ben];
  check('it plays for all three, in YouTube\'s own player', await until(async () => (await Promise.all(all.map(vid))).every((v) => v && !v.paused && v.t > 1), 40000), JSON.stringify(await Promise.all(all.map(vid))));
  check('with sound', await until(async () => (await Promise.all(all.map(vid))).every((v) => !v.muted)));
  check('the title was looked up', (await text(host, 'nowTitle')).length > 3, await text(host, 'nowTitle'));
  check('the page can\'t reach the app from YouTube\'s frame', await frame(host).evaluate(() => typeof window.wp === 'undefined' && typeof require === 'undefined'));
  const settle = await until(async () => Math.max(await apart(host, ana), await apart(host, ben)) < 0.25, 15000);
  const worst = [0, 0];
  for (let i = 0; i < 10; i++) { worst[0] = Math.max(worst[0], await apart(host, ana)); worst[1] = Math.max(worst[1], await apart(host, ben)); await sleep(300); }
  check('in sync', settle && Math.max(...worst) < 0.35, `app friend worst ${worst[0].toFixed(2)}s, Chrome friend worst ${worst[1].toFixed(2)}s`);
  await host.screenshot({ path: path.join(outDir, 'appyt-host.png') });

  // Real clicks and keys, which land in YouTube's frame.
  const middle = await ana.$eval('#stage', (e) => { const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2 + 60]; });
  await ana.mouse.click(...middle);
  check('Ana clicks the video: everyone pauses', await until(async () => (await Promise.all(all.map(vid))).every((v) => v.paused), 5000));
  await sleep(1500);
  check('and stays paused', (await Promise.all(all.map(vid))).every((v) => v.paused));
  await ben.$eval('#playBtn', (b) => b.click());
  check('Ben presses play: everyone plays', await until(async () => (await Promise.all(all.map(vid))).every((v) => !v.paused), 6000));
  const before = (await vid(host)).t;
  await host.$eval('#fwdBtn', (b) => b.click());
  check('host skips: everyone follows', await until(async () => (await vid(host)).t > before + 7 && Math.max(await apart(host, ana), await apart(host, ben)) < 0.35, 15000));

  // Can't be embedded (doesn't exist): the app tries the backup, then explains.
  await load(host, 'https://www.youtube.com/watch?v=AAAAAAAAAAA');
  check('a video that can\'t play says why, in plain words', await until(async () => (await host.$eval('#msgActions', (e) => !e.closest('.hidden') && !e.classList.contains('hidden'))), 45000) && !/cookies|--/.test(await text(host, 'msgText')), await text(host, 'msgText'));
  await load(host, `https://www.youtube.com/watch?v=${VIDEO}`);
  check('the next video plays again', await until(async () => { const v = await vid(host); return v && !v.paused && v.t > 0.5; }, 40000));
} catch (e) { check('no crash', false, e.stack); } finally {
  await chrome?.close().catch(() => {});
  for (const p of apps) p.kill();
}
console.log(`${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
