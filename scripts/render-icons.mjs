// Renders the SVG icons to PNG with a truly transparent background (macOS
// Quick Look, used before, filled the rounded corners with white).
//   electron scripts/render-icons.mjs
import { app, BrowserWindow } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SIZE = 1024;

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: SIZE, height: SIZE, show: false, transparent: true, frame: false, useContentSize: true,
    webPreferences: { offscreen: true } });
  async function render(svgFile) {
    const svg = fs.readFileSync(svgFile, 'utf8').replace(/width="\d+" height="\d+"/, `width="${SIZE}" height="${SIZE}"`);
    const tmp = path.join(app.getPath('temp'), `cl-icon-${path.basename(svgFile)}.html`);
    fs.writeFileSync(tmp, `<!doctype html><html><head><style>html,body{margin:0;background:transparent;overflow:hidden}svg{display:block}</style></head><body>${svg}</body></html>`);
    await win.loadFile(tmp);
    await new Promise((r) => setTimeout(r, 400));
    const img = await win.webContents.capturePage({ x: 0, y: 0, width: SIZE, height: SIZE });
    fs.rmSync(tmp, { force: true });
    return img;
  }
  const save = (img, size, out) => fs.writeFileSync(out, img.resize({ width: size, height: size, quality: 'best' }).toPNG());

  const big = await render(path.join(root, 'build/icon.svg'));
  save(big, 1024, path.join(root, 'build/icon.png'));
  for (const s of [48, 128]) save(big, s, path.join(root, `extension/icons/${s}.png`));
  const small = await render(path.join(root, 'build/icon-small.svg'));
  for (const s of [16, 32]) save(small, s, path.join(root, `extension/icons/${s}.png`));
  console.log('icons rendered');
  app.quit();
});
