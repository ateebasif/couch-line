// Builds extension/ from src/ and zips it for friends:
// dist.noindex/Couchline-Extension.zip
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
execFileSync(process.execPath, [path.join(root, 'scripts', 'build-extension.mjs')], { stdio: 'ignore' });
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'extension', 'manifest.json'), 'utf8'));
const outDir = path.join(root, 'dist.noindex');
fs.mkdirSync(outDir, { recursive: true });
const zip = path.join(outDir, `Couchline-Extension.zip`);
fs.rmSync(zip, { force: true });
// The zip holds a "Couchline-Extension" folder, so unzipping gives one tidy folder to load.
const stage = path.join(outDir, '_ext', 'Couchline-Extension');
fs.rmSync(path.dirname(stage), { recursive: true, force: true });
fs.cpSync(path.join(root, 'extension'), stage, { recursive: true });
if (process.platform === 'win32') {
  execFileSync('powershell', ['-NoProfile', '-Command', `Compress-Archive -Path '${stage}' -DestinationPath '${zip}'`]);
} else {
  execFileSync('zip', ['-qr', zip, 'Couchline-Extension', '-x', '*.DS_Store'], { cwd: path.dirname(stage) });
}
fs.rmSync(path.dirname(stage), { recursive: true, force: true });
console.log(zip);
