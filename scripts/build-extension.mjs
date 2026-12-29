// Builds the shared parts of the Chrome extension from the app's source, so the
// extension's player tab runs the exact same UI and code as the desktop app:
//   extension/lib/*        app modules (sync, player, subtitles, voice, ui, app), hls.js, styles
//   extension/player.html  the app's room screen, minus the desktop-only bits
// Run after changing anything in src/renderer/ (npm test runs it too).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = (p) => path.join(root, 'src', p);
const lib = path.join(root, 'extension', 'lib');
fs.rmSync(lib, { recursive: true, force: true });
fs.mkdirSync(lib, { recursive: true });

for (const f of ['sync.js', 'voice.js', 'subs.js', 'ui.js', 'app.js', 'roomcheck.js', 'ytembed.js']) {
  fs.copyFileSync(src(`renderer/${f}`), path.join(lib, f));
}
// Runs inside YouTube's frame, so it's a content script of its own.
fs.copyFileSync(src('renderer/yt-embed.js'), path.join(root, 'extension', 'yt-embed.js'));
// player.js imports hls.js from node_modules; point it at the copy in lib/.
fs.writeFileSync(path.join(lib, 'player.js'),
  fs.readFileSync(src('renderer/player.js'), 'utf8').replace('../../node_modules/hls.js/dist/hls.mjs', './hls.mjs'));
fs.copyFileSync(path.join(root, 'node_modules/hls.js/dist/hls.mjs'), path.join(lib, 'hls.mjs'));
// Subtitle search is plain fetch() code, so it runs in the browser as-is.
fs.copyFileSync(src('main/subtitles.js'), path.join(lib, 'subtitles-api.js'));
fs.copyFileSync(src('renderer/styles.css'), path.join(lib, 'app.css'));

// player.html = the app's page without the welcome screen; boots via player-boot.js.
let html = fs.readFileSync(src('renderer/index.html'), 'utf8');
html = html
  .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>\s*/s, '')
  .replace(/<!-- =+ Welcome =+ -->[\s\S]*?<\/main>\s*/, '<main id="setup" class="screen setup hidden"><div class="setup-inner"><input id="name" hidden><input id="inviteInput" hidden><button id="hostBtn" hidden><span id="hostTitle"></span></button><button id="joinBtn" hidden></button><div id="binWarn" class="hidden"></div><div id="setupError" class="notice error hidden"></div><button id="rejoinBtn" class="btn primary hidden">Ask to rejoin</button></div></main>\n')
  .replace('<link rel="stylesheet" href="styles.css">', '<link rel="stylesheet" href="lib/app.css">\n  <link rel="stylesheet" href="player.css">')
  .replace('<script type="module" src="app.js"></script>', '<script type="module" src="player-boot.js"></script>')
  .replace('<title>Couchline</title>', '<title>Couchline player</title>');
fs.writeFileSync(path.join(root, 'extension', 'player.html'), html);
if (!process.argv.includes('--quiet')) console.log('extension/lib and extension/player.html updated');
