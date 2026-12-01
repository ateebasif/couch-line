// The built-in player: a <video> element, plus hls.js for HLS streams
// (Stremio's converter and YouTube). Exposes the same small interface the
// sync engine uses for mpv: getState / setPause / seek / setSpeed.
import Hls from '../../node_modules/hls.js/dist/hls.mjs';

const STALL_MEMORY = 60000; // stalls in the last minute count as "struggling"
const NET_SAMPLES = 6;      // video segments used for the speed estimate

export class HtmlPlayer {
  constructor(video, onEvent) {
    this.video = video;
    this.onEvent = onEvent;
    this.hls = null;
    this.ready = false;
    this.loadToken = 0;
    // Some streams (e.g. Stremio's converted ones) start a couple of seconds
    // in. We jump the gap and count time from the real start, so everyone's
    // 0:00 means the same frame.
    this.offset = 0;
    const v = video;
    const fixGap = () => {
      if (this.ready || !v.buffered.length) return;
      const start = v.buffered.start(0);
      if (start > v.currentTime + 0.05 && start < 10) { this.offset = start; v.currentTime = start; }
    };
    v.addEventListener('loadedmetadata', fixGap);
    v.addEventListener('progress', fixGap);
    this.fixGap = fixGap;
    v.addEventListener('canplay', () => {
      if (!this.ready && v.currentSrc) { this.ready = true; onEvent({ type: 'ready' }); }
      if (!this.stalled) onEvent({ type: 'buffering', value: false });
    });
    v.addEventListener('waiting', () => {
      if (!this.ready) return;
      // A stall during normal playback (not a seek) means the connection is
      // struggling: wait for a healthy buffer before saying we've caught up,
      // so the room doesn't resume, stall and pause again every few seconds.
      const now = Date.now();
      if (!v.seeking) this.stalls = [...this.stalls.filter((t) => now - t < STALL_MEMORY), now];
      this.stalled = { seek: v.seeking };
      onEvent({ type: 'buffering', value: true });
    });
    v.addEventListener('playing', () => { if (!this.stalled) onEvent({ type: 'buffering', value: false }); });
    this.stalled = null;
    this.stalls = [];
    this.stallTimer = setInterval(() => {
      if (!this.stalled || !this.loaded) return;
      const ahead = this.bufferedEnd() - Math.max(0, v.currentTime - this.offset);
      const left = Number.isFinite(v.duration) ? v.duration - v.currentTime : Infinity;
      if (ahead >= this.resumeTarget() || ahead >= left - 0.5) {
        this.stalled = null;
        onEvent({ type: 'buffering', value: false });
      }
    }, 500);
    this.net = [];
    v.addEventListener('play', () => { if (this.ready) onEvent({ type: 'pause', value: false }); });
    v.addEventListener('pause', () => { if (this.ready) onEvent({ type: 'pause', value: true }); });
    v.addEventListener('error', () => {
      if (!v.getAttribute('src') && !this.hls) return;
      const code = v.error?.code;
      onEvent({ type: 'error', fatal: true, text: code === 4 ? 'This video format can\'t play inside the app.' : 'The video failed to load.' });
    });
  }

  async load({ type, src }) {
    this.unload();
    const token = ++this.loadToken;
    const v = this.video;
    v.pause();
    if (type === 'hls') {
      if (!Hls.isSupported()) throw new Error('HLS is not supported here.');
      const hls = new Hls({ maxBufferLength: 30, maxMaxBufferLength: 120, startPosition: 0, capLevelToPlayerSize: false, ...(globalThis.COUCHLINE_HLS_CONFIG || {}) });
      this.hls = hls;
      hls.on(Hls.Events.BUFFER_APPENDED, () => this.fixGap());
      // Download speed vs. what the video needs, from each loaded segment.
      hls.on(Hls.Events.FRAG_LOADED, (_e, data) => {
        if (token !== this.loadToken || data.frag?.type !== 'main') return;
        const st = data.frag.stats || {};
        const bytes = st.loaded || st.total || 0;
        const ms = (st.loading?.end || 0) - (st.loading?.start || 0);
        const secs = data.frag.duration || 0;
        if (!bytes || ms <= 0 || secs <= 0) return;
        this.net = [...this.net, { bytes, ms, secs }].slice(-NET_SAMPLES);
        const sum = (k) => this.net.reduce((a, x) => a + x[k], 0);
        this.onEvent({ type: 'net', mbps: (sum('bytes') * 8) / (sum('ms') * 1000), need: (sum('bytes') * 8) / (sum('secs') * 1e6) });
      });
      hls.on(Hls.Events.ERROR, (_e, data) => {
        if (!data.fatal || token !== this.loadToken) return;
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) { hls.recoverMediaError(); return; }
        this.onEvent({ type: 'error', fatal: true, text: data.type === Hls.ErrorTypes.NETWORK_ERROR
          ? 'Couldn\'t reach the video stream.' : 'The video stream failed.' });
      });
      hls.loadSource(src);
      hls.attachMedia(v);
    } else {
      v.src = src;
      v.load();
    }
  }

  // Seconds of video to have loaded before a stalled player counts as caught
  // up: more if it keeps stalling, less after a seek.
  resumeTarget() {
    if (this.stalled?.seek) return 3;
    return this.stalls.length >= 2 ? 10 : 5;
  }

  unload() {
    this.ready = false;
    this.offset = 0;
    this.stalled = null;
    this.stalls = [];
    this.net = [];
    if (this.hls) { this.hls.destroy(); this.hls = null; }
    const v = this.video;
    if (v.getAttribute('src')) { v.removeAttribute('src'); v.load(); }
  }

  get loaded() { return Boolean(this.hls || this.video.getAttribute('src')); }

  async getState() {
    const v = this.video;
    if (!this.loaded) return { idle: true };
    return {
      running: true,
      ready: this.ready,
      time: Math.max(0, v.currentTime - this.offset),
      paused: v.paused,
      duration: Number.isFinite(v.duration) ? v.duration - this.offset : null,
      buffering: !v.paused && v.readyState < 3,
      idle: false,
    };
  }

  async setPause(paused) {
    if (paused) this.video.pause();
    else await this.video.play().catch(() => {});
  }

  async seek(t) { this.video.currentTime = Math.max(0, t) + this.offset; }
  async setSpeed(s) { this.video.playbackRate = s; }

  bufferedEnd() {
    const v = this.video;
    for (let i = 0; i < v.buffered.length; i++) {
      if (v.buffered.start(i) <= v.currentTime + 0.5) {
        if (v.buffered.end(i) >= v.currentTime) return v.buffered.end(i) - this.offset;
      }
    }
    return v.currentTime - this.offset;
  }
}
