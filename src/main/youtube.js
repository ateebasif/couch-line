// Uses yt-dlp to turn a YouTube link into something the built-in player can
// play: YouTube's HLS playlist (all qualities, the player picks one), or a
// plain 360p MP4 as a fallback. Each person resolves the link themselves
// because YouTube ties these URLs to the viewer's IP address.
import { execFile } from 'node:child_process';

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
        if (err) return reject(new Error((stderr || err.message).split('\n').filter(Boolean).pop() || 'yt-dlp failed'));
        const [protocol, manifestUrl, directUrl, title] = stdout.trim().split('\n').pop().split('\t');
        const hls = protocol.startsWith('m3u8') && manifestUrl && manifestUrl !== 'NA';
        const result = { type: hls ? 'hls' : 'file', src: hls ? manifestUrl : directUrl, title: title === 'NA' ? '' : title };
        cache.set(url, { at: Date.now(), result });
        resolve(result);
      });
  });
}
