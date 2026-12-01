// Floating panel chat: after more messages than the background keeps in its
// snapshot (80), new ones must still appear. Runs the extension in Electron on
// a local page (test copy of the extension that also matches 127.0.0.1).
//   electron test/panel-chat.mjs
import { app, BrowserWindow, session } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createRoomServer } from '../src/main/roomServer.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const log = (...a) => console.log('[PANEL]', ...a);
const extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-ext-'));
fs.cpSync(path.join(root, 'extension'), extDir, { recursive: true });
const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json')));
manifest.content_scripts[1].matches.push('http://127.0.0.1/*');
manifest.web_accessible_resources[0].matches.push('http://127.0.0.1/*');
fs.writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify(manifest));

app.whenReady().then(async () => {
  const page = http.createServer((_q, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><title>t</title><body>page</body>'); });
  await new Promise((r) => page.listen(0, '127.0.0.1', r));
  const room = createRoomServer(); const port = await room.listen();
  const host = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await new Promise((r) => host.on('open', r));
  host.send(JSON.stringify({ type: 'hello', key: room.secret, name: 'Host', hostToken: room.hostToken }));
  const ext = await session.defaultSession.loadExtension(extDir, { allowFileAccess: true });
  await new Promise((r) => setTimeout(r, 1000));
  const p = new BrowserWindow({ show: false });
  await p.loadURL(`chrome-extension://${ext.id}/player.html#join=${encodeURIComponent(`http://127.0.0.1:${port}/join/${room.secret}`)}&name=Ben`);
  await new Promise((r) => setTimeout(r, 2500));
  const w = new BrowserWindow({ show: false });
  await w.loadURL(`http://127.0.0.1:${page.address().port}/`);
  await new Promise((r) => setTimeout(r, 2500));
  for (let i = 1; i <= 150; i++) { host.send(JSON.stringify({ type: 'chat', text: `message ${i}` })); await new Promise((r) => setTimeout(r, 15)); }
  await new Promise((r) => setTimeout(r, 2500));
  const read = (win, sel) => win.webContents.executeJavaScript(`(() => { const r = document.getElementById('couchline-root')?.shadowRoot || document; const b = [...r.querySelectorAll('${sel}')].map(x => x.textContent); return { shown: b.length, first: b[0], last: b[b.length - 1] }; })()`);
  const before = await read(w, '#chat .bubble');
  log('panel before leaving:', JSON.stringify(before));
  // Ben leaves the room, then rejoins with the same invite link.
  const invite = `http://127.0.0.1:${port}/join/${room.secret}`;
  await p.webContents.executeJavaScript(`chrome.runtime.connect({ name: 'popup' }).postMessage({ type: 'leave' })`).catch(() => {});
  await new Promise((r) => setTimeout(r, 1500));
  const panelAfterLeave = await read(w, '#chat .bubble');
  log('panel while out of the room:', JSON.stringify(panelAfterLeave));
  const p2 = new BrowserWindow({ show: false });
  await p2.loadURL(`chrome-extension://${ext.id}/player.html#join=${encodeURIComponent(invite)}&name=Ben`);
  await new Promise((r) => setTimeout(r, 3000));
  const panelAfter = await read(w, '#chat .bubble');
  const playerAfter = await read(p2, '#chatLog .bubble');
  log('panel after rejoining:', JSON.stringify(panelAfter));
  log('player tab after rejoining:', JSON.stringify(playerAfter));
  const ok = (x) => x.shown >= 150 && x.first === 'message 1' && x.last === 'message 150';
  log(ok(before) && ok(panelAfter) && ok(playerAfter) ? 'RESULT PASS: full chat history kept across leaving and rejoining' : 'RESULT FAIL');
  room.close(); page.close(); app.quit();
});
