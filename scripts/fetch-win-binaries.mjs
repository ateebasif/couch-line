// Downloads the Windows helper programs that get bundled into the Windows
// build, so friends only have to run one installer:
//   mpv          (video player)  github.com/shinchiro/mpv-winbuild-cmake
//   yt-dlp.exe   (YouTube)       github.com/yt-dlp/yt-dlp
//   cloudflared  (hosting)       github.com/cloudflare/cloudflared
// Output: vendor/win32-x64/
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'vendor', 'win32-x64');
fs.mkdirSync(out, { recursive: true });

async function download(url, dest) {
  console.log(`↓ ${url}`);
  const res = await fetch(url, { headers: { 'user-agent': 'couchline-build' } });
  if (!res.ok) throw new Error(`${res.status} for ${url}`);
  fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
  console.log(`  saved ${path.basename(dest)} (${(fs.statSync(dest).size / 1e6).toFixed(1)} MB)`);
}

await download('https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe', path.join(out, 'yt-dlp.exe'));
await download('https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe', path.join(out, 'cloudflared.exe'));

const rel = await (await fetch('https://api.github.com/repos/shinchiro/mpv-winbuild-cmake/releases/latest', { headers: { 'user-agent': 'couchline-build' } })).json();
const asset = rel.assets?.find((a) => /^mpv-x86_64-\d+-git-[0-9a-f]+\.7z$/.test(a.name));
if (!asset) throw new Error('Could not find the mpv Windows build in the latest release.');
const archive = path.join(out, asset.name);
await download(asset.browser_download_url, archive);
const tmp = path.join(out, '_mpv');
fs.rmSync(tmp, { recursive: true, force: true });
execFileSync(require('7zip-bin').path7za, ['x', archive, `-o${tmp}`, '-y'], { stdio: 'ignore' });
for (const f of ['mpv.exe', 'd3dcompiler_43.dll']) {
  const src = path.join(tmp, f);
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(out, f));
}
fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(archive, { force: true });
if (!fs.existsSync(path.join(out, 'mpv.exe'))) throw new Error('mpv.exe missing after extraction');
console.log(`Done → ${out}`);
