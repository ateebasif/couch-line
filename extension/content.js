// Netflix / YouTube tab: keeps the site's player in sync with the room and
// shows a small floating panel (status, "watch together" buttons, chat).
(async () => {
  if (window.top !== window || window.__couchlineContent) return;
  window.__couchlineContent = true;

  const { Clock, SyncEngine } = await import(chrome.runtime.getURL('lib/sync.js'));
  const IS_YT = /(^|\.)youtube\.com$/.test(location.hostname);

  // ---------- per-site adapters ----------
  let selfSeekUntil = 0;
  let ownSeek = null; // Netflix: our last jump, which can take many seconds to land
  let site;
  if (!IS_YT) {
    // Netflix: talk to netflix-page.js (MAIN world), which uses Netflix's own
    // player API. Setting <video>.currentTime directly makes Netflix error out.
    let reqId = 0;
    const pending = new Map();
    window.addEventListener('message', (e) => {
      if (e.source !== window || e.data?.__wp !== 'res') return;
      const done = pending.get(e.data.id);
      if (done) { pending.delete(e.data.id); done(e.data.result); }
    });
    const call = (cmd, arg) => new Promise((resolve) => {
      const id = ++reqId;
      pending.set(id, resolve);
      window.postMessage({ __wp: 'req', id, cmd, arg }, '*');
      setTimeout(() => { if (pending.delete(id)) resolve(null); }, 1500);
    });
    site = {
      kind: 'netflix', label: 'Netflix', followEpisodes: true,
      currentId: () => location.pathname.match(/\/watch\/(\d+)/)?.[1] || null,
      roomId: (m) => (m?.kind === 'netflix' ? m.url.match(/\/watch\/(\d+)/)?.[1] : null),
      goTo: (id) => { location.href = `${location.origin}/watch/${id}`; },
      shareUrl: (id) => `https://www.netflix.com/watch/${id}`,
      title: () => document.querySelector('[data-uia="video-title"]')?.innerText?.replace(/\s+/g, ' ').trim() || 'Netflix',
      isAd: () => false,
      player: {
        getState: async () => (await call('state')) || { idle: true },
        setPause: (p) => call(p ? 'pause' : 'play'),
        seek: (t) => { selfSeekUntil = Date.now() + 2500; ownSeek = { t, at: Date.now() }; return call('seek', t); },
        setSpeed: (s) => call('speed', s),
      },
    };
  } else {
    // YouTube: the page's <video> can be driven directly.
    const vid = () => document.querySelector('#movie_player video.html5-main-video') || document.querySelector('video');
    const isAd = () => Boolean(document.querySelector('#movie_player.ad-showing, #movie_player.ad-interrupting'));
    const ytId = (url) => {
      try {
        const u = new URL(url);
        if (/youtu\.be$/.test(u.hostname)) return u.pathname.slice(1).split('/')[0] || null;
        return u.searchParams.get('v') || u.pathname.match(/\/(shorts|embed|live)\/([\w-]+)/)?.[2] || null;
      } catch { return null; }
    };
    site = {
      kind: 'youtube', label: 'YouTube', followEpisodes: false,
      currentId: () => (location.pathname === '/watch' ? new URLSearchParams(location.search).get('v') : null),
      roomId: (m) => (m?.kind === 'youtube' ? ytId(m.url) : null),
      goTo: (id) => { location.href = `https://www.youtube.com/watch?v=${id}`; },
      shareUrl: (id) => `https://www.youtube.com/watch?v=${id}`,
      title: () => document.querySelector('h1.ytd-watch-metadata')?.innerText?.trim() || document.title.replace(/^\(\d+\)\s*/, '').replace(/ - YouTube$/, ''),
      isAd,
      player: {
        getState: async () => {
          const v = vid();
          if (!v) return { idle: true };
          return { time: v.currentTime, paused: v.paused, duration: v.duration, buffering: !v.paused && v.readyState < 3, ready: v.readyState >= 2 && !isAd(), idle: false };
        },
        setPause: async (p) => { const v = vid(); if (!v || isAd()) return; if (p) v.pause(); else await v.play().catch(() => {}); },
        seek: async (t) => { const v = vid(); if (!v || isAd()) return; selfSeekUntil = Date.now() + 2500; v.currentTime = t; },
        setSpeed: async (s) => { const v = vid(); if (v && !isAd()) v.playbackRate = s; },
      },
    };
  }
  const player = site.player;

  // ---------- room connection (via the background worker) ----------
  let room = null;
  let port = null;
  const clock = new Clock();
  const send = (msg) => { try { port?.postMessage({ type: 'send', msg }); } catch {} };
  const engine = new SyncEngine({
    player, clock,
    sendControl: (action, position) => send({ type: 'control', action, position }),
    log: (m) => console.debug('[Couchline]', m),
    slowSeeks: IS_YT ? null : { maxLead: () => (room?.settings?.waitForBuffering === false ? 8 : 2) }, // the room waits after 2s of loading
    maxSpeedDelta: 0.1, // jumping is slow on these sites, so close small gaps by playing a little faster or slower
  });

  const watchId = () => site.currentId();
  const roomWatchId = () => site.roomId(room?.media);
  const inRoom = () => room?.status === 'connected';
  // The Couchline player tab is already playing the room's YouTube video.
  const inPlayerTab = () => IS_YT && Boolean(room?.youTubeInPlayer);
  let hadSide = false; // this tab had the sidebar beside it
  let spare = false; // another Netflix tab is the one following the room
  const isOurTitle = () => inRoom() && !inPlayerTab() && !spare && roomWatchId() && roomWatchId() === watchId();

  let ready = false;
  let buffering = false;
  let lastStatus = '';
  let lastServerPb = '';
  let lastWatchId = watchId();

  function sendStatus() {
    const watching = Boolean(isOurTitle());
    const st = { watching, ready: watching && ready, buffering: watching && (buffering || site.isAd()) };
    const s = JSON.stringify(st);
    if (s !== lastStatus && inRoom()) { lastStatus = s; send({ type: 'status', ...st }); }
  }
  function setReady(v) {
    if (ready === v) return;
    ready = v;
    engine.setReady(v);
    sendStatus();
  }

  // Which title this tab shows, so the background can pick the tab that follows the room.
  function sendTitle() {
    try { port?.postMessage({ type: 'title', id: watchId(), visible: document.visibilityState === 'visible' }); } catch {}
  }
  document.addEventListener('visibilitychange', sendTitle);

  function connectPort() {
    port = chrome.runtime.connect({ name: site.kind });
    port.onMessage.addListener(onRoomState);
    sendTitle();
    port.onDisconnect.addListener(() => { port = null; setTimeout(connectPort, 1000); });
  }

  function onRoomState(m) {
    if (m.type !== 'state') return;
    const wasConnected = inRoom();
    const wasInPlayerTab = inPlayerTab();
    room = m.state;
    const wasSpare = spare;
    spare = Boolean(m.spare);
    hadSide = Boolean(m.hadSide);
    if (spare && !wasSpare && roomWatchId() && roomWatchId() === watchId()) player.setPause(true); // don't play it twice
    if (!spare && wasSpare) { lastServerPb = ''; lastStatus = ''; }
    clock.offset = room.clockOffset;
    if (inRoom() && !wasConnected) lastStatus = ''; // (re)joined: resend our status
    if (m.event === 'error') toast(m.text);
    if (m.event === 'playback' && m.by && m.by !== room.name && m.by !== 'Couchline' && isOurTitle()) {
      toast(`${m.by} ${{ play: 'pressed play', pause: 'paused', seek: 'skipped' }[m.action] || 'changed playback'}`);
    }
    // The player tab took over this video: don't play it twice.
    if (inPlayerTab() && roomWatchId() === watchId() && (!wasInPlayerTab || m.event === 'media')) player.setPause(true);
    // Someone loaded a new title on this site: follow them.
    if (m.event === 'media' && !inPlayerTab() && !spare && roomWatchId() && roomWatchId() !== watchId()) {
      toast(`${m.by} picked ${room.media.title}`);
      return goToRoomTitle();
    }
    if (m.event === 'media') { setReady(false); lastStatus = ''; }
    if (isOurTitle()) {
      const pb = JSON.stringify(room.playback);
      // 'revert': we aren't allowed to control playback, so go back to the room's (unchanged) state.
      if (pb !== lastServerPb || m.action === 'revert') { lastServerPb = pb; engine.setPlayback(room.playback); }
    } else if (ready) {
      setReady(false);
    }
    sendStatus();
    render(m.event === 'chat');
  }

  function goToRoomTitle() {
    const id = roomWatchId();
    if (id) site.goTo(id);
  }

  function shareCurrent() {
    const id = watchId();
    if (!id || !inRoom()) return;
    send({ type: 'load', url: site.shareUrl(id), title: site.title() });
  }

  // Netflix pauses and plays its own video while it loads (after a jump, or on a
  // slow connection). Without a click or key just before, that's not the viewer.
  let lastGesture = 0;
  let lastLoading = 0;
  for (const t of ['pointerdown', 'click', 'keydown']) window.addEventListener(t, (e) => { if (e.isTrusted && !host.contains(e.target)) lastGesture = Date.now(); }, true);
  const bySite = () => !IS_YT && Date.now() - lastGesture > 1000 && (Date.now() - lastLoading < 1500 || Date.now() < selfSeekUntil);
  // Loaded enough to carry on? A little at a time would stop everyone again at once.
  let loadedSince = 0;
  async function checkLoading() {
    const st = await player.getState();
    if (!st || st.idle) return;
    if (st.buffering) { lastLoading = Date.now(); loadedSince = 0; buffering = true; }
    else if (buffering) { loadedSince ||= Date.now(); if (st.ahead >= 4 || Date.now() - loadedSince > 5000) buffering = false; }
    sendStatus();
  }

  // ---------- video element events (user actions in the site's own player) ----------
  let video = null;
  function bindVideo() {
    const v = document.querySelector(IS_YT ? '#movie_player video.html5-main-video' : 'video') || document.querySelector('video');
    if (v === video) return;
    video = v;
    if (!v) return;
    const mine = () => ready && isOurTitle() && !site.isAd();
    v.addEventListener('play', () => { if (mine() && !bySite()) engine.onLocalPause(false); });
    // Chrome itself pauses muted videos in hidden tabs: that isn't you pausing for everyone.
    v.addEventListener('pause', () => { if (mine() && !(document.hidden && v.muted) && !bySite()) engine.onLocalPause(true); });
    v.addEventListener('seeked', async () => {
      if (!mine() || Date.now() < selfSeekUntil) return;
      const s = await player.getState();
      if (typeof s.time !== 'number') return;
      const ours = ownSeek && lastGesture < ownSeek.at && Date.now() - ownSeek.at < 60000 && Math.abs(s.time - ownSeek.t) < 3;
      ownSeek = null;
      if (!ours) engine.onLocalSeek(s.time);
    });
    v.addEventListener('waiting', () => { buffering = true; lastLoading = Date.now(); sendStatus(); });
    if (!IS_YT) return; // checkLoading says when it's over
    v.addEventListener('playing', () => { buffering = false; sendStatus(); });
    v.addEventListener('canplay', () => { buffering = false; sendStatus(); });
  }

  let wasAd = false;
  setInterval(async () => {
    bindVideo();
    const wid = watchId();
    if (wid !== lastWatchId) {
      const prev = lastWatchId;
      lastWatchId = wid;
      setReady(false);
      lastStatus = '';
      // Netflix: next episode autoplayed (or you picked another one) while
      // watching the room's title, so take the room along.
      if (site.followEpisodes && wid && prev && prev === roomWatchId() && inRoom() && !spare) shareCurrent();
      sendTitle();
      sendStatus();
      render();
    }
    // Ads (YouTube): pause syncing until the video itself is back.
    const ad = site.isAd();
    if (ad !== wasAd) { wasAd = ad; if (ad) setReady(false); sendStatus(); render(); }
    if (!isOurTitle() || ad) return;
    if (!IS_YT) await checkLoading();
    if (!ready) {
      const st = await player.getState();
      if (st?.ready) setReady(true);
    } else {
      await engine.tick();
    }
  }, 500);

  // ---------- floating panel ----------
  const host = document.createElement('div');
  host.id = 'couchline-root';
  host.style.display = 'none'; // until we know you're in a room
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>
      :host { all: initial; position: fixed; top: 76px; right: 20px; z-index: 2147483647;
        font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #f4f4f7; }
      * { box-sizing: border-box; }
      .hidden { display: none !important; }
      button { font: inherit; color: inherit; cursor: pointer; border: 0; }
      .pill { display: flex; align-items: center; gap: 8px; height: 36px; padding: 0 12px 0 6px; border-radius: 999px;
        background: rgba(18,18,26,.82); backdrop-filter: blur(14px); border: 1px solid rgba(255,255,255,.12);
        box-shadow: 0 8px 30px rgba(0,0,0,.5); font-weight: 650; }
      .pill:hover { background: rgba(30,30,42,.92); }
      .logo { width: 24px; height: 24px; border-radius: 8px; display: grid; place-items: center; flex: none;
        background: linear-gradient(135deg,#8b5cf6,#d946ef 55%,#ec4899); }
      .dot { width: 8px; height: 8px; border-radius: 50%; background: #6e6e7d; flex: none; }
      .dot.ok { background: #34d399; } .dot.warn { background: #fbbf24; }
      .badge { min-width: 18px; height: 18px; padding: 0 5px; border-radius: 999px; background: #ec4899; color: #fff;
        font-size: 11px; display: grid; place-items: center; }
      .card { width: 320px; max-height: min(560px, calc(100vh - 120px)); display: flex; flex-direction: column; overflow: hidden;
        border-radius: 18px; background: rgba(14,14,20,.9); backdrop-filter: blur(18px); border: 1px solid rgba(255,255,255,.1);
        box-shadow: 0 16px 50px rgba(0,0,0,.6); }
      .head { display: flex; align-items: center; gap: 10px; padding: 12px 12px 10px 14px; border-bottom: 1px solid rgba(255,255,255,.07); }
      .head .t { flex: 1; min-width: 0; }
      .head .name { font-weight: 700; font-size: 14px; }
      .head .sub { font-size: 11px; color: #a7a7b5; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .icon { width: 28px; height: 28px; border-radius: 8px; background: transparent; color: #a7a7b5; display: grid; place-items: center; }
      .icon:hover { background: rgba(255,255,255,.08); color: #fff; }
      .body { padding: 12px 14px; display: flex; flex-direction: column; gap: 10px; min-height: 0; flex: 1; }
      .now { padding: 10px 12px; border-radius: 12px; background: rgba(255,255,255,.05); }
      .label { font-size: 10px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: #6e6e7d; }
      .title { font-weight: 650; margin-top: 2px; }
      .state { font-size: 11px; color: #a7a7b5; margin-top: 2px; }
      .btn { height: 36px; border-radius: 10px; font-weight: 650; background: linear-gradient(135deg,#8b5cf6,#d946ef 55%,#ec4899);
        color: #fff; box-shadow: 0 6px 18px rgba(168,85,247,.3); }
      .btn:hover { filter: brightness(1.08); }
      .note { font-size: 12px; color: #a7a7b5; }
      .ghost-btn { background: rgba(255,255,255,.08); box-shadow: none; }
      .ghost-btn:hover { background: rgba(255,255,255,.14); filter: none; }
      .chat { flex: 1; min-height: 120px; max-height: 260px; overflow-y: auto; display: flex; flex-direction: column; gap: 4px; }
      .msg { max-width: 85%; display: flex; flex-direction: column; align-items: flex-start; }
      .msg .who { font-size: 10px; font-weight: 650; color: #6e6e7d; margin: 4px 0 1px 8px; }
      .bubble { padding: 6px 10px; border-radius: 14px 14px 14px 4px; background: rgba(255,255,255,.08); overflow-wrap: anywhere; }
      .msg.me { align-self: flex-end; align-items: flex-end; }
      .msg.me .bubble { background: linear-gradient(135deg,#8b5cf6,#ec4899); border-radius: 14px 14px 4px 14px; }
      .msg.sys { align-self: center; font-size: 11px; color: #6e6e7d; }
      form { display: flex; gap: 6px; }
      input { flex: 1; height: 36px; padding: 0 12px; border-radius: 10px; border: 1px solid rgba(255,255,255,.1);
        background: rgba(0,0,0,.4); color: #fff; font: inherit; outline: none; }
      input:focus { border-color: rgba(139,92,246,.7); }
      .send { width: 36px; border-radius: 10px; background: linear-gradient(135deg,#8b5cf6,#ec4899); color: #fff; }
      .toast { position: absolute; right: 0; top: 46px; white-space: nowrap; padding: 8px 12px; border-radius: 999px;
        background: rgba(18,18,26,.9); border: 1px solid rgba(255,255,255,.12); font-size: 12px; box-shadow: 0 8px 24px rgba(0,0,0,.5); }
      .wait { position: fixed; top: 76px; left: 50%; transform: translateX(-50%); max-width: min(560px, calc(100vw - 40px)); padding: 12px 18px;
        border-radius: 16px; background: rgba(18,18,26,.92); border: 1px solid rgba(251,191,36,.45); box-shadow: 0 12px 40px rgba(0,0,0,.6);
        text-align: center; pointer-events: none; }
      .wait b { display: block; font-size: 15px; font-weight: 700; }
      .wait span { font-size: 12px; color: #c9c9d4; }
    </style>
    <div class="wait hidden" id="wait" role="status"><b id="waitWho"></b><span id="waitHint"></span></div>
    <button class="pill" id="pill" title="Couchline">
      <span class="logo"><svg class="cl-mark" viewBox="214 300 596 440" width="17" height="13" aria-hidden="true"><defs><mask id="clcut1"><rect width="1024" height="1024" fill="#fff"/><path d="M 478 392 C 478 376 494 367 508 375 L 572 418 C 584 426 584 444 572 452 L 508 495 C 494 503 478 494 478 478 Z" fill="#000"/></mask></defs><g fill="#fff" mask="url(#clcut1)"><rect x="302" y="318" width="420" height="250" rx="78"/><rect x="226" y="462" width="124" height="214" rx="62"/><rect x="674" y="462" width="124" height="214" rx="62"/><rect x="318" y="560" width="388" height="116" rx="34"/><rect x="268" y="660" width="44" height="66" rx="18"/><rect x="712" y="660" width="44" height="66" rx="18"/></g></svg></span>
      <span id="pillText">Couchline</span><span class="dot" id="pillDot"></span><span class="badge hidden" id="unread"></span>
    </button>
    <div class="card hidden" id="card">
      <div class="head">
        <span class="logo"><svg class="cl-mark" viewBox="214 300 596 440" width="17" height="13" aria-hidden="true"><defs><mask id="clcut2"><rect width="1024" height="1024" fill="#fff"/><path d="M 478 392 C 478 376 494 367 508 375 L 572 418 C 584 426 584 444 572 452 L 508 495 C 494 503 478 494 478 478 Z" fill="#000"/></mask></defs><g fill="#fff" mask="url(#clcut2)"><rect x="302" y="318" width="420" height="250" rx="78"/><rect x="226" y="462" width="124" height="214" rx="62"/><rect x="674" y="462" width="124" height="214" rx="62"/><rect x="318" y="560" width="388" height="116" rx="34"/><rect x="268" y="660" width="44" height="66" rx="18"/><rect x="712" y="660" width="44" height="66" rx="18"/></g></svg></span>
        <div class="t"><div class="name">Couchline</div><div class="sub" id="sub"></div></div>
        <button class="icon" id="collapse" title="Minimise"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M5 12h14"/></svg></button>
      </div>
      <div class="body">
        <div class="note hidden" id="notJoined">Click the Couchline button in Chrome's toolbar and paste your invite link to join a room.</div>
        <div class="now hidden" id="now"><div class="label">Room is watching</div><div class="title" id="nowTitle"></div><div class="state" id="nowState"></div></div>
        <button class="btn hidden" id="goBtn">Watch with them</button>
        <button class="btn hidden" id="shareBtn">Watch this together</button>
        <button class="btn ghost-btn hidden" id="resyncBtn" title="Jump to where everyone is">⟳ Resync my video</button>
        <button class="btn ghost-btn hidden" id="sideBtn">Chat and voice beside the video</button>
        <div class="chat hidden" id="chat"></div>
        <form id="form" class="hidden"><input id="input" placeholder="Message…" maxlength="500" autocomplete="off"><button class="send" title="Send">➜</button></form>
      </div>
    </div>
    <div class="toast hidden" id="toast"></div>`;
  const $ = (id) => shadow.getElementById(id);

  // Keep Netflix's keyboard shortcuts (space = pause, f = fullscreen…) out of our input.
  for (const type of ['keydown', 'keyup', 'keypress']) host.addEventListener(type, (e) => e.stopPropagation());

  let expanded = !watchId();
  let wasJoined = false;
  let goodbye = null; // the room just ended or you were removed: say so briefly, then disappear
  let unread = 0;
  $('pill').onclick = () => {
    // The sidebar is hidden: bring it back, rather than a second small chat.
    if (hadSide && isOurTitle() && room.canOpenSide) { unread = 0; chrome.runtime.sendMessage({ type: 'open-side' }).catch(() => {}); return render(); }
    openCard();
  };
  const openCard = () => { expanded = true; unread = 0; render(); scrollChat(); };
  $('collapse').onclick = () => { expanded = false; render(); };
  $('goBtn').onclick = goToRoomTitle;
  $('shareBtn').onclick = shareCurrent;
  $('sideBtn').onclick = () => { chrome.runtime.sendMessage({ type: 'open-side' }).catch(() => {}); expanded = false; render(); };
  $('resyncBtn').onclick = async () => { if (await engine.resync()) toast('Resynced'); };
  $('form').onsubmit = (e) => {
    e.preventDefault();
    const text = $('input').value.trim();
    if (text) send({ type: 'chat', text });
    $('input').value = '';
  };

  let toastTimer;
  function toast(text) {
    if (expanded) return;
    $('toast').textContent = text;
    $('toast').classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => $('toast').classList.add('hidden'), 3500);
  }

  // Why the video stopped, on the video itself: the sidebar may be hidden.
  let waitingFor = [];
  function renderWaiting() {
    const show = inRoom() && Boolean(room.waiting) && Boolean(isOurTitle());
    $('wait').classList.toggle('hidden', !show);
    if (!show) { waitingFor = []; return; }
    const slow = room.members.filter((m) => m.watching && m.buffering);
    if (slow.length) waitingFor = slow;
    const me = waitingFor.some((m) => m.id === room.myId);
    const names = waitingFor.filter((m) => m.id !== room.myId).map((m) => m.name);
    $('waitWho').textContent = me ? 'Your video is loading' : `Waiting for ${names.join(' and ') || 'everyone'} to load…`;
    $('waitHint').textContent = me ? 'Everyone is waiting for you. It starts again by itself.' : 'No need to press play. It starts again by itself.';
  }

  function scrollChat() { const c = $('chat'); c.scrollTop = c.scrollHeight; }

  let lastChatId = 0;   // newest message already shown in the panel
  let chatRoomKey = ''; // which room those messages belong to
  function render(newChat = false) {
    const joined = Boolean(room?.joined);
    if (wasJoined && !joined && room?.error) {
      expanded = true;
      goodbye = setTimeout(() => { goodbye = null; expanded = !watchId(); render(); }, 10000);
    }
    if (joined && goodbye) { clearTimeout(goodbye); goodbye = null; expanded = !watchId(); }
    wasJoined = joined;
    // Not in a room: stay out of the way completely.
    host.style.display = joined || goodbye ? '' : 'none';
    renderWaiting();
    const connected = inRoom();
    $('card').classList.toggle('hidden', !expanded);
    $('pill').classList.toggle('hidden', expanded);
    $('pillDot').className = `dot ${connected ? 'ok' : joined ? 'warn' : ''}`;
    $('pillText').textContent = connected ? `Couchline · ${room.members.length}` : 'Couchline';
    $('sub').textContent = !joined ? 'Not in a room'
      : connected ? `${room.members.length} in the room` : room.status === 'error' ? room.error : 'Connecting…';

    $('notJoined').classList.toggle('hidden', joined);
    $('notJoined').textContent = room?.removedFrom ? `${room.error} To ask to come back, click the Couchline button in Chrome's toolbar.` : room?.error || 'Click the Couchline button in Chrome\'s toolbar and paste your invite link to join a room.';
    const media = room?.media;
    const siteMedia = connected && media?.kind === site.kind;
    $('now').classList.toggle('hidden', !connected || !media);
    if (media) {
      $('nowTitle').textContent = media.title;
      const players = room.members.filter((m) => m.watching);
      const readyN = players.filter((m) => m.ready && !m.buffering).length;
      $('nowState').textContent = inPlayerTab() ? 'Playing in your Couchline player tab'
        : media.kind !== site.kind ? 'Plays in the Couchline app or the Couchline player tab'
        : room.autoStart && !room.playback?.playing ? `Starts when everyone's ready · ${readyN}/${players.length}`
        : room.playback?.playing ? `Playing · ${readyN}/${players.length} in sync` : `Paused · ${readyN}/${players.length} ready`;
    }
    $('goBtn').classList.toggle('hidden', !(siteMedia && !inPlayerTab() && roomWatchId() !== watchId()));
    $('shareBtn').classList.toggle('hidden', !(connected && watchId() && roomWatchId() !== watchId()));
    $('sideBtn').classList.toggle('hidden', !(connected && !IS_YT && room.canOpenSide));
    $('resyncBtn').classList.toggle('hidden', !(isOurTitle() && ready));

    $('chat').classList.toggle('hidden', !connected);
    $('form').classList.toggle('hidden', !connected);
    if (connected) {
      const chat = room.chat || [];
      // A different room (or the host restarted it): start the panel's chat over.
      const key = `${room.base}|${room.secret}`;
      const newest = chat.length ? chat[chat.length - 1].id || 0 : 0;
      if (key !== chatRoomKey || newest < lastChatId) { $('chat').textContent = ''; lastChatId = 0; chatRoomKey = key; }
      for (const msg of chat) {
        if (!(msg.id > lastChatId)) continue;
        lastChatId = msg.id;
        const d = document.createElement('div');
        if (msg.system) { d.className = 'msg sys'; d.textContent = msg.text; }
        else {
          const mine = msg.from === room.myId;
          d.className = `msg${mine ? ' me' : ''}`;
          if (!mine) { const w = document.createElement('span'); w.className = 'who'; w.textContent = msg.name; d.append(w); }
          const b = document.createElement('div'); b.className = 'bubble'; b.textContent = msg.text; d.append(b);
          if (newChat && !mine && !expanded) { unread += 1; toast(`${msg.name}: ${msg.text}`); }
        }
        $('chat').append(d);
      }
      while ($('chat').childElementCount > 300) $('chat').firstElementChild.remove();
      scrollChat();
    }
    $('unread').textContent = String(unread);
    $('unread').classList.toggle('hidden', !unread || expanded);
  }

  // Stay visible in fullscreen: move the panel into the fullscreen element.
  document.addEventListener('fullscreenchange', () => {
    const fs = document.fullscreenElement;
    (fs && fs.tagName !== 'VIDEO' ? fs : document.documentElement).appendChild(host);
  });

  document.documentElement.appendChild(host);
  render();
  connectPort();
})();
