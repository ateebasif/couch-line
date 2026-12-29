// Couchline player tab: runs the desktop app's own UI (lib/app.js) inside the
// extension. This file provides what the desktop app normally gets from its
// main process (window.wp), and routes the room connection through the
// extension's background worker so you appear in the room only once.
import * as subsApi from './lib/subtitles-api.js';

// player.html?side is the room without the video: chat, people and voice in
// Chrome's side panel, next to Netflix (which only plays on its own site).
const side = new URLSearchParams(location.search).has('side');
if (side) document.documentElement.classList.add('side');
const myTab = side ? null : await chrome.tabs?.getCurrent?.().catch(() => null);

// hls.js normally uses a blob: worker, which extension pages don't allow.
globalThis.COUCHLINE_HLS_CONFIG = { enableWorker: false };

// A WebSocket look-alike backed by a port to the background worker.
class PortSocket {
  constructor() {
    this.readyState = 0;
    this.port = chrome.runtime.connect({ name: side ? 'player-side' : 'player' });
    this.port.onMessage.addListener((m) => {
      if (m.type === 'raw-open') { this.readyState = 1; this.onopen?.(); this.deliver(m.welcome); }
      else if (m.type === 'raw') this.deliver(m.msg);
      else if (m.type === 'raw-close') this.closed(m.code);
      else if (m.type === 'reload') location.reload(); // the extension switched to another room
    });
    this.port.onDisconnect.addListener(() => this.closed(1006));
  }
  deliver(msg) { if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(msg) }); }
  closed(code) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    try { this.port.disconnect(); } catch {}
    this.onclose?.({ code: code || 1006 });
  }
  send(data) {
    const msg = JSON.parse(data);
    if (msg.type === 'hello') return; // the background worker already said hello
    try { this.port.postMessage({ type: 'send', msg }); } catch {}
  }
  tell(msg) { try { this.port.postMessage(msg); } catch {} } // for the background worker, not the room
  close() { this.closed(1000); }
}

function backgroundState() {
  return new Promise((resolve) => {
    const p = chrome.runtime.connect({ name: 'popup' });
    p.onMessage.addListener((m) => { if (m.type === 'state') { p.disconnect(); resolve(m.state); } });
  });
}

async function autoJoin() {
  // Optional: player.html#join=<invite link>&name=<name> joins straight away.
  const h = new URLSearchParams(location.hash.slice(1));
  // Reopened after closing the last room tab: go back into that room.
  const { closedFrom: c, joined } = await backgroundState();
  const invite = h.get('join') || (!joined && c && `${c.base}/join/${c.secret}`);
  if (invite) {
    const p = chrome.runtime.connect({ name: 'popup' });
    p.postMessage({ type: 'join', invite, name: h.get('name') || c?.name || 'Guest' });
    history.replaceState(null, '', location.pathname);
    await new Promise((resolve) => p.onMessage.addListener((m) => {
      if (m.type === 'state' && (m.state.status === 'connected' || m.state.status === 'error')) { p.disconnect(); resolve(); }
    }));
  }
  const s = await backgroundState();
  if (!s.joined) return s.error ? { error: s.error, removedFrom: s.removedFrom } : null;
  return { base: s.base, secret: s.secret, name: s.name };
}

// YouTube refuses to play embeds that don't say which app they're in, and
// extension pages send no Referer. Name ourselves, only for embeds in our own page.
await chrome.declarativeNetRequest?.updateSessionRules({
  removeRuleIds: [1],
  addRules: [{
    id: 1,
    action: { type: 'modifyHeaders', requestHeaders: [{ header: 'Referer', operation: 'set', value: 'https://github.com/ateebasif/couch-line' }] },
    condition: { urlFilter: '||www.youtube.com/embed/', initiatorDomains: [chrome.runtime.id], resourceTypes: ['sub_frame'] },
  }],
}).catch((e) => console.warn('[couchline] embed rule', e.message));

// Side panels can't show Chrome's microphone question, so ask in a small window
// the first time. The answer counts for the whole extension.
async function prepareMic() {
  const status = () => navigator.permissions.query({ name: 'microphone' }).then((p) => p.state, () => 'granted');
  if (!side || (await status()) !== 'prompt') return;
  const win = await chrome.windows.create({ url: 'mic.html', type: 'popup', width: 440, height: 300 });
  while ((await status()) === 'prompt') {
    if (!(await chrome.windows.get(win.id).catch(() => null))) throw new Error('allow the microphone to join voice.');
    await new Promise((r) => setTimeout(r, 300));
  }
}

const noop = async () => {};
let socket = null;
let youTubeTab = null;
window.wp = {
  platform: 'extension',
  sidePanel: side,
  netflixHere: Boolean(chrome.sidePanel?.open && myTab), // Netflix can take over this tab
  prepareMic,
  // Were we in voice when the tab switched between the player and Netflix? Then rejoin.
  takeVoice: () => chrome.runtime.sendMessage({ type: 'take-voice' }).catch(() => null),
  binaries: async () => ({ mpv: 'n/a', ytdlp: 'n/a', cloudflared: 'n/a' }),
  copy: (t) => navigator.clipboard.writeText(String(t)),
  paste: () => navigator.clipboard.readText().catch(() => ''),
  resolveYouTube: async () => null, // uses YouTube's embedded player (lib/ytembed.js), which has no title to offer
  ensureStremio: async () => ({ running: false, error: 'Playing Stremio links directly needs the Couchline app.' }),
  subs: { search: subsApi.searchTitles, episodes: subsApi.listEpisodes, list: subsApi.listSubtitles, fetch: subsApi.fetchSubtitle },
  setRoomState: noop,
  host: { start: async () => { throw new Error('Hosting a room needs the Couchline app.'); }, stop: noop, onProgress() {} },
  mpv: { load: async () => { throw new Error('Not available in the browser.'); }, setPause: noop, seek: noop, setSpeed: noop, getState: async () => ({ idle: true }), stop: noop, onEvent() {} },
  openSocket: () => { socket = new PortSocket(); socket.tell({ type: 'youtube-tab', version: youTubeTab }); return socket; },
  // The video that has to play in a YouTube tab, if any. For other YouTube
  // videos the player tab is the one playing, so YouTube tabs stay out of it.
  setYouTubeTab: (version) => { if (side) return; youTubeTab = version; socket?.tell({ type: 'youtube-tab', version }); },
  autoJoin,
  // The host's list of removed people uses the background worker's id, not this page's.
  device: async () => (await chrome.storage.local.get('device')).device || '',
  rejoin: ({ base, secret, name }) => new Promise((resolve) => {
    const p = chrome.runtime.connect({ name: 'popup' });
    p.onMessage.addListener((m) => { if (m.type === 'state' && m.state.status === 'connected') { p.disconnect(); resolve(); } });
    p.postMessage({ type: 'join', invite: `${base}/join/${secret}`, name });
    setTimeout(resolve, 10000);
  }),
  leave(closeTab = true) {
    const p = chrome.runtime.connect({ name: 'popup' });
    p.postMessage({ type: 'leave' });
    if (closeTab) setTimeout(() => window.close(), 150);
  },
  openMediaTab(media) {
    if (!media?.url) return;
    const newTab = () => chrome.tabs.create({ url: media.url });
    if (media.kind !== 'netflix' || !window.wp.netflixHere) return newTab();
    // Straight from the click, with nothing awaited first: Chrome requires that to open the panel.
    chrome.sidePanel.setOptions({ tabId: myTab.id, path: 'player.html?side', enabled: true });
    const opened = chrome.sidePanel.open({ tabId: myTab.id });
    // The panel is on its way: hide this page's own sidebar so there aren't two.
    document.documentElement.classList.add('leaving');
    setTimeout(() => document.documentElement.classList.remove('leaving'), 6000); // still here? then show the room again
    socket?.tell({ type: 'carry-voice' });
    opened.then(() => socket?.tell({ type: 'netflix-here', tabId: myTab.id }), () => { document.documentElement.classList.remove('leaving'); newTab(); });
  },
};

await import('./lib/app.js');
