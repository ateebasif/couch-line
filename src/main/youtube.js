// The app plays YouTube in YouTube's own embedded player. This is the backup, for
// videos that can't be embedded: it uses yt-dlp to turn a YouTube link into
// something the built-in player can play: YouTube's HLS playlist (all qualities,
// the player picks one), or a plain 360p MP4. Each person resolves the link themselves
// because YouTube ties these URLs to the viewer's IP address.
import { execFile } from 'node:child_process';

// The title, from YouTube's public oEmbed address.
export async function youTubeTitle(url) {
  const r = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`, { signal: AbortSignal.timeout(6000) });
  return r.ok ? String((await r.json()).title || '') : '';
}

const cache = new Map(); // url -> { at, result }
const TTL_MS = 30 * 60 * 1000;

export function resolveYouTube(ytdlpPath, url) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < TTL_MS) return Promise.resolve(hit.result);
  if (!ytdlpPath) return Promise.reject(new Error('yt-dlp was not found, so YouTube links cannot play.'));
  const format = 'b[protocol^=m3u8][height<=1080]/bv*[protocol^=m3u8][height<=1080]/18/b';
  return new Promise((resolve, reject) => {
    execFile(ytdlpPath, ['--no-playlist', '--no-warnings', '-f', format, '--print', '%(protocol)s\t%(manifest_url)s\t%(url)s\t%(title)s', url],
      { timeout: 45000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err && /not a bot/i.test(stderr)) return reject(new Error('YouTube isn\'t letting Couchline fetch this video on your connection right now. Try another video, or try again later.'));
        if (err) return reject(new Error((stderr || err.message).split('\n').filter(Boolean).pop()?.replace(/^ERROR: (\[\w+\] )?([\w-]{11}: )?/, '') || 'yt-dlp failed'));
        const [protocol, manifestUrl, directUrl, title] = stdout.trim().split('\n').pop().split('\t');
        const hls = protocol.startsWith('m3u8') && manifestUrl && manifestUrl !== 'NA';
        const result = { type: hls ? 'hls' : 'file', src: hls ? manifestUrl : directUrl, title: title === 'NA' ? '' : title };
        cache.set(url, { at: Date.now(), result });
        resolve(result);
      });
  });
}
