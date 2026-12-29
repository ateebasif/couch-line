// YouTube inside the extension's player tab: YouTube's own embedded player in
// an iframe, driven by extension/yt-embed.js running inside that frame. Exposes
// the same small interface as HtmlPlayer (getState / setPause / seek / setSpeed).
// The desktop app doesn't use this; it plays YouTube with yt-dlp.
const ORIGIN = 'https://www.youtube.com';
const LOAD_TIMEOUT = 30000; // neither a video nor an ad by then: use a YouTube tab instead

export function youTubeId(url) {
  try {
    const u = new URL(url);
    const id = /(^|\.)youtu\.be$/.test(u.hostname) ? u.pathname.split('/')[1]
      : /(^|\.)youtube\.com$/.test(u.hostname) ? u.searchParams.get('v') || u.pathname.match(/^\/(?:shorts|embed|live)\/([^/]+)/)?.[1]
      : null;
    return /^[\w-]{6,20}$/.test(id || '') ? id : null;
  } catch { return null; }
}

export class YouTubeEmbedPlayer {
  // onEvent gets HtmlPlayer's events, plus: ad { value }, blocked (Chrome wants a
  // click before it plays sound), unavailable { text }, activity, dblclick, key { key }.
  constructor(video, onEvent) {
    this.video = video; // the built-in player's <video>; the frame goes on top of it
    this.onEvent = onEvent;
    this.frame = null;
    this.last = null; // newest report from the frame
    this.volume = { volume: 1, muted: false };
    window.addEventListener('message', (e) => {
      if (!this.frame || e.source !== this.frame.contentWindow || e.origin !== ORIGIN) return;
      if (e.data?.couchline) this.onFrame(e.data.couchline, e.data);
    });
  }

  load(id) {
    this.unload();
    const f = document.createElement('iframe');
    f.className = 'yt-frame';
    f.allow = 'autoplay; encrypted-media';
    // Starts muted and paused by yt-embed.js once loaded; the room decides when to play.
    f.src = `${ORIGIN}/embed/${id}?${new URLSearchParams({ autoplay: 1, mute: 1, controls: 0, disablekb: 1, fs: 0, playsinline: 1, rel: 0, iv_load_policy: 3 })}`;
    this.frame = f;
    this.video.after(f);
    this.timer = setTimeout(() => this.onEvent({ type: 'unavailable', text: '' }), LOAD_TIMEOUT);
  }

  unload() {
    clearTimeout(this.timer);
    this.frame?.remove();
    this.frame = null;
    this.last = null;
  }

  onFrame(type, data) {
    if (type === 'state') {
      if (!this.last) this.setVolume(this.volume);
      this.last = data.state;
    } else {
      if (type === 'ready' || type === 'ad') clearTimeout(this.timer);
      this.onEvent({ ...data, type });
    }
  }

  cmd(cmd, arg) { this.frame?.contentWindow?.postMessage({ couchline: 'cmd', cmd, arg }, ORIGIN); }

  // Reports arrive a few times a second; fill in the time since the last one.
  time() {
    const s = this.last;
    if (!s) return 0;
    const t = s.paused || s.buffering ? s.time : s.time + ((Date.now() - s.at) / 1000) * s.rate;
    return s.duration ? Math.min(t, s.duration) : t;
  }

  async getState() {
    const s = this.last;
    if (!s) return { idle: true };
    return { running: true, ready: s.ready, time: this.time(), paused: s.paused, duration: s.duration, buffering: s.buffering, idle: false };
  }

  async setPause(paused) { this.cmd('pause', paused); }
  async seek(t) {
    // Until the frame reports back, assume the seek landed (avoids seeking twice).
    if (this.last) this.last = { ...this.last, time: Math.max(0, t), at: Date.now() };
    this.cmd('seek', Math.max(0, t));
  }
  async setSpeed(s) { this.cmd('speed', s); }
  setVolume(v) { this.volume = v; this.cmd('volume', v); }
  bufferedEnd() { return this.last?.bufferedEnd || 0; }
}
