import { Clock, SyncEngine } from './sync.js';
import { Voice } from './voice.js';
import { HtmlPlayer } from './player.js';
import { YouTubeEmbedPlayer, youTubeId } from './ytembed.js';
import { initTooltips, boot, confirmDialog, initTopbar } from './ui.js';
import { initSubtitles } from './subs.js';
import { checkRoom, askToRejoin, ENDED_MESSAGE, REMOVED_MESSAGE } from './roomcheck.js';

const $ = (id) => document.getElementById(id);
const wp = window.wp;

const state = {
  ws: null,
  base: null,        // room server origin, e.g. https://x.trycloudflare.com
  secret: null,
  hostToken: null,
  inviteLink: null,
  myId: null,
  isHost: false,
  media: null,
  loadedVersion: null,
  members: [],
  leaving: false,
  reconnectDelay: 1000,
  duration: null,
  playerMode: 'none', // 'html' (built-in) | 'youtube' (YouTube's embedded player) | 'mpv' (external window) | 'none'
  ytTab: null,        // media version that has to play in a YouTube tab (can't be embedded)
  ytTabReason: '',
  ytDirect: null,     // media version the app fetches with yt-dlp (can't be embedded)
  linkPending: false, // Cloudflare hasn't switched the invite link on yet (host only)
  ad: false,          // YouTube is showing an ad
  ytOverlay: false,   // YouTube's own title and links are showing
  blocked: false,     // Chrome wants a click before it plays sound
  forceMpv: null,     // media version the user chose to open in mpv
  playerReady: false,
  buffering: false,
  autoStart: false,
  error: null,
  settings: { waitForBuffering: true },
  removed: [],        // people the host removed (host only): { id, name }
};

// ---------- helpers ----------
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
};
const cleanErr = (e) => String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

function show(id) {
  for (const s of document.querySelectorAll('.screen')) s.classList.add('hidden');
  $(id).classList.remove('hidden');
}

let toastTimer;
function toast(text, ms = 3500) {
  const t = $('toast');
  (document.fullscreenElement || document.body).append(t); // stay visible in full screen
  t.textContent = text;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
}

function fmt(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  const mm = h ? String(m).padStart(2, '0') : String(m);
  return (h ? `${h}:` : '') + `${mm}:${String(s).padStart(2, '0')}`;
}

function kindOf(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return null;
    if (/(^|\.)youtube\.com$|(^|\.)youtu\.be$/.test(u.hostname)) return 'youtube';
    if (/(^|\.)netflix\.com$/.test(u.hostname)) return 'netflix';
    if (['127.0.0.1', 'localhost'].includes(u.hostname)) return 'local';
  } catch { return null; }
  return 'web';
}

function send(msg) {
  if (state.ws?.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(msg));
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// Netflix always plays in a browser tab (extension). YouTube plays in YouTube's
// embedded player. Videos whose owner doesn't allow that play in a YouTube tab
// (extension), or get fetched with yt-dlp for the built-in player (app).
const inExtension = wp.platform === 'extension';
const sidePanel = Boolean(wp.sidePanel); // the room without a video, beside Netflix
const isExternal = (m) => Boolean(m) && (sidePanel || m.kind === 'netflix' || (inExtension && m.kind === 'youtube' && state.ytTab === m.version));
const playsInPage = () => state.playerMode === 'html' || state.playerMode === 'youtube';

// ---------- players + sync ----------
const clock = new Clock();
const video = $('video');
const htmlPlayer = new HtmlPlayer(video, (ev) => onPlayerEvent('html', ev));
const ytPlayer = new YouTubeEmbedPlayer(video, (ev) => onPlayerEvent('youtube', ev));
const mpvPlayer = {
  getState: () => wp.mpv.getState(),
  setPause: (p) => wp.mpv.setPause(p),
  seek: (t) => wp.mpv.seek(t),
  setSpeed: (s) => wp.mpv.setSpeed(s),
};
wp.mpv.onEvent((ev) => onPlayerEvent('mpv', ev));

const engine = new SyncEngine({
  player: htmlPlayer,
  clock,
  sendControl: (action, position) => {
    if (!canIControl()) { toast(LOCKED_TEXT); return send({ type: 'control', action, position }); } // the room puts us back
    send({ type: 'control', action, position });
  },
  log: (m) => console.log('[sync]', m),
  // The built-in player keeps 5s+ buffered, so a short jump is instant: fix
  // 1s+ drift by seeking and smaller drift with up to ±8% speed (pitch kept).
  seekThreshold: 1.0,
  maxSpeedDelta: 0.08,
});
const voice = new Voice({ send, getMyId: () => state.myId, onChange: renderVoice });
const subs = initSubtitles({
  wp, send, toast: (t) => toast(t),
  getMedia: () => state.media,
  getBase: () => state.base,
  getTime: () => (state.playerMode === 'youtube' ? ytPlayer.time() : Math.max(0, video.currentTime - htmlPlayer.offset)),
  isActive: () => playsInPage() && state.playerReady,
});

function sendStatus() {
  send({ type: 'status', ready: state.playerReady, buffering: state.buffering, watching: state.playerMode !== 'none', net: state.net || undefined });
}
// Download speed of the video vs. what it needs (Mbps), shared with the room
// so everyone can see who can't keep up. Sent at most every 5s.
let lastNetSent = 0;
function onNet({ mbps, need }) {
  state.net = { mbps: Math.round(mbps * 10) / 10, need: Math.round(need * 10) / 10 };
  if (Date.now() - lastNetSent > 5000) { lastNetSent = Date.now(); sendStatus(); }
}
const tooSlow = (net) => Boolean(net && net.mbps < net.need * 1.2);
// Locked controls: only the host and people they pick can play, pause, skip or load.
const canControl = (m) => Boolean(m?.isHost || m?.coHost) || (state.settings?.hostOnly ? Boolean(m?.canControl) : !m?.blocked);
const canIControl = () => state.isHost || canControl(state.members.find((m) => m.id === state.myId));
// The host, or a co-host they picked: may lock controls, remove people and so on.
const iManage = () => state.isHost || Boolean(state.members.find((m) => m.id === state.myId)?.coHost);
const LOCKED_TEXT = 'The host controls playback. Ask them to give you control.';
// For our own buttons: say why instead of moving the video and being put back.
function mayControl() { if (canIControl()) return true; toast(LOCKED_TEXT); return false; }
let couldControl = true;
function onControlChange() {
  const can = canIControl();
  if (can === couldControl) return;
  couldControl = can;
  toast(can ? 'You can control playback again.' : 'The host now controls playback. Volume and subtitles are still yours.');
  renderStage(); renderSyncMenu();
}
// Random id for this install, so the host's choices about you survive a reconnect.
function deviceId() {
  let id = store.get('device');
  if (!id) { id = crypto.randomUUID(); store.set('device', id); }
  return id;
}
const QUALITY_NAMES = { 1920: '1080p', 1280: '720p', 854: '480p' };

function onPlayerEvent(mode, ev) {
  if (mode !== state.playerMode) return;
  switch (ev.type) {
    case 'ready':
      state.playerReady = true; state.buffering = false; state.error = null; state.ad = false;
      engine.setReady(true); sendStatus(); renderStage();
      break;
    case 'pause': engine.onLocalPause(ev.value); break;
    case 'user-seek': engine.onLocalSeek(ev.time); break;
    case 'buffering': state.buffering = ev.value; sendStatus(); renderStage(); break;
    case 'net': onNet(ev); break;
    // An ad (YouTube): the room waits like it does for buffering, 'ready' follows when it's over.
    case 'ad':
      state.ad = ev.value;
      if (ev.value) { state.playerReady = false; state.buffering = true; engine.setReady(false); sendStatus(); }
      renderStage();
      break;
    case 'blocked': if (!state.blocked) { state.blocked = true; renderStage(); } break;
    case 'playing': if (state.blocked) { state.blocked = false; renderStage(); } break;
    case 'unavailable': playWithoutEmbed(ev.text); break;
    case 'overlay': state.ytOverlay = ev.value; renderStage(); break;
    case 'activity': wake(); break;
    case 'dblclick': toggleFullscreen(); break;
    case 'key': onKey(ev.key); break;
    case 'closed':
      state.playerReady = false; state.loadedVersion = null;
      engine.setReady(false); sendStatus(); renderStage();
      break;
    case 'error':
      if (ev.fatal === false) { toast(ev.text); break; }
      state.error = ev.text || 'The video failed to load.';
      state.playerReady = false; engine.setReady(false); sendStatus(); renderStage();
      break;
  }
}

// ---------- connection ----------
function parseInvite(text) {
  try {
    const u = new URL(text.trim());
    const m = u.pathname.match(/\/join\/([\w-]+)/);
    if (!m) return null;
    return { base: u.origin, secret: m[1] };
  } catch { return null; }
}

function connect() {
  const url = state.base.replace(/^http/, 'ws') + '/ws';
  const ws = wp.openSocket ? wp.openSocket(url) : new WebSocket(url); // extension: shared connection
  state.ws = ws;
  setConn('warn', 'Connecting…');
  let pingTimer;
  // If the room goes quiet (e.g. the host's computer vanished and the link
  // still looks open), treat the connection as lost instead of waiting forever.
  state.lastAlive = Date.now();
  const drop = () => { const h = ws.onclose; ws.onclose = null; try { ws.close(); } catch {} h?.({ code: 1006 }); };
  ws.onopen = () => {
    state.reconnectDelay = 1000;
    state.lastAlive = Date.now();
    boot.step('sync');
    ws.send(JSON.stringify({ type: 'hello', key: state.secret, name: myName(), device: deviceId(), hostToken: state.hostToken }));
    let n = 0;
    const ping = () => send({ type: 'ping', t: Date.now() });
    const burst = setInterval(() => { ping(); if (++n >= 5) clearInterval(burst); }, 250);
    pingTimer = setInterval(() => {
      if (Date.now() - state.lastAlive > 15000) return drop();
      ping();
    }, 5000);
  };
  ws.onmessage = (e) => { state.lastAlive = Date.now(); try { onMessage(JSON.parse(e.data)); } catch (err) { console.error(err); } };
  ws.onclose = (e) => {
    clearInterval(pingTimer);
    if (state.ws !== ws || state.leaving) return;
    if (state.kicked || e.code === 4005) { state.kicked = false; leaveRoom({ keepOpen: true }); return showRemoved({ base: state.base, secret: state.secret, name: myName() }); }
    if (e.code === 4003) { leaveRoom({ keepOpen: true }); return showSetupError('That invite link is not valid (or the room was restarted).'); }
    if (e.code === 4000) { leaveRoom({ keepOpen: true }); return showSetupError('The host closed the room.'); }
    if (e.code === 4002) { leaveRoom({ keepOpen: true }); return showSetupError(ENDED_MESSAGE); }
    if (e.code === 4001) { const was = state.everJoined; leaveRoom({ keepOpen: true }); return showSetupError(was ? 'Lost the connection to the room. The host may have closed it, or their internet dropped. Ask them for the invite link again.' : 'Couldn\'t reach the room. Check the invite link, or ask the host whether their Couchline app is still open.'); }
    // Give up after several failed attempts in a row: about a minute once you've
    // been in the room, or ~3 minutes on first join (a brand-new invite link can
    // take a little while to start working).
    state.failures = (state.failures || 0) + 1;
    // Meanwhile, ask the room's address directly: if the room is gone, say so
    // now instead of retrying for minutes. (Not inside the extension: its
    // background worker does this check for all tabs.)
    if (!state.hostToken && !inExtension) {
      checkRoom(state.base, state.secret).then((r) => {
        if (r === 'ended' && !state.leaving && state.ws?.readyState !== WebSocket.OPEN) { leaveRoom({ keepOpen: true }); showSetupError(ENDED_MESSAGE); }
      });
    }
    const limit = state.everJoined ? 6 : 20;
    if (state.failures >= limit && !state.hostToken) {
      leaveRoom({ keepOpen: true });
      return showSetupError(state.everJoined
        ? 'Lost the connection to the room. The host may have closed it, or their internet dropped. Ask them for the invite link again.'
        : 'Couldn\'t reach the room. Check the invite link, or ask the host whether their Couchline app is still open.');
    }
    setConn('warn', 'Connection lost. Reconnecting…');
    if (boot.active) boot.note('Can\'t reach the room yet, still trying. New invite links can take a few seconds to work.');
    setTimeout(() => { if (!state.leaving && state.ws === ws) connect(); }, state.reconnectDelay);
    state.reconnectDelay = Math.min(state.reconnectDelay * 2, 10000);
  };
}

function onMessage(msg) {
  switch (msg.type) {
    case 'welcome':
      state.failures = 0;
      state.everJoined = true;
      state.myId = msg.id;
      state.isHost = msg.isHost;
      state.autoStart = Boolean(msg.autoStart);
      if (msg.settings) state.settings = msg.settings;
      state.members = msg.members;
      state.removed = [];
      couldControl = canIControl();
      renderSyncMenu();
      clock.sample(Date.now() - 1, msg.serverTime, Date.now());
      setConn('ok', state.isHost ? 'You are hosting' : 'Connected');
      if (boot.active) { boot.hide(); topbar.peek(); }
      wp.setRoomState({ inRoom: true, isHost: state.isHost });
      $('chatLog').textContent = '';
      lastChatFrom = null;
      if (!msg.chat.length) $('chatLog').append(el('div', 'chat-empty', 'No messages yet. Say hi 👋'));
      msg.chat.forEach(addChat);
      setMembers(msg.members);
      applyMedia(msg.media, msg.playback);
      subs.update(msg.subtitles);
      renderLoadForm();
      wp.takeVoice?.().then(async (v) => { if (v && !voice.active) { await voice.join(); if (v.muted) voice.setMuted(true); } }).catch((e) => console.warn('voice', e.message));
      if (voice.active) { voice.leave(false); renderVoice(); } // voice resets after a reconnect
      break;
    case 'pong': clock.sample(msg.t, msg.serverTime); break;
    case 'members': setMembers(msg.members); break;
    case 'media':
      state.autoStart = Boolean(msg.autoStart);
      subs.reset();
      applyMedia(msg.media, msg.playback);
      subs.update(msg.subtitles);
      break;
    case 'subs': subs.update(msg.subtitles, msg.added); break;
    case 'settings': state.settings = msg.settings; renderSyncMenu(); renderPeople(); onControlChange(); break;
    case 'removed': state.kicked = true; break; // the connection closes next
    case 'removed-list': {
      const asking = msg.removed.find((p) => p.asking && !state.removed.find((o) => o.id === p.id)?.asking);
      state.removed = msg.removed;
      renderPeople();
      if (asking) toast(`${asking.name} asks to rejoin. Answer in the People tab.`);
      break;
    }
    case 'playback': {
      const wasPlaying = engine.playback?.playing;
      state.autoStart = Boolean(msg.autoStart);
      engine.setPlayback(msg.playback);
      if (msg.by && msg.by !== myName()) {
        const what = { play: wasPlaying ? null : 'pressed play', pause: 'paused', seek: `skipped to ${fmt(msg.playback.position)}` }[msg.action];
        if (what && msg.by !== 'Couchline') flash(`${msg.by} ${what}`);
        if (msg.reason === 'buffering') flash(msg.action === 'pause' ? '⏳  Waiting for everyone to catch up' : '▶  Everyone caught up');
      }
      renderStage();
      break;
    }
    case 'chat': addChat(msg); break;
    case 'error': toast(msg.text); break;
    case 'pair-code': {
      // Open this room in Chrome; the extension joins as us (see roomServer pairing).
      // For the host that's this computer's own address, so it doesn't need the invite link to work.
      const url = `${state.base}/join/${state.secret}?pair=${encodeURIComponent(msg.code)}&name=${encodeURIComponent(myName())}`;
      Promise.resolve(wp.openInChrome ? wp.openInChrome(url) : window.open(url)).catch(() => window.open(url));
      flash('Opening Chrome…');
      break;
    }
    case 'voice-peers': voice.connectTo(msg.peers); break;
    case 'signal': voice.onSignal(msg.from, msg.data); break;
  }
}

function applyMedia(media, playback) {
  const isNew = media && (!state.media || state.media.version !== media.version);
  state.media = media;
  engine.playback = playback;
  if (!media) { renderStage(); placeLoadForm(); return; }
  if (isNew || state.loadedVersion !== media.version) loadIntoPlayer();
  else engine.setPlayback(playback);
  placeLoadForm();
  renderStage();
}

// Figure out what the built-in player should open for this media.
async function resolveSource(media) {
  if (media.kind === 'youtube') return wp.resolveYouTube(media.url);
  if (media.kind === 'stremio') {
    // Stremio's own server converts any file (MKV, AC3/DTS audio…) into an HLS
    // stream this player can handle. Shared: the host's Stremio via the room.
    const server = media.shared ? state.base + media.path : new URL(media.url).origin;
    const stream = media.shared ? media.sourceUrl : media.url;
    const u = new URL(stream);
    // A lower "Quality for friends": Stremio re-encodes at that width (and a
    // matching, smaller bitrate), so slower connections can keep up.
    const lower = (q) => { if (media.quality) { q.set('forceTranscoding', '1'); q.set('maxWidth', String(media.quality)); } return q; };
    if (u.pathname.startsWith('/hlsv2/')) {
      // Already one of Stremio's HLS links: play it as is.
      const q = lower(new URLSearchParams(u.search));
      // A new quality needs its own converter session (Stremio reuses sessions by id).
      const p = media.quality ? u.pathname.replace(/^\/hlsv2\/([^/]+)\//, (_m, id) => `/hlsv2/${id}-q${media.quality}/`) : u.pathname;
      return { type: 'hls', src: media.shared ? `${server}${p}?${q}` : `${u.origin}${p}?${q}` };
    }
    const q = new URLSearchParams({ mediaURL: stream, maxAudioChannels: '2' });
    for (const c of ['h264']) q.append('videoCodecs', c);
    for (const c of ['aac', 'mp3']) q.append('audioCodecs', c);
    lower(q);
    return { type: 'hls', src: `${server}/hlsv2/wp-${state.secret.slice(0, 6)}-${media.version}${media.quality ? `-${media.quality}` : ''}/master.m3u8?${q}` };
  }
  const src = media.shared ? state.base + media.path : media.url;
  return { type: /\.m3u8(\?|$)/i.test(src) ? 'hls' : 'file', src };
}

function mpvUrl(media) {
  if (media.kind === 'youtube') return media.url;
  return media.shared ? state.base + media.path : media.url;
}

// This video can't play in the page (its owner doesn't allow it, or YouTube
// didn't load). Extension: offer a YouTube tab, kept in sync. App: fetch it.
function playWithoutEmbed(reason) {
  state[inExtension ? 'ytTab' : 'ytDirect'] = state.media?.version ?? null;
  state.ytTabReason = reason || '';
  loadIntoPlayer();
}

async function loadIntoPlayer() {
  const media = state.media;
  if (!media) return;
  const version = media.version;
  state.loadedVersion = version;
  state.playerReady = false; state.duration = null; state.error = null; state.buffering = false; state.net = null;
  state.ad = false; state.blocked = false; state.ytOverlay = false;
  engine.setReady(false);
  htmlPlayer.unload();
  ytPlayer?.unload();
  await wp.mpv.stop().catch(() => {});

  if (inExtension && !isExternal(media) && !media.shared && /^(stremio|video)$/.test(media.kind) && /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(media.url || '')) {
    state.playerMode = 'none';
    state.error = 'This link only works on the host\'s computer. Ask the host to load it with "Stream from my computer" turned on.';
    sendStatus(); renderStage();
    return;
  }
  const ytId = !sidePanel && media.kind === 'youtube' && state.ytDirect !== version && state.forceMpv !== version ? youTubeId(media.url) : null;
  if (inExtension && !sidePanel && media.kind === 'youtube' && !ytId) { state.ytTab = version; state.ytTabReason = ''; }
  if (inExtension) wp.setYouTubeTab(state.ytTab === version ? version : null);
  if (isExternal(media)) {
    // Netflix (and some YouTube videos in the extension) plays in its own browser tab; this is just a remote.
    state.playerMode = 'none';
    sendStatus();
    renderStage();
    return;
  }

  if (ytId) {
    state.playerMode = 'youtube';
    engine.player = ytPlayer;
    sendStatus();
    renderStage();
    ytPlayer.load(ytId);
    return;
  }

  if (state.forceMpv === version) {
    state.playerMode = 'mpv';
    engine.player = mpvPlayer;
    sendStatus();
    renderStage();
    try { await wp.mpv.load(mpvUrl(media), media.title); }
    catch (e) { state.error = `Couldn't open mpv: ${cleanErr(e)}`; renderStage(); }
    return;
  }

  state.playerMode = 'html';
  engine.player = htmlPlayer;
  sendStatus();
  renderStage();
  try {
    // Stremio links need Stremio's streaming server on this computer (the
    // host's, when shared). Start it in the background if Stremio is closed.
    if (media.kind === 'stremio' && (!media.shared || state.isHost)) {
      state.loadingText = 'Starting Stremio\'s streaming server…';
      renderStage();
      const s = await wp.ensureStremio();
      state.loadingText = null;
      if (state.media?.version !== version) return;
      if (!s.running) throw new Error(s.error);
    }
    const src = await resolveSource(media);
    if (state.media?.version !== version) return;
    await htmlPlayer.load(src);
  } catch (e) {
    if (state.media?.version !== version) return;
    state.error = (state.ytDirect === version && state.ytTabReason ? `YouTube says: "${state.ytTabReason}". ` : '') + cleanErr(e);
    renderStage();
  }
}

// ---------- rendering ----------
function myName() { return $('name').value.trim() || 'Guest'; }

function setConn(kind, text) {
  $('connDot').className = `dot ${kind}`;
  $('connText').textContent = text;
}

function avatarColor(name) {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `linear-gradient(135deg, hsl(${h} 70% 55%), hsl(${(h + 40) % 360} 75% 45%))`;
}

// Netflix plays in the browser extension; everything else plays in the app.
function isPlayerFor(member) {
  return Boolean(member.watching);
}

function setMembers(members) {
  const was = state.members.find((m) => m.id === state.myId);
  const now = members.find((m) => m.id === state.myId);
  state.members = members;
  voice.syncMembers(members);
  renderPeople();
  renderSyncMenu();
  onControlChange();
  if (was && now && Boolean(was.coHost) !== Boolean(now.coHost)) {
    toast(now.coHost ? 'You\'re a co-host now. Your controls are in the People tab.' : 'You\'re no longer a co-host.');
  }
}

function renderPeople() {
  const ul = $('people');
  ul.textContent = '';
  const locked = Boolean(state.settings?.hostOnly);
  const manage = iManage();
  $('controlCard').classList.toggle('hidden', !manage);
  for (const b of $('controlSeg').querySelectorAll('button')) b.classList.toggle('active', (b.dataset.lock === '1') === locked);
  $('controlHint').textContent = locked ? 'Only you and the people you pick can play, pause, skip or change the video.' : 'Anyone can play, pause, skip and change the video, except people you block.';
  $('peopleCount').textContent = String(state.members.length);
  // Someone waiting to be let back in goes first, so the host can't miss them.
  const asking = manage ? state.removed.filter((p) => p.asking) : [];
  $('peopleCount').classList.toggle('asking', asking.length > 0);
  const removedRow = (p) => {
    const li = el('li', `person removed${p.asking ? ' asking' : ''}`);
    const info = el('div', 'person-info');
    info.append(el('span', 'person-name', p.name), el('span', 'person-sub', p.asking ? 'Asks to rejoin' : 'Removed'));
    const yes = el('button', 'person-btn', p.asking ? 'Let in' : 'Let back in');
    yes.onclick = () => send({ type: 'let-back', id: p.id });
    li.append(info, yes);
    if (p.asking) {
      const no = el('button', 'person-btn danger', 'No');
      no.onclick = () => send({ type: 'let-back', id: p.id, allow: false });
      li.append(no);
    }
    ul.append(li);
  };
  asking.forEach(removedRow);
  for (const m of state.members) {
    const li = el('li', 'person');
    const av = el('div', 'avatar', (m.name[0] || '?').toUpperCase());
    av.style.background = avatarColor(m.name);
    if (m.voice) {
      const st = m.id === state.myId ? 'connected' : voice.peerState(m.id);
      const failed = voice.active && st === 'failed';
      const connecting = voice.active && !failed && st !== 'connected';
      const dot = el('span', `vdot${m.muted ? ' muted' : failed ? ' muted' : connecting ? ' connecting' : ''}`, m.muted ? '✕' : failed ? '!' : '♪');
      dot.title = m.muted ? 'Muted' : failed
        ? `Can't connect voice with ${m.name}: your networks block direct calls. Try leaving and joining voice again, or one of you on a different network (e.g. not a phone hotspot).`
        : connecting ? 'Connecting voice…' : 'In voice';
      av.append(dot);
    }
    const info = el('div', 'person-info');
    info.append(el('span', 'person-name', m.name + (m.id === state.myId ? ' (you)' : '')));
    const where = m.client === 'extension' ? 'Browser' : 'App';
    const voiceFailed = m.voice && m.id !== state.myId && voice.active && voice.peerState(m.id) === 'failed';
    const sub = [m.voice ? (voiceFailed ? "Voice can't connect" : m.muted ? 'In voice · muted' : 'In voice') : (m.chrome ? 'App + Chrome' : where)];
    if (m.coHost) sub.unshift('Co-host');
    if (!m.isHost && !m.coHost && locked && m.canControl) sub.push('Can control');
    if (!m.isHost && !m.coHost && !locked && m.blocked) sub.push('Controls blocked');
    const showNet = m.net && state.media && isPlayerFor(m, state.media);
    if (showNet) sub.push(tooSlow(m.net) ? `${m.net.mbps} Mbps, needs ${m.net.need}` : `${m.net.mbps} Mbps`);
    const subEl = el('span', `person-sub${showNet && tooSlow(m.net) ? ' warn' : ''}`, sub.join(' · '));
    if (showNet) subEl.title = `Video download speed ${m.net.mbps} Mbps. This video needs about ${m.net.need} Mbps.`;
    info.append(subEl);
    li.append(av, info);
    if (m.isHost) li.append(el('span', 'tag', 'Host'));
    if (m.client === 'extension') li.append(el('span', 'tag chrome', 'Chrome'));
    if (state.media && isPlayerFor(m, state.media)) {
      if (m.buffering) li.append(el('span', 'state warn', 'Buffering'));
      else li.append(el('span', `state ${m.ready ? 'ok' : 'warn'}`, m.ready ? 'Ready' : 'Loading'));
    }
    if (manage && !m.isHost && m.id !== state.myId && (state.isHost || !m.coHost)) {
      const can = canControl(m);
      const row = el('div', 'person-actions');
      const b = el('button', 'person-btn', can ? (locked ? 'Take back control' : 'Block controls') : 'Give control');
      b.title = can ? `Stop ${m.name} from playing, pausing, skipping or changing the video.` : `Let ${m.name} play, pause, skip and change the video.`;
      b.onclick = () => send({ type: 'grant-control', id: m.id, allow: !can });
      const r = el('button', 'person-btn danger', 'Remove');
      r.title = `Remove ${m.name} from the room`;
      r.onclick = async () => {
        if (await confirmDialog({ title: `Remove ${m.name}?`, text: `They leave the room now and can't rejoin with this link from the same app or browser, unless you let them back in.`, yes: 'Remove', no: 'Cancel' })) send({ type: 'remove', id: m.id });
      };
      if (!m.coHost) row.append(b); // co-hosts always have control
      if (state.isHost) {
        const c = el('button', 'person-btn', m.coHost ? 'Stop co-hosting' : 'Make co-host');
        c.title = m.coHost ? `${m.name} goes back to being a normal guest.` : `${m.name} can then choose who controls playback, remove people and let them back in. The room still runs on your computer.`;
        c.onclick = () => send({ type: 'co-host', id: m.id, allow: !m.coHost });
        row.append(c);
      }
      row.append(r);
      li.append(row);
    }
    ul.append(li);
  }
  if (manage) state.removed.filter((p) => !p.asking).forEach(removedRow);
  renderReady();
}

function renderReady() {
  const pill = $('readyPill');
  if (!state.media || !state.members.length) return pill.classList.add('hidden');
  pill.classList.remove('hidden');
  const players = state.members.filter((m) => isPlayerFor(m, state.media));
  if (!players.length) {
    pill.textContent = isExternal(state.media) ? `Nobody has the ${state.media.kind === 'youtube' ? 'YouTube' : 'Netflix'} tab open yet` : 'Waiting for players';
    pill.className = 'pill warn';
    return;
  }
  const ready = players.filter((m) => m.ready && !m.buffering).length;
  const all = ready === players.length;
  const waiting = state.autoStart && !engine.playback?.playing;
  pill.textContent = waiting
    ? `Starts automatically · ${ready}/${players.length} ready`
    : all ? `Everyone in sync · ${players.length}` : `${ready}/${players.length} ready`;
  pill.className = `pill ${all ? 'ok' : 'warn'}`;
}

function renderVoice() {
  $('voiceLabel').textContent = voice.active ? 'Leave voice' : 'Join voice';
  $('voiceBtn').classList.toggle('on', voice.active);
  $('muteBtn').classList.toggle('hidden', !voice.active);
  $('muteBtn').classList.toggle('muted', voice.muted);
  $('muteBtn').title = voice.muted ? 'Unmute mic' : 'Mute mic';
  $('voiceHint').textContent = voice.active ? (voice.muted ? 'You are muted' : 'You are live') : 'Headphones recommended';
  renderPeople();
}

function setMsg(text, { spinner = false, actions = false } = {}) {
  $('stageMsg').classList.toggle('hidden', !text);
  $('msgText').textContent = text || '';
  $('msgSpinner').classList.toggle('hidden', !spinner);
  $('msgActions').classList.toggle('hidden', !actions);
}

function renderStage() {
  const m = state.media;
  const stage = $('stage');
  stage.classList.toggle('no-media', !m);
  $('stageEmpty').classList.toggle('hidden', Boolean(m));
  $('stageNetflix').classList.toggle('hidden', !isExternal(m));
  if (isExternal(m)) {
    const yt = m.kind === 'youtube';
    $('nfTitle').textContent = m.title;
    $('nfBadge').textContent = yt ? '▶' : 'N';
    $('nfBadge').classList.toggle('yt', yt);
    $('nfSub').textContent = inExtension
      ? `${yt ? `This video can't play inside Couchline${state.ytTabReason ? ` (YouTube says: "${state.ytTabReason}")` : ''}. It plays` : 'Plays'} in a ${yt ? 'YouTube' : 'Netflix'} tab, kept in sync by the Couchline extension. Chat and voice stay here, and the play button below controls everyone.`
      : 'Playing on Netflix in Chrome with the Couchline extension. Chat and voice stay here. The play button below controls everyone.';
    $('openTabBtn').classList.toggle('hidden', !inExtension);
    const meInChrome = state.members.find((x) => x.id === state.myId)?.chrome;
    $('chromeBtn').classList.toggle('hidden', inExtension || yt);
    $('chromeBtn').textContent = meInChrome ? 'Open Chrome again' : 'Watch in Chrome';
    $('chromeHint').classList.toggle('hidden', inExtension || yt || meInChrome);
    if (!inExtension && !yt) $('nfSub').textContent = meInChrome
      ? 'Playing in your Chrome tab. Chat and voice stay here, and the play button below controls everyone.'
      : 'Netflix only plays in a browser. Click Watch in Chrome: the Couchline extension opens it and keeps it in sync. Chat and voice stay here.';
    $('openTabBtn').textContent = yt ? 'Open the YouTube tab' : 'Open the Netflix tab';
  }
  if (m?.kind === 'netflix' && wp.netflixHere) {
    $('nfSub').textContent = 'Netflix opens right here in this tab, with chat, people and voice beside it. You need your own Netflix account.';
    $('openTabBtn').textContent = 'Watch on Netflix';
  }
  $('nowTitle').textContent = m ? m.title : '';
  $('sideTitle').textContent = m ? m.title : 'Nothing playing yet';

  const playing = Boolean(engine.playback?.playing);
  $('playBtn').classList.toggle('playing', playing);
  const can = canIControl();
  $('playBtn').disabled = !can;
  $('newBtn').disabled = !can;
  $('ccBtn').classList.toggle('hidden', !m || isExternal(m) || !playsInPage());
  $('mpvBtn').classList.toggle('hidden', inExtension);
  const canSeek = can && Boolean(m) && !isExternal(m) && Boolean(state.duration);
  $('seekbar').classList.toggle('disabled', !canSeek);
  $('backBtn').disabled = !canSeek;
  $('fwdBtn').disabled = !canSeek;

  // Center message: loading / error / external player
  stage.classList.toggle('yt-overlay', state.playerMode === 'youtube' && state.playerReady && (!playing || state.ytOverlay));
  $('stageMsg').classList.toggle('click-start', state.blocked);
  if (!m || isExternal(m) || state.ad) setMsg('');
  else if (state.error) setMsg(state.error, { actions: true });
  else if (state.playerMode === 'mpv') setMsg(state.playerReady ? 'Playing in the mpv window. These controls still work for everyone.' : 'Opening mpv…', { spinner: !state.playerReady });
  else if (!state.playerReady) {
    const label = state.loadingText ? state.loadingText
      : m.kind === 'youtube' ? 'Getting the video from YouTube…'
      : m.kind === 'stremio' ? (m.shared && !state.isHost ? 'Connecting to the host\'s Stremio…' : 'Preparing the stream with Stremio…')
      : 'Loading video…';
    setMsg(label, { spinner: true });
  } else if (state.blocked && playing) setMsg('Click to start watching');
  else if (state.buffering && playing) setMsg('Buffering…', { spinner: true });
  else setMsg('');

  const showBig = can && Boolean(m) && !playing && (isExternal(m) || state.playerReady) && !state.error;
  // The Netflix/YouTube tab screen has its own text and button in the middle.
  $('bigPlay').classList.toggle('hidden', !showBig || isExternal(m));
  $('bigPlay').title = state.autoStart ? 'Start now for everyone' : 'Play for everyone';
  if (!playing) stage.classList.remove('idle-ui');
  renderReady();
}

function renderLoadForm() {
  const kind = kindOf($('urlInput').value);
  const canShare = state.isHost && (kind === 'local' || kind === 'web');
  $('shareRow').classList.toggle('hidden', !canShare);
  $('qualityRow').classList.toggle('hidden', !(canShare && kind === 'local' && $('shareChk').checked));
  let hint = '';
  if (kind === 'netflix') hint = 'Plays on Netflix in Chrome. Everyone needs the Couchline extension and their own Netflix account.';
  else if (kind === 'youtube') hint = 'Everyone plays YouTube on their own. Nothing extra needed.';
  else if (kind === 'local' && canShare && $('shareChk').checked) hint = 'Friends stream this from your computer through the room.';
  else if (kind === 'local') hint = 'Everyone needs Stremio open, since this link points at each person\'s own Stremio.';
  else if (kind === 'web' && canShare && $('shareChk').checked) hint = 'Friends get this through your computer.';
  else if (kind === 'web') hint = 'Everyone opens this link directly.';
  $('loadHint').textContent = hint;
  $('loadExtra').classList.toggle('hidden', !kind);
}

// The load form lives in the empty stage, or in the "New video" modal.
function placeLoadForm() {
  const form = $('loadForm');
  if (!state.media) { $('emptySlot').append(form); $('loadModal').classList.add('hidden'); }
  else if (form.parentElement !== $('modalSlot')) $('modalSlot').append(form);
}
function openLoad() {
  if (!mayControl()) return;
  placeLoadForm();
  if (state.media) $('loadModal').classList.remove('hidden');
  setTimeout(() => $('urlInput').focus(), 30);
}

let flashTimer;
function flash(text) {
  const f = $('flash');
  f.textContent = text;
  f.classList.remove('hidden');
  f.style.animation = 'none'; void f.offsetWidth; f.style.animation = '';
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => f.classList.add('hidden'), 950);
}

// ---------- chat ----------
let lastChatFrom = null;
let activeTab = 'chat';
function addChat(msg) {
  const log = $('chatLog');
  log.querySelector('.chat-empty')?.remove();
  let div;
  if (msg.system) {
    div = el('div', 'msg sys', msg.text);
    lastChatFrom = null;
  } else {
    const mine = msg.from === state.myId;
    div = el('div', `msg${mine ? ' me' : ''}${lastChatFrom === msg.from ? ' cont' : ''}`);
    if (!mine) div.append(el('span', 'who', msg.name));
    div.append(el('div', 'bubble', msg.text));
    lastChatFrom = msg.from;
    if (!mine) {
      if (activeTab !== 'chat') $('unread').classList.remove('hidden');
      if (!panelOpen) {
        $('unread2').classList.remove('hidden');
        $('unread3').classList.remove('hidden');
        if (store.get('chatToasts') !== '0') toast(`${msg.name}: ${msg.text}`);
      }
    }
  }
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  log.append(div);
  if (atBottom || msg.from === state.myId) log.scrollTop = log.scrollHeight;
}

for (const t of document.querySelectorAll('.tab')) {
  t.onclick = () => {
    activeTab = t.dataset.tab;
    for (const x of document.querySelectorAll('.tab')) x.classList.toggle('active', x === t);
    $('tab-chat').classList.toggle('hidden', activeTab !== 'chat');
    $('tab-people').classList.toggle('hidden', activeTab !== 'people');
    if (activeTab === 'chat') { $('unread').classList.add('hidden'); $('chatLog').scrollTop = $('chatLog').scrollHeight; }
  };
}

// Removed by the host: offer to ask them to be let back in.
let rejoinTry = 0; // changes when the person does something else, which stops the asking
function showRemoved(from) {
  showSetupError(REMOVED_MESSAGE);
  const btn = $('rejoinBtn');
  btn.classList.remove('hidden');
  $('toast').classList.add('hidden'); // it would cover the button
  btn.scrollIntoView({ block: 'nearest' });
  btn.onclick = async () => {
    const mine = ++rejoinTry;
    btn.disabled = true;
    btn.textContent = 'Waiting for the host to let you in…';
    const device = wp.device ? await wp.device() : deviceId();
    const answer = await askToRejoin(from.base, from.secret, device, () => mine !== rejoinTry);
    if (mine !== rejoinTry) return;
    if (answer === 'no') return showSetupError('The host said no to letting you back in.');
    if (answer === 'ended') return showSetupError(ENDED_MESSAGE);
    btn.classList.add('hidden');
    await wp.rejoin?.(from);
    Object.assign(state, { base: from.base, secret: from.secret, hostToken: null });
    if (!inExtension) boot.show('Joining the room', [{ id: 'connect', text: 'Reaching the room…' }, { id: 'sync', text: 'Syncing with everyone' }], { onCancel: () => leaveRoom() });
    enterRoom();
  };
}
function stopAsking() {
  rejoinTry += 1;
  $('rejoinBtn').classList.add('hidden');
  $('rejoinBtn').disabled = false;
  $('rejoinBtn').textContent = 'Ask to rejoin';
}
function showSetupError(text) {
  show('setup');
  stopAsking();
  $('setupError').textContent = text;
  $('setupError').classList.remove('hidden');
}

// ---------- side panel: toggle + resize ----------
let panelOpen = sidePanel || store.get('panelOpen') !== '0';
// Beside Netflix the panel is Chrome's: hiding it closes this page. The Couchline
// pill on the video brings it back. Voice runs in this page, so it stops too.
async function hideSidePanel() {
  if (voice.active && !(await confirmDialog({ title: 'Hide the sidebar?', text: 'Voice chat runs in the sidebar, so you\'ll leave the call until you open it again.', yes: 'Hide and leave voice', no: 'Cancel' }))) return;
  if (voice.active) voice.leave();
  window.close();
}
function setPanel(open) {
  if (sidePanel && !open) return hideSidePanel();
  panelOpen = open;
  store.set('panelOpen', open ? '1' : '0');
  $('roomBody').classList.toggle('no-panel', !open);
  $('panelBtn').classList.toggle('active', open);
  $('panelTab').classList.toggle('hidden', open);
  $('setPanel').checked = open;
  $('panelBtn2').title = open ? 'Hide sidebar (C)' : 'Show sidebar (C)';
  $('panelBtn').title = open ? 'Hide sidebar (C)' : 'Show sidebar (C)';
  if (open) {
    $('unread2').classList.add('hidden');
    $('unread3').classList.add('hidden');
    $('chatLog').scrollTop = $('chatLog').scrollHeight;
  }
}
const savedW = Number(store.get('panelW'));
if (savedW) $('roomBody').style.setProperty('--panel-w', `${savedW}px`);
setPanel(panelOpen);
$('panelBtn').onclick = () => setPanel(!panelOpen);
$('panelBtn2').onclick = () => setPanel(!panelOpen);
$('collapseBtn').onclick = () => setPanel(false);
$('panelTab').onclick = () => setPanel(true);

initTooltips();
const topbar = initTopbar({ onPanelToggle: setPanel, getPanelOpen: () => panelOpen });

$('resizer').addEventListener('pointerdown', (e) => {
  const r = $('resizer');
  r.setPointerCapture(e.pointerId);
  r.classList.add('drag');
  document.body.classList.add('resizing');
  const right = $('roomBody').getBoundingClientRect().right;
  const move = (ev) => {
    const w = Math.round(Math.min(600, Math.max(260, right - ev.clientX)));
    $('roomBody').style.setProperty('--panel-w', `${w}px`);
    store.set('panelW', String(w));
  };
  const up = () => {
    r.classList.remove('drag');
    document.body.classList.remove('resizing');
    r.removeEventListener('pointermove', move);
    r.removeEventListener('pointerup', up);
  };
  r.addEventListener('pointermove', move);
  r.addEventListener('pointerup', up);
});

// ---------- sync menu ----------
function renderSyncMenu() {
  $('waitBufChk').checked = Boolean(state.settings?.waitForBuffering);
  const m = state.media;
  const own = m && !isExternal(m) && state.playerReady;
  $('syncMeBtn').disabled = !own;
  $('syncAllBtn').disabled = !m;
  const d = engine.lastDiff;
  const st = $('syncStatus');
  if (!m) st.textContent = 'Nothing playing yet';
  else if (isExternal(m)) st.textContent = `Playing in the ${m.kind === 'youtube' ? 'YouTube' : 'Netflix'} tab; use Resync there`;
  else if (!state.playerReady) st.textContent = 'Your video is still loading…';
  else if (typeof d !== 'number' || Math.abs(d) < 0.25) st.textContent = 'In sync with everyone';
  else st.textContent = `You're ${Math.abs(d).toFixed(1)}s ${d > 0 ? 'behind' : 'ahead of'} everyone — catching up automatically`;
  st.classList.toggle('warn', Boolean(m && typeof d === 'number' && Math.abs(d) >= 0.25 && state.playerReady && !isExternal(m)));
  const net = $('syncNet');
  net.classList.toggle('hidden', !(own && state.net));
  if (own && state.net) {
    net.textContent = tooSlow(state.net)
      ? `Your connection: ${state.net.mbps} Mbps, but this video needs about ${state.net.need} Mbps`
      : `Your connection: ${state.net.mbps} Mbps (video needs about ${state.net.need})`;
    net.classList.toggle('warn', tooSlow(state.net));
  }
  $('hostOnlyRow').classList.toggle('hidden', !iManage());
  $('hostOnlyChk').checked = Boolean(state.settings?.hostOnly);
  $('lockedNote').classList.toggle('hidden', canIControl());
  $('waitBufChk').disabled = !canIControl();
  $('syncAllBtn').disabled = !m || !canIControl();
  const canQuality = state.isHost && m?.kind === 'stremio' && m.shared;
  $('syncQualityRow').classList.toggle('hidden', !canQuality);
  for (const b of $('qualitySeg').querySelectorAll('button')) b.classList.toggle('active', String(m?.quality || '') === b.dataset.q);
}
for (const b of $('qualitySeg').querySelectorAll('button')) {
  b.onclick = () => {
    if (String(state.media?.quality || '') === b.dataset.q) return;
    send({ type: 'quality', quality: Number(b.dataset.q) || null });
    flash(`Switching to ${QUALITY_NAMES[b.dataset.q] || 'original quality'}…`);
  };
}
async function resyncMe() {
  if (!state.media || isExternal(state.media)) return toast('Use Resync in the Netflix/YouTube tab.');
  if (await engine.resync()) flash('⟳  Resynced'); else toast('Your video is still loading.');
}
async function everyoneToMe() {
  if (!state.media || !mayControl()) return;
  let t = engine.expected();
  if (!isExternal(state.media) && state.playerReady) {
    const st = await engine.player.getState().catch(() => null);
    if (typeof st?.time === 'number') t = st.time;
  }
  engine.requestSeek(t);
  flash(`Everyone → ${fmt(t)}`);
}
$('syncBtn').onclick = (e) => { e.stopPropagation(); const m = $('syncMenu'); const open = m.classList.contains('hidden'); m.classList.toggle('hidden', !open); $('syncBtn').classList.toggle('open', open); if (open) { subs.closeMenu(); renderSyncMenu(); } };
document.addEventListener('pointerdown', (e) => { if (!$('syncMenu').contains(e.target) && !$('syncBtn').contains(e.target)) { $('syncMenu').classList.add('hidden'); $('syncBtn').classList.remove('open'); } });
$('syncMeBtn').onclick = resyncMe;
$('syncAllBtn').onclick = everyoneToMe;
$('waitBufChk').onchange = () => send({ type: 'settings', waitForBuffering: $('waitBufChk').checked });
$('hostOnlyChk').onchange = () => send({ type: 'settings', hostOnly: $('hostOnlyChk').checked });
for (const b of $('controlSeg').querySelectorAll('button')) b.onclick = () => send({ type: 'settings', hostOnly: b.dataset.lock === '1' });
$('chromeBtn').onclick = () => send({ type: 'pair-code' });
setInterval(() => { if (!$('syncMenu').classList.contains('hidden')) renderSyncMenu(); }, 500);

// ---------- player controls ----------
function togglePlay() {
  if (!state.media || !mayControl()) return;
  const willPlay = !engine.playback?.playing;
  engine.requestPlayPause();
  flash(willPlay ? '▶  Play' : '❚❚  Pause');
  renderStage();
}
function skip(delta) {
  if (!state.media || isExternal(state.media) || !state.duration || !mayControl()) return;
  const t = Math.min(state.duration - 1, Math.max(0, engine.expected() + delta));
  engine.requestSeek(t);
  flash(delta > 0 ? `+${delta}s` : `−${-delta}s`);
}
$('playBtn').onclick = togglePlay;
$('bigPlay').onclick = togglePlay;
$('backBtn').onclick = () => skip(-10);
$('fwdBtn').onclick = () => skip(10);
video.addEventListener('click', togglePlay);
video.addEventListener('dblclick', () => toggleFullscreen());

// Seek bar: hover shows the time, click/drag seeks for everyone.
const seekbar = $('seekbar');
let dragging = false;
function seekFrac(e) {
  const r = seekbar.getBoundingClientRect();
  return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
}
function showTip(frac) {
  const tip = $('seekTip');
  tip.classList.remove('hidden');
  tip.style.left = `${frac * 100}%`;
  tip.textContent = fmt(frac * (state.duration || 0));
}
seekbar.addEventListener('pointermove', (e) => {
  const f = seekFrac(e);
  showTip(f);
  if (dragging) setSeekUi(f * state.duration, null);
});
seekbar.addEventListener('pointerleave', () => { if (!dragging) $('seekTip').classList.add('hidden'); });
seekbar.addEventListener('pointerdown', (e) => {
  if (!state.duration || !mayControl()) return;
  dragging = true;
  seekbar.classList.add('drag');
  seekbar.setPointerCapture(e.pointerId);
  setSeekUi(seekFrac(e) * state.duration, null);
});
seekbar.addEventListener('pointerup', (e) => {
  if (!dragging) return;
  dragging = false;
  seekbar.classList.remove('drag');
  $('seekTip').classList.add('hidden');
  const t = seekFrac(e) * state.duration;
  engine.requestSeek(t);
  flash(`⤳  ${fmt(t)}`);
});

function setSeekUi(time, bufferedEnd) {
  const d = state.duration || 0;
  const p = d ? Math.min(100, (time / d) * 100) : 0;
  $('seekPlayed').style.width = `${p}%`;
  $('seekThumb').style.left = `${p}%`;
  if (bufferedEnd != null && d) $('seekBuf').style.width = `${Math.min(100, (bufferedEnd / d) * 100)}%`;
  $('timePos').textContent = fmt(time);
}

// Volume is personal (not synced).
const vol = $('volume');
function applyVolume() {
  video.volume = Number(vol.value);
  ytPlayer?.setVolume({ volume: video.volume, muted: video.muted });
  vol.style.setProperty('--p', `${Number(vol.value) * 100}%`);
  $('muteBtn2').classList.toggle('muted', video.muted || video.volume === 0);
}
vol.value = store.get('volume') ?? '1';
video.muted = store.get('muted') === '1';
applyVolume();
vol.oninput = () => { video.muted = false; store.set('muted', '0'); store.set('volume', vol.value); applyVolume(); };
function toggleMute() {
  video.muted = !video.muted;
  store.set('muted', video.muted ? '1' : '0');
  applyVolume();
  flash(video.muted ? 'Muted' : `Volume ${Math.round(video.volume * 100)}%`);
}
$('muteBtn2').onclick = toggleMute;

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else $('roomBody').requestFullscreen().catch(() => {});
}
$('fsBtn').onclick = toggleFullscreen;
document.addEventListener('fullscreenchange', () => $('fsBtn').classList.toggle('on', Boolean(document.fullscreenElement)));

// Hide the controls while watching; show them when the mouse moves.
let idleTimer;
function wake() {
  const stage = $('stage');
  stage.classList.remove('idle-ui');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (engine.playback?.playing && !dragging && !$('controls').matches(':hover')) stage.classList.add('idle-ui');
  }, 2500);
}
$('stage').addEventListener('pointermove', wake);
$('stage').addEventListener('pointerleave', () => { if (engine.playback?.playing) $('stage').classList.add('idle-ui'); });

// Keyboard shortcuts (not while typing).
document.addEventListener('keydown', (e) => {
  if ($('room').classList.contains('hidden')) return;
  if (e.key === 'Escape' && !$('loadModal').classList.contains('hidden')) { $('loadModal').classList.add('hidden'); return; }
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName) && document.activeElement.type !== 'range';
  if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
  onKey(e.key, e);
});
function onKey(key, e) {
  const k = key.toLowerCase();
  if (k === ' ' || k === 'k') { e?.preventDefault(); togglePlay(); }
  else if (k === 'arrowleft' || k === 'j') { e?.preventDefault(); skip(-10); }
  else if (k === 'arrowright' || k === 'l') { e?.preventDefault(); skip(10); }
  else if (k === 'arrowup') { e?.preventDefault(); vol.value = String(Math.min(1, Number(vol.value) + 0.1)); vol.oninput(); flash(`Volume ${Math.round(video.volume * 100)}%`); }
  else if (k === 'arrowdown') { e?.preventDefault(); vol.value = String(Math.max(0, Number(vol.value) - 0.1)); vol.oninput(); flash(`Volume ${Math.round(video.volume * 100)}%`); }
  else if (k === 'f') toggleFullscreen();
  else if (k === 'm') toggleMute();
  else if (k === 'c') setPanel(!panelOpen);
  else if (k === 't') { topbar.toggleAuto(); toast(topbar.isAuto() ? 'Top bar hides automatically. Move the mouse to the top to show it.' : 'Top bar always visible'); }
  else if (k === 'n') { e?.preventDefault(); openLoad(); }
  else if (k === 's') { if (state.media && playsInPage()) subs.toggle(); }
  else if (k === 'r') resyncMe();
  else return;
  wake();
}

// macOS/Windows media keys
if ('mediaSession' in navigator) {
  navigator.mediaSession.setActionHandler('play', () => { if (!engine.playback?.playing) togglePlay(); });
  navigator.mediaSession.setActionHandler('pause', () => { if (engine.playback?.playing) togglePlay(); });
}

$('openTabBtn').onclick = () => wp.openMediaTab?.(state.media);
$('retryBtn').onclick = () => { state.loadedVersion = null; state.ytDirect = null; loadIntoPlayer(); };
$('mpvBtn').onclick = () => { state.forceMpv = state.media?.version; loadIntoPlayer(); };

// ---------- room lifecycle ----------
function enterRoom() {
  stopAsking();
  state.leaving = false;
  state.failures = 0;
  state.kicked = false;
  state.everJoined = false;
  $('setupError').classList.add('hidden');
  show('room');
  $('roomLabel').textContent = state.hostToken ? 'Your room' : 'Room';
  placeLoadForm();
  renderStage();
  connect();
}

// keepOpen: the room ended on its own (host closed it, connection lost). In the
// extension, keep the tab open so the message can be read.
async function leaveRoom({ keepOpen = false } = {}) {
  state.leaving = true;
  boot.hide();
  wp.setRoomState({ inRoom: false });
  voice.leave(false);
  try { state.ws?.close(); } catch {}
  state.ws = null;
  state.media = null; state.loadedVersion = null; state.playerReady = false; state.playerMode = 'none';
  engine.setReady(false); engine.playback = null;
  htmlPlayer.unload();
  ytPlayer?.unload();
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  await wp.mpv.stop().catch(() => {});
  if (state.hostToken) await wp.host.stop().catch(() => {});
  state.hostToken = null;
  $('inviteCard').classList.add('hidden');
  $('copyInvite').classList.add('hidden');
  if (inExtension) { wp.leave(!keepOpen); if (!keepOpen) return; }
  show('setup');
}

wp.host.onProgress((stage) => boot.step(stage));
function renderLinkNote(problem = '') {
  $('tunnelNote').textContent = problem || (state.linkPending
    ? 'Not working yet: Cloudflare is slow to switch it on, usually a few minutes. Keep the room open and we\'ll tell you when it\'s ready.'
    : 'Works while your app stays open.');
  $('tunnelNote').classList.toggle('warn-text', state.linkPending);
}
wp.host.onLinkLive?.(() => {
  state.linkPending = false;
  renderLinkNote();
  toast('Your invite link works now. Friends can join.', 6000);
});

$('hostBtn').onclick = async () => {
  stopAsking();
  store.set('name', myName());
  $('hostBtn').disabled = true;
  $('hostTitle').textContent = 'Starting your room…';
  let cancelled = false;
  const bins = await wp.binaries();
  boot.show('Starting your room', [
    { id: 'server', text: 'Starting the room on this computer' },
    ...(bins.cloudflared ? [
      { id: 'tunnel', text: 'Opening a secure link for your friends' },
      { id: 'dns', text: 'Making sure the link works' },
    ] : []),
    { id: 'join', text: 'Joining your room' },
  ], {
    hint: 'Usually takes 5–15 seconds.',
    onCancel: () => { cancelled = true; wp.host.stop(); },
  });
  boot.step('server');
  try {
    const info = await wp.host.start();
    if (cancelled) { wp.host.stop(); return; }
    boot.step('join');
    state.base = info.localBase;
    state.secret = info.secret;
    state.hostToken = info.hostToken;
    state.inviteLink = `${info.publicBase || info.localBase}/join/${info.secret}`;
    $('inviteLink').textContent = state.inviteLink;
    state.linkPending = Boolean(info.linkPending);
    renderLinkNote(info.publicBase ? '' : `Only works on this computer. ${info.tunnelError || ''}`);
    $('inviteCard').classList.remove('hidden');
    $('copyInvite').classList.remove('hidden');
    enterRoom();
  } catch (e) {
    boot.hide();
    if (!cancelled) showSetupError(`Couldn't start the room: ${cleanErr(e)}`);
  } finally {
    $('hostBtn').disabled = false;
    $('hostTitle').textContent = 'Host a room';
  }
};

$('joinBtn').onclick = async () => {
  const inv = parseInvite($('inviteInput').value);
  if (!inv) return showSetupError('Paste the full invite link your host sent you.');
  stopAsking();
  // A closed room's link: say so straight away instead of trying to connect.
  if (!inExtension && (await checkRoom(inv.base, inv.secret)) === 'ended') return showSetupError(ENDED_MESSAGE);
  store.set('name', myName());
  state.base = inv.base;
  state.secret = inv.secret;
  state.hostToken = null;
  boot.show('Joining the room', [
    { id: 'connect', text: `Reaching ${new URL(inv.base).hostname.split('.')[0]}…` },
    { id: 'sync', text: 'Syncing with everyone' },
  ], { onCancel: () => leaveRoom() });
  boot.step('connect');
  enterRoom();
};
$('inviteInput').onkeydown = (e) => { if (e.key === 'Enter') $('joinBtn').click(); };

$('leaveBtn').onclick = async () => {
  const ok = await confirmDialog(state.isHost
    ? { title: 'End the room?', text: 'You\'re hosting, so leaving ends the room and disconnects everyone.', yes: 'End room' }
    : { title: 'Leave the room?', text: 'You can rejoin any time with the same invite link.', yes: 'Leave' });
  if (ok) leaveRoom();
};
const copyInvite = async () => { await wp.copy(state.inviteLink); toast(state.linkPending ? 'Copied, but it doesn\'t work yet. We\'ll tell you when friends can use it.' : 'Invite link copied. Send it to your friends!'); };
$('copyInvite').onclick = copyInvite;
$('copyInvite2').onclick = copyInvite;

$('newBtn').onclick = openLoad;
$('closeModal').onclick = () => $('loadModal').classList.add('hidden');
$('loadModal').addEventListener('pointerdown', (e) => { if (e.target === $('loadModal')) $('loadModal').classList.add('hidden'); });

$('urlInput').oninput = () => {
  if (state.isHost) $('shareChk').checked = kindOf($('urlInput').value) === 'local';
  renderLoadForm();
};
$('shareChk').onchange = renderLoadForm;
$('pasteBtn').onclick = async () => {
  const text = (await wp.paste()).trim();
  if (!text) return toast('Clipboard is empty');
  $('urlInput').value = text;
  $('urlInput').oninput();
};

$('loadForm').onsubmit = async (e) => {
  e.preventDefault();
  const url = $('urlInput').value.trim();
  const kind = kindOf(url);
  if (!kind) return toast('Paste a full link starting with http:// or https://');
  let title = $('titleInput').value.trim();
  const btn = $('loadBtn');
  if (kind === 'youtube' && !title) {
    // Look up the real title so everyone sees it.
    btn.disabled = true; btn.textContent = 'Getting video info…';
    title = wp.youTubeTitle ? await wp.youTubeTitle(url) : (await wp.resolveYouTube(url).catch(() => null))?.title || '';
    btn.disabled = false; btn.textContent = 'Watch together';
  }
  const shared = state.isHost && (kind === 'local' || kind === 'web') && $('shareChk').checked;
  if (shared && /:11470\//.test(url)) {
    // Make sure the host's Stremio server is up before friends start asking it for video.
    btn.disabled = true; btn.textContent = 'Starting Stremio…';
    const s = await wp.ensureStremio();
    btn.disabled = false; btn.textContent = 'Watch together';
    if (!s.running) return toast(s.error);
  }
  const quality = shared && kind === 'local' ? Number($('qualitySel').value) || null : null;
  send({ type: 'load', url, title, shared, quality });
  $('urlInput').value = ''; $('titleInput').value = '';
  $('loadModal').classList.add('hidden');
  renderLoadForm();
};

$('voiceBtn').onclick = async () => {
  if (voice.active) return voice.leave();
  try { await wp.prepareMic?.(); await voice.join(); if (store.get('voiceMuted') === '1') voice.setMuted(true); } catch (e) { toast(`Microphone not available: ${e.message}`); }
};
$('muteBtn').onclick = () => voice.setMuted(!voice.muted);

$('chatForm').onsubmit = (e) => {
  e.preventDefault();
  const text = $('chatInput').value.trim();
  if (!text) return;
  send({ type: 'chat', text });
  $('chatInput').value = '';
};

// ---------- loops ----------
setInterval(() => { if (state.media && state.playerMode !== 'none') engine.tick(); }, 500);

setInterval(async () => {
  const m = state.media;
  if (!m) return;
  if (isExternal(m)) {
    // No local player: show the room's clock so the app still works as a remote.
    if (!dragging) $('timePos').textContent = fmt(engine.expected());
    $('timeDur').textContent = '–:––';
    $('syncInfo').textContent = '';
    return;
  }
  if (!state.playerReady) return;
  const st = await engine.player.getState().catch(() => null);
  if (!st || st.idle) return;
  if (typeof st.duration === 'number' && st.duration > 0 && state.duration !== st.duration) {
    state.duration = st.duration;
    renderStage();
  }
  const pos = typeof st.time === 'number' ? st.time : 0;
  if (!dragging) setSeekUi(pos, playsInPage() ? engine.player.bufferedEnd() : null);
  $('timeDur').textContent = fmt(state.duration);
  const drift = engine.playback ? pos - engine.expected() : 0;
  $('syncInfo').textContent = engine.playback?.playing && Math.abs(drift) > 0.4 ? `Syncing ${drift > 0 ? '+' : ''}${drift.toFixed(1)}s` : '';
}, 250);

// ---------- menu bar and updates (app only) ----------
$('setUpdatesRow').classList.toggle('hidden', inExtension);
async function joinCopied() {
  const text = (await wp.paste()).trim();
  if (!parseInvite(text)) { $('inviteInput').focus(); return toast('Copy the invite link your host sent you, then try again.'); }
  $('inviteInput').value = text;
  $('joinBtn').click();
}
const roomActions = {
  'new-video': () => { if (mayControl()) openLoad(); },
  'copy-invite': () => state.inviteLink && copyInvite(),
  leave: () => $('leaveBtn').click(),
  play: () => togglePlay(),
  resync: () => resyncMe(),
  mute: () => toggleMute(),
  sidebar: () => setPanel(!panelOpen),
};
wp.onMenu?.((id) => {
  if (id === 'settings' || id === 'shortcuts') return topbar.openSettings();
  topbar.closeSettings();
  const inRoom = !$('room').classList.contains('hidden');
  if (inRoom) return roomActions[id]?.();
  if (id === 'host' && !$('hostBtn').disabled) $('hostBtn').click();
  if (id === 'join') joinCopied();
});
if (wp.updates && store.get('updates') !== '0') {
  wp.updates.check().then((u) => {
    if (!u?.version) return;
    $('updateText').textContent = `Couchline ${u.version} is available. You have ${u.current}.`;
    $('updateBar').classList.remove('hidden');
  });
  $('updateBtn').onclick = () => wp.updates.download();
}

// ---------- startup ----------
$('name').value = store.get('name') || '';
if (wp.autoJoin) {
  wp.autoJoin().then((j) => {
    if (j?.removedFrom) return showRemoved(j.removedFrom);
    if (!j || j.error) return showSetupError(j?.error || 'Join a room first: click the Couchline button in Chrome\'s toolbar and paste an invite link.');
    $('name').value = j.name; state.base = j.base; state.secret = j.secret; state.hostToken = null;
    enterRoom();
  });
}
wp.binaries().then((b) => {
  const missing = [];
  if (!b.ytdlp) missing.push('yt-dlp (needed for YouTube)');
  if (!b.cloudflared) missing.push('cloudflared (needed to host for friends)');
  if (missing.length) {
    $('binWarn').textContent = `Missing: ${missing.join(', ')}.` +
      (wp.platform === 'darwin' ? ' Install with: brew install yt-dlp cloudflared' : '');
    $('binWarn').classList.remove('hidden');
  }
});
