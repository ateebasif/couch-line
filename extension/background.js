// The extension's single connection to the Couchline room, shared by:
//   - the toolbar popup and Netflix/YouTube tabs (they get room-state snapshots)
//   - the player tab (gets the raw room messages, like the desktop app does)
// Several tabs can report playback status; we merge them into one status for
// "you" in the room, and clean up when a tab closes.
//
// Chrome keeps an extension service worker alive while its WebSocket is
// active (we ping every 5s). Join details are saved so we can reconnect if
// Chrome restarts the worker anyway.

import { checkRoom, ENDED_MESSAGE, REMOVED_MESSAGE } from './lib/roomcheck.js';

const ports = new Set();
const room = {
  invite: null,     // { base, secret }
  name: null,
  status: 'idle',   // idle | connecting | connected | reconnecting | error
  error: null,
  myId: null,
  isHost: false,
  closedFrom: null,  // the room we left by closing its last tab: { base, secret, name }
  removedFrom: null, // the room the host removed us from: { base, secret, name }
  members: [],
  media: null,
  playback: null,
  autoStart: false,
  subtitles: [],
  settings: null,   // room-wide settings (who controls playback…)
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

// A Couchline player tab is playing the room's YouTube video itself (unless it
// asked for a YouTube tab), so YouTube tabs shouldn't play it as well.
function youTubeInPlayer() {
  return room.media?.kind === 'youtube' && [...ports].some((p) => p.kind === 'player' && !p.side && p.opened && p.youTubeTab !== room.media.version);
}

function snapshot() {
  const { invite, name, status, error, myId, members, media, playback, autoStart, subtitles, chat, clock } = room;
  return {
    joined: Boolean(invite), base: invite?.base, secret: invite?.secret, name, status, error, removedFrom: room.removedFrom, closedFrom: room.closedFrom, myId, members, media,
    settings: room.settings || null, waiting: Boolean(room.waiting), playback, autoStart, subtitles, chat, clockOffset: clock.offset, // the room's whole chat (it keeps up to 500)
    youTubeInPlayer: youTubeInPlayer(),
    netflixTab: [...ports].some((p) => p.kind === 'netflix'), // a Netflix tab we can control
    canOpenSide: Boolean(chrome.sidePanel?.open) && !room.pair && ![...ports].some((p) => p.side), // chat beside Netflix
  };
}

// What the desktop app would have received as "welcome" when connecting.
function welcome() {
  return {
    type: 'welcome', id: room.myId, isHost: room.isHost, media: room.media, playback: room.playback,
    autoStart: room.autoStart, subtitles: room.subtitles, ...(room.settings ? { settings: room.settings } : {}), members: room.members, chat: room.chat,
    serverTime: Date.now() + room.clock.offset,
  };
}

function emit(extra) {
  const msg = { type: 'state', state: snapshot(), ...extra };
  for (const p of ports) if (p.kind !== 'player') { try { p.postMessage({ ...msg, spare: isSpare(p), hadSide: Boolean(p.withSide) }); } catch {} }
}
function emitRaw(msg) {
  for (const p of ports) if (p.kind === 'player' && p.opened) { try { p.postMessage({ type: 'raw', msg }); } catch {} }
}
function openPlayers() {
  let opened = false;
  for (const p of ports) {
    if (p.kind === 'player' && !p.opened && room.status === 'connected') {
      p.opened = opened = true;
      try { p.postMessage({ type: 'raw-open', welcome: welcome() }); } catch {}
    }
  }
  if (opened) emit();
}
// all: also tell player tabs still waiting to get in (used when leaving for good).
function closePlayers(code, all = false) {
  for (const p of ports) {
    if (p.kind !== 'player' || (!p.opened && !all)) continue;
    p.opened = false;
    try { p.postMessage({ type: 'raw-close', code }); } catch {}
  }
}

// ---------- Netflix in the player's own tab ----------
// "Watch on Netflix" turns the player tab into the Netflix title, with the
// room beside it in the side panel. When the room moves on to something that
// isn't on Netflix, the tab turns back into the player.
let voiceCarry = null; // { muted, until }: rejoin voice from the page that takes over
function carryVoice() {
  const p = [...ports].find((x) => x.inVoice);
  if (p) voiceCarry = { muted: p.muted, until: Date.now() + 20000 };
}
async function takeVoice() {
  if (!voiceCarry) return null;
  // Wait for the old page to be out of the call; the room then introduces us to everyone again.
  for (let i = 0; i < 100 && [...ports].some((p) => p.inVoice); i++) await new Promise((r) => setTimeout(r, 100));
  const v = voiceCarry;
  voiceCarry = null;
  return v && Date.now() < v.until ? { muted: v.muted } : null;
}
function openSide(tabId) {
  chrome.sidePanel.setOptions({ tabId, path: 'player.html?side', enabled: true });
  return chrome.sidePanel.open({ tabId });
}
function backToPlayer() {
  if (!room.media || room.media.kind === 'netflix') return;
  if ([...ports].some((p) => p.kind === 'player' && !p.side)) return; // a player tab is already open
  const tabId = [...ports].find((p) => p.kind === 'netflix' && p.withSide)?.sender?.tab?.id;
  if (tabId == null) return;
  carryVoice();
  chrome.tabs.update(tabId, { url: chrome.runtime.getURL('player.html') })
    .then(() => chrome.sidePanel.setOptions({ tabId, enabled: false })).catch(() => {});
}
// Which tabs have the panel beside them (kept if Chrome restarts this worker).
const sideTabs = new Set();
const sideTabsLoaded = sessionStore.get('sideTabs').then((s) => { for (const id of s.sideTabs || []) sideTabs.add(id); markSide(); }).catch(() => {});
function markSide(tabId) {
  if (tabId != null) { sideTabs.add(tabId); sideTabsLoaded.then(() => sessionStore.set({ sideTabs: [...sideTabs] })); }
  for (const p of ports) if (p.kind === 'netflix') p.withSide = sideTabs.has(p.sender?.tab?.id);
}

// ---------- leaving when the last room tab is closed ----------
// The connection lives here, not in a tab, so closing the tabs wouldn't end it by
// itself. Room tabs: the player, the side panel, and Netflix/YouTube tabs that have
// played the room's video (they still count while you look for the next one).
const GONE_AFTER = 10000; // a refresh or a slow page change isn't leaving
const roomTabs = new Set();
let hadTab = false; // joined from the toolbar and nothing opened yet: don't leave
let goneTimer = null;
const isHere = () => [...ports].some((p) => p.kind === 'player' || roomTabs.has(p.sender?.tab?.id));
function checkHere() {
  if (isHere()) {
    clearTimeout(goneTimer); goneTimer = null;
    if (!hadTab) { hadTab = true; sessionStore.set({ hadTab }); }
  } else if (hadTab && wantConnected && !goneTimer) {
    goneTimer = setTimeout(async () => {
      goneTimer = null;
      if (isHere() || !wantConnected) return;
      const from = room.invite && !room.pair ? { ...room.invite, name: room.name } : null;
      await leave();
      room.closedFrom = from; // reopening the player goes straight back in
      emit();
    }, GONE_AFTER);
  }
}
function addRoomTab(id) {
  if (id == null || roomTabs.has(id)) return;
  roomTabs.add(id);
  sessionStore.set({ roomTabs: [...roomTabs] });
}

// ---------- one Netflix tab at a time ----------
// With two Netflix tabs open, only one follows and controls the room: the one
// you last looked at. Otherwise Chrome pausing the hidden one pauses everyone.
let lead = null;
const netflixId = (url) => url?.match(/\/watch\/(\d+)/)?.[1] || null;
function isSpare(p) { return p.kind === 'netflix' && Boolean(lead) && p !== lead; }
function pickLead(claimer = null) {
  const want = room.media?.kind === 'netflix' ? netflixId(room.media.url) : null;
  const onIt = (p) => p.kind === 'netflix' && Boolean(want) && p.titleId === want;
  const before = lead;
  if (lead && !ports.has(lead)) lead = null;
  if (claimer && onIt(claimer)) lead = claimer;
  // Not while the lead is on another title: it's just moving to the next episode.
  else if (!lead || !lead.titleId) lead = [...ports].find(onIt) || lead;
  if (lead !== before) emit();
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

// Random id for this browser, so the host's choices about you survive a reconnect.
let device = null;
async function loadDevice() {
  if (device) return;
  const s = await chrome.storage.local.get('device').catch(() => ({}));
  device = s.device || crypto.randomUUID();
  if (!s.device) await chrome.storage.local.set({ device }).catch(() => {});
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
    socket.send(JSON.stringify({ type: 'hello', key: room.invite.secret, name: room.name, client: 'extension', device, ...(room.pair ? { pair: room.pair } : {}) }));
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
        room.settings = msg.settings || null;
        room.waiting = false;
        sampleClock(Date.now() - 1, msg.serverTime);
        lastSentStatus = '';
        syncStatus();
        openPlayers();
        emitRaw(msg);
        return emit();
      case 'pong':
        sampleClock(msg.t, msg.serverTime);
        return emitRaw(msg);
      case 'settings': room.settings = msg.settings; emitRaw(msg); return emit();
      case 'removed': return leave(REMOVED_MESSAGE);
      case 'members': room.members = msg.members; emitRaw(msg); return emit();
      case 'media':
        room.media = msg.media; room.playback = msg.playback; room.autoStart = Boolean(msg.autoStart);
        room.subtitles = msg.subtitles || [];
        // New video: forget what each tab reported for the old one; they report again.
        for (const p of ports) p.status = null;
        room.waiting = false;
        lastSentStatus = '';
        syncStatus();
        emitRaw(msg);
        emit({ event: 'media', by: msg.by });
        return backToPlayer();
      case 'playback':
        room.playback = msg.playback; room.autoStart = Boolean(msg.autoStart);
        // Paused until someone's video has loaded (skipping meanwhile doesn't end that).
        if (msg.action !== 'revert') room.waiting = !msg.playback.playing && (msg.reason === 'buffering' || (room.waiting && msg.action === 'seek'));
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
  // Already in this room: nothing to do (don't drop and rejoin). Except when the
  // app's "Watch in Chrome" asks this browser to become the same person as the app.
  const pairing = Boolean(pair) && pair !== room.pair;
  if (!pairing && room.invite && room.invite.base === invite.base && room.invite.secret === invite.secret && wantConnected) {
    if (name && name !== room.name) { room.name = String(name).trim().slice(0, 24) || room.name; }
    return;
  }
  // Switching to a different room: open player tabs still belong to the old
  // one (its links, its video), so make them reload into the new room.
  if (room.invite && (pairing || room.invite.base !== invite.base || room.invite.secret !== invite.secret)) {
    for (const p of ports) {
      p.status = null;
      if (p.kind === 'player') { p.opened = false; try { p.postMessage({ type: 'reload' }); } catch {} }
    }
    lastSentStatus = '';
  }
  // pair: joining as the same person as their Couchline app ("Watch in Chrome").
  Object.assign(room, { invite, pair: pair || null, name: String(name || 'Guest').trim().slice(0, 24) || 'Guest', error: null, removedFrom: null, closedFrom: null, chat: [], members: [], media: null, playback: null, subtitles: [] });
  // A closed room's link: say so straight away instead of trying to connect.
  if ((await checkRoom(invite.base, invite.secret)) === 'ended') {
    if (!restoring || room.invite?.secret === invite.secret) return leave(ENDED_MESSAGE, invite);
    return;
  }
  wantConnected = true;
  if (restoring) {
    const s = await sessionStore.get(['failures', 'everConnected', 'hadTab', 'roomTabs']).catch(() => ({}));
    // Nothing stored: Chrome or the extension was restarted, so the tabs may well be gone.
    hadTab = s.hadTab ?? true;
    for (const id of s.roomTabs || []) roomTabs.add(id);
    failures = s.failures || 0;
    everConnected = Boolean(s.everConnected);
  } else {
    failures = 0;
    everConnected = false;
    saveRetryState();
    hadTab = false;
    roomTabs.clear();
    sessionStore.set({ hadTab, roomTabs: [] });
  }
  clearTimeout(goneTimer); goneTimer = null;
  checkHere();
  const seq = ++joinSeq;
  await chrome.storage.local.set({ invite: inviteText.trim(), name: room.name, joined: true, pair: room.pair });
  await loadDevice();
  if (seq !== joinSeq) return; // a newer join happened meanwhile
  connect();
}

async function leave(error = null, attempted = null) {
  const from = error === REMOVED_MESSAGE && room.invite ? { ...room.invite, name: room.name } : null;
  wantConnected = false;
  joinSeq++;
  clearInterval(pingTimer);
  // 4000 room closed · 4001 gave up on a lost connection · 4002 the room no longer exists
  // 4005 the host removed you
  closePlayers(error === REMOVED_MESSAGE ? 4005 : error === ENDED_MESSAGE ? 4002 : error && /Lost the connection|Couldn't reach/.test(error) ? 4001 : 4000, true);
  try { ws?.close(); } catch {}
  ws = null;
  Object.assign(room, { invite: null, status: error ? 'error' : 'idle', error, myId: null, isHost: false, members: [], media: null, playback: null, subtitles: [], chat: [] });
  void attempted;
  room.removedFrom = from;
  await chrome.storage.local.set({ joined: false });
  emit();
}

chrome.runtime.onConnect.addListener((port) => {
  port.side = port.name === 'player-side'; // the player without video, in the side panel
  port.kind = port.side ? 'player' : port.name; // 'popup' | 'netflix' | 'youtube' | 'player'
  ports.add(port);
  if (port.kind === 'netflix') markSide();
  checkHere();
  if (port.kind === 'player') openPlayers();
  else port.postMessage({ type: 'state', spare: isSpare(port), hadSide: Boolean(port.withSide), state: snapshot() });

  port.onDisconnect.addListener(() => {
    ports.delete(port);
    checkHere();
    if (port.status) syncStatus();
    if (port === lead) pickLead();
    if (port.kind === 'player') emit(); // a YouTube tab may take over
    // The player tab was in the voice call: tell the room we left it.
    if (port.inVoice) sendRoom({ type: 'voice', on: false, muted: false });
  });
  port.onMessage.addListener((msg) => {
    if (msg.type === 'join') join(msg.invite, msg.name);
    else if (msg.type === 'leave') leave();
    else if (msg.type === 'carry-voice') carryVoice();
    else if (msg.type === 'title') { port.titleId = msg.id; pickLead(msg.visible ? port : null); }
    else if (msg.type === 'netflix-here') {
      if (room.media?.kind !== 'netflix') return;
      markSide(msg.tabId);
      chrome.tabs.update(msg.tabId, { url: room.media.url });
    }
    else if (msg.type === 'youtube-tab') { if (port.youTubeTab !== msg.version) { port.youTubeTab = msg.version; emit(); } }
    else if (msg.type === 'send' && msg.msg) {
      const m = msg.msg;
      if (m.type === 'status') { port.status = { watching: Boolean(m.watching), ready: Boolean(m.ready), buffering: Boolean(m.buffering), net: m.net || null }; if (m.watching) { addRoomTab(port.sender?.tab?.id); checkHere(); } return syncStatus(); }
      if (m.type === 'voice') { port.inVoice = Boolean(m.on); port.muted = Boolean(m.muted); }
      sendRoom(m);
    }
  });
});

// From an invite page: join the room and open the player tab.
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg?.type === 'take-voice') { takeVoice().then(reply); return true; }
  // The floating panel on Netflix: put chat and voice beside the video.
  if (msg?.type === 'open-side' && sender.tab) { openSide(sender.tab.id).then(() => markSide(sender.tab.id), () => {}); return; }
  if (msg?.type !== 'join-and-open') return;
  // The invite page's tab becomes the player (or Netflix), so there's only one tab.
  const go = (url) => (sender.tab ? chrome.tabs.update(sender.tab.id, { url }) : chrome.tabs.create({ url }));
  // The room is watching Netflix: go straight there, with the room in the side
  // panel. It has to open right now, while Chrome still counts this as the click.
  const tabId = sender.tab?.id;
  const side = msg.netflix && !msg.pair && tabId != null && chrome.sidePanel?.open ? openSide(tabId).then(() => true, () => false) : null;
  const closeSide = () => chrome.sidePanel.setOptions({ tabId, enabled: false }).catch(() => {});
  (async () => {
    await join(msg.invite, msg.name, { pair: msg.pair || null });
    if (room.status === 'error') { if (side) closeSide(); return reply({ error: room.error }); }
    if (side && await side) {
      for (let i = 0; i < 50 && room.invite && !room.media; i++) await new Promise((r) => setTimeout(r, 200));
      if (room.media?.kind === 'netflix') {
        reply({ ok: true });
        markSide(tabId);
        return go(room.media.url);
      }
      closeSide(); // something else is on by now (or we were removed): use the player
    }
    if (msg.pair) {
      // From the app's "Watch in Chrome": go straight to the Netflix/YouTube tab.
      for (let i = 0; i < 30 && !room.media; i++) await new Promise((r) => setTimeout(r, 200));
      if (room.media?.url && ['netflix', 'youtube'].includes(room.media.kind)) {
        reply({ ok: true });
        return go(room.media.url);
      }
    }
    reply({ ok: true });
    await go(chrome.runtime.getURL('player.html'));
  })();
  return true; // reply asynchronously
});

// Restore the room after Chrome restarts the service worker.
chrome.storage.local.get(['invite', 'name', 'joined', 'pair']).then((s) => {
  if (s.joined && s.invite && !room.invite) join(s.invite, s.name, { restoring: true, pair: s.pair || null });
});
