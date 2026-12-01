// Stremio's streaming server (the thing behind http://127.0.0.1:11470) is a
// small Node program shipped inside the Stremio app. If Stremio isn't open,
// we start that server ourselves in the background, so you can close Stremio.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const URL_BASE = 'http://127.0.0.1:11470';
let ours = null; // the server process we started, if any

function candidates() {
  if (process.platform === 'darwin') {
    return ['/Applications/Stremio.app', path.join(os.homedir(), 'Applications/Stremio.app')]
      .map((app) => ({ dir: path.join(app, 'Contents/MacOS'), runtime: 'node' }));
  }
  if (process.platform === 'win32') {
    const roots = [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'LNV', 'Stremio-4'),
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Stremio'),
      process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Stremio')].filter(Boolean);
    return roots.map((dir) => ({ dir, runtime: 'stremio-runtime.exe' }));
  }
  return [{ dir: '/opt/stremio', runtime: 'node' }];
}

export function findStremio() {
  for (const c of candidates()) {
    const runtime = path.join(c.dir, c.runtime);
    const script = path.join(c.dir, 'server.js');
    if (fs.existsSync(runtime) && fs.existsSync(script)) return { dir: c.dir, runtime, script };
  }
  return null;
}

export async function isStremioUp() {
  try {
    const r = await fetch(`${URL_BASE}/settings`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch { return false; }
}

export async function ensureStremioServer({ log = () => {} } = {}) {
  if (await isStremioUp()) return { running: true, started: false };
  const s = findStremio();
  if (!s) return { running: false, error: 'Stremio isn\'t installed on this computer, so its streaming server can\'t start.' };
  if (!ours || ours.exitCode !== null) {
    log('starting Stremio streaming server', s.script);
    ours = spawn(s.runtime, [s.script], { cwd: s.dir, stdio: 'ignore', windowsHide: true });
    ours.on('exit', () => { ours = null; });
  }
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (await isStremioUp()) return { running: true, started: true };
  }
  return { running: false, error: 'Stremio\'s streaming server didn\'t start. Try opening the Stremio app.' };
}

export function stopOurStremioServer() {
  try { ours?.kill(); } catch {}
  ours = null;
}
