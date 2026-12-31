import { app, BrowserWindow, ipcMain, clipboard, session, systemPreferences, shell, dialog } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { createRoomServer } from './roomServer.js';
import { startTunnel } from './tunnel.js';
import { startRelay, RELAY_URL } from './relay.js';
import { Mpv } from './mpv.js';
import { binaryStatus } from './binaries.js';
import { resolveYouTube, youTubeTitle } from './youtube.js';
import { ensureStremioServer, stopOurStremioServer } from './stremio.js';
import { setupMenu, updateMenu } from './menu.js';
import { checkForUpdate, downloadUrl } from './updates.js';
import { searchTitles, listEpisodes, listSubtitles, fetchSubtitle } from './subtitles.js';

const here = path.dirname(fileURLToPath(import.meta.url));
// Lets tests run two copies side by side without sharing storage.
if (process.env.COUCHLINE_USER_DATA) app.setPath('userData', process.env.COUCHLINE_USER_DATA);
// Tests only: a fake microphone, so voice calls can be tested without a real
// mic (and without macOS asking for permission).
const FAKE_MEDIA = process.env.COUCHLINE_FAKE_MEDIA === '1';
if (FAKE_MEDIA) {
  app.commandLine.appendSwitch('use-fake-device-for-media-stream');
  app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
}
const log = (...a) => console.log('[couchline]', ...a);

let win = null;
let room = null;    // { server, relay, tunnel }
let mpv = null;

function getMpv() {
  if (!mpv) {
    const bins = binaryStatus();
    mpv = new Mpv({ mpvPath: bins.mpv, ytdlPath: bins.ytdlp, log });
    mpv.on('event', (ev) => win?.webContents.send('mpv:event', ev));
  }
  return mpv;
}

const YT_EMBED = 'https://www.youtube.com/embed/';
const ytEmbedScript = fs.readFileSync(path.join(here, '..', 'renderer', 'yt-embed.js'), 'utf8');

function createWindow() {
  const [w, h] = (process.env.COUCHLINE_WINDOW || '1280x780').split('x').map(Number);
  win = new BrowserWindow({
    width: w,
    height: h,
    minWidth: 720,
    minHeight: 480,
    title: 'Couchline',
    backgroundColor: '#0b0b10',
    ...(process.platform !== 'darwin' && fs.existsSync(devIcon) ? { icon: devIcon } : {}),
    titleBarStyle: process.platform === 'darwin' ? 'default' : undefined,
    webPreferences: {
      preload: path.join(here, '..', 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  win.on('close', confirmClose);
  // YouTube's embedded player runs in a frame: add our script there and nowhere else.
  win.webContents.on('frame-created', (_e, { frame }) => {
    frame?.on('dom-ready', () => {
      if (frame.parent === win?.webContents.mainFrame && frame.url.startsWith(YT_EMBED)) frame.executeJavaScript(ytEmbedScript).catch((e) => log('youtube frame', e.message));
    });
  });
  // This window only ever shows the app's own page.
  win.webContents.on('will-navigate', (e) => { if (!e.url.startsWith('file:')) e.preventDefault(); });
  win.loadFile(path.join(here, '..', 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });

  // Smoke-test mode: render, screenshot, quit.
  const shot = process.env.COUCHLINE_SCREENSHOT;
  if (shot) {
    win.webContents.once('did-finish-load', async () => {
      if (process.env.COUCHLINE_SCREENSHOT_JS) {
        await win.webContents.executeJavaScript(process.env.COUCHLINE_SCREENSHOT_JS).catch((e) => log(e));
      }
      setTimeout(async () => {
        const img = await win.webContents.capturePage();
        fs.writeFileSync(shot, img.toPNG());
        app.quit();
      }, Number(process.env.COUCHLINE_SCREENSHOT_DELAY || 1500));
    });
  }
}

async function stopHosting() {
  if (!room) return;
  const r = room;
  room = null;
  // Tell everyone the room is closing first, while its links can still carry
  // that message to them, then shut the links.
  await r.server.close().catch(() => {});
  if (r.relay || r.tunnel) { await new Promise((res) => setTimeout(res, 400)); r.relay?.stop(); r.tunnel?.stop(); }
}

ipcMain.handle('app:binaries', () => binaryStatus());
ipcMain.handle('app:copy', (_e, text) => clipboard.writeText(String(text)));

// "Watch in Chrome" (Netflix): open a Couchline invite link in Chrome, where the
// extension can play it. Only invite links; falls back to the default browser.
ipcMain.handle('app:openInChrome', async (_e, url) => {
  let u;
  try { u = new URL(String(url)); } catch { return false; }
  const invite = /^\/join\/[\w-]+$/.test(u.pathname) &&
    ((u.protocol === 'https:' && (u.origin === RELAY_URL || u.hostname.endsWith('.trycloudflare.com'))) || (u.protocol === 'http:' && u.hostname === '127.0.0.1'));
  if (!invite) return false;
  const run = (cmd, args) => new Promise((resolve) => execFile(cmd, args, (err) => resolve(!err)));
  let opened = false;
  if (process.platform === 'darwin') opened = await run('open', ['-a', 'Google Chrome', u.href]);
  else if (process.platform === 'win32') {
    const dirs = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean);
    const chrome = dirs.map((d) => path.join(d, 'Google', 'Chrome', 'Application', 'chrome.exe')).find((p) => fs.existsSync(p));
    if (chrome) opened = await run(chrome, [u.href]);
  }
  if (!opened) await shell.openExternal(u.href);
  return true;
});
ipcMain.handle('app:paste', () => clipboard.readText());

ipcMain.handle('host:start', async (e) => {
  const stage = (s) => { try { e.sender.send('host:progress', s); } catch {} };
  await stopHosting();
  stage('server');
  const server = createRoomServer({ log });
  const port = await server.listen();
  const mine = { server, relay: null, tunnel: null };
  room = mine;
  const localBase = `http://127.0.0.1:${port}`;
  const bins = binaryStatus();
  const useTunnel = process.env.COUCHLINE_NO_TUNNEL !== '1';
  // Tests only: another link server, never in an installed app.
  const relayUrl = (!app.isPackaged && process.env.COUCHLINE_RELAY_URL) || (useTunnel ? RELAY_URL : null);
  let publicBase = null;
  let tunnelError = null;
  let linkPending = false;
  const gone = () => room !== mine; // cancelled, or the app is quitting

  // Both at once. Couchline's own link works straight away; the Cloudflare link
  // carries the host's own video, and is the invite link if ours can't be reached.
  if (relayUrl || (bins.cloudflared && useTunnel)) stage('tunnel');
  const relay = relayUrl ? startRelay(relayUrl, port, server.secret, { log }) : null;
  const tunnel = bins.cloudflared && useTunnel ? startTunnel(bins.cloudflared, port, { log: () => {}, onStage: (s) => { if (!publicBase) stage(s); } }) : null;
  mine.relay = relay;
  mine.tunnel = tunnel;
  tunnel?.url.catch(() => {}); // handled below, whichever way it goes
  if (relay) {
    try { publicBase = await relay.url; } catch (err) { log('link server:', err.message); mine.relay = null; }
    if (gone()) throw new Error('Cancelled');
  }
  if (publicBase) {
    if (useTunnel) server.setVideoLink(tunnel ? 'pending' : 'off');
    else relay.setVideo(localBase); // tests
    tunnel?.url.then(async (link) => {
      if (!tunnel.isLive()) await tunnel.live;
      if (gone()) return;
      relay.setVideo(link);
      server.setVideoLink('ok');
    }).catch((err) => { log('video link:', err.message); if (!gone()) server.setVideoLink('off'); });
  } else if (tunnel) {
    try {
      publicBase = await tunnel.url;
      // Cloudflare sometimes takes minutes to switch a new link on: say when it is.
      if (!tunnel.isLive()) { linkPending = true; tunnel.live.then(() => { if (!gone()) e.sender.send('host:link-live'); }).catch(() => {}); }
    } catch (err) { tunnelError = err.message; tunnel.stop(); mine.tunnel = null; }
    if (gone()) throw new Error('Cancelled');
  } else if (!bins.cloudflared) {
    tunnelError = 'Couldn\'t reach Couchline\'s link server, so only this computer can join. Check your internet connection and host again.';
  }
  return { localBase, publicBase, linkPending, tunnelError, secret: server.secret, hostToken: server.hostToken };
});

ipcMain.handle('host:stop', () => stopHosting());

// Confirm before closing the window / quitting while in a room.
let roomState = { inRoom: false, isHost: false };
ipcMain.handle('app:roomState', (_e, s) => { roomState = { inRoom: Boolean(s?.inRoom), isHost: Boolean(s?.isHost) }; updateMenu(roomState); });
function confirmClose(e) {
  if (!roomState.inRoom || process.env.COUCHLINE_SCREENSHOT) return;
  const choice = dialog.showMessageBoxSync(win, {
    type: 'question',
    buttons: [roomState.isHost ? 'End room and close' : 'Leave and close', 'Stay'],
    defaultId: 1,
    cancelId: 1,
    message: roomState.isHost ? 'Close Couchline and end the room?' : 'Leave the room and close Couchline?',
    detail: roomState.isHost ? 'Your app is hosting, so everyone will be disconnected.' : 'You can rejoin later with the same invite link.',
  });
  if (choice === 1) e.preventDefault();
  else roomState.inRoom = false;
}

// ---------- updates ----------
// Tests only: pretend GitHub, never in an installed app.
const updateUrl = (!app.isPackaged && process.env.COUCHLINE_UPDATE_URL) || undefined;
const lookForUpdate = () => checkForUpdate(app.getVersion(), { url: updateUrl });
const openDownload = () => shell.openExternal(downloadUrl(process.platform));
// Quiet check from the home screen. Skipped while developing.
ipcMain.handle('updates:check', () => (app.isPackaged || updateUrl ? lookForUpdate().catch((e) => { log('update check', e.message); return null; }) : null));
ipcMain.handle('updates:download', () => openDownload());
async function checkFromMenu() {
  const ask = (options) => (win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options));
  let u;
  try { u = await lookForUpdate(); } catch (e) {
    log('update check', e.message);
    return ask({ type: 'warning', message: 'Couldn\'t check for updates', detail: 'GitHub didn\'t answer. Check your internet connection and try again.' });
  }
  if (!u.version) return ask({ type: 'info', message: 'You\'re up to date', detail: `Couchline ${u.current} is the newest version.` });
  const { response } = await ask({
    type: 'info', buttons: ['Download', 'Later'], defaultId: 0, cancelId: 1,
    message: `Couchline ${u.version} is available`,
    detail: `You have ${u.current}. The download opens in your browser. Quit Couchline before installing it${process.platform === 'darwin' ? ', then drag the new one into Applications' : ''}.`,
  });
  if (response === 0) openDownload();
}
ipcMain.handle('yt:resolve', (_e, url) => resolveYouTube(binaryStatus().ytdlp, String(url)));
ipcMain.handle('yt:title', (_e, url) => youTubeTitle(String(url)).catch(() => ''));
ipcMain.handle('stremio:ensure', () => ensureStremioServer({ log }));
ipcMain.handle('subs:search', (_e, q) => searchTitles(q));
ipcMain.handle('subs:episodes', (_e, id) => listEpisodes(String(id)));
ipcMain.handle('subs:list', (_e, type, id) => listSubtitles(String(type), String(id)));
ipcMain.handle('subs:fetch', (_e, url) => fetchSubtitle(String(url)));

ipcMain.handle('mpv:load', (_e, url, title) => getMpv().load(String(url), title ? String(title) : ''));
ipcMain.handle('mpv:pause', (_e, paused) => getMpv().setPause(Boolean(paused)));
ipcMain.handle('mpv:seek', (_e, t) => getMpv().seek(Number(t)));
ipcMain.handle('mpv:speed', (_e, s) => getMpv().setSpeed(Math.min(1.1, Math.max(0.9, Number(s)))));
ipcMain.handle('mpv:state', () => getMpv().getState());
ipcMain.handle('mpv:stop', () => getMpv().stop());

// While developing (npm start) show our icon in the Dock instead of Electron's.
// Packaged builds get it from build/icon.png via electron-builder.
const devIcon = path.join(here, '..', '..', 'build', 'icon.png');

// Start yt-dlp once in the background so the first YouTube video doesn't
// wait for the OS to scan it (macOS and Windows Defender do on first run).
function warmUpYtDlp() {
  const yt = binaryStatus().ytdlp;
  if (yt) execFile(yt, ['--version'], { timeout: 60000 }, () => {});
}

app.whenReady().then(async () => {
  setTimeout(warmUpYtDlp, 3000);
  if (!app.isPackaged && process.platform === 'darwin' && fs.existsSync(devIcon)) app.dock.setIcon(devIcon);
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb, d) => cb(d.isMainFrame && (permission === 'media' || permission === 'fullscreen')));
  // YouTube's player wants to know which app it's in; a file:// page sends nothing.
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: [`${YT_EMBED}*`] }, (d, cb) => cb({ requestHeaders: { ...d.requestHeaders, Referer: 'https://github.com/ateebasif/couch-line' } }));
  // The built-in player fetches HLS playlists from Stremio's local server and
  // YouTube, which don't send CORS headers for an app page. Allow them.
  session.defaultSession.webRequest.onHeadersReceived((details, cb) => {
    const headers = details.responseHeaders || {};
    if (/^https?:/.test(details.url) && !Object.keys(headers).some((k) => k.toLowerCase() === 'access-control-allow-origin')) {
      headers['Access-Control-Allow-Origin'] = ['*'];
    }
    cb({ responseHeaders: headers });
  });
  if (process.platform === 'darwin' && !FAKE_MEDIA) {
    systemPreferences.askForMediaAccess('microphone').catch(() => {});
  }
  app.setAboutPanelOptions({
    applicationName: 'Couchline', applicationVersion: app.getVersion(), version: '',
    copyright: 'Watch Stremio, YouTube and Netflix together, in sync.',
  });
  setupMenu({ send: (id) => win?.webContents.send('menu', id), checkForUpdates: checkFromMenu });
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => app.quit());
// On quit: close the room properly (so friends are told) before exiting.
let quitting = false;
app.on('before-quit', (e) => {
  mpv?.quit();
  stopOurStremioServer();
  if (room && !quitting) {
    e.preventDefault();
    quitting = true;
    Promise.race([stopHosting(), new Promise((r) => setTimeout(r, 2000))]).finally(() => app.quit());
  }
});
// Killed rather than quit (Activity Monitor, terminal, shutdown): same thing.
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => app.quit());
