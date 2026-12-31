// Couchline's room links: https://watch.couchline.app/join/<code>
//
// The room itself runs in the host's app. That app connects here and keeps the
// connection open; friends connect here too, and we pass messages between them.
// Nothing is stored. Video never goes through this server: requests for the
// host's stream are redirected to the host's own Cloudflare link.
//
// Anyone can connect a "host", so nothing a host sends is ever served as a web
// page: the invite page is our own, and every other answer is rebuilt here.
import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { JOIN_PAGE } from '../src/main/joinPage.js';

const LIMITS = {
  rooms: 500, roomsPerIp: 8, guests: 3000, guestsPerRoom: 30, socketsPerIp: 80, requestsPerMinute: 600,
  maxMessage: 3 * 1024 * 1024, // subtitle files
  bytesPerSecond: 1024 * 1024, burst: 16 * 1024 * 1024, // per connection; faster senders are slowed down
  backlog: 12 * 1024 * 1024, // unsent data for someone who isn't reading: drop them
};
const TIMES = {
  hello: 8000,        // to say who you are after connecting
  hostGone: 90000,    // the host's app may come back (Wi-Fi drop, sleep) before friends hear "ended"
  keepKey: 6 * 3600e3, // how long a lost room's code stays reserved for its host
  boot: 60000,        // after a restart, hosts need a moment to reconnect
  answer: 6000, ping: 15000,
};
const CODE = /^[\w-]{12,64}$/;
const KINDS = ['youtube', 'netflix', 'stremio', 'video'];
const VIDEO_LINK = /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/;
const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const API = { 'access-control-allow-origin': '*', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };

export function createRelay({ limits = {}, times = {}, videoLink = VIDEO_LINK, trustProxy = false, log = () => {} } = {}) {
  const L = { ...LIMITS, ...limits };
  const T = { ...TIMES, ...times };
  const rooms = new Map(); // code -> { key, ip, host, guests, waiting, video, lostAt }
  const sockets = new Map(); // ip -> open connections
  const requests = new Map(); // ip -> requests this minute
  const startedAt = Date.now();
  let guestCount = 0;
  let nextId = 1;

  // Behind the VPS's proxy the last address is the one the proxy saw itself.
  const ipOf = (req) => (trustProxy && String(req.headers['x-forwarded-for'] || '').split(',').pop().trim()) || req.socket.remoteAddress || '?';
  const settling = () => Date.now() - startedAt < T.boot;
  // 'live', 'away' (might come back) or 'ended'
  const stateOf = (r) => (r?.host ? 'live' : r ? (Date.now() - r.lostAt < T.hostGone ? 'away' : 'ended') : settling() ? 'away' : 'ended');
  const tell = (r, msg) => { if (r.host?.readyState === 1) r.host.send(JSON.stringify(msg)); };

  function ask(r, kind, body) {
    return new Promise((resolve) => {
      if (r.waiting.size > 200) return resolve(null);
      const id = nextId++;
      const done = (v) => { clearTimeout(timer); r.waiting.delete(id); resolve(v); };
      const timer = setTimeout(() => done(null), T.answer);
      r.waiting.set(id, done);
      tell(r, { t: 'req', id, kind, body });
    });
  }

  // Slow down anyone sending faster than a room ever needs.
  function paced(ws, handler) {
    let budget = L.burst, last = Date.now();
    ws.on('message', (data, binary) => {
      const now = Date.now();
      budget = Math.min(L.burst, budget + ((now - last) / 1000) * L.bytesPerSecond) - data.length;
      last = now;
      if (budget < 0) { ws.pause(); setTimeout(() => { if (ws.readyState === 1) ws.resume(); }, Math.min(5000, (-budget / L.bytesPerSecond) * 1000)); }
      handler(data, binary);
    });
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const reply = (status, headers, body = '') => { res.writeHead(status, headers); res.end(req.method === 'HEAD' ? '' : body); };
    const json = (status, body) => reply(status, { ...API, 'content-type': 'application/json' }, JSON.stringify(body));
    if (url.pathname === '/health') return json(200, { ok: true });
    const ip = ipOf(req);
    const count = (requests.get(ip) || 0) + 1;
    requests.set(ip, count);
    if (count > L.requestsPerMinute) return json(429, {});
    const [, area, code, rest = ''] = url.pathname.match(/^\/(join|api\/room|subs|media)\/([\w-]+)(\/.*)?$/) || [];
    const get = req.method === 'GET' || req.method === 'HEAD';

    if (area === 'join' && get && !rest) {
      return reply(200, { 'content-type': 'text/html; charset=utf-8', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' }, JOIN_PAGE);
    }
    if (area && area !== 'join') {
      const r = rooms.get(code);
      const state = stateOf(r);
      if (state !== 'live') return json(state === 'away' ? 503 : 404, { exists: false });

      if (area === 'api/room' && get && !rest) {
        const a = await ask(r, 'room');
        if (!a) return json(503, {});
        return json(200, { exists: true, people: Number(a.people) || 0, title: a.title ? String(a.title).slice(0, 120) : null, kind: KINDS.includes(a.kind) ? a.kind : null });
      }
      if (area === 'api/room' && rest === '/rejoin' && req.method === 'POST') {
        let device = '';
        for await (const d of req) { device += d; if (device.length > 200) return json(413, {}); }
        const a = await ask(r, 'rejoin', device);
        return a ? json(200, { answer: ['yes', 'no', 'waiting'].includes(a.answer) ? a.answer : 'waiting' }) : json(503, {});
      }
      const sub = area === 'subs' && get && rest.match(/^\/(\d{1,9})$/);
      if (sub) {
        const a = await ask(r, 'subs', sub[1]);
        if (!a) return json(503, {});
        return typeof a.text === 'string' ? reply(200, { ...API, 'content-type': 'text/plain; charset=utf-8' }, a.text) : json(404, {});
      }
      if (area === 'media' && get) {
        if (!r.video) return reply(503, { ...API, 'retry-after': '10' });
        return reply(307, { ...API, 'timing-allow-origin': '*', location: r.video + url.pathname + url.search });
      }
    }
    if (url.pathname === '/' && get) return reply(200, { 'content-type': 'text/plain; charset=utf-8' }, 'Couchline room links. Ask your host for an invite link to join a room.\n');
    return json(404, {});
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => { log('request failed', e.message); if (!res.headersSent) res.writeHead(500); res.end(); });
  });
  server.requestTimeout = 20000;
  server.headersTimeout = 10000;
  const wss = new WebSocketServer({ noServer: true, maxPayload: L.maxMessage + 1024 });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    const refuse = (status) => { socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`); };
    const path = req.url.split('?')[0];
    if (path !== '/ws' && path !== '/host') return refuse('404 Not Found');
    const ip = ipOf(req);
    if ((sockets.get(ip) || 0) >= L.socketsPerIp) return refuse('429 Too Many Requests');
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.set(ip, (sockets.get(ip) || 0) + 1);
      ws.alive = true;
      ws.on('pong', () => { ws.alive = true; });
      ws.on('error', () => {});
      ws.on('close', () => { const n = sockets.get(ip) - 1; if (n > 0) sockets.set(ip, n); else sockets.delete(ip); });
      if (path === '/host') onHost(ws, ip); else onGuest(ws);
    });
  });

  // ---------- the host's app ----------
  function onHost(ws, ip) {
    let r = null;
    let code = null;
    const timer = setTimeout(() => ws.close(4001, 'timeout'), T.hello);
    const no = (why) => { ws.send(JSON.stringify({ t: 'error', why })); ws.close(4003, why); };

    paced(ws, (data, binary) => {
      if (binary) { // [guest id][0 text, 1 binary][message]
        const g = r && data.length > 5 && r.guests.get(data.readUInt32BE(0));
        if (!g || r.host !== ws) return;
        if (g.bufferedAmount > L.backlog) return g.terminate();
        return g.send(data.subarray(5), { binary: data[4] === 1 });
      }
      let m;
      try { m = JSON.parse(data); } catch { return; }
      if (!m) return;
      if (!r) {
        if (m.t !== 'open' || !CODE.test(m.code) || typeof m.key !== 'string' || m.key.length < 16) return no('bad request');
        clearTimeout(timer);
        const key = hash(m.key);
        const old = rooms.get(m.code);
        if (old && old.key !== key) return no('taken');
        if (!old) {
          if (rooms.size >= L.rooms) return no('full');
          if ([...rooms.values()].filter((x) => x.ip === ip && x.host).length >= L.roomsPerIp) return no('too many rooms');
        }
        code = m.code;
        r = old || { key, guests: new Map(), waiting: new Map(), video: null };
        const before = r.host;
        Object.assign(r, { host: ws, ip, lostAt: null });
        if (before) { dropGuests(r, 1012); before.terminate(); } // came back before we noticed it was gone
        rooms.set(code, r);
        return tell(r, { t: 'ready' });
      }
      if (r.host !== ws) return;
      if (m.t === 'close') {
        const g = r.guests.get(m.id);
        if (g) g.close(m.code === 1000 || (m.code >= 3000 && m.code <= 4999) ? m.code : 1011, String(m.reason || '').slice(0, 60));
      } else if (m.t === 'res') r.waiting.get(m.id)?.(m.body || null);
      else if (m.t === 'video') r.video = typeof m.base === 'string' && videoLink.test(m.base) ? m.base : null;
      else if (m.t === 'end') { rooms.delete(code); dropGuests(r, 4000); ws.close(1000); }
    });

    ws.on('close', () => {
      clearTimeout(timer);
      if (!r || r.host !== ws) return;
      Object.assign(r, { host: null, lostAt: Date.now(), video: null });
      for (const done of [...r.waiting.values()]) done(null);
      dropGuests(r, 1012); // they reconnect by themselves
    });
  }
  function dropGuests(r, code) {
    for (const g of r.guests.values()) g.close(code);
    r.guests.clear();
  }

  // ---------- friends ----------
  // Their first message says which room; after that it's all passed along.
  function onGuest(ws) {
    let r = null;
    let id = 0;
    const timer = setTimeout(() => ws.close(4001, 'auth timeout'), T.hello);
    const pass = (data, binary) => {
      if (r.host?.readyState !== 1 || r.guests.get(id) !== ws) return;
      const head = Buffer.alloc(5);
      head.writeUInt32BE(id, 0);
      head[4] = binary ? 1 : 0;
      r.host.send(Buffer.concat([head, data]));
    };
    paced(ws, (data, binary) => {
      if (r) return pass(data, binary);
      if (ws.readyState !== 1) return;
      let m;
      try { m = data.length < 4096 && JSON.parse(data); } catch {}
      if (m?.type !== 'hello') return ws.close(4003, 'bad invite');
      clearTimeout(timer);
      const found = rooms.get(String(m.key));
      const state = stateOf(found);
      if (state !== 'live') return ws.close(state === 'away' ? 1013 : 4003, state);
      if (found.guests.size >= L.guestsPerRoom || guestCount >= L.guests) return ws.close(1013, 'full');
      r = found;
      id = nextId++;
      r.guests.set(id, ws);
      guestCount += 1;
      ws.on('close', () => { guestCount -= 1; if (r.guests.get(id) === ws) { r.guests.delete(id); tell(r, { t: 'left', id }); } });
      tell(r, { t: 'guest', id });
      pass(data, binary);
    });
    ws.on('close', () => clearTimeout(timer));
  }

  const timers = [
    setInterval(() => { for (const ws of wss.clients) { if (!ws.alive) ws.terminate(); else { ws.alive = false; ws.ping(); } } }, T.ping),
    setInterval(() => {
      requests.clear();
      for (const [code, r] of rooms) if (!r.host && Date.now() - r.lostAt > T.keepKey) rooms.delete(code);
    }, 60000),
  ];
  timers.forEach((t) => t.unref());

  return {
    listen: (port = 0, host = '127.0.0.1') => new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => resolve(server.address().port)); }),
    close() {
      timers.forEach(clearInterval);
      for (const ws of wss.clients) ws.terminate();
      return new Promise((r) => { server.close(() => r()); server.closeAllConnections(); });
    },
    stats: () => ({ rooms: [...rooms.values()].filter((r) => r.host).length, guests: guestCount }),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const log = (...a) => console.log(new Date().toISOString(), ...a);
  // LOCAL_VIDEO: tests only, where everyone is on one computer.
  const relay = createRelay({ ...(process.env.LOCAL_VIDEO === '1' ? { videoLink: /^http:\/\/127\.0\.0\.1:\d+$/ } : {}), trustProxy: process.env.TRUST_PROXY === '1', log });
  log('listening on', await relay.listen(Number(process.env.PORT) || 8080, '0.0.0.0'));
  let last = '';
  setInterval(() => { const s = JSON.stringify(relay.stats()); if (s !== last) log(s); last = s; }, 60000).unref();
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => relay.close().then(() => process.exit(0)));
}
