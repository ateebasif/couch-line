// Subtitle search, using the same public services Stremio uses:
//   Cinemeta (titles, episodes) and the OpenSubtitles v3 add-on (subtitles).
const CINEMETA = 'https://v3-cinemeta.strem.io';
const OPENSUBS = 'https://opensubtitles-v3.strem.io';

async function getJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { 'user-agent': 'Couchline' } });
  if (!r.ok) throw new Error(`Subtitle service error (${r.status})`);
  return r.json();
}

export async function searchTitles(query) {
  const q = encodeURIComponent(String(query).trim().slice(0, 100));
  if (!q) return [];
  const [movies, series] = await Promise.all(['movie', 'series'].map((t) =>
    getJson(`${CINEMETA}/catalog/${t}/top/search=${q}.json`).then((d) => d.metas || []).catch(() => [])));
  const pick = (m, type) => ({ id: m.id, type, name: m.name, year: m.releaseInfo || m.year || '', poster: m.poster || '' });
  // Interleave so the best movie and series matches both show near the top.
  const out = [];
  for (let i = 0; i < 10; i++) {
    if (movies[i]) out.push(pick(movies[i], 'movie'));
    if (series[i]) out.push(pick(series[i], 'series'));
  }
  return out.filter((m) => /^tt\d+$/.test(m.id)).slice(0, 12);
}

export async function listEpisodes(seriesId) {
  const d = await getJson(`${CINEMETA}/meta/series/${encodeURIComponent(seriesId)}.json`);
  return (d.meta?.videos || [])
    .filter((v) => v.season > 0)
    .map((v) => ({ id: v.id, season: v.season, episode: v.episode, name: v.name || v.title || '' }))
    .sort((a, b) => a.season - b.season || a.episode - b.episode);
}

export async function listSubtitles(type, id) {
  const d = await getJson(`${OPENSUBS}/subtitles/${type === 'series' ? 'series' : 'movie'}/${encodeURIComponent(id)}.json`);
  return (d.subtitles || []).filter((s) => /^https?:\/\//.test(s.url)).map((s) => ({
    url: s.url, lang: s.lang || 'und', release: s.movieReleaseName || s.subtitleFileName || '',
  }));
}

// Download a subtitle file and decode it (UTF-8, falling back to Windows-1252).
export async function fetchSubtitle(url) {
  if (!/^https?:\/\//i.test(url)) throw new Error('Not a web link');
  const r = await fetch(url, { signal: AbortSignal.timeout(20000), headers: { 'user-agent': 'Couchline' } });
  if (!r.ok) throw new Error(`Couldn't download subtitles (${r.status})`);
  const buf = new Uint8Array(await r.arrayBuffer());
  if (buf.length > 5 * 1024 * 1024) throw new Error('Subtitle file is too big');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); }
  catch { return new TextDecoder('windows-1252').decode(buf); }
}
