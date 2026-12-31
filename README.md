<p align="center">
  <img src="build/icon.png" width="96" alt="Couchline icon">
</p>

<h1 align="center">Couchline</h1>

<p align="center">
  Private watch parties for you and a few friends.<br>
  Stremio, YouTube and Netflix in sync, with chat and voice.
</p>

<p align="center">
  <a href="https://github.com/ateebasif/couch-line/releases/latest/download/Couchline-Windows-Setup.exe"><b>Download for Windows</b></a> ·
  <a href="https://github.com/ateebasif/couch-line/releases/latest/download/Couchline-Mac.dmg"><b>Download for Mac</b></a> ·
  <a href="https://github.com/ateebasif/couch-line/releases/latest/download/Couchline-Extension.zip"><b>Chrome extension</b></a> ·
  <a href="INSTALL.md">Install guide</a>
</p>

![A room with the video playing and the chat open](docs/screenshots/room-chat.png)

## What it does

One person hosts a room and sends an invite link. Everyone who opens it watches the same thing at the same moment: anyone can play, pause or skip, and everyone follows. No accounts, no servers to rent, no router setup.

**Just want to use it?** Follow **[INSTALL.md](INSTALL.md)**: download links and click-by-click setup for Windows, Mac and Chrome.

| | |
|---|---|
| ![Welcome screen: host or join a room](docs/screenshots/welcome.png) | ![Pick what to watch: paste a Stremio, YouTube or Netflix link](docs/screenshots/pick-video.png) |
| **Host or join** with one click. The host gets an invite link to send. | **Pick what to watch.** Paste a Stremio stream, a YouTube video or a Netflix title. |

**Stay in sync.** See who's ready and who's in voice, and fix lag with one click:

![Sync tools and the people list with voice and ready status](docs/screenshots/sync-people.png)

## Features

- **One window.** The video plays inside the app. Chat, people and voice sit in a side panel you can hide (`C`) or drag to resize.
- **Host a room.** Your app runs the room and gives you an invite link (free Cloudflare tunnel, no account or router setup).
- **Stremio.** Paste a stream link. With **Stream from my computer** on, friends watch from your Stremio through the room, so they don't need Stremio, add-ons or a debrid account. Stremio's own server converts formats the built-in player can't handle (MKV, AC3/DTS audio).
- **YouTube** in YouTube's own embedded player, in the app and in the Chrome extension. If a video can't be embedded, the app tries yt-dlp and the extension offers a YouTube tab.
- **Netflix** plays in Chrome with the Couchline extension (Netflix only plays on its own site and doesn't allow being shown inside other apps or pages). Joined from Chrome: **Join in this browser** goes straight to Netflix if that's what the room is watching (otherwise click **Watch on Netflix** when it comes up); that tab turns into Netflix, with chat, people and voice beside it; when the room moves on to something else, it turns back into the player. Using the app: click **Watch in Chrome**; chat and voice stay in the app and you still show up as one person. Everyone needs their own Netflix account.
- **Who controls playback.** By default anyone can play, pause, skip or change the video. In the **People** tab the host can switch to **Only people I pick**, or block just one person. Volume, mute and subtitles always stay personal.
- **Remove people.** The host can remove someone from the **People** tab. They can't rejoin from the same app or browser until the host clicks **Let back in**. They can click **Ask to rejoin**, and the host answers **Let in** or **No** (after a No they can't ask again). (There are no accounts, so a different browser or a reinstall gets around it.)
- **Co-hosts.** The host can make anyone a co-host, in the app or in Chrome. Co-hosts can lock the controls, pick who has them, remove people and let them back in, but not touch the host or other co-hosts. The room still runs on the host's computer, so it ends when the host's app closes.
- **Sync.** Anyone can play, pause or seek, and everyone follows. A new video **starts automatically once everyone has loaded it**. Small drift is fixed by speeding up or slowing down slightly; big jumps are fixed by seeking.
- **Voice** for up to about 6 people, connected directly peer to peer.
- **Subtitles** (CC button or `S`): find them online (OpenSubtitles, same as Stremio), load an .srt/.vtt file, or paste a link. They're shared with the room, but each person picks their own track, delay and size.
- **Sync tools** (⟳ button in the player): see how far you are from everyone, **Resync my video** (`R`), **Bring everyone to my position**, and the room-wide **Pause for anyone buffering**, which is on by default. When someone's video stalls for over 2s, everyone waits for them (up to 60s) until they have a few seconds loaded, then it carries on.
- **Quality for friends** (shared Stremio streams): Original, 1080p, 720p or 480p. Lower settings make Stremio re-encode the video smaller, so slower connections keep up. Pick it when loading, or change it mid-video in the ⟳ menu (host only); everyone reloads from the same moment.
- **Connection speed.** The People list shows each person's video download speed, and warns when it's below what the video needs. If someone keeps buffering, the chat says why and what to change.
- **Closed rooms are detected.** Opening an invite for a room that has ended says so straight away, in the app, the extension and on the invite page.
- **Backup player.** If a video won't play inside the app, click **Open in mpv instead**.

## Run it (Mac, development)

```bash
brew install yt-dlp cloudflared mpv
npm install
npm start
```

mpv is only needed for the backup player.

## How to use

1. **Host:** click **Host a room** and send the invite link (**Invite** button) to your friends.
2. **Friends:** paste the link into **Join a room**.
3. **Pick something:** paste a link into **What are we watching?** (later, use **New video**).
   - **Stremio:** in Stremio, right-click a stream and choose **Copy stream link**. You can then stop playing it in Stremio, or even quit Stremio: Couchline starts Stremio's streaming server in the background by itself (Stremio must be installed on the host's computer).
   - **YouTube:** any video link.
   - **Netflix:** a `netflix.com/watch/...` link, or click **Watch this together** on Netflix itself.
4. It starts automatically once everyone has loaded it.

### Player shortcuts

| Key | Action |
|---|---|
| Space / K | Play / pause for everyone |
| ← / → (J / L) | Back / forward 10 seconds for everyone |
| ↑ / ↓ | Your volume |
| M | Mute (just you) |
| F, or double-click | Full screen |
| C | Show / hide the sidebar |
| S | Subtitles on / off |
| R | Resync my video |
| T | Auto-hide the top bar |
| N | New video |

Tips:
- Use **headphones** for voice calls.
- "Stream from my computer" needs about **5–8 Mbps upload per friend** at 1080p.

## Chrome extension (Chrome, Edge, Brave)

Friends can join with **just Chrome**. Hosting a room still needs the app.

| With only the extension you can… | How |
|---|---|
| Watch the host's shared streams (Stremio with "Stream from my computer", video links) | **Open Couchline player**: the same player, chat, people, subtitles and voice as the app |
| Watch Netflix in sync | **Watch on Netflix** in the player: Netflix opens in the same tab, with the room in Chrome's side panel (each person needs their own Netflix) |
| Watch YouTube in sync | Inside the Couchline player (the room waits while YouTube shows an ad). Videos that don't allow embedding play in a YouTube tab + the floating panel |
| Chat, see who's ready, voice call | In the player tab (and chat in the floating panel) |
| Load a YouTube or Netflix link for everyone | **New video** in the player tab, or **Watch this together** on the site |

Not possible from the extension: hosting a room, or playing Stremio links the host hasn't shared (they point to the host's own computer).

Install:
1. Open `chrome://extensions` and turn on **Developer mode** (top right).
2. Click **Load unpacked** and choose the `extension` folder.
3. Open the room's **invite link** in Chrome and click **Join in this browser**. The Couchline player opens and plays shared streams and YouTube; for Netflix, click **Watch on Netflix** and the tab turns into Netflix with the room beside it. (Or: click the Couchline toolbar button and paste the invite link.)

The extension shares one connection to the room between the popup, the player tab and Netflix/YouTube tabs, so you appear in the room once. After changing `src/renderer/*`, run `npm run build:ext` (`npm test` does it too): the player tab is built from the app's own page and code.

## Build installers

```bash
npm run fetch:mac && npm run dist:mac   # dist.noindex/Couchline-Mac.dmg (bundles yt-dlp and cloudflared)
npm run fetch:win && npm run dist:win   # dist.noindex/Couchline-Windows-Setup.exe (bundles mpv, yt-dlp and cloudflared)
npm run dist:ext                        # dist.noindex/Couchline-Extension.zip
```

### Screenshots

`npm run screenshots` (Mac, needs ffmpeg) retakes the images in `docs/screenshots/` from the real app, with pretend friends and a generated clip.

### Publishing a release

The app looks at the newest GitHub Release when it opens and shows a **Download** button on the home screen if that version is higher than its own (also **Couchline → Check for Updates…**). So the `version` in `package.json` has to go up with every release. The extension isn't covered: people installing the zip have to download the new one themselves.

Push a version tag and GitHub Actions ([release.yml](.github/workflows/release.yml)) builds all three on Windows, Mac and Linux runners, runs the tests, and publishes a GitHub Release. The links in [INSTALL.md](INSTALL.md) always point to the latest release.

```bash
git tag v0.2.0
git push origin v0.2.0
```

Bump `version` in `package.json` and `extension/manifest.json` first (see [CONTRIBUTING.md](CONTRIBUTING.md#releasing)).

The builds are unsigned, so Windows and Mac warn on first launch; [INSTALL.md](INSTALL.md) walks friends through it.

## Tests

```bash
npm test                                                  # sync logic and room server
node test/e2e-app.mjs <out-dir> <url> [shared]            # two app windows playing in sync
node test/e2e-mpv.mjs some-video.mp4                      # two mpv players in sync (backup player)
node test/tunnel-check.mjs some-video.mp4                 # join and stream over a real Cloudflare tunnel
node test/e2e-extension.mjs some-video.mp4 <out-dir>      # extension against a fake Netflix (needs a Chrome that allows unpacked extensions)
node test/e2e-netflix.mjs some-video.mp4 <out-dir>        # Watch on Netflix, with the room beside it (fake Netflix, real Chrome)
node test/e2e-netflix.mjs some-video.mp4 <out-dir> tabs   # closing your last room tab leaves the room
node test/e2e-host-controls.mjs some-video.mp4 <out-dir>  # who controls playback, removing people (two app windows + Chrome)
node test/e2e-youtube.mjs <out-dir>                       # YouTube inside the extension's player tab (real Chrome and YouTube)
node test/e2e-stremio.mjs some-video.mp4                  # a shared Stremio stream inside the extension (real Chrome and Stremio server)
node test/e2e-menu.mjs <out-dir>                          # menu bar, settings and update check in the real app
python3 test/e2e/full.py <dir-with-test.mp4>              # full end-to-end over the internet: installed app hosts, a 2nd app + the extension join via the public link (23 checks)
```

## How it connects

The room runs **inside the host's app**. Two outgoing connections let friends reach it, so there's no port forwarding and no shared Wi-Fi:

- **Couchline's link server** (`https://watch.couchline.app`, code in [relay/](relay/server.js)) gives the room its invite link and passes messages between friends and the host's app. It keeps no messages and never carries video.
- **A free Cloudflare quick tunnel** carries the host's own (Stremio) video. If the link server can't be reached when a room starts, the tunnel's address is the invite link instead.

| What | Path | Limited by |
|---|---|---|
| Room, chat, play/pause | friend ⇄ link server ⇄ host's app | latency to the link server |
| Shared Stremio video | host's Stremio → host's app → Cloudflare → friend | host's upload and the friend's download (lower **Quality for friends** if needed) |
| YouTube / Netflix | each person straight from YouTube / Netflix | each person's own connection |
| Voice | person ⇄ person directly (WebRTC) | some networks (phone hotspots, strict office/carrier NAT) can't connect directly |

A new Cloudflare address sometimes takes minutes to start working. The invite link isn't affected; a Stremio video loads for friends by itself once the address works.

**Running the link server:** `docker build -f relay/Dockerfile -t couchline-relay .` from this folder, then run it behind an HTTPS proxy that sets `X-Forwarded-For` (port 8080, health check at `/health`). Limits per person, room and server are at the top of `relay/server.js`.

**Testing from another network:** `npm run remote-friend -- <invite-link>` joins a room from any computer and checks joining, chat, latency, staying connected and whether the shared video downloads faster than it plays. On GitHub, **Actions → Remote friend test → Run workflow** does the same from a Windows, Mac or Linux machine in a data centre.

## How it works

```
Host app ── room server (WebSocket: state, chat, voice signalling) ── link server ── friends' apps / extensions
   │            └─ /media/<secret>/<n>/… → proxies the host's Stremio (incl. its HLS converter)
   └─ built-in player (<video> + hls.js) ◄── sync engine ──► every other player (app or Netflix tab)
```

| File | What it does |
|---|---|
| `src/main/roomServer.js` | Rooms, playback state, auto-start, chat, voice signalling, stream proxy |
| `src/main/youtube.js` | Video titles, and the yt-dlp backup for videos that can't be embedded |
| `src/main/stremio.js` | Starts Stremio's streaming server if Stremio isn't open |
| `src/main/subtitles.js` | Subtitle search (Cinemeta + OpenSubtitles) and download |
| `src/renderer/subs.js` | Subtitle parsing, drawing, CC menu, search window |
| `src/main/relay.js`, `relay/server.js` | Invite links: the app's side, and the link server |
| `src/main/tunnel.js` | Cloudflare quick tunnel (the host's video) |
| `src/renderer/player.js` | Built-in player (video element + hls.js) |
| `src/renderer/ytembed.js` | YouTube's embedded player in the app and the extension (`src/renderer/yt-embed.js` runs inside its frame) |
| `src/renderer/sync.js` | Clock sync and drift correction (shared with the extension) |
| `src/renderer/voice.js` | WebRTC voice between everyone |
| `src/renderer/app.js` | UI: player controls, side panel, chat, people |
| `src/main/mpv.js` | Backup player: controls mpv over IPC |
| `extension/` | Chrome extension: room connection, Netflix bridge, in-page panel, popup |

After changing `src/renderer/sync.js`, run `npm run build:ext` (`npm test` does this too) to copy it into the extension.

## Contributing

Branches, commit messages and pull requests follow the rules in [CONTRIBUTING.md](CONTRIBUTING.md). `npm install` turns on git hooks that check them.
