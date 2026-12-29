// Is the room behind an invite link still there?
//   'ok'          the room exists
//   'ended'       the host closed it (the host's app says there's no such room,
//                 or Cloudflare keeps saying nothing is behind the link)
//   'unreachable' can't tell (no internet, a brand-new link not working yet, or
//                 a passing Cloudflare hiccup): keep trying
const NO_TUNNEL = [530, 1033]; // Cloudflare: no tunnel behind this address
const NO_TUNNEL_CHECKS = 3;    // a crashed host gives this every time; a hiccup doesn't
const NO_TUNNEL_GAP = 3000;

export async function checkRoom(base, secret, fetchFn = fetch, { gap = NO_TUNNEL_GAP } = {}) {
  for (let i = 0; i < NO_TUNNEL_CHECKS; i++) {
    let status;
    try {
      status = (await fetchFn(`${base}/api/room/${secret}`, { cache: 'no-store', signal: AbortSignal.timeout(8000) })).status;
    } catch {
      return 'unreachable';
    }
    if (status === 200) return 'ok';
    if (status === 404 || status === 410) return 'ended';
    if (!NO_TUNNEL.includes(status)) return 'unreachable'; // 502/503/504/52x: Cloudflare having a moment
    if (i < NO_TUNNEL_CHECKS - 1) await new Promise((r) => setTimeout(r, gap));
  }
  return 'ended';
}

export const REMOVED_MESSAGE = 'The host removed you from this room.';
export const ENDED_MESSAGE = 'This room has ended. The host closed it or their Couchline app is no longer running. Ask them for a new invite link.';

// Asks the host to let this device back in, until they answer.
//   'yes' · 'no' · 'ended' (the room is gone) · null (stopped)
export async function askToRejoin(base, secret, device, stopped = () => false, { gap = 3000, fetchFn = fetch } = {}) {
  while (!stopped()) {
    try {
      const r = await fetchFn(`${base}/api/room/${secret}/rejoin`, { method: 'POST', body: device, signal: AbortSignal.timeout(8000) });
      if (r.status === 404) return 'ended';
      const { answer } = await r.json();
      if (stopped()) return null;
      if (answer === 'yes' || answer === 'no') return answer;
    } catch { /* a hiccup: ask again */ }
    await new Promise((done) => setTimeout(done, gap));
  }
  return null;
}
