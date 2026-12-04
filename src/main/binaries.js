// Finds mpv, yt-dlp and cloudflared: bundled copies first, then the system.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const isWin = process.platform === 'win32';
const here = path.dirname(fileURLToPath(import.meta.url));
const platformDir = `${process.platform}-${process.arch}`;

function candidates(name) {
  const exe = isWin ? `${name}.exe` : name;
  const dirs = [];
  if (process.resourcesPath) dirs.push(path.join(process.resourcesPath, 'bin')); // packaged app
  dirs.push(path.join(here, '..', '..', 'vendor', platformDir)); // dev
  dirs.push(...(process.env.PATH || '').split(path.delimiter));
  if (!isWin) dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin');
  const list = [];
  // yt-dlp ships as a folder build (fast start): bin/yt-dlp/yt-dlp_macos or bin/yt-dlp/yt-dlp.exe
  if (name === 'yt-dlp') for (const d of dirs.slice(0, 2)) list.push(path.join(d, 'yt-dlp', isWin ? 'yt-dlp.exe' : 'yt-dlp_macos'));
  list.push(...dirs.filter(Boolean).map((d) => path.join(d, exe)));
  if (name === 'mpv' && process.platform === 'darwin') list.push('/Applications/mpv.app/Contents/MacOS/mpv');
  return list;
}

export function findBinary(name) {
  for (const p of candidates(name)) {
    try { if (fs.statSync(p).isFile()) return p; } catch {}
  }
  return null;
}

export function binaryStatus() {
  return {
    mpv: findBinary('mpv'),
    ytdlp: findBinary('yt-dlp'),
    cloudflared: findBinary('cloudflared'),
  };
}
