// Opens a free Cloudflare "quick tunnel" so friends can reach the host's
// room server over the internet. No account or port-forwarding needed.
import { spawn } from 'node:child_process';
import dns from 'node:dns';

// A brand-new trycloudflare.com name takes a few seconds to appear in DNS.
// If a friend looks it up too early, their computer caches "not found" for
// minutes (Windows especially), so we only hand out the link once public
// DNS can see it.
const DNS_WAIT_MS = 15000;

async function waitForDns(hostname, timeoutMs) {
  const resolver = new dns.promises.Resolver({ timeout: 3000, tries: 1 });
  resolver.setServers(['1.1.1.1', '8.8.8.8']);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if ((await resolver.resolve4(hostname)).length) return true; } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

export function startTunnel(cloudflaredPath, port, { timeoutMs = 45000, log = () => {}, onStage = () => {} } = {}) {
  const proc = spawn(cloudflaredPath, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let lastError = '';
  const url = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for the Cloudflare tunnel.')), timeoutMs);
    let found = false;
    const onData = (buf) => {
      const text = buf.toString();
      log(text.trim());
      if (/429|failed|error/i.test(text)) lastError = text.trim().split('\n').pop();
      const m = !found && text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (m) {
        found = true;
        onStage('dns');
        // Best effort: some networks block public DNS servers, so don't wait forever.
        waitForDns(new URL(m[0]).hostname, DNS_WAIT_MS)
          .then(async (seen) => {
            if (!seen) log('public DNS check timed out; sharing link anyway');
            await new Promise((r) => setTimeout(r, 3000)); // let it spread a little further
            clearTimeout(timer); resolve(m[0]);
          });
      }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      if (/429/.test(lastError)) reject(new Error('Cloudflare is limiting new tunnels from your network right now. Wait a few minutes and host again.'));
      else reject(new Error(`cloudflared exited (${code})${lastError ? `: ${lastError}` : ''}`));
    });
  });

  return { url, stop: () => { try { proc.kill(); } catch {} } };
}
