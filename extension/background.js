// The extension's single connection to the Couchline room, shared by:
//   - the toolbar popup and Netflix/YouTube tabs (they get room-state snapshots)
//   - the player tab (gets the raw room messages, like the desktop app does)
// Several tabs can report playback status; we merge them into one status for
// "you" in the room, and clean up when a tab closes.
//
// Chrome keeps an extension service worker alive while its WebSocket is
// active (we ping every 5s). Join details are saved so we can reconnect if
// Chrome restarts the worker anyway.

import { checkRoom, ENDED_MESSAGE } from './lib/roomcheck.js';

const ports = new Set();
const room = {
  invite: null,     // { base, secret }
  name: null,
  status: 'idle',   // idle | connecting | connected | reconnecting | error
  error: null,
  myId: null,
  isHost: false,
  members: [],
  media: null,
  playback: null,
  autoStart: false,
  subtitles: [],
  chat: [],
  clock: { samples: [], offset: 0 },
};
let ws = null;
let pingTimer = null;
let retryDelay = 1000;
let wantConnected = false;
let lastSentStatus = '';
let joinSeq = 0; // a newer join cancels an older one still in progress
let lastAlive = 0; // last time anything arrived from the room
let failures = 0; // reconnect attempts in a row without getting back in
let everConnected = false; // been in this room at least once (vs. still joining)
// Chrome stops an idle extension worker (e.g. while retrying a dead room) and
// starts it again later, which would reset these counters. Keep them in session
// storage so retries still add up and we eventually give up.
const sessionStore = chrome.storage.session || chrome.storage.local;
const saveRetryState = () => sessionStore.set({ failures, everConnected }).catch(() => {});

export function parseInvite(text) {
  try {
    const u = new URL(String(text).trim());
    const m = u.pathname.match(/\/join\/([\w-]+)/);
    return m ? { base: u.origin, secret: m[1] } : null;
  } catch { return null; }
}

function snapshot() {
  const { invite, name, status, error, myId, members, media, playback, autoStart, subtitles, chat, clock } = room;
  return {
    joined: Boolean(invite), base: invite?.base, secret: invite?.secret, name, status, error, myId, members, media,
    playback, autoStart, subtitles, chat, clockOffset: clock.offset, // the room's whole chat (it keeps up to 500)
  };
}

// What the desktop app would have received as "welcome" when connecting.
function welcome() {
  return {
    type: 'welcome', id: room.myId, isHost: room.isHost, media: room.media, playback: room.playback,
    autoStart: room.autoStart, subtitles: room.subtitles, members: room.members, chat: room.chat,
    serverTime: Date.now() + room.clock.offset,
  };
}

function emit(extra) {
  const msg = { type: 'state', state: snapshot(), ...extra };
  for (const p of ports) if (p.kind !== 'player') { try { p.postMessage(msg); } catch {} }
}
function emitRaw(msg) {
  for (const p of ports) if (p.kind === 'player' && p.opened) { try { p.postMessage({ type: 'raw', msg }); } catch {} }
}
function openPlayers() {
  for (const p of ports) {
    if (p.kind === 'player' && !p.opened && room.status === 'connected') {
      p.opened = true;
      try { p.postMessage({ type: 'raw-open', welcome: welcome() }); } catch {}
    }
  }
}
// all: also tell player tabs still waiting to get in (used when leaving for good).
function closePlayers(code, all = false) {
  for (const p of ports) {
    if (p.kind !== 'player' || (!p.opened && !all)) continue;
    p.opened = false;
    try { p.postMessage({ type: 'raw-close', code }); } catch {}
  }
}

function sendRoom(msg) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

// Merge the status reported by each tab: watching if any tab is, ready only if
// every watching tab is ready, buffering if any is.
function syncStatus() {
  const reports = [...ports].map((p) => p.status).filter(Boolean);
  const watching = reports.filter((r) => r.watching);
  const merged = {
    watching: watching.length > 0,
    ready: watching.length > 0 && watching.every((r) => r.ready),
    buffering: watching.some((r) => r.buffering),
  };
  const net = watching.find((r) => r.net)?.net; // download speed, from the Couchline player tab
  if (net) merged.net = net;
  const key = JSON.stringify(merged);
  if (key === lastSentStatus || room.status !== 'connected') return;
  lastSentStatus = key;
  sendRoom({ type: 'status', ...merged });
}

function sampleClock(t0, serverTime) {
  const t1 = Date.now();
  const s = room.clock.samples;
  s.push({ rtt: t1 - t0, offset: serverTime - (t0 + t1) / 2 });
  if (s.length > 10) s.shift();
  room.clock.offset = s.reduce((a, b) => (b.rtt < a.rtt ? b : a)).offset;
}

function connect() {
  if (!room.invite) return;
  console.debug('[couchline] connect', room.invite.base, 'join#', joinSeq);
  clearInterval(pingTimer);
  try { ws?.close(); } catch {}
  room.status = room.status === 'connected' ? 'reconnecting' : 'connecting';
  emit();
  const socket = new WebSocket(room.invite.base.replace(/^http/, 'ws') + '/ws');
  ws = socket;
  socket.onopen = () => {
    // Replaced while connecting (e.g. you switched rooms): never say hello.
    if (ws !== socket) { try { socket.close(); } catch {} return; }
    retryDelay = 1000;
    socket.send(JSON.stringify({ type: 'hello', key: room.invite.secret, name: room.name, client: 'extension', ...(room.pair ? { pair: room.pair } : {}) }));
    let n = 0;
    lastAlive = Date.now();
    const ping = () => sendRoom({ type: 'ping', t: Date.now() });
    const burst = setInterval(() => { ping(); if (++n >= 5) clearInterval(burst); }, 250);
    // The room went quiet (host gone but the link still looks open): treat it as lost.
    pingTimer = setInterval(() => {
      if (Date.now() - lastAlive > 15000) { const h = socket.onclose; socket.onclose = null; try { socket.close(); } catch {} h?.({ code: 1006 }); return; }
      ping();
    }, 5000);
  };
  socket.onmessage = (e) => {
    if (ws !== socket) return;
    lastAlive = Date.now();
    let msg; try { msg = JSON.parse(e.data); } catch { return; }
    switch (msg.type) {
      case 'welcome':
        failures = 0;
        everConnected = true;
        saveRetryState();
        room.status = 'connected'; room.error = null;
        room.myId = msg.id; room.isHost = msg.isHost; room.members = msg.members; room.media = msg.media;
        room.playback = msg.playback; room.autoStart = Boolean(msg.autoStart); room.chat = msg.chat;
        room.subtitles = msg.subtitles || [];
        sampleClock(Date.now() - 1, msg.serverTime);
        lastSentStatus = '';
        syncStatus();
        openPlayers();
        emitRaw(msg);
        return emit();
      case 'pong':
        sampleClock(msg.t, msg.serverTime);
        return emitRaw(msg);
      case 'members': room.members = msg.members; emitRaw(msg); return emit();
      case 'media':
        room.media = msg.media; room.playback = msg.playback; room.autoStart = Boolean(msg.autoStart);
        room.subtitles = msg.subtitles || [];
        // New video: forget what each tab reported for the old one; they report again.
        for (const p of ports) p.status = null;
        lastSentStatus = '';
        syncStatus();
        emitRaw(msg);
        return emit({ event: 'media', by: msg.by });
      case 'playback':
        room.playback = msg.playback; room.autoStart = Boolean(msg.autoStart);
        emitRaw(msg);
        return emit({ event: 'playback', by: msg.by, action: msg.action });
      case 'subs': room.subtitles = msg.subtitles || []; emitRaw(msg); return emit();
      case 'chat':
        room.chat.push(msg); if (room.chat.length > 500) room.chat.shift();
        emitRaw(msg);
        return emit({ event: 'chat' });
      case 'error': emitRaw(msg); return emit({ event: 'error', text: msg.text });
      default: return emitRaw(msg); // voice signalling etc. (player tab only)
    }
  };
  socket.onclose = (e) => {
    if (ws !== socket) return;
    clearInterval(pingTimer);
    closePlayers(e.code);
    if (!wantConnected) return;
    if (e.code === 4003 || e.code === 4000) {
      const error = e.code === 4003 ? 'That invite link is not valid (or the room was restarted).' : 'The host closed the room.';
      return leave(error);
    }
    // Several failed attempts in a row (about a minute): the room is most likely gone.
    // About a minute once you've been in; ~3 minutes on first join (new invite
    // links can take a little while to start working).
    failures += 1;
    saveRetryState();
    checkRoom(room.invite.base, room.invite.secret).then((r) => {
      if (r === 'ended' && wantConnected && ws === socket && room.status !== 'connected') leave(ENDED_MESSAGE);
    });
    if (failures >= (everConnected ? 6 : 20)) {
      return leave(everConnected ? 'Lost the connection to the room. The host may have closed it, or their internet dropped.'
        : 'Couldn\'t reach the room. Check the invite link, or ask the host whether their Couchline app is still open.');
    }
    room.status = 'reconnecting';
    emit();
    setTimeout(() => { if (wantConnected && ws === socket) connect(); }, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 10000);
  };
}

async function join(inviteText, name, { restoring = false, pair = null } = {}) {
  const invite = parseInvite(inviteText);
  console.debug('[couchline] join', invite?.base, 'current', room.invite?.base, 'wantConnected', wantConnected);
  if (!invite) { room.error = 'Paste the full invite link from the Couchline app.'; room.status = 'error'; emit(); return; }
  // Already in this room: nothing to do (don't drop and rejoin).
  if (room.invite && room.invite.base === invite.base && room.invite.secret === invite.secret && wantConnected) {
    if (name && name !== room.name) { room.name = String(name).trim().slice(0, 24) || room.name; }
    return;
  }
  // Switching to a different room: open player tabs still belong to the old
  // one (its links, its video), so make them reload into the new room.
  if (room.invite && (room.invite.base !== invite.base || room.invite.secret !== invite.secret)) {
    for (const p of ports) {
      p.status = null;
      if (p.kind === 'player') { p.opened = false; try { p.postMessage({ type: 'reload' }); } catch {} }
    }
    lastSentStatus = '';
  }
  // pair: joining as the same person as their Couchline app ("Watch in Chrome").
  Object.assign(room, { invite, pair: pair || null, name: String(name || 'Guest').trim().slice(0, 24) || 'Guest', error: null, chat: [], members: [], media: null, playback: null, subtitles: [] });
  // A closed room's link: say so straight away instead of trying to connect.
  if ((await checkRoom(invite.base, invite.secret)) === 'ended') {
    if (!restoring || room.invite?.secret === invite.secret) return leave(ENDED_MESSAGE, invite);
    return;
  }
  wantConnected = true;
  if (restoring) {
    const s = await sessionStore.get(['failures', 'everConnected']).catch(() => ({}));
    failures = s.failures || 0;
    everConnected = Boolean(s.everConnected);
  } else {
    failures = 0;
    everConnected = false;
    saveRetryState();
  }
  const seq = ++joinSeq;
  await chrome.storage.local.set({ invite: inviteText.trim(), name: room.name, joined: true, pair: room.pair });
  if (seq !== joinSeq) return; // a newer join happened meanwhile
  connect();
}

async function leave(error = null, attempted = null) {
  wantConnected = false;
  joinSeq++;
  clearInterval(pingTimer);
  // 4000 room closed · 4001 gave up on a lost connection · 4002 the room no longer exists
  closePlayers(error === ENDED_MESSAGE ? 4002 : error && /Lost the connection|Couldn't reach/.test(error) ? 4001 : 4000, true);
  try { ws?.close(); } catch {}
  ws = null;
  Object.assign(room, { invite: null, status: error ? 'error' : 'idle', error, myId: null, isHost: false, members: [], media: null, playback: null, subtitles: [], chat: [] });
  void attempted;
  await chrome.storage.local.set({ joined: false });
  emit();
}

chrome.runtime.onConnect.addListener((port) => {
  port.kind = port.name; // 'popup' | 'netflix' | 'youtube' | 'player'
  ports.add(port);
  if (port.kind === 'player') openPlayers();
  else port.postMessage({ type: 'state', state: snapshot() });

  port.onDisconnect.addListener(() => {
    ports.delete(port);
    if (port.status) syncStatus();
    // The player tab was in the voice call: tell the room we left it.
    if (port.inVoice) sendRoom({ type: 'voice', on: false, muted: false });
  });
  port.onMessage.addListener((msg) => {
    if (msg.type === 'join') join(msg.invite, msg.name);
    else if (msg.type === 'leave') leave();
    else if (msg.type === 'send' && msg.msg) {
      const m = msg.msg;
      if (m.type === 'status') { port.status = { watching: Boolean(m.watching), ready: Boolean(m.ready), buffering: Boolean(m.buffering), net: m.net || null }; return syncStatus(); }
      if (m.type === 'voice') port.inVoice = Boolean(m.on);
      sendRoom(m);
    }
  });
});

// From an invite page: join the room and open the player tab.
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type !== 'join-and-open') return;
  (async () => {
    await join(msg.invite, msg.name, { pair: msg.pair || null });
    if (room.status === 'error') return reply({ error: room.error });
    if (msg.pair) {
      // From the app's "Watch in Chrome": go straight to the Netflix/YouTube tab.
      for (let i = 0; i < 30 && !room.media; i++) await new Promise((r) => setTimeout(r, 200));
      if (room.media?.url && ['netflix', 'youtube'].includes(room.media.kind)) {
        await chrome.tabs.create({ url: room.media.url });
        return reply({ ok: true, opened: 'media' });
      }
    }
    await chrome.tabs.create({ url: chrome.runtime.getURL('player.html') });
    reply({ ok: true });
  })();
  return true; // reply asynchronously
});

// Restore the room after Chrome restarts the service worker.
chrome.storage.local.get(['invite', 'name', 'joined', 'pair']).then((s) => {
  if (s.joined && s.invite && !room.invite) join(s.invite, s.name, { restoring: true, pair: s.pair || null });
});
