// Subtitles: parsing (SRT / WebVTT), drawing over the video, the CC menu and
// the "find subtitles" window. Tracks are shared through the room; which one
// you see, the delay and the size are your own.
import { store } from './ui.js';

// ---------- parsing ----------
function toSeconds(t) {
  const m = t.trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})[,.](\d{1,3})$/);
  if (!m) return null;
  return (Number(m[1] || 0) * 3600) + Number(m[2]) * 60 + Number(m[3]) + Number(m[4].padEnd(3, '0')) / 1000;
}

export function parseSubtitles(text) {
  const cues = [];
  const blocks = String(text).replace(/^﻿/, '').replace(/\r\n?/g, '\n').split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const [a, b] = lines[i].split('-->');
    const start = toSeconds(a);
    const end = toSeconds(b.trim().split(/\s+/)[0]);
    if (start == null || end == null || end <= start) continue;
    const body = lines.slice(i + 1).join('\n').replace(/\{\\[^}]*\}/g, '').trim(); // drop ASS-style {\an8} tags
    if (body) cues.push({ start, end, text: body });
  }
  return cues.sort((x, y) => x.start - y.start);
}

// Only <i>, <b> and <u> survive; everything else is shown as plain text.
function renderCueText(parent, text) {
  const stack = [parent];
  for (const part of text.split(/(<\/?[ibu]>|<[^>]+>|\n)/i)) {
    if (!part) continue;
    const top = stack[stack.length - 1];
    const open = part.match(/^<([ibu])>$/i);
    const close = part.match(/^<\/([ibu])>$/i);
    if (open) { const e = document.createElement(open[1].toLowerCase()); top.append(e); stack.push(e); }
    else if (close) { if (stack.length > 1) stack.pop(); }
    else if (part === '\n') top.append(document.createElement('br'));
    else if (!/^<[^>]+>$/.test(part)) top.append(part);
  }
}

// ---------- language names ----------
const B_TO_T = { fre: 'fra', ger: 'deu', chi: 'zho', dut: 'nld', rum: 'ron', cze: 'ces', gre: 'ell', per: 'fas', alb: 'sqi', arm: 'hye', baq: 'eus', bur: 'mya', geo: 'kat', ice: 'isl', mac: 'mkd', may: 'msa', slo: 'slk', wel: 'cym', scc: 'srp', scr: 'hrv' };
const names = new Intl.DisplayNames(['en'], { type: 'language' });
export function langName(code) {
  if (!code) return '';
  if (code === 'pob') return 'Portuguese (Brazil)';
  try { const n = names.of(B_TO_T[code] || code); return n && n !== code ? n : code.toUpperCase(); } catch { return code.toUpperCase(); }
}

// ---------- controller ----------
export function initSubtitles({ wp, send, toast, getMedia, getBase, getTime, isActive }) {
  const $ = (id) => document.getElementById(id);
  const layer = $('subsLayer');
  const menu = $('subsMenu');
  let tracks = [];
  let selected = null;     // track id or null (off)
  let lastSelected = null;
  let cues = [];
  const cache = new Map(); // track id -> cues
  let delay = Number(store.get('subDelay') || 0);
  let size = store.get('subSize') || 'm';
  let shown = '';

  // Draw the current line, ~10x a second while the player runs.
  setInterval(() => {
    if (!selected || !cues.length || !isActive()) return paint('');
    const t = getTime() - delay;
    let text = '';
    for (let lo = 0, hi = cues.length - 1; lo <= hi;) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].end < t) lo = mid + 1;
      else if (cues[mid].start > t) hi = mid - 1;
      else { text = cues[mid].text; break; }
    }
    paint(text);
  }, 100);
  function paint(text) {
    if (text === shown) return;
    shown = text;
    layer.textContent = '';
    if (!text) return;
    const span = document.createElement('span');
    span.className = 'cue';
    renderCueText(span, text);
    layer.append(span);
  }
  function applySize() { layer.dataset.size = size; }
  applySize();

  async function loadTrack(track) {
    if (cache.has(track.id)) return cache.get(track.id);
    const text = track.url ? await wp.subs.fetch(track.url) : await (await fetch(getBase() + track.path)).text();
    const parsed = parseSubtitles(text);
    if (!parsed.length) throw new Error('No subtitle lines found in that file.');
    cache.set(track.id, parsed);
    return parsed;
  }

  async function select(id, { quiet = false } = {}) {
    if (id == null) { selected = null; cues = []; renderMenu(); return; }
    const track = tracks.find((t) => t.id === id);
    if (!track) return;
    selected = id; lastSelected = id;
    renderMenu();
    try {
      cues = await loadTrack(track);
      if (selected !== id) return;
      if (!quiet) toast(`Subtitles: ${track.label}`);
    } catch (e) {
      if (selected === id) { selected = null; cues = []; renderMenu(); }
      toast(`Couldn't load subtitles: ${String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`);
    }
  }

  // ---------- CC menu ----------
  function item(label, sub, active, onClick) {
    const b = document.createElement('button');
    b.className = `sm-item${active ? ' active' : ''}`;
    const dot = document.createElement('span'); dot.className = 'sm-radio';
    const txt = document.createElement('span'); txt.className = 'sm-text'; txt.textContent = label;
    if (sub) { const s = document.createElement('span'); s.className = 'sm-sub'; s.textContent = sub; txt.append(s); }
    b.append(dot, txt);
    b.onclick = onClick;
    return b;
  }
  function renderMenu() {
    $('ccBtn').classList.toggle('on', Boolean(selected));
    const list = $('smList');
    list.textContent = '';
    list.append(item('Off', '', !selected, () => select(null)));
    for (const t of tracks) list.append(item(t.label, `${t.lang ? langName(t.lang) + ' · ' : ''}added by ${t.by}`, selected === t.id, () => select(t.id)));
    if (!tracks.length) {
      const p = document.createElement('div'); p.className = 'sm-empty'; p.textContent = 'No subtitles yet. Find some below. Everyone in the room can use them.';
      list.append(p);
    }
    $('smDelay').textContent = `${delay > 0 ? '+' : ''}${delay.toFixed(1)}s`;
    for (const b of menu.querySelectorAll('[data-size]')) b.classList.toggle('active', b.dataset.size === size);
  }
  function openMenu() { renderMenu(); menu.classList.remove('hidden'); $('ccBtn').classList.add('open'); }
  function closeMenu() { menu.classList.add('hidden'); $('ccBtn').classList.remove('open'); $('smLinkRow').classList.add('hidden'); }
  $('ccBtn').onclick = (e) => { e.stopPropagation(); menu.classList.contains('hidden') ? openMenu() : closeMenu(); };
  document.addEventListener('pointerdown', (e) => { if (!menu.contains(e.target) && !$('ccBtn').contains(e.target)) closeMenu(); });

  const setDelay = (d) => { delay = Math.round(d * 10) / 10; store.set('subDelay', String(delay)); renderMenu(); };
  $('smDelayMinus').onclick = () => setDelay(delay - 0.5);
  $('smDelayPlus').onclick = () => setDelay(delay + 0.5);
  $('smDelay').onclick = () => setDelay(0);
  for (const b of menu.querySelectorAll('[data-size]')) b.onclick = () => { size = b.dataset.size; store.set('subSize', size); applySize(); renderMenu(); };

  // Load from a file on this computer.
  $('smFile').onclick = () => $('subsFile').click();
  $('subsFile').onchange = async () => {
    const file = $('subsFile').files[0];
    $('subsFile').value = '';
    if (!file) return;
    if (file.size > 2.5 * 1024 * 1024) return toast('That subtitle file is too big.');
    const buf = new Uint8Array(await file.arrayBuffer());
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { text = new TextDecoder('windows-1252').decode(buf); }
    if (!parseSubtitles(text).length) return toast('That doesn\'t look like an .srt or .vtt subtitle file.');
    send({ type: 'sub-add', text, label: file.name.replace(/\.(srt|vtt)$/i, '').slice(0, 80), lang: '' });
    closeMenu();
  };

  // Paste a link.
  $('smLink').onclick = () => { $('smLinkRow').classList.remove('hidden'); $('smLinkInput').focus(); };
  $('smLinkRow').onsubmit = (e) => {
    e.preventDefault();
    const url = $('smLinkInput').value.trim();
    if (!/^https?:\/\//i.test(url)) return toast('Paste a full link starting with http(s)://');
    send({ type: 'sub-add', url, label: decodeURIComponent(url.split('/').pop().split('?')[0]).slice(0, 60) || 'Subtitles', lang: '' });
    $('smLinkInput').value = '';
    closeMenu();
  };

  // ---------- search window ----------
  const modal = $('subsModal');
  let picked = null;
  $('smSearch').onclick = () => {
    closeMenu();
    const t = getMedia()?.title || '';
    // "Breaking.Bad.S01E01.1080p" -> "Breaking Bad"
    $('ssQuery').value = /^(video|youtube video|e2e test)$/i.test(t) ? '' : t.replace(/[._]/g, ' ')
      .replace(/\bS\d{1,2}\s*E\d{1,3}\b.*$/i, '').replace(/\b(19|20)\d{2}\b.*$/, '')
      .replace(/\b(480|720|1080|2160)p\b.*$/i, '').replace(/\s+-\s*$/, '').trim();
    (document.fullscreenElement || document.body).append(modal);
    modal.classList.remove('hidden');
    showStep('search');
    $('ssQuery').focus();
    if ($('ssQuery').value) doSearch();
  };
  $('ssClose').onclick = () => modal.classList.add('hidden');
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!modal.classList.contains('hidden')) { e.stopPropagation(); modal.classList.add('hidden'); }
    else if (!menu.classList.contains('hidden')) closeMenu();
  }, true);
  modal.addEventListener('pointerdown', (e) => { if (e.target === modal) modal.classList.add('hidden'); });
  $('ssForm').onsubmit = (e) => { e.preventDefault(); doSearch(); };
  $('ssBack').onclick = () => showStep('search');

  function showStep(step) {
    $('ssResults').classList.toggle('hidden', step !== 'search');
    $('ssPick').classList.toggle('hidden', step !== 'pick');
    $('ssForm').classList.toggle('hidden', step !== 'search');
    $('ssBack').classList.toggle('hidden', step === 'search');
  }
  const busy = (el, text) => { el.textContent = ''; const d = document.createElement('div'); d.className = 'ss-note'; d.textContent = text; el.append(d); };

  async function doSearch() {
    const q = $('ssQuery').value.trim();
    if (!q) return;
    busy($('ssResults'), 'Searching…');
    try {
      const results = await wp.subs.search(q);
      const box = $('ssResults');
      box.textContent = '';
      if (!results.length) return busy(box, 'Nothing found. Try the original title.');
      for (const r of results) {
        const b = document.createElement('button');
        b.className = 'ss-result';
        const img = document.createElement('div'); img.className = 'ss-poster';
        if (r.poster && /^https:\/\//.test(r.poster)) img.style.backgroundImage = `url("${r.poster.replace(/"/g, '')}")`;
        const t = document.createElement('div'); t.className = 'ss-rt';
        const n = document.createElement('div'); n.className = 'ss-name'; n.textContent = r.name;
        const y = document.createElement('div'); y.className = 'ss-meta'; y.textContent = `${r.type === 'series' ? 'Series' : 'Movie'}${r.year ? ' · ' + r.year : ''}`;
        t.append(n, y);
        b.append(img, t);
        b.onclick = () => pick(r);
        box.append(b);
      }
    } catch (e) { busy($('ssResults'), 'Search failed. Check your internet connection.'); }
  }

  async function pick(r) {
    picked = { ...r, video: r.type === 'movie' ? r.id : null };
    showStep('pick');
    $('ssTitle').textContent = `${r.name}${r.year ? ` (${r.year})` : ''}`;
    $('ssEpRow').classList.toggle('hidden', r.type !== 'series');
    $('ssSubs').textContent = '';
    if (r.type === 'series') {
      busy($('ssSubs'), 'Loading episodes…');
      const eps = await wp.subs.episodes(r.id).catch(() => []);
      picked.episodes = eps;
      const seasons = [...new Set(eps.map((e) => e.season))];
      // Guess season/episode from the video title, e.g. "S02E05".
      const guess = (getMedia()?.title || '').match(/s(\d{1,2})\s*e(\d{1,3})/i);
      $('ssSeason').innerHTML = '';
      for (const s of seasons) $('ssSeason').append(new Option(`Season ${s}`, s));
      if (guess && seasons.includes(Number(guess[1]))) $('ssSeason').value = guess[1].replace(/^0/, '');
      fillEpisodes(guess ? Number(guess[2]) : null);
      return loadSubs();
    }
    loadSubs();
  }
  function fillEpisodes(want) {
    const s = Number($('ssSeason').value);
    $('ssEpisode').innerHTML = '';
    for (const e of picked.episodes.filter((x) => x.season === s)) {
      $('ssEpisode').append(new Option(`E${e.episode}${e.name ? ' · ' + e.name : ''}`, e.id));
    }
    if (want) { const m = picked.episodes.find((x) => x.season === s && x.episode === want); if (m) $('ssEpisode').value = m.id; }
  }
  $('ssSeason').onchange = () => { fillEpisodes(); loadSubs(); };
  $('ssEpisode').onchange = loadSubs;
  $('ssLang').onchange = () => { store.set('subLang', $('ssLang').value); renderSubs(); };

  let found = [];
  async function loadSubs() {
    const id = picked.type === 'series' ? $('ssEpisode').value : picked.id;
    if (!id) return;
    busy($('ssSubs'), 'Finding subtitles…');
    try { found = await wp.subs.list(picked.type, id); } catch { found = []; }
    picked.video = id;
    const langs = [...new Set(found.map((s) => s.lang))].sort((a, b) => langName(a).localeCompare(langName(b)));
    const want = store.get('subLang') || 'eng';
    $('ssLang').innerHTML = '';
    for (const l of langs) $('ssLang').append(new Option(`${langName(l)} (${found.filter((s) => s.lang === l).length})`, l));
    if (langs.includes(want)) $('ssLang').value = want;
    renderSubs();
  }
  function renderSubs() {
    const box = $('ssSubs');
    box.textContent = '';
    const list = found.filter((s) => s.lang === $('ssLang').value).slice(0, 40);
    if (!list.length) return busy(box, found.length ? 'None in this language.' : 'No subtitles found for this one.');
    const ep = picked.type === 'series' ? picked.episodes.find((e) => e.id === picked.video) : null;
    for (const s of list) {
      const b = document.createElement('button');
      b.className = 'ss-sub';
      const n = document.createElement('span'); n.textContent = s.release || 'Subtitles';
      const u = document.createElement('span'); u.className = 'ss-use'; u.textContent = 'Use';
      b.append(n, u);
      b.onclick = () => {
        const label = `${langName(s.lang)} · ${picked.name}${ep ? ` S${ep.season}E${ep.episode}` : ''}`;
        send({ type: 'sub-add', url: s.url, label, lang: s.lang });
        modal.classList.add('hidden');
      };
      box.append(b);
    }
  }

  return {
    // Called with the room's list. Auto-show a newly added track if you had none on.
    update(list, added) {
      tracks = list || [];
      if (selected && !tracks.some((t) => t.id === selected)) { selected = null; cues = []; }
      if (added && !selected) select(added.id, { quiet: true }).then(() => { if (selected === added.id) toast(`${added.by} added subtitles (${added.label}). Press S to hide them.`); });
      renderMenu();
    },
    reset() { tracks = []; selected = null; cues = []; cache.clear(); paint(''); renderMenu(); closeMenu(); },
    toggle() {
      if (selected) { select(null); toast('Subtitles off'); }
      else if (lastSelected && tracks.some((t) => t.id === lastSelected)) select(lastSelected);
      else if (tracks.length) select(tracks[tracks.length - 1].id);
      else { openMenu(); }
    },
    closeMenu,
  };
}
