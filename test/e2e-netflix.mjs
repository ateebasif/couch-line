// End-to-end test of "Watch on Netflix": the player tab turns into Netflix with
// the room in Chrome's side panel, and back again. Real Chrome (throwaway
// profile) where www.netflix.com is a local fake page with Netflix's player API.
//   node test/e2e-netflix.mjs <video.mp4> <out-dir> [tabs|slow]
//   tabs: closing your tabs leaves the room   slow: a friend whose Netflix keeps loading
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import WebSocket from 'ws';
import { createRoomServer } from '../src/main/roomServer.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const [videoFile, outDir, part] = process.argv.slice(2);
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await Promise.resolve().then(fn).catch(() => false)) return true; await sleep(150); } return false; };
const results = [];
const check = (name, ok, extra = '') => { results.push(Boolean(ok)); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? '  ' + extra : ''}`); };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-nf-'));

// Fake Netflix: refuses to be shown inside other pages, starts playing by
// itself, and only its player API may seek.
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=www.netflix.com', '-keyout', `${tmp}/k.pem`, '-out', `${tmp}/c.pem`], { stdio: 'ignore' });
const size = fs.statSync(videoFile).size;
const serve = (req, res) => {
  if (req.url.startsWith('/video.mp4')) {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const s = m ? +m[1] : 0, e = m && m[2] ? +m[2] : size - 1;
    res.writeHead(m ? 206 : 200, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': e - s + 1, ...(m ? { 'content-range': `bytes ${s}-${e}/${size}` } : {}) });
    return fs.createReadStream(videoFile, { start: s, end: e }).pipe(res);
  }
  res.writeHead(200, { 'content-type': 'text/html', 'x-frame-options': 'DENY' });
  res.end(`<!doctype html><title>Netflix</title><body style="margin:0;background:#000"><div data-uia="video-title">Fake Show</div><video id="v" src="/video.mp4" muted autoplay style="width:100%"></video><script>
    const v = document.getElementById('v');
    const p = { getCurrentTime: () => v.currentTime * 1000, getDuration: () => v.duration * 1000, isPaused: () => v.paused, play: () => v.play(), pause: () => v.pause(), seek: (ms) => { v.currentTime = ms / 1000; } };
    v.onclick = () => (v.paused ? v.play() : v.pause());
    // A slow connection: every jump and stall takes a while, and Netflix pauses its own video meanwhile.
    window.goSlow = (loadMs, siteSaysPaused) => {
      let paused = v.paused, loading = false, timer;
      window.seeks = 0;
      Object.defineProperty(v, 'readyState', { get: () => (loading ? 1 : 4) });
      const load = (ms, then) => { loading = true; HTMLMediaElement.prototype.pause.call(v); v.dispatchEvent(new Event('waiting')); clearTimeout(timer); timer = setTimeout(() => { then?.(); loading = false; v.dispatchEvent(new Event('canplay')); if (!paused) v.play(); }, ms); };
      Object.assign(p, {
        isPaused: () => (siteSaysPaused ? v.paused : paused),
        play: () => { paused = false; if (!loading) v.play(); }, pause: () => { paused = true; v.pause(); },
        seek: (ms) => { window.seeks += 1; load(loadMs, () => { v.currentTime = ms / 1000; }); },
      });
      window.stall = (ms) => load(ms);
      v.onclick = () => (paused ? p.play() : p.pause());
    };
    window.netflix = { appContext: { state: { playerApp: { getAPI: () => ({ videoPlayer: { getAllPlayerSessionIds: () => ['watch-1'], getVideoPlayerBySessionId: () => p } }) } } } };</script>`);
};
const nf = https.createServer({ key: fs.readFileSync(`${tmp}/k.pem`), cert: fs.readFileSync(`${tmp}/c.pem`) }, serve);
const files = http.createServer(serve);
await new Promise((r) => nf.listen(0, '127.0.0.1', r));
await new Promise((r) => files.listen(0, '127.0.0.1', r));

const room = createRoomServer();
const port = await room.listen();
const host = new WebSocket(`ws://127.0.0.1:${port}/ws`);
const say = (m) => host.send(JSON.stringify(m));
let playback = {}, members = [], chat = [], removed = [];
host.on('message', (d) => { const m = JSON.parse(d); if (m.playback) playback = m.playback; if (m.members) members = m.members; if (m.type === 'chat') chat.push(m); if (m.type === 'removed-list') removed = m.removed; });
await new Promise((r) => host.on('open', r));
say({ type: 'hello', key: room.secret, name: 'Host', hostToken: room.hostToken });
const ben = () => members.find((m) => m.name === 'Ben') || {};
const roomTime = () => playback.position + (playback.playing ? Math.max(0, Date.now() - playback.updatedAt) / 1000 : 0);

const browser = await puppeteer.launch({
  executablePath: CHROME, headless: 'new', pipe: true, userDataDir: path.join(tmp, 'profile'), defaultViewport: null,
  ignoreDefaultArgs: ['--disable-extensions'],
  args: ['--enable-unsafe-extension-debugging', '--no-first-run', '--no-default-browser-check', '--mute-audio', '--window-size=1300,800',
    `--host-resolver-rules=MAP www.netflix.com:443 127.0.0.1:${nf.address().port}`, '--ignore-certificate-errors',
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
});
try {
  const cdp = await browser.target().createCDPSession();
  await cdp.send('Extensions.loadUnpacked', { path: path.join(root, 'extension') });
  const pages = async () => (await browser.pages()).filter((p) => p.url() !== 'about:blank');

  if (part === 'tabs') {
    const gone = (ms = 14000) => until(() => !members.some((m) => m.name === 'Ben'), ms);
    const here = () => until(() => Boolean(ben().id));
    say({ type: 'load', url: `http://127.0.0.1:${files.address().port}/video.mp4`, title: 'Movie', shared: true });
    let t = await browser.newPage();
    await t.goto(`http://127.0.0.1:${port}/join/${room.secret}`);
    await t.waitForSelector('#clName');
    await t.type('#clName', 'Ben');
    await t.click('#clBtn');
    await until(() => t.url().includes('/player.html')); await here();
    const playerUrl = t.url();
    await until(() => t.$eval('#connText', (e) => e.textContent === 'Connected'));
    const id = ben().id;
    await t.reload();
    await sleep(11500);
    check('refreshing the player stays in the room', ben().id === id);
    await t.close();
    check('closing the player leaves the room', await gone());
    t = await browser.newPage();
    await t.goto(playerUrl);
    check('reopening it goes back in', await here() && await until(() => t.$eval('#connText', (e) => e.textContent === 'Connected')) && ben().name === 'Ben');

    // Reloading the extension (or restarting Chrome) closes its pages.
    const before = ben().id;
    await t.close();
    await cdp.send('Extensions.loadUnpacked', { path: path.join(root, 'extension') });
    const back = await until(() => ben().id && ben().id !== before, 8000);
    check('reloading the extension with no tab open: back only briefly, then out', back && await gone(16000), `reconnected: ${back}`);
    t = await browser.newPage();
    await t.goto(playerUrl);
    check('and can go back in', await here());

    say({ type: 'load', url: 'https://www.netflix.com/watch/80000001', title: 'Fake Show' });
    say({ type: 'status', ready: false, watching: false });
    await until(() => t.$eval('#openTabBtn', (b) => b.offsetParent !== null));
    await t.click('#openTabBtn');
    await until(() => t.url().includes('netflix.com') && ben().ready, 15000);
    let panel;
    await until(async () => { const x = browser.targets().find((y) => y.url().includes('player.html?side')); panel ||= x && ((await x.page()) || (await x.asPage?.())); return panel && panel.$eval('#collapseBtn', (b) => b.offsetParent !== null); });
    panel.$eval('#collapseBtn', (b) => b.click()).catch(() => {});
    await sleep(11500);
    check('hiding the sidebar stays in the room', Boolean(ben().id) && ben().ready && !browser.targets().some((y) => y.url().includes('player.html?side')));
    await t.goto('https://www.netflix.com/browse');
    await sleep(11500);
    check('so does looking for something else in that Netflix tab', Boolean(ben().id));
    const other = await browser.newPage();
    await other.goto('https://www.netflix.com/browse');
    await t.close();
    check('closing it leaves, even with another Netflix tab open', await gone());
    throw null;
  }

  // A friend whose Netflix keeps loading must not pause the room, or get stuck jumping.
  if (part === 'slow') {
    const byBen = [];
    host.on('message', (d) => { const m = JSON.parse(d); if (m.type === 'playback' && m.by === 'Ben') byBen.push(m.action); });
    const t = await browser.newPage();
    for (const siteSaysPaused of [false, true]) {
      const how = siteSaysPaused ? 'Netflix says paused' : 'Netflix says playing';
      say({ type: 'load', url: `https://www.netflix.com/watch/8000005${Number(siteSaysPaused)}`, title: 'Slow Show' });
      say({ type: 'status', ready: true, watching: true });
      if (!siteSaysPaused) {
        await sleep(300);
        await t.goto(`http://127.0.0.1:${port}/join/${room.secret}`);
        await t.waitForSelector('#clName');
        await until(() => t.$eval('#clNote', (e) => /Opens Netflix/.test(e.textContent)));
        await t.type('#clName', 'Ben');
        await t.click('#clBtn');
      }
      await until(() => t.url().endsWith(`/8000005${Number(siteSaysPaused)}`) && ben().ready && playback.playing, 15000);
      const apart = () => t.$eval('#v', (v) => v.currentTime).then((x) => x - roomTime());
      await sleep(1500);
      await t.evaluate((s) => window.goSlow(3500, s), siteSaysPaused);
      byBen.length = 0;
      const notice = () => t.evaluate(() => { const w = document.getElementById('couchline-root').shadowRoot.getElementById('wait'); return w.getClientRects().length ? w.innerText.replace(/\s+/g, ' ') : ''; });
      await t.evaluate(() => window.stall(4500));
      check(`${how}: it says what's happening`, await until(async () => /Your video is loading/.test(await notice()), 4000), await notice());
      if (!siteSaysPaused) await t.screenshot({ path: path.join(outDir, 'nf-waiting.png') });
      await sleep(3000);
      check(`${how}: his video loading doesn't press pause for everyone`, byBen.length === 0, byBen.join());
      check(`${how}: the room carries on by itself`, await until(() => playback.playing, 4000));
      check(`${how}: then the message goes away`, await until(async () => !(await notice()), 2000), await notice());
      // The other way round: someone else's video is loading.
      say({ type: 'status', ready: true, watching: true, buffering: true });
      check(`${how}: and names who everyone waits for`, await until(async () => /Waiting for Host to load/.test(await notice()), 5000), await notice());
      say({ type: 'status', ready: true, watching: true, buffering: false });
      await until(() => playback.playing, 6000);
      await t.evaluate(() => document.getElementById('couchline-root').shadowRoot.getElementById('resyncBtn').click());
      await sleep(12000);
      check(`${how}: resync doesn't leave the room paused`, byBen.length === 0 && playback.playing, `playing: ${playback.playing} ${byBen.join()}`);
      const seeks = await t.evaluate(() => window.seeks);
      check(`${how}: it doesn't keep jumping`, seeks <= 3, `${seeks} jumps`);
      check(`${how}: and is close to the room`, await until(async () => playback.playing && Math.abs(await apart()) < 2.5, 6000), `${(await apart()).toFixed(1)}s`);
      await t.click('#v');
      check(`${how}: a real pause still pauses everyone`, await until(() => !playback.playing && byBen.includes('pause'), 3000));
      await t.click('#v');
      check(`${how}: and play plays`, await until(() => playback.playing, 4000));
    }
    throw null;
  }

  // Netflix on your own, not in a room: no Couchline on the page.
  const shown = (p) => p.evaluate(() => Boolean(document.getElementById('couchline-root')?.getClientRects().length || document.getElementById('couchline-root')?.shadowRoot.getElementById('pill').getClientRects().length));
  const alone = await browser.newPage();
  await alone.goto('https://www.netflix.com/watch/80000001');
  await alone.waitForSelector('#couchline-root');
  await sleep(1000);
  check('not in a room: nothing of Couchline on Netflix', !(await shown(alone)));
  await alone.goto('https://www.netflix.com/browse');
  await alone.waitForSelector('#couchline-root');
  await sleep(1000);
  check('nor on the Netflix home page', !(await shown(alone)));
  await alone.close();

  // The room is already watching Netflix: joining goes straight there.
  const direct = await browser.newPage();
  await direct.goto(`http://127.0.0.1:${port}/join/${room.secret}`);
  await direct.waitForSelector('#clName');
  check('invite page: nothing shown before a video is picked', await direct.$eval('#now', (e) => e.offsetParent === null) && await direct.$eval('#clNote', (e) => /Couchline player/.test(e.textContent)));
  say({ type: 'load', url: 'https://www.netflix.com/watch/80000008', title: 'Already On' });
  say({ type: 'status', ready: false, watching: false });
  check('invite page: says it opens Netflix', await until(() => direct.$eval('#clNote', (e) => /Opens Netflix/.test(e.textContent))));
  await direct.type('#clName', 'Ben');
  await direct.click('#clBtn');
  check('one click on Join opens Netflix', await until(() => direct.url().endsWith('/watch/80000008')));
  let beside;
  check('with the room beside it', await until(async () => {
    const t = browser.targets().find((x) => x.url().includes('player.html?side'));
    beside ||= t && ((await t.page()) || (await t.asPage?.()));
    return beside && await beside.$eval('#connText', (e) => e.textContent === 'Connected');
  }));
  check('and it plays along, as one person', await until(() => ben().ready && playback.playing, 15000) && members.length === 2);
  // Hide the sidebar, and bring it back from the pill on the video.
  const panels = () => browser.targets().filter((x) => x.url().includes('player.html?side')).length;
  check('the sidebar has a hide button', await beside.$eval('#collapseBtn', (b) => b.offsetParent !== null));
  beside.$eval('#collapseBtn', (b) => b.click()).catch(() => {});
  check('hidden', await until(() => panels() === 0));
  await sleep(1000);
  check('still in the room and playing', ben().ready && playback.playing && !(await direct.$eval('#v', (v) => v.paused)));
  await (await direct.waitForSelector('pierce/#pill')).click();
  check('the Couchline pill brings it back', await until(() => panels() === 1));
  beside = null;
  await until(async () => {
    const t = browser.targets().find((x) => x.url().includes('player.html?side'));
    beside ||= t && ((await t.page()) || (await t.asPage?.()));
    return beside && await beside.$eval('#connText', (e) => e.textContent === 'Connected');
  });
  check('with the room in it', await beside.$eval('#sideTitle', (e) => e.textContent === 'Already On'));
  const wasShown = await shown(direct);
  await beside.$eval('#leaveBtn', (b) => b.click());
  await sleep(300);
  await beside.$eval('#confirmYes', (b) => b.click()).catch(() => {});
  check('in the room it was there; after leaving it goes away', wasShown && await until(async () => !ben().id && !(await shown(direct))));
  await direct.close();
  // Start over with an empty room name field and no video from before.
  say({ type: 'load', url: `http://127.0.0.1:${files.address().port}/video.mp4`, title: 'Before', shared: true });

  // Ben opens the invite link and joins.
  const tab = await browser.newPage();
  await tab.goto(`http://127.0.0.1:${port}/join/${room.secret}`);
  await tab.waitForSelector('#clName');
  const now = () => tab.evaluate(() => (document.getElementById('now').offsetParent ? document.getElementById('now').innerText : ''));
  await until(async () => (await now()) !== '');
  say({ type: 'load', url: 'https://www.netflix.com/watch/80000009', title: 'Fake Show' });
  check('invite page: shows the Netflix note without a refresh', await until(async () => /Fake Show[\s\S]*own Netflix account/.test(await now())));
  await tab.screenshot({ path: path.join(outDir, 'nf-invite.png') });
  say({ type: 'load', url: `http://127.0.0.1:${files.address().port}/video.mp4`, title: 'Movie', shared: true });
  check('invite page: no note for other videos', await until(async () => (await now()) === 'Watching: Movie'));
  await tab.$eval('#clName', (e) => { e.value = 'Ben'; });
  await tab.click('#clBtn');
  check('the invite tab becomes the player', await until(() => tab.url().includes('/player.html') && ben().id));
  await tab.waitForSelector('#voiceBtn', { visible: true });
  await tab.click('#voiceBtn');
  check('Ben is in voice', await until(() => ben().voice));
  await tab.click('#muteBtn');
  await until(() => ben().muted);

  say({ type: 'load', url: 'https://www.netflix.com/watch/80000001', title: 'Fake Show' });
  say({ type: 'status', ready: false, watching: false });
  check('the player offers Watch on Netflix', await until(() => tab.$eval('#openTabBtn', (b) => b.offsetParent !== null && b.textContent === 'Watch on Netflix')));
  check('nothing covers the title or button', await tab.evaluate(() => ['nfTitle', 'openTabBtn'].every((id) => { const el = document.getElementById(id), r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); })));
  await tab.screenshot({ path: path.join(outDir, 'nf-offer.png') });
  const tabUrl = tab.url();
  const early = await browser.newPage();
  await early.goto(tabUrl.replace('player.html', 'popup.html'));
  check('popup: says so when it has no Netflix tab to control', await until(() => early.$eval('#nowHint', (e) => /use Chrome or Edge/.test(e.textContent))));
  await early.close();
  await tab.bringToFront();
  const before = (await pages()).length;
  const leaving = await tab.evaluate(() => {
    document.getElementById('openTabBtn').click();
    const seen = (q) => Boolean(document.querySelector(q)?.offsetParent);
    return { panel: seen('.panel'), topbar: seen('.topbar'), title: seen('#nfTitle'), text: getComputedStyle(document.getElementById('nfTitle'), '::after').content };
  });
  check('never two sidebars while Netflix opens', !leaving.panel && !leaving.topbar && leaving.title && /opening on Netflix/.test(leaving.text), JSON.stringify(leaving));
  check('the same tab turns into Netflix', await until(() => tab.url() === 'https://www.netflix.com/watch/80000001'));
  // The toolbar popup says whether Couchline can control the Netflix tab.
  const popup = await browser.newPage();
  await popup.goto(tabUrl.replace('player.html', 'popup.html'));
  check('popup: connected to the Netflix tab', await until(() => popup.$eval('#nowHint', (e) => /is connected to your Netflix tab/.test(e.textContent))));
  await popup.close();
  await tab.bringToFront();
  let panel;
  check('the room opens beside it', await until(async () => {
    const t = browser.targets().find((x) => x.url().includes('player.html?side'));
    panel = t && ((await t.page()) || (await t.asPage?.()));
    return panel && await panel.$eval('#connText', (e) => e.textContent === 'Connected');
  }));
  check('no extra tabs', (await pages()).filter((p) => !p.url().includes('?side')).length <= before, (await pages()).map((p) => p.url().slice(0, 60)).join(' '));
  check('Ben still counts once', members.filter((m) => m.name === 'Ben').length === 1);
  check('voice carried over, still muted', await until(() => ben().voice && ben().muted));
  check('only chat, people and voice are in the panel', await panel.evaluate(() => getComputedStyle(document.getElementById('stage')).display === 'none' && document.getElementById('chatInput').offsetParent !== null && document.getElementById('sideTitle').textContent === 'Fake Show'));
  await panel.type('#chatInput', 'hi from beside Netflix');
  await panel.keyboard.press('Enter');
  check('chat works from the panel', await until(() => chat.some((c) => c.name === 'Ben' && c.text === 'hi from beside Netflix')));

  const vid = () => tab.$eval('#v', (v) => ({ t: v.currentTime, paused: v.paused }));
  check('Netflix starts with the room', await until(async () => playback.playing && ben().ready && !(await vid()).paused, 15000));
  check('and gets in sync', await until(async () => Math.abs((await vid()).t - roomTime()) < 0.2, 12000), `${((await vid()).t - roomTime()).toFixed(2)}s`);
  say({ type: 'control', action: 'seek', position: 40 });
  check('host skips, Netflix follows', await until(async () => Math.abs((await vid()).t - roomTime()) < 0.4 && roomTime() > 39, 6000));
  await tab.click('#v'); // Netflix pauses its own video while loading, so only a click or key counts here
  check('Ben pauses in Netflix, the room pauses', await until(() => !playback.playing, 4000));
  await panel.screenshot({ path: path.join(outDir, 'nf-panel.png') }).catch(() => {});

  // On to something that isn't on Netflix.
  say({ type: 'load', url: `http://127.0.0.1:${files.address().port}/video.mp4`, title: 'Movie', shared: true });
  say({ type: 'status', ready: true, watching: true });
  check('the tab goes back to the player by itself', await until(() => tab.url().endsWith('/player.html')));
  check('and plays the new video', await until(async () => playback.playing && await tab.$eval('#video', (v) => !v.paused && v.currentTime > 0.5), 15000));
  check('the panel is gone', await until(() => !browser.targets().some((x) => x.url().includes('player.html?side')), 5000));
  check('voice carried back', await until(() => ben().voice && ben().muted));

  // And Netflix again.
  say({ type: 'load', url: 'https://www.netflix.com/watch/80000002', title: 'Fake Show 2' });
  await until(() => tab.$eval('#openTabBtn', (b) => b.offsetParent !== null));
  await tab.click('#openTabBtn');
  check('works a second time', await until(() => tab.url().endsWith('/watch/80000002') && browser.targets().some((x) => x.url().includes('player.html?side'))));
  await until(() => ben().watching && ben().ready);
  say({ type: 'load', url: 'https://www.netflix.com/watch/80000003', title: 'Fake Show 3' });
  check('the next Netflix title opens by itself', await until(() => tab.url().endsWith('/watch/80000003')));

  // Removed while watching Netflix: ask to rejoin from the panel beside it.
  await until(() => ben().ready);
  let sidePage; // attached once: a second attach to a side panel hangs
  const side = async () => { if (sidePage) return sidePage; const t = browser.targets().find((x) => x.url().includes('player.html?side')); return (sidePage = t && ((await t.page()) || (await t.asPage?.()))); };
  say({ type: 'remove', id: ben().id });
  check('removed: the panel offers to ask', await until(async () => (await side()).$eval('#rejoinBtn', (b) => b.offsetParent !== null)));
  await (await side()).$eval('#rejoinBtn', (b) => b.click());
  check('the host sees it', await until(() => removed[0]?.asking));
  say({ type: 'let-back', id: removed[0].id });
  check('let in: the panel is back in the room', await until(async () => ben().id && await (await side()).$eval('#connText', (e) => e.textContent === 'Connected')));
  check('and the Netflix tab follows again', await until(() => ben().watching && ben().ready));

  // The host uses the app and clicks "Watch in Chrome" (a paired invite link),
  // in a Chrome that had already joined the room by itself.
  const code = new Promise((r) => host.on('message', (d) => { const m = JSON.parse(d); if (m.type === 'pair-code') r(m.code); }));
  say({ type: 'pair-code' });
  const mine = await browser.newPage();
  await mine.goto(`http://127.0.0.1:${port}/join/${room.secret}?pair=${await code}&name=Host`);
  check('Watch in Chrome: the invite tab becomes Netflix', await until(() => mine.url().endsWith('/watch/80000003')));
  const me = () => members.filter((m) => m.name === 'Host');
  check('the host is still one person, now in Chrome', await until(() => me().length === 1 && me()[0].chrome && members.length === 1));
  say({ type: 'control', action: 'play', position: 20 });
  check('and it follows the room', await until(async () => { const v = await mine.$eval('#v', (x) => ({ t: x.currentTime, paused: x.paused })); return !v.paused && roomTime() > 20 && Math.abs(v.t - roomTime()) < 0.4; }, 12000));
  check('the other Netflix tab is paused', await until(() => tab.$eval('#v', (x) => x.paused)));
  await sleep(1500);
  check('and does not pause the room', playback.playing);
  await tab.bringToFront();
  check('looking at the other tab makes it take over', await until(async () => playback.playing && !(await tab.$eval('#v', (x) => x.paused)) && await mine.$eval('#v', (x) => x.paused), 8000));
  await mine.bringToFront();
  await until(async () => !(await mine.$eval('#v', (x) => x.paused)));
  await mine.close();
  check('closing one leaves the other following', await until(async () => playback.playing && !(await tab.$eval('#v', (x) => x.paused)), 8000));
} catch (e) {
  if (e) check('no crash', false, e.stack); // null: this part is done
} finally {
  await browser.close();
  room.close(); nf.close(); files.close();
}
console.log(`${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
