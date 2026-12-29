// Is there a newer Couchline on GitHub? Only looks; the person downloads and
// installs it. (Installing by itself on a Mac needs a paid Apple certificate.)
export const REPO = 'https://github.com/ateebasif/couch-line';
const LATEST = 'https://api.github.com/repos/ateebasif/couch-line/releases/latest';

const parts = (v) => /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v).trim())?.slice(1).map(Number);

export function isNewer(candidate, current) {
  const a = parts(candidate), b = parts(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

export function downloadUrl(platform) {
  const file = { darwin: 'Couchline-Mac.dmg', win32: 'Couchline-Windows-Setup.exe' }[platform];
  return file ? `${REPO}/releases/latest/download/${file}` : `${REPO}/releases/latest`;
}

// { current, version } when there's a newer one, { current, version: null } when not.
// Throws when GitHub can't be reached.
export async function checkForUpdate(current, { fetchFn = fetch, url = LATEST } = {}) {
  const r = await fetchFn(url, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'Couchline' }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`GitHub answered ${r.status}`);
  const { tag_name: tag } = await r.json();
  return { current, version: isNewer(tag, current) ? parts(tag).join('.') : null };
}
