// Downloads the macOS helper programs that get bundled into the Mac build,
// so friends don't need Homebrew:
//   yt-dlp       (YouTube)  github.com/yt-dlp/yt-dlp
//   cloudflared  (hosting)  github.com/cloudflare/cloudflared
// mpv is not bundled: the built-in player is used, mpv is only a fallback.
// Output: vendor/darwin-arm64/
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'vendor', 'darwin-arm64');
fs.mkdirSync(out, { recursive: true });

async function download(url, dest) {
  console.log(`↓ ${url}`);
  const res = await fetch(url, { headers: { 'user-agent': 'couchline-build' } });
  if (!res.ok) throw new Error(`${res.status} for ${url}`);
  fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
  console.log(`  saved ${path.basename(dest)} (${(fs.statSync(dest).size / 1e6).toFixed(1)} MB)`);
}

const ytdlp = path.join(out, 'yt-dlp');
await download('https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_macos', ytdlp);
fs.chmodSync(ytdlp, 0o755);

const tgz = path.join(out, 'cloudflared.tgz');
await download('https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-darwin-arm64.tgz', tgz);
execFileSync('tar', ['-xzf', tgz, '-C', out]);
fs.rmSync(tgz);
fs.chmodSync(path.join(out, 'cloudflared'), 0o755);
console.log(`Done → ${out}`);
