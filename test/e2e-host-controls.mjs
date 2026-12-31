// End-to-end test of the host's controls: who may play/pause/skip, and removing people.
//   app      two real app windows (host + Ana) and Ben in the Chrome extension
//   netflix  a locked friend's Netflix tab (fake page) goes back to the room's state
//   node test/e2e-host-controls.mjs <video.mp4> <out-dir> [app|netflix]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import WebSocket from 'ws';
import { createRoomServer } from '../src/main/roomServer.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const [videoFile, outDir, part] = process.argv.slice(2);
if (!part) {
  const codes = await Promise.all(['app', 'netflix'].map((p) => new Promise((resolve) => {
    const c = spawn(process.execPath, [fileURLToPath(import.meta.url), videoFile, outDir, p]);
    let out = '';
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
    c.on('close', (code) => { console.log(`--- ${p}\n${out.trim()}`); resolve(code); });
  })));
  process.exit(codes.some(Boolean) ? 1 : 0);
}
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await Promise.resolve(fn()).catch(() => false)) return true; await sleep(150); } return false; };
const results = [];
const check = (name, ok, extra = '') => { results.push(Boolean(ok)); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? '  ' + extra : ''}`); };
const tmp = (n) => fs.mkdtempSync(path.join(os.tmpdir(), `cl-hc-${n}-`));

const size = fs.statSync(videoFile).size;
const web = http.createServer((req, res) => {
  if (req.url.startsWith('/video.mp4')) {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const s = m ? +m[1] : 0, e = m && m[2] ? +m[2] : size - 1;
    res.writeHead(m ? 206 : 200, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': e - s + 1, ...(m ? { 'content-range': `bytes ${s}-${e}/${size}` } : {}) });
    return fs.createReadStream(videoFile, { start: s, end: e }).pipe(res);
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(`<!doctype html><title>Netflix</title><div data-uia="video-title">Fake Show</div><video id="v" src="/video.mp4" muted style="width:640px"></video><script>
    const v = document.getElementById('v');
    const p = { getCurrentTime: () => v.currentTime * 1000, getDuration: () => v.duration * 1000, isPaused: () => v.paused, play: () => v.play(), pause: () => v.pause(), seek: (ms) => { v.currentTime = ms / 1000; } };
    window.netflix = { appContext: { state: { playerApp: { getAPI: () => ({ videoPlayer: { getAllPlayerSessionIds: () => ['watch-1'], getVideoPlayerBySessionId: () => p } }) } } } };</script>`);
});
await new Promise((r) => web.listen(0, '127.0.0.1', r));
const site = `http://127.0.0.1:${web.address().port}`;

const cleanup = [];
async function chrome(extDir) {
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: 'new', pipe: true, userDataDir: tmp('chrome'), defaultViewport: { width: 1100, height: 680 },
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--enable-unsafe-extension-debugging', '--no-first-run', '--no-default-browser-check', '--mute-audio'],
  });
  cleanup.push(() => browser.close());
  const { id } = await (await browser.target().createCDPSession()).send('Extensions.loadUnpacked', { path: extDir });
  return { browser, id };
}
async function app(port) {
  const p = spawn(path.join(root, 'node_modules/.bin/electron'), [`--remote-debugging-port=${port}`, '.'], { cwd: root, env: { ...process.env, COUCHLINE_NO_TUNNEL: '1', COUCHLINE_WINDOW: '1100x680', COUCHLINE_USER_DATA: tmp('app') }, stdio: 'ignore' });
  cleanup.push(() => p.kill());
  let b;
  await until(async () => { b = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null }); return true; }, 20000);
  let page;
  await until(async () => { page = (await b.pages()).find((x) => x.url().includes('index.html')); return page; });
  await page.waitForSelector('#hostBtn');
  await sleep(500);
  return page;
}
const hidden = (p, id) => p.$eval(`#${id}`, (e) => e.classList.contains('hidden'));
const text = (p, id) => p.$eval(`#${id}`, (e) => e.textContent);
const click = (p, sel) => p.$eval(sel, (e) => e.click());
const paused = (p) => p.$eval('#video', (v) => v.paused);
// A button in someone's row of the host's People list.
const personBtn = (p, name, label) => p.evaluate((n, l) => {
  const row = [...document.querySelectorAll('#people .person')].find((r) => r.querySelector('.person-name').textContent.startsWith(n));
  const b = [...(row?.querySelectorAll('button') || [])].find((x) => x.textContent === l);
  b?.click();
  return Boolean(b);
}, name, label);
const people = (p) => p.$$eval('#people .person:not(.removed) .person-name', (e) => e.map((x) => x.textContent));

try {
  if (part === 'app') {
    const base = 9300 + (process.pid % 300) * 2;
    const [host, ana] = await Promise.all([app(base), app(base + 1)]);
    await host.$eval('#name', (e) => { e.value = 'Host'; });
    await click(host, '#hostBtn');
    await until(async () => (await text(host, 'inviteLink')).includes('/join/'));
    const invite = await text(host, 'inviteLink');
    if (process.env.COUCHLINE_RELAY_URL) check('the invite link is the link server\'s', invite.startsWith(process.env.COUCHLINE_RELAY_URL), invite);
    const joinAna = async () => {
      await ana.$eval('#name', (e) => { e.value = 'Ana'; });
      await ana.$eval('#inviteInput', (e, v) => { e.value = v; }, invite);
      await click(ana, '#joinBtn');
    };
    await joinAna();
    const { browser, id } = await chrome(path.join(root, 'extension'));
    const ben = await browser.newPage();
    const benUrl = `chrome-extension://${id}/player.html#join=${encodeURIComponent(invite)}&name=Ben`;
    await ben.goto(benUrl);
    check('everyone joined', await until(async () => (await people(host)).length === 3), String(await people(host)));
    check('only the host sees the host controls', !(await hidden(host, 'controlCard')) && await hidden(ana, 'controlCard') && await hidden(ben, 'controlCard') && !(await ana.$('.person-actions')));

    await host.evaluate((u) => { const i = document.getElementById('urlInput'); i.value = u; i.oninput(); document.getElementById('titleInput').value = 'Movie'; document.getElementById('loadForm').requestSubmit(); }, `${site}/video.mp4`);
    const all = [host, ana, ben];
    const everyone = async (p) => (await Promise.all(all.map(paused))).every((x) => x === p);
    check('the video starts for everyone', await until(() => everyone(false), 20000));

    // Lock: only people the host picks.
    await click(host, '#controlSeg [data-lock="1"]');
    check('locked: their play, skip and new video buttons are off', await until(async () => (await Promise.all([ana, ben].map((p) => p.evaluate(() => ['playBtn', 'backBtn', 'fwdBtn', 'newBtn'].every((b) => document.getElementById(b).disabled))))).every(Boolean)));
    check('volume and mute stay theirs', await ana.evaluate(() => !document.getElementById('muteBtn2').disabled && !document.getElementById('volume').disabled));
    for (const p of [ana, ben]) { await p.bringToFront(); await p.keyboard.press('k'); await p.keyboard.press('l'); await click(p, '#video'); }
    await sleep(1500);
    check('shortcuts and clicking the video do nothing for them', await everyone(false));
    check('they are told why', (await text(ana, 'toast')).includes('host controls playback'), await text(ana, 'toast'));

    // Pick one person.
    check('host picks Ana', await personBtn(host, 'Ana', 'Give control'));
    check('Ana can pause again', await until(() => ana.$eval('#playBtn', (b) => !b.disabled)));
    await click(ana, '#playBtn');
    check('and it pauses for everyone', await until(() => everyone(true)));
    check('Ben still can\'t', await ben.$eval('#playBtn', (b) => b.disabled));
    await click(host, '[data-tab="people"]');
    await sleep(300);
    await host.screenshot({ path: path.join(outDir, 'host-locked.png') });
    await click(host, '#playBtn');
    await until(() => everyone(false));

    // Everyone, except one person.
    await click(host, '#controlSeg [data-lock="0"]');
    check('unlocked: Ben can again', await until(() => ben.$eval('#playBtn', (b) => !b.disabled)));
    check('host blocks only Ben', await personBtn(host, 'Ben', 'Block controls'));
    check('Ben is locked, Ana isn\'t', await until(async () => (await ben.$eval('#playBtn', (b) => b.disabled)) && !(await ana.$eval('#playBtn', (b) => b.disabled))));
    await ben.reload();
    check('refreshing doesn\'t get Ben out of it', await until(async () => (await text(ben, 'connText')) === 'Connected' && (await ben.$eval('#playBtn', (b) => b.disabled))));

    // Remove Ana (app) and Ben (Chrome).
    for (const [name, p] of [['Ana', ana], ['Ben', ben]]) {
      await personBtn(host, name, 'Remove');
      if (name === 'Ana') {
        await sleep(300);
        await host.screenshot({ path: path.join(outDir, 'host-remove.png') });
        check('asks before removing', !(await hidden(host, 'confirmModal')) && (await people(host)).length === 3);
      }
      await click(host, '#confirmYes');
      check(`${name} is out and told why`, await until(async () => (await text(p, 'setupError')).includes('removed you') && !(await hidden(p, 'setupError'))));
    }
    check('only the host is left', await until(async () => (await people(host)).length === 1), String(await people(host)));
    await sleep(200);
    await host.screenshot({ path: path.join(outDir, 'host-removed.png') });
    await joinAna();
    check('Ana can\'t rejoin with the same link', await until(async () => (await text(ana, 'setupError')).includes('removed you') && !(await hidden(ana, 'setup'))) && (await people(host)).length === 1);
    const ben2 = await browser.newPage();
    await ben2.goto(benUrl);
    await sleep(2500);
    check('nor can Ben, from the same Chrome', (await people(host)).length === 1);
    await personBtn(host, 'Ana', 'Let back in');
    await sleep(500);
    await joinAna();
    check('Ana can rejoin once let back in', await until(async () => (await people(host)).some((n) => n === 'Ana')));

    // Ben asks to rejoin from Chrome; the host answers.
    const ask = async (p) => { await until(async () => !(await hidden(p, 'rejoinBtn'))); await click(p, '#rejoinBtn'); };
    await ask(ben2);
    check('the host sees Ben asking', await until(() => host.evaluate(() => [...document.querySelectorAll('#people .asking')].some((e) => e.textContent.includes('Asks to rejoin')))) && (await text(host, 'toast')).includes('Ben asks to rejoin'));
    await host.screenshot({ path: path.join(outDir, 'host-asking.png') });
    await personBtn(host, 'Ben', 'Let in');
    check('Let in: Ben is back by himself', await until(async () => (await people(host)).includes('Ben') && (await text(ben2, 'connText')) === 'Connected'));

    // Ben becomes a co-host, in Chrome.
    await personBtn(host, 'Ben', 'Make co-host');
    check('Ben gets the host controls in Chrome', await until(async () => !(await hidden(ben2, 'controlCard')) && (await text(ben2, 'toast')).includes('co-host now')));
    await click(ben2, '[data-tab="people"]');
    await sleep(300);
    await ben2.screenshot({ path: path.join(outDir, 'cohost-chrome.png') });
    await host.screenshot({ path: path.join(outDir, 'host-cohost.png') });
    check('no buttons for the host or himself', await ben2.evaluate(() => document.querySelectorAll('#people .person-actions').length === 1));
    await click(ben2, '#controlSeg [data-lock="1"]');
    await until(() => personBtn(ben2, 'Ana', 'Take back control')); // the host had picked her earlier
    check('Ben locks the controls for Ana', await until(() => ana.$eval('#playBtn', (b) => b.disabled)));
    await personBtn(ben2, 'Ana', 'Remove');
    await click(ben2, '#confirmYes');
    await until(async () => !(await hidden(ana, 'rejoinBtn')));
    check('nothing covers Ask to rejoin in the app', await ana.evaluate(() => { const b = document.getElementById('rejoinBtn'), r = b.getBoundingClientRect(); return b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); }));
    await ask(ana);
    check('Ben removes Ana, and sees her ask', await until(() => ben2.evaluate(() => Boolean(document.querySelector('#people .asking')))));
    await ana.screenshot({ path: path.join(outDir, 'ana-asking.png') });
    await personBtn(ben2, 'Ana', 'No');
    check('No: Ana is told, and can\'t keep asking', await until(async () => (await text(ana, 'setupError')).includes('said no') && await hidden(ana, 'rejoinBtn')));
    await personBtn(host, 'Ben', 'Stop co-hosting');
    check('Ben is a normal guest again', await until(() => hidden(ben2, 'controlCard')));
  } else {
    const extDir = tmp('ext');
    fs.cpSync(path.join(root, 'extension'), extDir, { recursive: true });
    const mf = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json')));
    for (const cs of mf.content_scripts.slice(0, 2)) cs.matches.push('http://127.0.0.1/watch/*');
    mf.web_accessible_resources[0].matches.push('http://127.0.0.1/*');
    fs.writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify(mf));
    const room = createRoomServer();
    const port = await room.listen();
    const host = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    let playback;
    const say = (m) => host.send(JSON.stringify(m));
    let members = [];
    host.on('message', (d) => { const m = JSON.parse(d); if (m.playback) playback = m.playback; if (m.members) members = m.members; });
    await new Promise((r) => host.on('open', r));
    say({ type: 'hello', key: room.secret, name: 'Host', hostToken: room.hostToken });
    say({ type: 'load', url: 'https://www.netflix.com/watch/80000001', title: 'Fake Show' });
    say({ type: 'status', ready: false, watching: false });
    const { browser, id } = await chrome(extDir);
    const popup = await browser.newPage();
    await popup.goto(`chrome-extension://${id}/popup.html`);
    await popup.type('#name', 'Ben');
    await popup.type('#invite', `http://127.0.0.1:${port}/join/${room.secret}`);
    await popup.click('#joinBtn');
    await popup.waitForFunction(() => document.getElementById('status').textContent.startsWith('In a room'));
    const tab = await browser.newPage();
    await tab.goto(`${site}/watch/80000001`);
    const isPaused = () => tab.$eval('#v', (v) => v.paused);
    check('the tab plays with the room', await until(async () => playback.playing && !(await isPaused()), 15000));
    say({ type: 'settings', hostOnly: true });
    await sleep(500);
    await tab.$eval('#v', (v) => v.pause());
    check('locked: pausing in the tab is undone', await until(async () => !(await isPaused()), 4000) && playback.playing);
    await sleep(1500);
    check('and it keeps playing', !(await isPaused()) && playback.playing);
    say({ type: 'remove', id: members.find((m) => m.name === 'Ben').id });
    check('removed: the popup says so', await until(async () => (await text(popup, 'error')).includes('removed you')), await text(popup, 'error'));
    const card = () => tab.evaluate(() => { const r = document.getElementById('couchline-root'); return r.style.display === 'none' ? '' : r.shadowRoot.getElementById('notJoined').textContent; });
    check('and so does the Netflix page', await until(async () => (await card()).includes('removed you')));
    check('for a moment, then it disappears', await until(async () => (await card()) === '', 13000));
    room.close();
  }
} catch (e) {
  check('no crash', false, e.stack);
} finally {
  for (const f of cleanup.reverse()) await Promise.resolve(f()).catch(() => {});
}
console.log(`${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
