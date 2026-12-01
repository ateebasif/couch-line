// Friend B: the Chrome extension's player tab, run inside Electron so its
// screen can be read. Joins via the invite in invite.txt, runs test/e2e/driver.js,
// and executes commands appended to <cmd-file>.
//   electron test/e2e/ext-friend.mjs <scratch-dir> <cmd-file> <name>
import { app, BrowserWindow, session } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const [dir, cmdFile, name] = process.argv.slice(-3);

app.whenReady().then(async () => {
  // A fresh, in-memory profile each run: like a friend who just installed the extension.
  const ses = session.fromPartition(`persist:cl-test-${Date.now()}`);
  ses.setPermissionRequestHandler((_wc, _p, cb) => cb(true));
  ses.serviceWorkers.on('console-message', (_e, d) => console.log('[SW]', d.message));
  let invite = '';
  while (!invite) { try { invite = fs.readFileSync(path.join(dir, 'invite.txt'), 'utf8').trim(); } catch {} if (!invite) await new Promise((r) => setTimeout(r, 1000)); }
  const ext = await ses.loadExtension(path.join(root, 'extension'), { allowFileAccess: true });
  await new Promise((r) => setTimeout(r, 1000));
  const win = new BrowserWindow({ width: 1100, height: 680, show: true, webPreferences: { session: ses, autoplayPolicy: 'no-user-gesture-required' } });
  win.webContents.on('console-message', (_e, _l, msg) => { if (msg.startsWith('[E2E') || /\[sync\]/.test(msg)) console.log(msg); });
  const driver = fs.readFileSync(path.join(root, 'test/e2e/driver.js'), 'utf8')
    .replaceAll('__ROLE__', 'ext').replaceAll('__NAME__', name).replaceAll('__CMD_URL__', '');
  win.webContents.on('did-finish-load', () => win.webContents.executeJavaScript(driver).catch((e) => console.log('driver error', e.message)));
  await win.loadURL(`chrome-extension://${ext.id}/player.html#join=${encodeURIComponent(invite)}&name=${encodeURIComponent(name)}`);
  let done = 0;
  setInterval(async () => {
    let lines = [];
    try { lines = fs.readFileSync(cmdFile, 'utf8').split('\n').filter(Boolean); } catch {}
    for (const line of lines.slice(done)) {
      if (line === 'quit') { app.quit(); return; }
      await win.webContents.executeJavaScript(`window.__cmd(${JSON.stringify(line)})`).catch((e) => console.log('cmd error', e.message));
    }
    done = lines.length;
  }, 700);
});
