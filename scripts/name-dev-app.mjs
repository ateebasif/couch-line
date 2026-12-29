// `npm start` runs the Electron app from node_modules, so macOS calls it
// "Electron" in the menu bar. Rename that copy. Installed builds already have
// the right name. Runs before every `npm start`; does nothing once renamed.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const plist = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'node_modules/electron/dist/Electron.app/Contents/Info.plist');
if (process.platform === 'darwin' && fs.existsSync(plist)) {
  try {
    for (const key of ['CFBundleName', 'CFBundleDisplayName']) execFileSync('/usr/libexec/PlistBuddy', ['-c', `Set :${key} Couchline`, plist]);
  } catch (e) { console.warn('Couldn\'t rename the development app:', e.message); }
}
