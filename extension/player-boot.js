// Couchline player tab: runs the desktop app's own UI (lib/app.js) inside the
// extension. This file provides what the desktop app normally gets from its
// main process (window.wp), and routes the room connection through the
// extension's background worker so you appear in the room only once.
import * as subsApi from './lib/subtitles-api.js';

// hls.js normally uses a blob: worker, which extension pages don't allow.
globalThis.COUCHLINE_HLS_CONFIG = { enableWorker: false };

// A WebSocket look-alike backed by a port to the background worker.
class PortSocket {
  constructor() {
    this.readyState = 0;
    this.port = chrome.runtime.connect({ name: 'player' });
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
  if (h.get('join')) {
    const p = chrome.runtime.connect({ name: 'popup' });
    p.postMessage({ type: 'join', invite: h.get('join'), name: h.get('name') || 'Guest' });
    history.replaceState(null, '', location.pathname);
    await new Promise((resolve) => p.onMessage.addListener((m) => {
      if (m.type === 'state' && (m.state.status === 'connected' || m.state.status === 'error')) { p.disconnect(); resolve(); }
    }));
  }
  const s = await backgroundState();
  if (!s.joined) return s.error ? { error: s.error } : null;
  return { base: s.base, secret: s.secret, name: s.name };
}

const noop = async () => {};
window.wp = {
  platform: 'extension',
  binaries: async () => ({ mpv: 'n/a', ytdlp: 'n/a', cloudflared: 'n/a' }),
  copy: (t) => navigator.clipboard.writeText(String(t)),
  paste: () => navigator.clipboard.readText().catch(() => ''),
  resolveYouTube: async () => { throw new Error('YouTube plays in its own tab in the extension.'); },
  ensureStremio: async () => ({ running: false, error: 'Playing Stremio links directly needs the Couchline app.' }),
  subs: { search: subsApi.searchTitles, episodes: subsApi.listEpisodes, list: subsApi.listSubtitles, fetch: subsApi.fetchSubtitle },
  setRoomState: noop,
  host: { start: async () => { throw new Error('Hosting a room needs the Couchline app.'); }, stop: noop, onProgress() {} },
  mpv: { load: async () => { throw new Error('Not available in the browser.'); }, setPause: noop, seek: noop, setSpeed: noop, getState: async () => ({ idle: true }), stop: noop, onEvent() {} },
  openSocket: () => new PortSocket(),
  autoJoin,
  leave(closeTab = true) {
    const p = chrome.runtime.connect({ name: 'popup' });
    p.postMessage({ type: 'leave' });
    if (closeTab) setTimeout(() => window.close(), 150);
  },
  openMediaTab(media) { if (media?.url) chrome.tabs.create({ url: media.url }); },
};

await import('./lib/app.js');
