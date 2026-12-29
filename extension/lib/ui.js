// Small UI building blocks: tooltips, loading screen, confirm dialog, and the
// auto-hiding top bar + settings popover.
const $ = (id) => document.getElementById(id);
export const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
};
// Overlays must live inside the full-screen element to stay visible there.
const overlayHost = () => document.fullscreenElement || document.body;

// ---------- tooltips ----------
// Any element with a title gets a styled tooltip instead of the slow native
// one. "Play (Space)" renders the shortcut as a key cap.
export function initTooltips() {
  const tip = $('tooltip');
  let current = null;
  let timer = null;
  let lastHide = 0;

  const adopt = (el) => { el.dataset.tip = el.getAttribute('title'); el.removeAttribute('title'); };
  document.querySelectorAll('[title]').forEach(adopt);
  new MutationObserver((muts) => {
    for (const m of muts) {
      const el = m.target;
      if (el.hasAttribute?.('title')) { adopt(el); if (current === el) show(el); }
      for (const n of m.addedNodes || []) if (n.querySelectorAll) { if (n.hasAttribute('title')) adopt(n); n.querySelectorAll('[title]').forEach(adopt); }
    }
  }).observe(document.body, { attributes: true, attributeFilter: ['title'], subtree: true, childList: true });

  function show(el) {
    const text = el.dataset.tip;
    if (!text || !el.isConnected) return hide();
    tip.textContent = '';
    const m = text.match(/^(.*?)\s*\(([^()]{1,9})\)$/);
    if (m) { tip.append(m[1]); const k = document.createElement('kbd'); k.textContent = m[2]; tip.append(k); }
    else tip.textContent = text;
    overlayHost().append(tip);
    tip.classList.remove('hidden');
    const r = el.getBoundingClientRect();
    const t = tip.getBoundingClientRect();
    let top = r.top - t.height - 8;
    if (top < 6) top = r.bottom + 8;
    const left = Math.min(window.innerWidth - t.width - 6, Math.max(6, r.left + r.width / 2 - t.width / 2));
    tip.style.top = `${top}px`;
    tip.style.left = `${left}px`;
  }
  function hide() {
    clearTimeout(timer);
    if (!tip.classList.contains('hidden')) lastHide = Date.now();
    tip.classList.add('hidden');
    current = null;
  }
  document.addEventListener('pointerover', (e) => {
    const el = e.target.closest?.('[data-tip]');
    if (el === current) return;
    hide();
    if (!el) return;
    current = el;
    // Show instantly when moving between buttons, after a short pause otherwise.
    timer = setTimeout(() => show(el), Date.now() - lastHide < 400 ? 0 : 350);
  });
  for (const ev of ['pointerdown', 'keydown', 'wheel']) document.addEventListener(ev, hide, true);
  document.addEventListener('pointerleave', hide);
}

// ---------- loading screen ----------
export const boot = {
  active: false,
  show(title, steps, { onCancel, hint = '' } = {}) {
    this.active = true;
    this.steps = steps.map((s) => s.id);
    $('bootTitle').textContent = title;
    const ol = $('bootSteps');
    ol.textContent = '';
    for (const s of steps) {
      const li = document.createElement('li');
      li.dataset.id = s.id;
      const ic = document.createElement('span');
      ic.className = 'ic';
      li.append(ic, document.createTextNode(s.text));
      ol.append(li);
    }
    this.baseHint = hint;
    $('bootHint').textContent = hint;
    $('bootCancel').onclick = () => { this.hide(); onCancel?.(); };
    $('boot').classList.remove('hidden');
    const started = Date.now();
    clearInterval(this.timer);
    this.timer = setInterval(() => {
      const s = Math.round((Date.now() - started) / 1000);
      if (s >= 3) $('bootHint').textContent = `${this.extra || this.baseHint || ''} ${s}s`.trim();
    }, 500);
  },
  step(id) {
    if (!this.active) return;
    const idx = this.steps.indexOf(id);
    if (idx < 0) return;
    for (const li of $('bootSteps').children) {
      const i = this.steps.indexOf(li.dataset.id);
      li.className = i < idx ? 'done' : i === idx ? 'active' : '';
      li.querySelector('.ic').textContent = i < idx ? '✓' : '';
    }
  },
  note(text) { this.extra = text; $('bootHint').textContent = text; },
  hide() {
    this.active = false;
    this.extra = '';
    clearInterval(this.timer);
    $('boot').classList.add('hidden');
  },
};

// ---------- confirm dialog ----------
export function confirmDialog({ title, text, yes = 'Leave', no = 'Stay' }) {
  return new Promise((resolve) => {
    const modal = $('confirmModal');
    $('confirmTitle').textContent = title;
    $('confirmText').textContent = text;
    $('confirmYes').textContent = yes;
    $('confirmNo').textContent = no;
    overlayHost().append(modal);
    modal.classList.remove('hidden');
    $('confirmNo').focus();
    const done = (v) => {
      modal.classList.add('hidden');
      document.removeEventListener('keydown', onKey, true);
      resolve(v);
    };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(false); } };
    document.addEventListener('keydown', onKey, true);
    $('confirmYes').onclick = () => done(true);
    $('confirmNo').onclick = () => done(false);
    modal.onpointerdown = (e) => { if (e.target === modal) done(false); };
  });
}

// ---------- top bar auto-hide + settings popover ----------
export function initTopbar({ onPanelToggle, getPanelOpen }) {
  const room = $('room');
  const bar = room.querySelector('.topbar');
  const pop = $('settingsPop');
  let hideTimer;
  const popOpen = () => !pop.classList.contains('hidden');

  const reveal = () => { clearTimeout(hideTimer); bar.classList.add('reveal'); };
  const scheduleHide = (ms = 700) => {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (popOpen() || bar.matches(':hover')) return;
      bar.classList.remove('reveal');
    }, ms);
  };

  function setAuto(on, announce = false) {
    store.set('topbarAuto', on ? '1' : '0');
    room.classList.toggle('topbar-auto', on);
    $('setAutoTop').checked = on;
    if (on) { reveal(); scheduleHide(announce ? 1600 : 900); } else bar.classList.remove('reveal');
  }
  $('topHot').addEventListener('pointerenter', reveal);
  bar.addEventListener('pointerenter', reveal);
  bar.addEventListener('pointerleave', () => scheduleHide());

  function closePop() { pop.classList.add('hidden'); $('settingsBtn').classList.remove('active'); scheduleHide(); }
  function openPop() {
    const home = room.classList.contains('hidden');
    pop.classList.toggle('home', home); // no top bar to hang from
    $('setVoiceMuted').checked = store.get('voiceMuted') === '1';
    $('setUpdates').checked = store.get('updates') !== '0';
    $('setPanel').checked = getPanelOpen();
    $('setChatToasts').checked = store.get('chatToasts') !== '0';
    pop.classList.remove('hidden');
    $('settingsBtn').classList.add('active');
    if (!home) reveal();
  }
  $('settingsBtn').onclick = () => (popOpen() ? closePop() : openPop());
  document.addEventListener('pointerdown', (e) => {
    if (popOpen() && !pop.contains(e.target) && !$('settingsBtn').contains(e.target)) closePop();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && popOpen()) closePop(); });
  $('setAutoTop').onchange = () => setAuto($('setAutoTop').checked);
  $('setPanel').onchange = () => onPanelToggle($('setPanel').checked);
  $('setChatToasts').onchange = () => store.set('chatToasts', $('setChatToasts').checked ? '1' : '0');

  $('setVoiceMuted').onchange = () => store.set('voiceMuted', $('setVoiceMuted').checked ? '1' : '0');
  $('setUpdates').onchange = () => store.set('updates', $('setUpdates').checked ? '1' : '0');

  setAuto(store.get('topbarAuto') === '1');
  return {
    openSettings: openPop,
    closeSettings: closePop,
    toggleAuto: () => setAuto(!room.classList.contains('topbar-auto'), true),
    isAuto: () => room.classList.contains('topbar-auto'),
    peek: () => { if (room.classList.contains('topbar-auto')) { reveal(); scheduleHide(1600); } },
  };
}
