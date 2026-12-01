// Is the room behind an invite link still there?
//   'ok'          the room exists
//   'ended'       the host closed it (Cloudflare says nothing is behind the link,
//                 or the host's app runs a different room now)
//   'unreachable' can't tell (no internet, or a brand-new link not working yet)
export async function checkRoom(base, secret, fetchFn = fetch) {
  try {
    const r = await fetchFn(`${base}/api/room/${secret}`, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (r.status === 200) return 'ok';
    if (r.status === 404 || r.status === 410) return 'ended';
    // Cloudflare's "no tunnel behind this address" answers.
    if ([502, 503, 504, 521, 522, 523, 530, 1033].includes(r.status)) return 'ended';
    return 'unreachable';
  } catch {
    return 'unreachable';
  }
}

export const ENDED_MESSAGE = 'This room has ended. The host closed it or their Couchline app is no longer running. Ask them for a new invite link.';
