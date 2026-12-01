// electron-builder afterPack hook (Mac only): signs the whole app ad hoc
// ("-" identity, free, no Apple account). Unsigned Apple Silicon apps that
// were downloaded show "Couchline is damaged"; ad-hoc signed ones show the
// normal "unidentified developer" prompt with an Open Anyway button.
const { execFileSync } = require('node:child_process');
const path = require('node:path');

exports.default = async function adhocSign(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
  console.log(`  • ad-hoc signed ${path.basename(app)}`);
};
