# Backlog

Planned work, roughly in priority order. Each item notes what's already known so it can be picked up cold.

---

## 1. Browse Stremio inside the app (next)

**Goal:** search and pick movies and episodes inside the app, then play a stream from the user's own Stremio add-ons. No more copying links out of Stremio.

### Flow
1. **Browse** button (top bar and the empty "What are we watching?" screen).
2. Search, or popular rows from Cinemeta (`https://v3-cinemeta.strem.io/catalog/{movie|series}/top[/search=…].json`), the same catalog Stremio uses.
3. Title page: poster, description. For series, a season/episode picker (`/meta/series/{imdbId}.json` → `videos`).
4. Streams: ask each of the user's add-ons that serves `stream` for this id: `{transportUrl base}/stream/{type}/{id}.json`. Show them grouped by add-on, with the quality, size and source lines parsed from `name` / `title`.
5. Pick a stream, and it loads for the room. Only the host needs Stremio and the add-ons; friends just watch.
6. Bonus: the IMDb id is known, so offer matching subtitles automatically. Don't switch them on for everyone.

### Stremio account (decided: sign in with Stremio account)
Checked against `https://api.strem.io/api/*`, using only invalid test values:

| Call | Body | Result when the key is wrong |
|---|---|---|
| `login` | `{type:"Login", email, password, facebook:false}` | `{"error":{"code":2,"message":"User not found","wrongEmail":true}}` |
| `addonCollectionGet` | `{type:"AddonCollectionGet", authKey, update:true}` | `{"error":{"code":1,"message":"Session does not exist"}}` |
| `logout` | `{type:"Logout", authKey}` | `{"error":{"code":40,…}}` |

On success, `login` returns `result.authKey`, and `addonCollectionGet` returns `result.addons[]`, each with `transportUrl` and `manifest`.

### Security requirements (do these before asking the user to sign in)
- **Password:** used once to sign in, never stored. Only the `authKey` is kept, encrypted with Electron `safeStorage` (macOS Keychain / Windows DPAPI).
- **Read-only:** the only calls are `login`, `addonCollectionGet` and `logout`. Never `addonCollectionSet`, library writes or anything else that changes the account. Same calls the official apps make, at low volume: fetch the add-on list once, cache it, refresh only on demand.
- **Sign out** in Settings: call `logout` and delete the stored key.
- **Add-on URLs can contain secrets** (for example a debrid API key inside a Torrentio config URL). They must never reach the room, chat or friends. Streams are resolved on the host only.
- **Debrid (Real-Debrid etc.):** these services ban accounts used from several IPs at once. Debrid/http streams must always play in "stream from my computer" mode, so only the host's IP downloads. Never let friends fetch the link themselves.
- **Hide stream links from friends:** right now a shared Stremio stream sends `media.sourceUrl` to everyone, and Stremio's HLS playlists repeat `mediaURL=…` in their URLs. Fix: the room server replaces the real link with a placeholder in playlists it forwards, and swaps it back on requests.
- **Close a forwarding hole:** a friend could currently ask the host's Stremio to fetch any `mediaURL` (`/media/<secret>/<v>/hlsv2/…?mediaURL=anything`). Fix: only allow the placeholder, which maps to the current video.
- **Security notes:** write `SECURITY.md` with what is stored, where, and what leaves the computer.

### Torrent streams via Stremio's server (partly tested)
- Starting a torrent works the way Stremio's web player does it: `POST http://127.0.0.1:11470/{infoHash}/create` with `{torrent:{infoHash}, peerSearch:{sources:["dht:<hash>", "tracker:<url>", …], min:40, max:150}, guessFileIdx:{}}`. It returns the file list and `guessedFileIdx`, then `GET /{infoHash}/{fileIdx}` streams it. Feed that into the existing HLS converter.
- Tested with Big Buck Bunny (Creative Commons, `dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c`). `create` returned after about 23s, with 14–26 peers. The first bytes hadn't arrived after 90s; that torrent is badly seeded. Retest with a well-seeded torrent, and use the `sources` (trackers) the add-on returns with each stream.
- The UI needs a "Connecting to peers… N peers, X MB" progress view (`GET /{infoHash}/stats.json` gives `peers`, `downloaded`), plus a timeout with "try another stream".

---

## 2. Windows build for friends
- `npm run fetch:win` (downloads mpv, yt-dlp and cloudflared for Windows), then `npm run dist:win`.
- The `.exe` icon only gets embedded when built on Windows (rcedit). Use a GitHub Actions Windows runner or a Windows PC.
- Test: Stremio server auto-start paths on Windows (`%LOCALAPPDATA%\Programs\LNV\Stremio-4\stremio-runtime.exe` + `server.js`).

## 3. Extension: real-world test
- The player tab is tested inside Electron (`electron test/ext-player-electron.mjs <out-dir> <video-url>`): it joins, plays the host's shared stream in sync, and sends chat.
- Tested in real Chrome: joining from the invite page, YouTube tab sync both ways (host play/pause/seek → YouTube; YouTube K/L keys → room), floating panel chat, typing in the panel doesn't trigger YouTube shortcuts.
- Still to test in real Chrome: Netflix (needs a Netflix login), YouTube with an ad playing, voice from the player tab (needs a second person), the player tab itself in Chrome (Chrome blocks automation of extension pages; it was tested inside Electron).
- `test/e2e-extension.mjs` (fake Netflix page) needs a Chrome that allows unpacked extensions, e.g. a current Chrome for Testing.

## 4. Smaller items
- Subtitles built into the video file (MKV subtitle tracks).
- Subtitles in the backup mpv player (`sub-add`).
- Voice: add a TURN relay for strict networks where direct connections fail.
- Embedded-player fallback: when a direct (non-Stremio) link can't play, retry it through Stremio's converter if Stremio is installed.
- Extension: Stremio Browse could also run in the player tab once the app has it.
