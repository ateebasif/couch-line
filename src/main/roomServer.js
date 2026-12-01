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
  <div id="couchline-join" style="width:100%"></div>
  <div class="opt"><b>Have the Couchline app?</b><p>Open it, choose <b>Join a room</b> and paste this page's link.</p></div>
  <div class="opt" id="couchline-ext-hint"><b>Want to join from Chrome?</b><p>Install the Couchline extension, then reload this page.</p></div>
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
  const settings = { waitForBuffering: true }; // pause everyone while someone's video is loading
  let bufferPause = null;   // { names, since } while the room is paused for someone buffering
  let bufferTimer = null;
  let bufferGiveUp = null;
  const BUFFER_GRACE = 2000;     // ignore short hiccups (e.g. right after a seek)
  const BUFFER_MAX_WAIT = 60000; // then carry on without them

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
        bufferGiveUp = setTimeout(() => resumeAfterBuffering(true), BUFFER_MAX_WAIT);
      }, BUFFER_GRACE);
      return;
    }
    if (!slow.length && players.every((m) => m.ready)) resumeAfterBuffering(false);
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
      return res.end(JSON.stringify(exists ? { exists: true, people: members.size, title: media?.title || null } : { exists: false }));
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
  const memberList = () => [...members.values()].map(({ id, name, client, isHost, ready, buffering, watching, voice, muted }) =>
    ({ id, name, client, isHost, ready, buffering, watching, voice, muted }));
  const broadcastMembers = () => broadcast({ type: 'members', members: memberList() });
  let chatSeq = 0; // every message gets an increasing id, so clients can tell what's new
  const systemMsg = (text) => {
    const msg = { type: 'chat', id: ++chatSeq, system: true, text, ts: Date.now() };
    chat.push(msg); if (chat.length > MAX_CHAT) chat.shift();
    broadcast(msg);
  };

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
        const name = String(msg.name || 'Guest').trim().slice(0, 24) || 'Guest';
        const client = msg.client === 'extension' ? 'extension' : 'app';
        me = { id: String(nextId++), name, client, ws, isHost: msg.hostToken === hostToken, ready: false, buffering: false, watching: false, voice: false, muted: false };
        members.set(me.id, me);
        send(ws, { type: 'welcome', id: me.id, isHost: me.isHost, media, playback, autoStart, subtitles, settings, members: memberList(), chat, serverTime: Date.now() });
        broadcastMembers();
        systemMsg(`${name} joined${client === 'extension' ? ' from the browser' : ''}`);
        return;
      }
      handle(me, msg);
    });

    ws.on('close', () => {
      clearTimeout(authTimer);
      if (!me) return;
      members.delete(me.id);
      broadcastMembers();
      systemMsg(`${me.name} left`);
      maybeAutoStart(); // the one we were waiting for may have left
      checkBuffering();
    });
  }

  function handle(me, msg) {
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
        clearBufferPause();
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
        const title = String(msg.title || '').trim().slice(0, 120) ||
          ({ youtube: 'YouTube video', netflix: 'Netflix' }[kind] || 'Video');
        sourceUrl = shared ? url : null;
        media = shared
          ? { version, kind, title, shared: true, path: `/media/${secret}/${version}`,
              // Stremio's converter needs the original link; it only works on the host's machine.
              ...(kind === 'stremio' ? { sourceUrl: url } : {}) }
          : { version, kind, title, shared: false, url };
        playback = { playing: false, position: 0, updatedAt: Date.now() };
        autoStart = msg.autoStart !== false;
        subtitles = [];
        subTexts.clear();
        // Until each person reports otherwise, assume everyone will play the new video,
        // so auto-start doesn't fire before the others have even heard about it.
        for (const m of members.values()) { m.ready = false; m.buffering = false; m.watching = true; }
        clearTimeout(autoStartFallback);
        clearBufferPause();
        if (autoStart) autoStartFallback = setTimeout(() => maybeAutoStart(true), AUTO_START_MAX_WAIT);
        broadcast({ type: 'media', media, playback, by: me.name, autoStart, subtitles });
        broadcastMembers();
        return systemMsg(`${me.name} loaded "${title}"${shared ? ' (streaming from the host)' : ''}`);
      }

      case 'settings': {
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
