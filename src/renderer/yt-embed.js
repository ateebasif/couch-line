// Runs inside YouTube's embedded player when it's in Couchline: the extension's
// player tab (as a content script) or the app's window (added by main.js).
// Takes commands from the page (ytembed.js) and reports what the video does.
// Any other site's YouTube embeds are left alone.
(() => {
  const extId = globalThis.chrome?.runtime?.id;
  const PARENT = extId ? `chrome-extension://${extId}` : 'file://';
  if (window.parent === window || location.ancestorOrigins?.[0] !== PARENT || window.__couchlineEmbed) return;
  window.__couchlineEmbed = true;

  const REPORT_MS = 250;
  const GESTURE_MS = 1000;  // play/pause this soon after a click is the viewer's doing
  const RESUME_BUFFER = 3;  // seconds loaded before a stalled video counts as caught up
  const post = (type, data) => window.parent.postMessage({ couchline: type, ...data }, extId ? PARENT : '*'); // a file:// page can't be named as a target
  const vid = () => document.querySelector('#movie_player video.html5-main-video') || document.querySelector('video');
  const isAd = () => Boolean(document.querySelector('#movie_player.ad-showing, #movie_player.ad-interrupting'));

  let video = null;
  let ready = false;     // the video itself (not an ad) is loaded and follows the room
  let ad = false;
  let stalled = false;
  let failed = false;
  let lastGesture = 0;
  let blocked = false;   // the browser refused to play with sound until there's a click
  let overlay = false;   // YouTube's own title and links are showing (paused, and a few seconds after)
  let volume = null;     // { volume, muted } from the page

  function bufferedEnd(v) {
    for (let i = 0; i < v.buffered.length; i++) {
      if (v.buffered.start(i) <= v.currentTime + 0.5 && v.buffered.end(i) >= v.currentTime) return v.buffered.end(i);
    }
    return v.currentTime;
  }

  function report() {
    const v = video;
    if (!v) return;
    post('state', { state: {
      at: Date.now(), ready, time: v.currentTime, paused: v.paused, rate: v.playbackRate,
      duration: ready && Number.isFinite(v.duration) ? v.duration : null,
      buffering: !v.paused && v.readyState < 3, bufferedEnd: bufferedEnd(v),
    } });
  }

  function applyVolume() {
    if (!video || !ready || !volume) return;
    if (video.muted !== volume.muted) video.muted = volume.muted;
    if (Math.abs(video.volume - volume.volume) > 0.01) video.volume = volume.volume;
  }

  function setStalled(value) {
    if (stalled === value) return;
    stalled = value;
    post('buffering', { value });
  }

  function play() {
    video.play().then(() => { blocked = false; }, (err) => { if (err.name === 'NotAllowedError') { blocked = true; post('blocked'); } });
  }

  function bind(v) {
    video = v;
    // Only pass on what the viewer did, or the end of the video. YouTube also
    // plays and pauses by itself (loading, ads), which must not reach the room.
    const onToggle = (paused) => {
      // Before the report: the page must learn it was the viewer before it sees the new state.
      if (ready && !ad && (v.ended || Date.now() - lastGesture < GESTURE_MS)) post('pause', { value: paused });
      report();
    };
    v.addEventListener('play', () => onToggle(false));
    v.addEventListener('pause', () => onToggle(true));
    v.addEventListener('playing', () => { if (ready) post('playing'); });
    v.addEventListener('seeked', report);
    v.addEventListener('ratechange', report);
    v.addEventListener('waiting', () => { if (ready && !ad) setStalled(true); report(); });
  }

  function tick() {
    if (failed) return;
    const v = vid();
    // YouTube's error screen (older and current markup): embedding not allowed, removed, private…
    const err = document.querySelector('.ytp-error, yt-interstitial-view-model');
    if (err && err.offsetParent !== null && !v?.currentSrc) {
      failed = true;
      const lines = err.innerText.split('\n').map((l) => l.trim()).filter(Boolean);
      return post('unavailable', { text: (lines[1] || lines[0] || '').slice(0, 160) });
    }
    if (!v) return;
    if (v !== video) bind(v);

    const nowAd = isAd();
    if (nowAd !== ad) {
      ad = nowAd;
      if (ad) { ready = false; stalled = false; }
      post('ad', { value: ad });
    }
    if (!ready && !ad) {
      // Get the video loaded, then hold it until the room says play.
      // (The page sends the volume after our first report: starting without it would start muted.)
      if (v.readyState >= 3 && v.currentSrc && volume) {
        v.pause();
        v.playbackRate = 1;
        ready = true;
        applyVolume();
        report();
        post('ready');
      } else if (v.paused) v.play().catch(() => {});
    }
    if (stalled) {
      const ahead = bufferedEnd(v) - v.currentTime;
      if (v.readyState >= 3 && (ahead >= RESUME_BUFFER || ahead >= v.duration - v.currentTime - 0.5)) setStalled(false);
    }
    const bg = document.querySelector('.player-controls-background');
    const showing = Boolean(bg) && Number(getComputedStyle(bg).opacity) > 0;
    if (showing !== overlay) { overlay = showing; post('overlay', { value: overlay }); }
    applyVolume();
    report();
  }

  window.addEventListener('message', (e) => {
    if (e.source !== window.parent || (extId && e.origin !== PARENT) || e.data?.couchline !== 'cmd') return;
    const { cmd, arg } = e.data;
    if (cmd === 'volume') { volume = arg; return applyVolume(); }
    if (!video || !ready || ad) return;
    if (cmd === 'pause') {
      lastGesture = 0; // what follows is the room's doing, not the viewer's
      if (arg) video.pause();
      else play();
    } else if (cmd === 'seek') video.currentTime = arg;
    else if (cmd === 'speed') video.playbackRate = arg;
  });

  // The frame swallows mouse and keyboard input, so hand it back to the page.
  let lastMove = 0;
  for (const t of ['pointermove', 'mousemove', 'pointerover', 'mouseover']) {
    window.addEventListener(t, (e) => {
      if (Date.now() - lastMove > 200) { lastMove = Date.now(); post('activity'); }
      // While playing, moving the mouse shows our controls; keep YouTube's from appearing under them.
      if (ready && !ad && video && !video.paused) e.stopImmediatePropagation();
    }, true);
  }
  for (const t of ['pointerdown', 'click']) document.addEventListener(t, (e) => { if (e.isTrusted) lastGesture = Date.now(); }, true);
  // The click that unblocks sound only starts the video; YouTube would also toggle it.
  // Decided when the button goes down: the room may get it playing before the click ends.
  let unblocking = false;
  for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
    window.addEventListener(t, (e) => {
      if (!e.isTrusted) return;
      if (t === 'pointerdown') unblocking = blocked;
      if (!unblocking) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (t === 'click') { unblocking = false; play(); }
    }, true);
  }
  document.addEventListener('dblclick', () => post('dblclick'), true);
  window.addEventListener('keydown', (e) => {
    if (ad || e.metaKey || e.ctrlKey || e.altKey || e.key === 'Tab' || e.key === 'Enter') return;
    e.preventDefault();
    e.stopImmediatePropagation();
    post('key', { key: e.key });
  }, true);

  setInterval(tick, REPORT_MS);
  tick();
})();
