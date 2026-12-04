// A "friend" on another computer, for testing a room across real networks.
// Joins a room by its invite link and measures what crosses the internet:
// joining, chat both ways, how fast room events arrive, and whether the
// shared video downloads fast enough to play in real time.
//
//   node scripts/remote-friend.mjs <invite-link> [--seconds 60] [--name "Remote test"]
//
// Runs on any machine with Node 18+ (no app needed). On GitHub Actions it also
// writes ::notice / ::error annotations, so results show on the run page.
import WebSocket from 'ws';

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const invite = args.find((a) => /\/join\/[\w-]+/.test(a));
const SECONDS = Number(opt('seconds', 60));
const NAME = opt('name', 'Remote test');
const CI = Boolean(process.env.GITHUB_ACTIONS);

const results = [];
function report(ok, title, detail = '') {
  results.push({ ok, title, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${title}${detail ? `  — ${detail}` : ''}`);
  if (CI) console.log(`::${ok ? 'notice' : 'error'} title=${ok ? 'PASS' : 'FAIL'}: ${title}::${detail || title}`);
}
const info = (title, detail) => { console.log(`INFO  ${title}  — ${detail}`); if (CI) console.log(`::notice title=${title}::${detail}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const m = /^(https?:\/\/[^/]+)\/join\/([\w-]+)/.exec(String(invite || '').trim());
if (!m) { console.error('Usage: node scripts/remote-friend.mjs <invite-link> [--seconds 60]'); process.exit(2); }
const [, base, secret] = m;

// 1. Is the room there? (same check the app and extension do)
const t0 = Date.now();
const api = await fetch(`${base}/api/room/${secret}`, { cache: 'no-store' }).catch((e) => ({ status: 0, error: e.message }));
report(api.status === 200, 'Room found through the public link', `HTTP ${api.status} in ${Date.now() - t0} ms`);
if (api.status !== 200) process.exit(1);

// 2. Join over WebSocket.
const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws`);
const inbox = [];
const waiters = [];
ws.on('message', (d) => {
  const msg = JSON.parse(d);
  msg.at = Date.now();
  const i = waiters.findIndex((w) => w.pred(msg));
  if (i >= 0) waiters.splice(i, 1)[0].resolve(msg); else inbox.push(msg);
});
const next = (pred, ms = 10000) => {
  const i = inbox.findIndex(pred);
  if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
  return new Promise((resolve) => {
    const w = { pred, resolve };
    waiters.push(w);
    setTimeout(() => { const j = waiters.indexOf(w); if (j >= 0) { waiters.splice(j, 1); resolve(null); } }, ms);
  });
};
const send = (msg) => ws.readyState === 1 && ws.send(JSON.stringify(msg));
const opened = await Promise.race([new Promise((r) => ws.once('open', () => r(true))), sleep(15000).then(() => false)]);
if (!opened) { report(false, 'Connected to the room', 'WebSocket did not open in 15s'); process.exit(1); }
send({ type: 'hello', key: secret, name: NAME });
const welcome = await next((x) => x.type === 'welcome', 15000);
report(Boolean(welcome), 'Joined the room', welcome ? `${welcome.members.length} people, ${welcome.media ? `playing "${welcome.media.title}"` : 'nothing loaded yet'}` : 'no welcome');
if (!welcome) process.exit(1);

// 3. Round trips: ping/pong (clock + latency) and chat.
const rtts = [];
for (let i = 0; i < 8; i++) {
  const t = Date.now();
  send({ type: 'ping', t });
  const p = await next((x) => x.type === 'pong' && x.t === t, 5000);
  if (p) rtts.push(p.at - t);
  await sleep(150);
}
rtts.sort((a, b) => a - b);
report(rtts.length >= 6, 'Room messages travel both ways', rtts.length ? `round trip median ${rtts[rtts.length >> 1]} ms, worst ${rtts.at(-1)} ms` : 'no replies');
const where = process.env.RUNNER_OS ? `a ${process.env.RUNNER_OS} machine on GitHub (${process.env.RUNNER_ARCH || ''})` : 'another computer';
const hello = `Hi from ${where}. Testing the connection for ${SECONDS}s.`;
const tc = Date.now();
send({ type: 'chat', text: hello });
const echo = await next((x) => x.type === 'chat' && x.text === hello, 10000);
report(Boolean(echo), 'Chat reaches the room and comes back', echo ? `${echo.at - tc} ms` : 'no echo');

// 4. The shared video: download it like a player would, and compare speed
//    with what playing it in real time needs.
let media = welcome.media;
const mediaWait = media ? null : await next((x) => x.type === 'media', 20000);
if (mediaWait) media = mediaWait.media;

function sourceUrl(mm) {
  // Mirrors resolveSource() in src/renderer/app.js for shared streams.
  if (!mm?.shared) return null;
  if (mm.kind !== 'stremio') return { type: 'file', url: base + mm.path };
  const u = new URL(mm.sourceUrl);
  const server = base + mm.path;
  if (u.pathname.startsWith('/hlsv2/')) {
    const q = new URLSearchParams(u.search);
    if (mm.quality) { q.set('forceTranscoding', '1'); q.set('maxWidth', String(mm.quality)); }
    const p = mm.quality ? u.pathname.replace(/^\/hlsv2\/([^/]+)\//, (_x, id) => `/hlsv2/${id}-q${mm.quality}/`) : u.pathname;
    return { type: 'hls', url: `${server}${p}?${q}` };
  }
  const q = new URLSearchParams({ mediaURL: mm.sourceUrl, maxAudioChannels: '2' });
  q.append('videoCodecs', 'h264'); q.append('audioCodecs', 'aac'); q.append('audioCodecs', 'mp3');
  if (mm.quality) { q.set('forceTranscoding', '1'); q.set('maxWidth', String(mm.quality)); }
  return { type: 'hls', url: `${server}/hlsv2/wp-${secret.slice(0, 6)}-${mm.version}${mm.quality ? `-${mm.quality}` : ''}/master.m3u8?${q}` };
}

// Like a real player: start where the room is now and stay within ~30s of it
// (everyone shares one converter session on the host; racing minutes ahead
// would drag it away from where people are watching).
async function measureHls(url, seconds, startAt = 0) {
  const get = async (u) => {
    for (let attempt = 0; ; attempt++) {
      const r = await fetch(u);
      if (r.ok) return r;
      if (attempt >= 1 || r.status < 500) throw new Error(`HTTP ${r.status} for ${u.split('?')[0].split('/').slice(-2).join('/')}`);
      await sleep(1000); // one retry for a passing hiccup
    }
  };
  const master = await (await get(url)).text();
  const rel = (line, from) => new URL(line, from).href;
  const variant = master.split('\n').find((l) => l && !l.startsWith('#'));
  const plUrl = variant ? rel(variant, url) : url;
  const pl = await (await get(plUrl)).text();
  const lines = pl.split('\n');
  const segs = [];
  for (let i = 0; i < lines.length; i++) if (lines[i].startsWith('#EXTINF')) segs.push({ dur: parseFloat(lines[i].slice(8)), url: rel(lines[i + 1], plUrl) });
  const init = (pl.match(/#EXT-X-MAP:URI="([^"]+)"/) || [])[1];
  if (init) await (await get(rel(init, plUrl))).arrayBuffer();
  let bytes = 0, ms = 0, secs = 0, n = 0, slowest = 0;
  const end = Date.now() + seconds * 1000;
  let first = 0;
  for (let t = 0; first < segs.length - 1 && t + segs[first].dur <= startAt; first++) t += segs[first].dur;
  for (const s of segs.slice(first, first + 8)) { // 8 segments ≈ 30s of video
    if (Date.now() > end) break;
    const t = Date.now();
    const b = (await (await get(s.url)).arrayBuffer()).byteLength;
    const took = Date.now() - t;
    bytes += b; ms += took; secs += s.dur; n++; slowest = Math.max(slowest, took / 1000 / s.dur);
  }
  return { n, mbps: (bytes * 8) / (ms * 1000), need: (bytes * 8) / (secs * 1e6), slowest, total: segs.length };
}

async function measureFile(url, seconds) {
  const r = await fetch(url, { headers: { range: 'bytes=0-' } });
  if (!r.ok && r.status !== 206) throw new Error(`HTTP ${r.status}`);
  const reader = r.body.getReader();
  let bytes = 0; const t = Date.now(); const end = t + seconds * 1000;
  while (Date.now() < end) { const { done, value } = await reader.read(); if (done) break; bytes += value.byteLength; }
  reader.cancel().catch(() => {});
  return { mbps: (bytes * 8) / ((Date.now() - t) * 1000) };
}

const src = sourceUrl(media);
if (!media) info('Video', 'Nothing was loaded in the room, so only the connection was tested.');
else if (!src) info('Video', `"${media.title}" is a ${media.kind} video each person plays on their own; nothing to download through the host.`);
else {
  try {
    if (src.type === 'hls') {
      const pb = welcome.playback;
      const now = pb?.playing ? pb.position + Math.max(0, welcome.serverTime - pb.updatedAt) / 1000 + (Date.now() - welcome.at) / 1000 : pb?.position || 0;
      const r = await measureHls(src.url, Math.min(SECONDS, 90), now);
      const ratio = r.mbps / r.need;
      report(r.n >= 3 && ratio >= 1.2, 'Shared video downloads faster than it plays',
        `${r.n} segments: ${r.mbps.toFixed(1)} Mbps download, video needs ${r.need.toFixed(1)} Mbps (${ratio.toFixed(1)}x)${media.quality ? `, quality ${media.quality}w` : ', original quality'}; slowest segment took ${r.slowest.toFixed(2)}x its length`);
      if (ratio < 1.2) info('Tip', 'Too slow to play smoothly: the host should lower "Quality for friends" in the sync menu.');
    } else {
      const r = await measureFile(src.url, Math.min(SECONDS, 30));
      report(r.mbps > 3, 'Shared video downloads through the host', `${r.mbps.toFixed(1)} Mbps`);
    }
  } catch (e) {
    report(false, 'Shared video downloads through the host', e.message);
  }
}

// 5. Stay a while: does the connection hold, and do room events keep arriving?
const stayUntil = t0 + SECONDS * 1000;
let events = 0, lastEvent = Date.now(), maxGap = 0;
ws.on('message', () => { const now = Date.now(); maxGap = Math.max(maxGap, now - lastEvent); lastEvent = now; events++; });
let dropped = false;
ws.on('close', (code) => { dropped = code; });
while (Date.now() < stayUntil && !dropped) { send({ type: 'ping', t: Date.now() }); await sleep(2000); }
report(!dropped, `Stayed connected for ${SECONDS}s`, dropped ? `closed with code ${dropped}` : `${events} messages, longest silence ${(maxGap / 1000).toFixed(1)}s (pings every 2s)`);

send({ type: 'chat', text: 'Remote test finished. Bye!' });
await sleep(500);
ws.close();
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
