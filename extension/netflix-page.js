// Runs inside Netflix's own page (MAIN world) so it can use Netflix's player
// API. Setting <video>.currentTime directly makes Netflix show an error, so
// seeking must go through this API. The content script talks to us with
// window.postMessage.
(() => {
  if (window.__couchlineBridge) return;
  window.__couchlineBridge = true;

  function player() {
    try {
      const vp = window.netflix.appContext.state.playerApp.getAPI().videoPlayer;
      const ids = vp.getAllPlayerSessionIds();
      const id = ids.find((s) => s.startsWith('watch')) || ids[0];
      return id ? vp.getVideoPlayerBySessionId(id) : null;
    } catch { return null; }
  }

  // Seconds of video loaded from here on (1e6: up to the end).
  function ahead(v) {
    for (let i = 0; i < v.buffered.length; i++) {
      if (v.buffered.start(i) <= v.currentTime + 0.5 && v.buffered.end(i) >= v.currentTime) {
        return v.buffered.end(i) >= v.duration - 0.5 ? 1e6 : v.buffered.end(i) - v.currentTime;
      }
    }
    return 0;
  }

  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.__wp !== 'req') return;
    const { id, cmd, arg } = e.data;
    let result = null;
    let error = null;
    try {
      const p = player();
      const v = document.querySelector('video');
      switch (cmd) {
        case 'state':
          if (!v) break;
          result = {
            time: p ? p.getCurrentTime() / 1000 : v.currentTime,
            paused: p ? p.isPaused() : v.paused,
            duration: p ? p.getDuration() / 1000 : v.duration,
            // Netflix may pause its own video while it loads, so paused doesn't rule this out.
            buffering: v.readyState < 3 || v.seeking,
            ahead: ahead(v),
            ready: Boolean(p) && v.readyState >= 2,
            idle: false,
          };
          break;
        case 'play': p ? p.play() : v?.play(); break;
        case 'pause': p ? p.pause() : v?.pause(); break;
        case 'seek': if (p) p.seek(Math.max(0, Math.round(arg * 1000))); break;
        case 'speed': if (v) v.playbackRate = arg; break;
      }
    } catch (err) {
      error = String(err && err.message || err);
    }
    window.postMessage({ __wp: 'res', id, result, error }, '*');
  });
})();
