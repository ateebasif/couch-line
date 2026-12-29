// End-to-end test of the Chrome extension against a fake Netflix page.
// Two separate Chrome profiles ("Ana" and "Ben") join one room.
//   node test/e2e-extension.mjs <video.mp4> <out-dir>
// Uses the installed Google Chrome; extensions are loaded over the DevTools
// protocol (Extensions.loadUnpacked) into throwaway profiles.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { createRoomServer } from '../src/main/roomServer.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const [videoFile, outDir] = process.argv.slice(2);
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await Promise.resolve().then(fn).catch(() => false)) return true; await sleep(150); } return false; };
const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? '  ' + extra : ''}`); };

// 1) Test copy of the extension that also runs on 127.0.0.1 (our fake Netflix).
const extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-ext-'));
fs.cpSync(path.join(root, 'extension'), extDir, { recursive: true });
const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json')));
for (const cs of manifest.content_scripts) cs.matches.push('http://127.0.0.1/*');
manifest.web_accessible_resources[0].matches.push('http://127.0.0.1/*');
fs.writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify(manifest, null, 2));

// 2) Fake Netflix: /watch/<id> pages with a window.netflix player API over a <video>.
const page = (id) => `<!doctype html><title>Netflix</title><body style="margin:0;background:#000">
<div data-uia="video-title">Fake Show: Episode ${id.slice(-1)}</div>
<video id="v" src="/video.mp4" muted autoplay style="width:640px"></video>
<script>
  const v = document.getElementById('v');
  window.__directSets = 0;
  const p = { getCurrentTime: () => v.currentTime * 1000, getDuration: () => v.duration * 1000, isPaused: () => v.paused,
              play: () => v.play(), pause: () => v.pause(), seek: (ms) => { v.currentTime = ms / 1000; } };
  window.netflix = { appContext: { state: { playerApp: { getAPI: () => ({ videoPlayer: {
    getAllPlayerSessionIds: () => ['watch-1'], getVideoPlayerBySessionId: () => p } }) } } } };
</script>`;
const size = fs.statSync(videoFile).size;
const web = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/video.mp4') {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const s = m ? +m[1] : 0, e = m && m[2] ? +m[2] : size - 1;
    res.writeHead(m ? 206 : 200, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': e - s + 1, ...(m ? { 'content-range': `bytes ${s}-${e}/${size}` } : {}) });
    return fs.createReadStream(videoFile, { start: s, end: e }).pipe(res);
  }
  const w = u.pathname.match(/^\/watch\/(\d+)/);
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(w ? page(w[1]) : '<!doctype html><title>Netflix</title><body style="background:#141414;color:#fff">Browse page</body>');
});
await new Promise((r) => web.listen(0, '127.0.0.1', r));
const site = `http://127.0.0.1:${web.address().port}`;

// 3) Room
const room = createRoomServer();
const roomPort = await room.listen();
const invite = `http://127.0.0.1:${roomPort}/join/${room.secret}`;

async function friend(name) {
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: 'new', pipe: true,
    userDataDir: fs.mkdtempSync(path.join(os.tmpdir(), `wp-chrome-${name}-`)),
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--enable-unsafe-extension-debugging', '--autoplay-policy=no-user-gesture-required', '--no-first-run', '--no-default-browser-check'],
  });
  const cdp = await browser.target().createCDPSession();
  const { id } = await cdp.send('Extensions.loadUnpacked', { path: extDir });
  const popup = await browser.newPage();
  await popup.goto(`chrome-extension://${id}/popup.html`);
  await popup.type('#name', name);
  await popup.type('#invite', invite);
  await popup.click('#joinBtn');
  await popup.waitForFunction(() => document.getElementById('status').textContent.startsWith('In a room'), { timeout: 8000 });
  return { browser, popup, name };
}

const panel = (p, sel) => p.evaluateHandle((s) => document.getElementById('couchline-root').shadowRoot.querySelector(s), sel);
const panelText = (p, sel) => p.evaluate((s) => document.getElementById('couchline-root')?.shadowRoot.querySelector(s)?.textContent || '', sel);
const vstate = (p) => p.evaluate(() => { const v = document.querySelector('video'); return v ? { t: v.currentTime, paused: v.paused } : null; });

try {
  const ana = await friend('Ana');
  const ben = await friend('Ben');
  check('both browsers joined the room via the popup', true);

  // Ana opens a title; Ben is browsing.
  const a = await ana.browser.newPage();
  await a.goto(`${site}/watch/80000001`);
  const b = await ben.browser.newPage();
  await b.goto(`${site}/browse`);
  await a.waitForFunction(() => document.getElementById('couchline-root'), { timeout: 8000 });
  await sleep(1500);

  // Ana clicks "Watch this together" in the panel.
  await a.evaluate(() => document.getElementById('couchline-root').shadowRoot.getElementById('pill').click());
  await (await panel(a, '#shareBtn')).click();
  // Ben's tab should follow to the same title automatically.
  check('Ben followed Ana to the title', await until(() => b.url().includes('/watch/80000001')));
  // They start up to a second apart (loading times) and close the gap by speed.
  await until(async () => { const x = await vstate(a), y = await vstate(b); return x.t > 2 && !x.paused && !y.paused && Math.abs(x.t - y.t) < 0.2; }, 15000);
  let sa = await vstate(a), sb = await vstate(b);
  check('auto-started for both, in sync', sa && sb && !sa.paused && !sb.paused && Math.abs(sa.t - sb.t) < 0.3,
    `Ana ${sa?.t.toFixed(2)} Ben ${sb?.t.toFixed(2)}`);

  // Ana pauses in "Netflix" (player API) -> Ben pauses.
  await a.evaluate(() => window.netflix.appContext.state.playerApp.getAPI().videoPlayer.getVideoPlayerBySessionId().pause());
  await sleep(2000);
  sa = await vstate(a); sb = await vstate(b);
  check('pause in Ana\'s Netflix pauses Ben', sa.paused && sb.paused && Math.abs(sa.t - sb.t) < 0.3, `Ana ${sa.t.toFixed(2)} Ben ${sb.t.toFixed(2)}`);

  // Ben seeks to 0:40 and presses play -> Ana follows.
  await b.evaluate(() => { const p = window.netflix.appContext.state.playerApp.getAPI().videoPlayer.getVideoPlayerBySessionId(); p.seek(40000); });
  await sleep(1500);
  await b.evaluate(() => window.netflix.appContext.state.playerApp.getAPI().videoPlayer.getVideoPlayerBySessionId().play());
  await sleep(4000);
  sa = await vstate(a); sb = await vstate(b);
  check('seek + play in Ben\'s Netflix moves Ana', !sa.paused && !sb.paused && sa.t > 40 && Math.abs(sa.t - sb.t) < 0.3, `Ana ${sa.t.toFixed(2)} Ben ${sb.t.toFixed(2)}`);

  // Chat from Ana's in-page panel shows up for Ben.
  await a.evaluate(() => { const r = document.getElementById('couchline-root').shadowRoot; r.getElementById('input').value = 'this episode slaps'; r.getElementById('form').requestSubmit(); });
  await sleep(1000);
  check('chat from the Netflix panel reaches the other person', (await panelText(b, '#chat')).includes('this episode slaps'));

  // Next episode autoplays for Ana (Netflix changes the URL in place) -> Ben follows.
  await a.evaluate(() => { history.pushState({}, '', '/watch/80000002'); document.querySelector('[data-uia="video-title"]').textContent = 'Fake Show: Episode 2'; const v = document.querySelector('video'); v.currentTime = 0; });
  check('next episode: Ben follows Ana', await until(() => b.url().includes('/watch/80000002')));
  await sleep(1000);
  check('popup shows the new title', (await ana.popup.evaluate(() => document.getElementById('nowTitle').textContent)).includes('Episode 2'));

  await a.evaluate(() => document.getElementById('couchline-root').shadowRoot.getElementById('pill')?.click());
  await sleep(300);
  await a.screenshot({ path: path.join(outDir, 'ext-panel.png') });
  await ana.popup.setViewport({ width: 340, height: 480 });
  await ana.popup.screenshot({ path: path.join(outDir, 'ext-popup.png') });
  await ana.browser.close(); await ben.browser.close();
} catch (e) {
  console.log('ERROR', e.message);
  results.push(false);
}
await room.close(); web.close();
const failed = results.filter((r) => !r).length;
console.log(failed ? `${failed} FAILED` : 'ALL PASSED');
process.exit(failed ? 1 : 0);
