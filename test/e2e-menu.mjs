// End-to-end test of the menu bar, settings and update check in the real app.
// Clicks real menu items; GitHub is a local fake with a newer version.
//   node test/e2e-menu.mjs <screenshot-dir>
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import WebSocket from 'ws';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = process.argv[2] || os.tmpdir();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, extra = '') => { results.push(Boolean(ok)); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? '  ' + extra : ''}`); };
const until = async (fn, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await Promise.resolve(fn()).catch(() => false)) return true; await sleep(200); } return false; };

let latest = 'v9.1.0';
const github = http.createServer((_q, r) => { r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify({ tag_name: latest })); }).listen(0, '127.0.0.1');
await new Promise((r) => github.on('listening', r));
if (process.platform === 'darwin') execFileSync('node', [path.join(root, 'scripts/name-dev-app.mjs')]);
const [PAGE, MAIN] = [9371, 9372];
const app = spawn(path.join(root, 'node_modules/.bin/electron'), [`--inspect=${MAIN}`, `--remote-debugging-port=${PAGE}`, '.'], {
  cwd: root, stdio: 'ignore',
  env: { ...process.env, COUCHLINE_NO_TUNNEL: '1', COUCHLINE_FAKE_MEDIA: '1', COUCHLINE_WINDOW: '1100x700',
    COUCHLINE_USER_DATA: fs.mkdtempSync(path.join(os.tmpdir(), 'cl-menu-')), COUCHLINE_UPDATE_URL: `http://127.0.0.1:${github.address().port}/` },
});
let browser;
try {
  // The main process, through Node's inspector.
  let info;
  await until(async () => { [info] = await (await fetch(`http://127.0.0.1:${MAIN}/json`)).json(); return info; });
  const ws = new WebSocket(info.webSocketDebuggerUrl);
  await new Promise((r) => ws.on('open', r));
  let n = 0;
  const main = (body) => new Promise((resolve, reject) => {
    const id = ++n;
    const on = (d) => { const m = JSON.parse(d); if (m.id !== id) return; ws.off('message', on); if (m.result.exceptionDetails) reject(new Error(m.result.exceptionDetails.exception?.description)); else resolve(m.result.result.value); };
    ws.on('message', on);
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { awaitPromise: true, returnByValue: true,
      expression: `(async () => { const { Menu, dialog, shell, app, BrowserWindow } = process.getBuiltinModule('module').createRequire('/')('electron'); ${body} })()` } }));
  });
  await until(async () => { browser ||= await puppeteer.connect({ browserURL: `http://127.0.0.1:${PAGE}`, defaultViewport: null }); return (await browser.pages()).some((p) => p.url().startsWith('file:')); });
  const page = (await browser.pages()).find((p) => p.url().startsWith('file:'));
  await page.waitForSelector('#hostBtn');
  page.on('pageerror', (e) => check('no page error', false, e.message));
  const click = (id) => main(`const i = Menu.getApplicationMenu().getMenuItemById('${id}'); if (!i.enabled) return 'off'; i.click(); return 'ok';`);
  const enabled = (id) => main(`return Menu.getApplicationMenu().getMenuItemById('${id}').enabled`);
  const seen = (sel) => page.$eval(sel, (e) => e.getClientRects().length > 0);

  const top = await main('return Menu.getApplicationMenu().items.map((i) => i.label)');
  check('menus', JSON.stringify(top).includes('"File","Edit","Playback","View","Window","Help"'), top.join(' | '));
  if (process.platform === 'darwin') {
    check('no "Electron" anywhere in the menus', !(await main('const all = (m) => m.items.flatMap((i) => [i.label, ...(i.submenu ? all(i.submenu) : [])]); return all(Menu.getApplicationMenu()).join()')).includes('Electron'));
    const plist = path.join(root, 'node_modules/electron/dist/Electron.app/Contents/Info.plist');
    check('the development app is called Couchline', execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleName', plist]).toString().trim() === 'Couchline');
  }
  check('home screen says there is an update', await until(() => seen('#updateBar')), await page.$eval('#updateText', (e) => e.textContent));
  await page.screenshot({ path: path.join(out, 'menu-home.png') });
  await main('globalThis.opened = []; shell.openExternal = async (u) => { opened.push(u); };');
  await page.click('#updateBtn');
  await until(() => main('return opened.length'));
  check('Download opens the installer', /releases\/latest\/download\/Couchline-/.test(await main('return opened[0]')), await main('return opened[0]'));

  await main('globalThis.asked = []; dialog.showMessageBox = async (...a) => { asked.push(a.at(-1).message); return { response: 1 }; };');
  await click('updates'); await until(() => main('return asked.length === 1'));
  latest = 'v0.0.1';
  await click('updates'); await until(() => main('return asked.length === 2'));
  github.close(); github.closeAllConnections();
  await click('updates'); await until(() => main('return asked.length === 3'));
  const asked = await main('return asked');
  check('Check for Updates: newer, up to date, no answer', /9\.1\.0 is available/.test(asked[0]) && /up to date/.test(asked[1]) && /Couldn't check/.test(asked[2]), asked.join(' | '));

  check('room items are off on the home screen', !(await enabled('new-video')) && !(await enabled('leave')) && await enabled('host'));
  await click('settings');
  check('Settings opens on the home screen', await until(() => seen('#settingsPop')));
  const box = await page.$eval('#settingsPop', (e) => { const r = e.getBoundingClientRect(); return { ok: r.top >= 0 && r.bottom <= innerHeight && Math.abs(r.left + r.width / 2 - innerWidth / 2) < 2, h: r.height }; });
  check('centered and fully visible', box.ok, JSON.stringify(box));
  await sleep(300);
  await page.screenshot({ path: path.join(out, 'menu-settings.png') });
  await page.evaluate(() => { document.getElementById('setVoiceMuted').click(); });
  await page.keyboard.press('Escape');

  await page.type('#name', 'Host');
  await click('host');
  check('Host a Room works from the menu', await until(() => seen('#room')));
  check('room items turn on', await until(async () => await enabled('copy-invite') && await enabled('leave') && !(await enabled('host'))));
  await click('new-video');
  await sleep(300);
  await click('sidebar');
  check('Show or Hide Sidebar', await until(() => page.$eval('#roomBody', () => localStorage.getItem('panelOpen') === '0' || Object.keys(localStorage).some((k) => /panelOpen/.test(k) && localStorage[k] === '0'))));
  await click('sidebar');
  await click('settings');
  await until(() => seen('#settingsPop'));
  await sleep(300);
  await page.screenshot({ path: path.join(out, 'menu-room.png') });
  check('Settings opens under the gear in a room', await page.$eval('#settingsPop', (e) => innerWidth - e.getBoundingClientRect().right < 30));
  await page.keyboard.press('Escape');
  await page.click('#voiceBtn');
  check('Join voice muted: the mic starts off', await until(() => page.$eval('#muteBtn', (b) => b.classList.contains('muted') && !b.classList.contains('hidden'))));
  await click('leave');
  await until(() => seen('#confirmYes'));
  await page.click('#confirmYes');
  check('Leave Room goes back home', await until(async () => await seen('#setup') && await enabled('host')));
} catch (e) { check('no crash', false, e.stack); }
browser?.disconnect();
app.kill();
github.close();
console.log(`${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
