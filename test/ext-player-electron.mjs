// Loads the extension into Electron and opens its player tab as a friend
// ("Ben") in a room where a host shares a video. Reports playback + screenshot.
//   electron test/ext-player-electron.mjs <out-dir> <video-url>
import { app, BrowserWindow, session } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createRoomServer } from '../src/main/roomServer.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const [outDir, videoUrl] = process.argv.slice(-2);
const log = (...a) => console.log('[EXT-TEST]', ...a);

app.whenReady().then(async () => {
  const room = createRoomServer();
  const port = await room.listen();
  const base = `http://127.0.0.1:${port}`;
  // Host: an app client that shares a video and is ready.
  const host = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  host.on('open', () => host.send(JSON.stringify({ type: 'hello', key: room.secret, name: 'Host', hostToken: room.hostToken })));
  host.on('message', (d) => {
    const m = JSON.parse(d);
    if (m.type === 'welcome') host.send(JSON.stringify({ type: 'load', url: videoUrl, title: 'Shared movie', shared: true }));
    if (m.type === 'media') host.send(JSON.stringify({ type: 'status', ready: true, watching: true }));
    if (m.type === 'chat' && !m.system) log('host got chat:', m.name, m.text);
    if (m.type === 'members') log('members:', m.members.map((x) => `${x.name}(${x.client}${x.watching ? ',watching' : ''}${x.ready ? ',ready' : ''}${x.voice ? ',voice' : ''})`).join(' '));
    if (m.type === 'playback') log('playback:', JSON.stringify(m.playback), 'by', m.by);
  });

  let ext;
  try { ext = await session.defaultSession.loadExtension(path.join(root, 'extension'), { allowFileAccess: true }); }
  catch (e) { log('loadExtension failed:', e.message); app.quit(); return; }
  log('extension loaded', ext.id);
  await new Promise((r) => setTimeout(r, 1500));
  const win = new BrowserWindow({ width: 1100, height: 680, show: false, webPreferences: { autoplayPolicy: 'no-user-gesture-required' } });
  win.webContents.on('console-message', (_e, _l, msg) => { if (!/DevTools|Autofill/.test(msg)) log('page:', msg.slice(0, 200)); });
  const invite = `${base}/join/${room.secret}`;
  await win.loadURL(`chrome-extension://${ext.id}/player.html#join=${encodeURIComponent(invite)}&name=Ben`);
  for (let i = 1; i <= 7; i++) {
    await new Promise((r) => setTimeout(r, 2500));
    const s = await win.webContents.executeJavaScript(`(() => { const v = document.getElementById('video'); const msg = document.getElementById('stageMsg'); return { t: +v.currentTime.toFixed(2), paused: v.paused, w: v.videoWidth, room: !document.getElementById('room').classList.contains('hidden'), conn: document.getElementById('connText').textContent, pill: document.getElementById('readyPill').textContent, msg: msg.classList.contains('hidden') ? '' : document.getElementById('msgText').textContent, err: document.getElementById('setupError').textContent }; })()`).catch((e) => ({ error: e.message }));
    log(`t+${i * 2.5}s`, JSON.stringify(s));
    if (i === 3) await win.webContents.executeJavaScript(`document.getElementById('chatInput').value = 'hi from the extension'; document.getElementById('chatForm').requestSubmit();`);
  }
  const img = await win.webContents.capturePage();
  fs.writeFileSync(path.join(outDir, 'ext-player.png'), img.toPNG());
  room.close(); app.quit();
});
