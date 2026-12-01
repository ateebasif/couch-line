import http from 'node:http';
import fs from 'node:fs';
import WebSocket from 'ws';
// Checks a friend can join and stream over a real Cloudflare tunnel.
// Run: node test/tunnel-check.mjs /path/to/video.mp4
const file = process.argv[2];
const { createRoomServer } = await import('../src/main/roomServer.js');
const { startTunnel } = await import('../src/main/tunnel.js');
const { findBinary } = await import('../src/main/binaries.js');
const size = fs.statSync(file).size;
const src = http.createServer((req, res) => {
  const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || ''); const s = m ? +m[1] : 0, e = m && m[2] ? +m[2] : size - 1;
  res.writeHead(m ? 206 : 200, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': e - s + 1, ...(m ? { 'content-range': `bytes ${s}-${e}/${size}` } : {}) });
  fs.createReadStream(file, { start: s, end: e }).pipe(res);
});
await new Promise(r => src.listen(0, '127.0.0.1', r));
const room = createRoomServer(); const port = await room.listen();
const t0 = Date.now();
const tun = startTunnel(findBinary('cloudflared'), port, { timeoutMs: 60000 });
const pub = await tun.url; console.log('tunnel up in', Date.now() - t0, 'ms:', pub.replace(/\/\/[^.]+/, '//<hidden>'));
// host connects locally and shares
const host = new WebSocket(`ws://127.0.0.1:${port}/ws`);
await new Promise(r => host.on('open', r));
host.send(JSON.stringify({ type: 'hello', key: room.secret, name: 'H', hostToken: room.hostToken }));
// friend connects over the internet (retry while DNS propagates)
let friend, welcome;
for (let i = 0; i < 20 && !welcome; i++) {
  try {
    friend = new WebSocket(pub.replace('https', 'wss') + '/ws');
    welcome = await new Promise((res, rej) => { friend.on('open', () => friend.send(JSON.stringify({ type: 'hello', key: room.secret, name: 'F' }))); friend.on('message', d => { const m = JSON.parse(d); if (m.type === 'welcome') res(m); }); friend.on('error', rej); setTimeout(() => rej(new Error('t/o')), 5000); });
  } catch (e) { console.log("  join attempt", i + 1, "failed:", e.message); await new Promise(r => setTimeout(r, 1500)); }
}
console.log('friend joined over tunnel:', !!welcome, 'members:', welcome?.members.length);
const media = new Promise(r => friend.on('message', d => { const m = JSON.parse(d); if (m.type === 'media') r(m); }));
host.send(JSON.stringify({ type: 'load', url: `http://127.0.0.1:${src.address().port}/x`, title: 'T', shared: true, }));
const m = await media;
const t1 = Date.now();
const r = await fetch(pub + m.media.path, { headers: { range: 'bytes=10000000-19999999' } });
const buf = await r.arrayBuffer();
const secs = (Date.now() - t1) / 1000;
console.log('range via tunnel:', r.status, r.headers.get('content-range'), (buf.byteLength / 1e6).toFixed(1), 'MB in', secs.toFixed(2), 's =', (buf.byteLength * 8 / 1e6 / secs).toFixed(0), 'Mbps');
const bad = await fetch(pub + '/media/wrongsecret/1'); console.log('wrong secret over tunnel:', bad.status);
tun.stop(); friend.close(); host.close(); await room.close(); src.close(); process.exit(0);
