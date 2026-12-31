// The room server runs inside the host's app. It keeps the shared playback
// state, relays chat and voice signalling, and (in "share my stream" mode)
// proxies the host's local Stremio stream so friends can pull it.
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';

const MAX_CHAT = 500; // messages a room remembers for people who join or reconnect later
const token = (bytes) => crypto.randomBytes(bytes).toString('base64url');

export function detectKind(url) {
  try {
    const u = new URL(url);
    if (/(^|\.)youtube\.com$|(^|\.)youtu\.be$/.test(u.hostname)) return 'youtube';
    if (/(^|\.)netflix\.com$/.test(u.hostname)) return 'netflix';
    if (u.port === '11470' || /stremio/i.test(u.hostname)) return 'stremio';
  } catch {}
  return 'video';
}

export function netflixId(url) {
  try { return new URL(url).pathname.match(/\/watch\/(\d+)/)?.[1] || null; } catch { return null; }
}

// The invite link's page. Friends with the Couchline Chrome extension get a
// "Join in this browser" button here (the extension adds it); everyone else
// gets instructions for the app.
const JOIN_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Join on Couchline</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; box-sizing: border-box;
    font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #f4f4f7;
    background: radial-gradient(800px 400px at 0% -10%, rgba(106,61,240,.25), transparent 60%), radial-gradient(600px 400px at 110% 0%, rgba(255,77,141,.15), transparent 60%), #0b0b10; }
  .card { width: min(460px, 100%); padding: 32px 28px; border-radius: 22px; background: #15151d; border: 1px solid rgba(255,255,255,.12);
    box-shadow: 0 20px 60px rgba(0,0,0,.5); text-align: center; display: flex; flex-direction: column; gap: 14px; align-items: center; }
  .logo { width: 64px; height: 64px; border-radius: 20px; display: grid; place-items: center; color: #fff;
    background: linear-gradient(135deg, #6a3df0, #b62ef0 50%, #ff4d8d); box-shadow: 0 12px 40px rgba(182,46,240,.4); }
  h1 { margin: 4px 0 0; font-size: 22px; } p { margin: 0; color: #a7a7b5; }
  .opt { width: 100%; text-align: left; padding: 14px 16px; border-radius: 14px; background: rgba(255,255,255,.04); border: 1px solid rgba(255,255,255,.08); }
  .opt b { color: #f4f4f7; } code { font-size: 12px; color: #ddd6fe; word-break: break-all; }
  #couchline-join:empty { display: none; }
</style></head><body><div class="card">
  <div class="logo"><svg viewBox="214 300 596 440" width="40" height="30"><defs><mask id="m"><rect width="1024" height="1024" fill="#fff"/><path d="M 478 392 C 478 376 494 367 508 375 L 572 418 C 584 426 584 444 572 452 L 508 495 C 494 503 478 494 478 478 Z" fill="#000"/></mask></defs><g fill="#fff" mask="url(#m)"><rect x="302" y="318" width="420" height="250" rx="78"/><rect x="226" y="462" width="124" height="214" rx="62"/><rect x="674" y="462" width="124" height="214" rx="62"/><rect x="318" y="560" width="388" height="116" rx="34"/><rect x="268" y="660" width="44" height="66" rx="18"/><rect x="712" y="660" width="44" height="66" rx="18"/></g></svg></div>
  <h1>You're invited to watch together</h1>
  <div class="opt" id="now" hidden><b id="nowTitle"></b><p id="nowNote"></p></div>
  <script>
    // What the room is watching, kept up to date while this page is open.
    async function showNow() {
      const r = await fetch('/api/room/' + location.pathname.split('/').pop(), { cache: 'no-store' }).then((x) => x.json()).catch(() => null);
      if (!r) return;
      const note = { netflix: 'This plays on Netflix in Chrome, so you need the Couchline extension and your own Netflix account.' }[r.kind] || '';
      document.getElementById('nowTitle').textContent = 'Watching: ' + r.title;
      document.getElementById('nowNote').textContent = note;
      document.getElementById('nowNote').hidden = !note;
      document.getElementById('now').hidden = !r.title;
    }
    showNow();
    setInterval(() => { if (!document.hidden) showNow(); }, 4000);
  </script>
  <div id="couchline-join" style="width:100%"></div>
  <div class="opt"><b>Have the Couchline app?</b><p>Open it, choose <b>Join a room</b> and paste this page's link.</p></div>
  <div class="opt" id="couchline-ext-hint"><b>Want to join from Chrome?</b><p>Install the Couchline extension, then reload this page.</p></div><script>if (new URLSearchParams(location.search).has('pair')) { const h = document.getElementById('couchline-ext-hint'); if (h) h.innerHTML = '<b>Watching Netflix from the Couchline app?</b><p>It plays in Chrome with the Couchline extension. <a href="https://github.com/ateebasif/couch-line/blob/main/INSTALL.md#b-just-the-chrome-extension" style="color:#c4b5fd">Install the extension</a>, then click <b>Watch in Chrome</b> in the app again.</p>'; }</script>
</div></body></html>`;

export function createRoomServer({ log = () => {} } = {}) {
  const secret = token(12);
  const hostToken = token(18);
  const members = new Map(); // id -> { id, name, ws, isHost, ready, buffering, voice, muted }
  const chat = [];
  let nextId = 1;
  let version = 0;
  let sourceUrl = null; // what /media proxies to (host-only, shared mode)
  let media = null;
  let playback = { playing: false, position: 0, updatedAt: Date.now() };
  let autoStart = false; // start playing once every player has loaded the new video
  let autoStartFallback = null;
  const AUTO_START_MAX_WAIT = 45000; // don't wait forever for someone whose player is stuck
  // Room-wide settings anyone can change.
  // waitForBuffering: pause everyone while someone's video is loading.
  // hostOnly: only the host (and people they give control to) can play, pause, seek or load.
  const settings = { waitForBuffering: true, hostOnly: false };
  // Someone using the app can open Netflix in Chrome: the extension joins as a
  // "companion" of their app connection, so they still count as one person.
  const pairCodes = new Map(); // code -> { memberId, expires }
  const PAIR_TTL = 10 * 60000;
  const ownerOf = (m) => (m.companionOf && members.get(m.companionOf)) || m;
  // canControl: picked by the host while controls are locked. blocked: the host
  // took control from this one person while everyone else keeps it.
  const canControl = (m) => {
    const o = ownerOf(m);
    return o.isHost || o.coHost || (settings.hostOnly ? Boolean(o.canControl) : !o.blocked);
  };
  // Co-hosts can do what the host can in the room: lock the controls, pick who has
  // them, remove people and let them back in. Only the host makes co-hosts, and
  // co-hosts can't act on the host or each other.
  const manages = (m) => { const o = ownerOf(m); return Boolean(o.isHost || o.coHost); };
  const canManage = (me, target) => manages(me) && target !== ownerOf(me) && !target.isHost && !target.companionOf && (ownerOf(me).isHost || !target.coHost);
  const remember = (m) => { if (m.device) permissions.set(m.device, { canControl: m.canControl, blocked: m.blocked, coHost: m.coHost }); };
  // Every install sends a random id, so permissions survive a reconnect and
  // someone the host removed can't come straight back with the same link.
  const permissions = new Map(); // device -> { canControl, blocked, coHost }
  const removed = [];            // { id, name, devices: Set, asking, declined }
  let nextRemovedId = 1;
  const isRemoved = (device) => Boolean(device) && removed.some((r) => r.devices.has(device));
  const removedList = () => removed.map(({ id, name, asking }) => ({ id, name, asking: Boolean(asking) }));
  const ASKING_TTL = 12000; // they ask every few seconds while waiting; after this they've gone
  const LOCKED = 'The host controls playback. Ask them to give you control.';
  let bufferPause = null;   // { names, since } while the room is paused for someone buffering
  let bufferTimer = null;
  let bufferGiveUp = null;
  const BUFFER_GRACE = 2000;     // ignore short hiccups (e.g. right after a seek)
  const BUFFER_MAX_WAIT = 60000; // then carry on without them
  const SLOW_HINT_PAUSES = 3;    // after this many buffering pauses for one person (in SLOW_HINT_WINDOW)…
  const SLOW_HINT_WINDOW = 5 * 60000;
  const QUALITIES = { 1920: '1080p', 1280: '720p', 854: '480p' }; // maxWidth for Stremio's converter

  // Download speed a player reports: { mbps, need } in Mbps, rounded.
  const cleanNet = (n) => {
    const mbps = Number(n?.mbps), need = Number(n?.need);
    if (!(mbps > 0 && mbps < 10000 && need > 0 && need < 10000)) return null;
    return { mbps: Math.round(mbps * 10) / 10, need: Math.round(need * 10) / 10 };
  };
  const positionNow = () => (playback.playing ? playback.position + Math.max(0, Date.now() - playback.updatedAt) / 1000 : playback.position);
  function clearBufferPause() { bufferPause = null; clearTimeout(bufferTimer); bufferTimer = null; clearTimeout(bufferGiveUp); bufferGiveUp = null; }

  // Called whenever someone's status changes: pause for slow players, resume when they've caught up.
  function checkBuffering() {
    if (!settings.waitForBuffering || !media) { if (bufferPause) clearBufferPause(); return; }
    const players = [...members.values()].filter(isPlayerFor);
    const slow = players.filter((m) => m.buffering);
    if (!bufferPause) {
      if (!playback.playing || !slow.length) { clearTimeout(bufferTimer); bufferTimer = null; return; }
      if (bufferTimer) return;
      bufferTimer = setTimeout(() => {
        bufferTimer = null;
        const still = [...members.values()].filter((m) => isPlayerFor(m) && m.buffering);
        if (!settings.waitForBuffering || !playback.playing || !still.length) return;
        playback = { playing: false, position: positionNow(), updatedAt: Date.now() };
        bufferPause = { names: still.map((m) => m.name), since: Date.now() };
        broadcast({ type: 'playback', playback, by: 'Couchline', action: 'pause', reason: 'buffering' });
        systemMsg(`Waiting for ${bufferPause.names.join(', ')} to catch up…`);
        for (const m of still) noteSlow(m);
        bufferGiveUp = setTimeout(() => resumeAfterBuffering(true), BUFFER_MAX_WAIT);
      }, BUFFER_GRACE);
      return;
    }
    if (!slow.length && players.every((m) => m.ready)) resumeAfterBuffering(false);
  }
  // …explain once that their connection can't keep up, and what helps.
  function noteSlow(m) {
    const now = Date.now();
    m.pauses = [...(m.pauses || []).filter((t) => now - t < SLOW_HINT_WINDOW), now];
    if (m.pauses.length < SLOW_HINT_PAUSES || m.slowHinted === media?.version) return;
    m.slowHinted = media?.version;
    const speed = m.net ? ` (getting ${m.net.mbps} Mbps, this video needs about ${m.net.need} Mbps)` : '';
    const fix = media?.kind === 'stremio' && media.shared
      ? 'The host can lower Quality for friends in the sync menu (⟳).'
      : 'A lower quality or a faster connection will help.';
    systemMsg(`${m.name}'s connection can't keep up with this video${speed}. ${fix}`);
  }
  function resumeAfterBuffering(gaveUp) {
    if (!bufferPause) return;
    const names = bufferPause.names;
    clearBufferPause();
    playback = { playing: true, position: playback.position, updatedAt: Date.now() + 500 };
    broadcast({ type: 'playback', playback, by: 'Couchline', action: 'play', reason: 'buffering' });
    systemMsg(gaveUp ? `Carrying on without waiting any longer for ${names.join(', ')}.` : 'Everyone has caught up. Playing.');
  }
  let subtitles = [];    // tracks for the current video: { id, label, lang, by, url? , path? }
  const subTexts = new Map(); // id -> uploaded subtitle text
  let nextSubId = 1;

  // Netflix plays in the browser extension; everything else in the desktop app.
  // Who has a player open for the current video (app, Netflix/YouTube tab or the
  // extension's player tab). Auto-start waits for exactly these people.
  const isPlayerFor = (m) => m.watching;

  function maybeAutoStart(force = false) {
    if (!autoStart || !media || playback.playing) return;
    const players = [...members.values()].filter(isPlayerFor);
    const readyOnes = players.filter((m) => m.ready && !m.buffering);
    if (!players.length || (readyOnes.length < players.length && !(force && readyOnes.length))) return;
    const late = players.filter((m) => !(m.ready && !m.buffering)).map((m) => m.name);
    autoStart = false;
    clearTimeout(autoStartFallback);
    // Start a moment in the future so everyone begins together.
    playback = { playing: true, position: playback.position, updatedAt: Date.now() + 600 };
    broadcast({ type: 'playback', playback, by: 'Couchline', action: 'play', autoStart: false });
    systemMsg(late.length ? `Starting without waiting any longer for ${late.join(', ')}.` : 'Everyone is ready. Starting!');
  }

  const server = http.createServer(handleHttp);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 3 * 1024 * 1024 }); // room for subtitle files

  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url, 'http://x').pathname !== '/ws') return socket.destroy();
    wss.handleUpgrade(req, socket, head, onConnection);
  });

  function handleHttp(req, res) {
    const path = new URL(req.url, 'http://x').pathname;
    const join = path.match(/^\/join\/([\w-]+)$/);
    if (join && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(JOIN_PAGE);
    }
    // "Does this room exist?" — lets apps, the extension and the invite page tell
    // a closed room apart from a slow connection.
    const api = path.match(/^\/api\/room\/([\w-]+)$/);
    if (api && req.method === 'GET') {
      const exists = api[1] === secret;
      res.writeHead(exists ? 200 : 404, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
      return res.end(JSON.stringify(exists ? { exists: true, people: [...members.values()].filter((m) => !m.companionOf).length, title: media?.title || null, kind: media?.kind || null } : { exists: false }));
    }
    // Someone the host removed asks to come back, and keeps asking while they wait.
    const ask = path.match(/^\/api\/room\/([\w-]+)\/rejoin$/);
    if (ask && req.method === 'POST') {
      const head = { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' };
      if (ask[1] !== secret) { res.writeHead(404, head); return res.end('{}'); }
      let device = '';
      req.on('data', (d) => { device += d; if (device.length > 200) req.destroy(); });
      return req.on('end', () => {
        const r = removed.find((x) => x.devices.has(device));
        if (r && !r.declined) {
          const first = !r.asking;
          clearTimeout(r.asking);
          r.asking = setTimeout(() => { r.asking = null; sendRemoved(); }, ASKING_TTL);
          r.asking.unref();
          if (first) sendRemoved();
        }
        res.writeHead(200, head);
        res.end(JSON.stringify({ answer: !r ? 'yes' : r.declined ? 'no' : 'waiting' }));
      });
    }
    const sub = path.match(/^\/subs\/([\w-]+)\/(\d+)$/);
    if (sub && req.method === 'GET') {
      const text = sub[1] === secret ? subTexts.get(Number(sub[2])) : null;
      if (text == null) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'access-control-allow-origin': '*' });
      return res.end(text);
    }
    const m = path.match(/^\/media\/([\w-]+)\/(\d+)(\/.*)?$/);
    if (m && (req.method === 'GET' || req.method === 'HEAD')) {
      if (m[1] !== secret || !sourceUrl || Number(m[2]) !== version) {
        res.writeHead(404); return res.end();
      }
      if (!m[3]) return proxy(req, res, sourceUrl, 0);
      // Stremio's HLS converter on the host: /media/<secret>/<v>/hlsv2/... -> 127.0.0.1:11470/hlsv2/...
      if (media?.kind === 'stremio' && m[3].startsWith('/hlsv2/')) {
        const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
        return proxy(req, res, new URL(m[3] + query, new URL(sourceUrl).origin).href, 0);
      }
      res.writeHead(404); return res.end();
    }
    res.writeHead(404); res.end();
  }

  function proxy(req, res, url, redirects) {
    let u;
    try { u = new URL(url); } catch { res.writeHead(400); return res.end(); }
    const mod = u.protocol === 'https:' ? https : http;
    const headers = { 'user-agent': 'Couchline' };
    if (req.headers.range) headers.range = req.headers.range;
    const up = mod.request(u, { method: req.method, headers }, (ur) => {
      if ([301, 302, 303, 307, 308].includes(ur.statusCode) && ur.headers.location && redirects < 5) {
        ur.resume();
        return proxy(req, res, new URL(ur.headers.location, u).href, redirects + 1);
      }
      const out = { 'access-control-allow-origin': '*', 'timing-allow-origin': '*' };
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
        if (ur.headers[h]) out[h] = ur.headers[h];
      }
      res.writeHead(ur.statusCode, out);
      ur.pipe(res);
    });
    up.on('error', (e) => {
      log('proxy error', e.message);
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    res.on('close', () => up.destroy());
    up.end();
  }

  const send = (ws, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };
  const broadcast = (msg) => { for (const m of members.values()) send(m.ws, msg); };
  const memberList = () => [...members.values()].filter((m) => !m.companionOf).map((m) => {
    const { id, name, client, isHost, coHost, voice, muted, canControl: allowed, blocked } = m;
    // If their Chrome tab is playing (Netflix), show its player status.
    const c = [...members.values()].find((x) => x.companionOf === id);
    const p = c?.watching ? c : m;
    return { id, name, client, isHost, coHost: Boolean(coHost), voice, muted, canControl: Boolean(allowed), blocked: Boolean(blocked), chrome: Boolean(c),
      ready: p.ready, buffering: p.buffering, watching: p.watching, net: p.net || null };
  });
  const broadcastMembers = () => broadcast({ type: 'members', members: memberList() });
  let chatSeq = 0; // every message gets an increasing id, so clients can tell what's new
  const systemMsg = (text) => {
    const msg = { type: 'chat', id: ++chatSeq, system: true, text, ts: Date.now() };
    chat.push(msg); if (chat.length > MAX_CHAT) chat.shift();
    broadcast(msg);
  };

  // Takes someone out of the room (they left, lost the connection or were removed).
  function drop(m, note) {
    if (members.get(m.id) !== m) return;
    members.delete(m.id);
    for (const [code, p] of pairCodes) if (p.memberId === m.id) pairCodes.delete(code);
    // Their Chrome tab stays in the room on its own.
    for (const c of members.values()) if (c.companionOf === m.id) c.companionOf = null;
    broadcastMembers();
    if (note) systemMsg(note);
    maybeAutoStart(); // the one we were waiting for may have left
    checkBuffering();
  }
  const sendRemoved = () => { for (const m of members.values()) if (manages(m)) send(m.ws, { type: 'removed-list', removed: removedList() }); };
  // Tell them why first; the close code also stops older versions from reconnecting.
  function turnAway(ws) {
    send(ws, { type: 'removed' });
    ws.close(4000, 'removed');
    setTimeout(() => ws.terminate(), 3000).unref();
  }

  function onConnection(ws) {
    let me = null;
    const authTimer = setTimeout(() => ws.close(4001, 'auth timeout'), 5000);

    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (!msg || typeof msg.type !== 'string') return;

      if (!me) {
        if (msg.type !== 'hello' || msg.key !== secret) return ws.close(4003, 'bad invite');
        clearTimeout(authTimer);
        const device = typeof msg.device === 'string' && /^[\w-]{16,64}$/.test(msg.device) ? msg.device : null;
        const isHost = msg.hostToken === hostToken;
        if (!isHost && isRemoved(device)) return turnAway(ws);
        let name = String(msg.name || 'Guest').trim().slice(0, 24) || 'Guest';
        const client = msg.client === 'extension' ? 'extension' : 'app';
        const pair = typeof msg.pair === 'string' && pairCodes.get(msg.pair);
        const owner = pair && pair.expires > Date.now() && client === 'extension' ? members.get(pair.memberId) : null;
        if (owner) { name = owner.name; pair.expires = Infinity; } // stays valid while they're here (reconnects)
        me = { id: String(nextId++), name, client, ws, device, isHost, ready: false, buffering: false, watching: false, voice: false, muted: false,
          companionOf: owner ? owner.id : null, canControl: false, blocked: false, coHost: false, ...(device ? permissions.get(device) : null) };
        members.set(me.id, me);
        send(ws, { type: 'welcome', id: owner ? owner.id : me.id, companion: Boolean(owner), isHost: owner ? owner.isHost : me.isHost,
          media, playback, autoStart, subtitles, settings, members: memberList(), chat, serverTime: Date.now() });
        if (manages(me) && removed.length) sendRemoved();
        broadcastMembers();
        if (owner) return systemMsg(`${name} opened the video in Chrome`);
        systemMsg(`${name} joined${client === 'extension' ? ' from the browser' : ''}`);
        return;
      }
      if (members.get(me.id) === me) handle(me, msg);
    });

    ws.on('close', () => {
      clearTimeout(authTimer);
      if (!me) return;
      drop(me, me.companionOf ? null : `${me.name} left`);
    });
  }

  function handle(me, msg) {
    if (['control', 'load'].includes(msg.type) && !canControl(me)) {
      send(me.ws, { type: 'error', code: 'locked', text: LOCKED });
      // Put their player back where the room is.
      if (msg.type === 'control') send(me.ws, { type: 'playback', playback, by: 'Couchline', action: 'revert', autoStart });
      return;
    }
    switch (msg.type) {
      case 'ping':
        return send(me.ws, { type: 'pong', t: msg.t, serverTime: Date.now() });

      case 'control': {
        const pos = Number(msg.position);
        if (!Number.isFinite(pos) || pos < 0 || !media) return;
        if (msg.action === 'play') playback = { playing: true, position: pos, updatedAt: Date.now() };
        else if (msg.action === 'pause') playback = { playing: false, position: pos, updatedAt: Date.now() };
        else if (msg.action === 'seek') playback = { playing: playback.playing, position: pos, updatedAt: Date.now() };
        else return;
        autoStart = false; // someone took control
        clearTimeout(autoStartFallback);
        // Skipping while everyone waits for someone: keep waiting, or it would never start again.
        if (msg.action !== 'seek' || !bufferPause) clearBufferPause();
        return broadcast({ type: 'playback', playback, by: me.name, action: msg.action, autoStart });
      }

      case 'load': {
        let url = String(msg.url || '').trim();
        if (!/^https?:\/\//i.test(url) || url.length > 4096) return send(me.ws, { type: 'error', text: 'That doesn\'t look like a valid http(s) link.' });
        const kind = detectKind(url);
        if (kind === 'netflix') {
          const id = netflixId(url);
          if (!id) return send(me.ws, { type: 'error', text: 'Open the Netflix title so the link has /watch/ in it, then share that.' });
          url = `https://www.netflix.com/watch/${id}`;
        }
        // Netflix and YouTube can't be relayed; everyone plays them on their own.
        const shared = Boolean(msg.shared) && kind !== 'youtube' && kind !== 'netflix';
        if (shared && !me.isHost) return send(me.ws, { type: 'error', text: 'Only the host can share a stream from their computer.' });
        version += 1;
        const quality = shared && kind === 'stremio' && QUALITIES[msg.quality] ? Number(msg.quality) : null;
        const title = String(msg.title || '').trim().slice(0, 120) ||
          ({ youtube: 'YouTube video', netflix: 'Netflix' }[kind] || 'Video');
        sourceUrl = shared ? url : null;
        media = shared
          ? { version, kind, title, shared: true, path: `/media/${secret}/${version}`,
              // Stremio's converter needs the original link; it only works on the host's machine.
              ...(kind === 'stremio' ? { sourceUrl: url, quality } : {}) }
          : { version, kind, title, shared: false, url };
        playback = { playing: false, position: 0, updatedAt: Date.now() };
        autoStart = msg.autoStart !== false;
        subtitles = [];
        subTexts.clear();
        // Until each person reports otherwise, assume everyone will play the new video,
        // so auto-start doesn't fire before the others have even heard about it.
        for (const m of members.values()) { m.ready = false; m.buffering = false; m.watching = true; m.pauses = []; }
        clearTimeout(autoStartFallback);
        clearBufferPause();
        if (autoStart) autoStartFallback = setTimeout(() => maybeAutoStart(true), AUTO_START_MAX_WAIT);
        broadcast({ type: 'media', media, playback, by: me.name, autoStart, subtitles });
        broadcastMembers();
        return systemMsg(`${me.name} loaded "${title}"${shared ? ' (streaming from the host)' : ''}${quality ? ` at ${QUALITIES[quality]}` : ''}`);
      }

      // Host gives one person control, or takes it away. Locked: picks who can.
      // Unlocked: blocks (or unblocks) just this person.
      case 'grant-control': {
        if (!manages(me)) return send(me.ws, { type: 'error', text: 'Only the host can give control.' });
        const target = members.get(String(msg.id));
        if (!target || !canManage(me, target)) return;
        const allow = Boolean(msg.allow);
        if (settings.hostOnly) target.canControl = allow; else target.blocked = !allow;
        remember(target);
        broadcastMembers();
        return systemMsg(allow ? `${me.name} gave ${target.name} control.` : `${me.name} took back control from ${target.name}.`);
      }

      case 'co-host': {
        if (!ownerOf(me).isHost) return send(me.ws, { type: 'error', text: 'Only the main host can choose co-hosts.' });
        const target = members.get(String(msg.id));
        if (!target || !canManage(me, target) || target.coHost === Boolean(msg.allow)) return;
        target.coHost = Boolean(msg.allow);
        if (target.coHost) target.blocked = false;
        remember(target);
        broadcastMembers();
        if (target.coHost) sendRemoved(); else send(target.ws, { type: 'removed-list', removed: [] });
        return systemMsg(target.coHost ? `${me.name} made ${target.name} a co-host.` : `${target.name} is no longer a co-host.`);
      }

      // Host removes someone, along with their Chrome tab. They can't rejoin
      // from the same app or browser until the host lets them back in.
      case 'remove': {
        if (!manages(me)) return send(me.ws, { type: 'error', text: 'Only the host can remove people.' });
        const target = members.get(String(msg.id));
        if (!target || !canManage(me, target)) return;
        target.coHost = false; // not one any more if they're let back in
        remember(target);
        const out = [...members.values()].filter((m) => m === target || m.companionOf === target.id || (target.device && m.device === target.device && !ownerOf(m).isHost));
        removed.push({ id: nextRemovedId++, name: target.name, devices: new Set(out.map((m) => m.device).filter(Boolean)) });
        // Their tab first, so it isn't left in the room as a person of its own.
        for (const m of out.sort((a, b) => Boolean(b.companionOf) - Boolean(a.companionOf))) {
          drop(m, m === target ? `${me.name} removed ${target.name} from the room.` : null);
          turnAway(m.ws);
        }
        return sendRemoved();
      }

      case 'let-back': {
        if (!manages(me)) return send(me.ws, { type: 'error', text: 'Only the host can let people back in.' });
        const i = removed.findIndex((r) => r.id === Number(msg.id));
        if (i < 0) return;
        if (msg.allow === false) { // "No" to someone asking: they can't keep asking
          clearTimeout(removed[i].asking);
          Object.assign(removed[i], { asking: null, declined: true });
          return sendRemoved();
        }
        const [r] = removed.splice(i, 1);
        clearTimeout(r.asking);
        sendRemoved();
        return systemMsg(`${me.name} let ${r.name} back in.${r.asking ? '' : ' They can use the same invite link.'}`);
      }

      // A one-time code so this person's Chrome extension can join as them.
      case 'pair-code': {
        if (me.companionOf || me.client !== 'app') return;
        const code = token(12);
        pairCodes.set(code, { memberId: me.id, expires: Date.now() + PAIR_TTL });
        return send(me.ws, { type: 'pair-code', code });
      }

      // Host changes the quality of a shared Stremio stream: everyone reloads
      // it from Stremio's converter at the new size, from the same moment.
      case 'quality': {
        if (!me.isHost) return send(me.ws, { type: 'error', text: 'Only the host can change the quality.' });
        if (media?.kind !== 'stremio' || !media.shared) return;
        const quality = QUALITIES[msg.quality] ? Number(msg.quality) : null;
        if (quality === (media.quality || null)) return;
        version += 1;
        media = { ...media, version, path: `/media/${secret}/${version}`, quality };
        playback = { playing: false, position: positionNow(), updatedAt: Date.now() };
        autoStart = true;
        for (const m of members.values()) { m.ready = false; m.buffering = false; m.pauses = []; }
        clearTimeout(autoStartFallback);
        clearBufferPause();
        autoStartFallback = setTimeout(() => maybeAutoStart(true), AUTO_START_MAX_WAIT);
        broadcast({ type: 'media', media, playback, by: me.name, autoStart, subtitles });
        broadcastMembers();
        return systemMsg(`${me.name} switched to ${quality ? QUALITIES[quality] : 'original quality'}. Picking up where you were…`);
      }

      case 'settings': {
        if (!canControl(me)) return send(me.ws, { type: 'error', code: 'locked', text: LOCKED });
        if (typeof msg.hostOnly === 'boolean' && msg.hostOnly !== settings.hostOnly) {
          if (!manages(me)) return send(me.ws, { type: 'error', text: 'Only the host can lock the controls.' });
          settings.hostOnly = msg.hostOnly;
          broadcast({ type: 'settings', settings, by: me.name });
          return systemMsg(settings.hostOnly ? `${me.name} locked the controls: only the host and people they pick can play, pause or skip.` : `${me.name} unlocked the controls: anyone can play, pause or skip.`);
        }
        if (typeof msg.waitForBuffering === 'boolean' && msg.waitForBuffering !== settings.waitForBuffering) {
          settings.waitForBuffering = msg.waitForBuffering;
          if (!settings.waitForBuffering && bufferPause) resumeAfterBuffering(false);
          broadcast({ type: 'settings', settings, by: me.name });
          systemMsg(`${me.name} turned ${settings.waitForBuffering ? 'on' : 'off'} "Pause for anyone buffering".`);
        }
        return;
      }

      case 'sub-add': {
        // Someone added subtitles for the current video. Either a web link
        // (everyone downloads it) or the file's text (served from the room).
        if (!media || media.kind === 'netflix') return;
        const id = nextSubId++;
        const label = String(msg.label || 'Subtitles').trim().slice(0, 80) || 'Subtitles';
        const lang = String(msg.lang || '').trim().slice(0, 8);
        let entry;
        if (typeof msg.text === 'string') {
          if (!msg.text.trim() || msg.text.length > 2.5 * 1024 * 1024) return send(me.ws, { type: 'error', text: 'That subtitle file is empty or too big.' });
          subTexts.set(id, msg.text);
          entry = { id, label, lang, by: me.name, path: `/subs/${secret}/${id}` };
        } else if (/^https?:\/\//i.test(String(msg.url || '')) && String(msg.url).length < 2048) {
          entry = { id, label, lang, by: me.name, url: String(msg.url) };
        } else return;
        if (subtitles.length >= 30) { const old = subtitles.shift(); subTexts.delete(old.id); }
        subtitles.push(entry);
        broadcast({ type: 'subs', subtitles, added: entry });
        return systemMsg(`${me.name} added subtitles: ${label}`);
      }

      case 'chat': {
        const text = String(msg.text || '').trim().slice(0, 500);
        if (!text) return;
        const entry = { type: 'chat', id: ++chatSeq, from: me.id, name: me.name, text, ts: Date.now() };
        chat.push(entry); if (chat.length > MAX_CHAT) chat.shift();
        return broadcast(entry);
      }

      case 'status':
        me.ready = Boolean(msg.ready);
        me.buffering = Boolean(msg.buffering);
        me.watching = Boolean(msg.watching);
        me.net = cleanNet(msg.net);
        broadcastMembers();
        maybeAutoStart();
        return checkBuffering();

      case 'voice': {
        const wasOn = me.voice;
        me.voice = Boolean(msg.on);
        me.muted = Boolean(msg.muted);
        if (me.voice && !wasOn) {
          const peers = [...members.values()].filter((m) => m.voice && m.id !== me.id).map((m) => m.id);
          send(me.ws, { type: 'voice-peers', peers });
        }
        return broadcastMembers();
      }

      case 'signal': {
        const target = members.get(String(msg.to));
        if (target && msg.data) send(target.ws, { type: 'signal', from: me.id, data: msg.data });
        return;
      }
    }
  }

  return {
    secret,
    hostToken,
    get port() { return server.address()?.port; },
    listen(port = 0) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => resolve(server.address().port));
      });
    },
    close() {
      for (const m of members.values()) m.ws.close(4000, 'room closed');
      wss.close();
      return new Promise((r) => server.close(() => r()));
    },
  };
}
