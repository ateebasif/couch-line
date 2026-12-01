// The built-in player: a <video> element, plus hls.js for HLS streams
// (Stremio's converter and YouTube). Exposes the same small interface the
// sync engine uses for mpv: getState / setPause / seek / setSpeed.
import Hls from '../../node_modules/hls.js/dist/hls.mjs';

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
      onEvent({ type: 'buffering', value: false });
    });
    v.addEventListener('waiting', () => onEvent({ type: 'buffering', value: true }));
    v.addEventListener('playing', () => onEvent({ type: 'buffering', value: false }));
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

  unload() {
    this.ready = false;
    this.offset = 0;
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
