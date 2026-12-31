# Couchline test report: link server (not released), 31 Dec 2026

Rooms get their invite link from our own server (`relay/`), so it works straight away. Tested with the server running on this Mac, not on the VPS yet.

| Suite | Result |
|---|---|
| `npm test` (9 new for the link server: abuse, takeover, limits, reconnects, late video link) | 37/37 |
| `e2e-app-youtube.mjs`, joined through the link server | 12/12 |
| `e2e-host-controls.mjs` app, through the link server / without it | 32/32, 31/31 |
| `e2e-stremio.mjs` relay (video straight from this Mac) | 9/9 |
| `e2e-stremio.mjs` relay-public (video over a real Cloudflare link) | 9/9 twice; an earlier run 8/9, most likely the test clicking while the room waited for buffering (it now waits) |
| `e2e-stremio.mjs` public (Cloudflare only) | 8/8 |
| `e2e-netflix.mjs`, `e2e-extension.mjs` | 50/50, all pass |
| Load: 60 rooms, 180 friends | 64 MB, answers in under 30 ms |

---

# Couchline test report: 0.4.2, 30 Dec 2026

Netflix with a friend whose video keeps loading: it no longer pauses the room or jumps over and over. Checked with a fake, deliberately slow Netflix page, not with the real one.

| Suite | Result |
|---|---|
| `npm test` | 28/28 |
| `e2e-netflix.mjs` (fake Netflix page) | 50/50, tabs 8/8, slow 20/20 |
| `e2e-extension.mjs`, `e2e-host-controls.mjs` netflix, `e2e-youtube.mjs` tabs | all pass, 6/6, 9/9 |

---

# Couchline test report: 0.4.1, 29 Dec 2026

The app now plays YouTube in YouTube's own player (yt-dlp was refused with "confirm you're not a bot"), and says so when Cloudflare is slow to switch a new invite link on.

| Suite | Result |
|---|---|
| `npm test` | 26/26 |
| `e2e-app-youtube.mjs` (two app windows and a Chrome friend, real YouTube) | 12/12, worst 0.11s apart |
| `e2e-youtube.mjs` | sync 12, controls 17, autoplay 8, tabs 9: all pass |
| `e2e-netflix.mjs` (fake Netflix page) | 50/50 |
| `e2e-host-controls.mjs` app, `e2e-stremio.mjs`, `e2e-menu.mjs` | 31/31, 8/8, 15/15 |

---

# Couchline test report: 0.4.0, 29 Dec 2026

Mac (Apple Silicon), app and extension 0.4.0. The report for 0.1.0 follows below.

| Suite | Result |
|---|---|
| `npm test` | 26/26 |
| `e2e-youtube.mjs` (real Chrome, real YouTube) | sync 12, controls 17, autoplay 8, tabs 9: all pass |
| `e2e-netflix.mjs` (real Chrome, **fake** Netflix page) | 50/50, tabs 8/8 |
| `e2e-extension.mjs` (fake Netflix page) | all pass |
| `e2e-host-controls.mjs` | app 31/31, netflix 6/6 |
| `e2e-stremio.mjs` (real Stremio server) | 8/8 locally, 8/8 over a public link |
| `e2e-app.mjs` with a shared Stremio stream | pass, worst 0.006s apart |
| `e2e-menu.mjs` | 15/15 |
| Three public rooms of four people at once (joining and chat) | all joined, 40/40 messages each, about 0.2s |

**Not passed yet:** `test/e2e/full.py`. YouTube and chat passed over the public link, but both guests timed out loading the Stremio stream, most likely because of upload speed. The run was cut short after that, so it needs a full rerun.

**Not tested:** the Windows build on a real Windows PC, friends on another network, YouTube ads, and videos whose owner blocks embedding.

---

# Couchline test report — 1 Dec 2026

Mac (M3 Pro). Couchline app 0.1.0 (installed build) + Couchline extension 0.2.0.

**Result: all checks pass on the final build.** The full end-to-end run found 6 bugs, all fixed and re-tested (see section 3).

## How "over the internet" was tested on one computer

Everything ran on one Mac, but **every guest joined through the host's public `trycloudflare.com` invite link**, never through `localhost`. Video, chat and room messages left the Mac, went through Cloudflare's servers and came back, the same path as a friend in another city. The guests' own logs prove it: Ben (extension) received **36 MB of video in 64 requests via `trycloudflare.com`**, and Ana (app) made **66 requests** the same way. (The app can't read download sizes, so only the request count shows for Ana.)

Voice calls connect peer to peer. On one machine they connect locally, so this test proves the call setup and audio flow, but not traversal of home routers between different houses.

## 1. Full end-to-end suite (`python3 test/e2e/full.py <dir>`) — 23/23 PASS

Participants: **Host** = installed Couchline app · **Ana** = a second copy of the app · **Ben** = the Chrome extension's player tab.

| # | Check | Result |
|---|---|---|
| 1 | Host creates a public internet invite link | ✅ |
| 2 | Ana (app) and Ben (extension) join through it | ✅ |
| 3 | Everyone appears exactly once | ✅ |
| 4 | YouTube auto-starts for host and Ana (1080p) | ✅ |
| 5 | Ben isn't waited for on YouTube (it plays in a YouTube tab) | ✅ |
| 6 | YouTube: Ana in sync with host | ✅ avg 0.14s, worst 0.17s |
| 7 | YouTube: Ana's pause reaches host | ✅ 0.16s apart |
| 8 | YouTube: host's seek reaches Ana | ✅ same frame (411.517s) |
| 9 | YouTube: play resumes for both | ✅ |
| 10 | Chat: every message reaches everyone (app ↔ app ↔ extension) | ✅ |
| 11 | Stremio stream shared by host plays for all three, auto-start | ✅ "Everyone in sync · 3" |
| 12 | Stremio: Ana in sync with host | ✅ avg 0.087s, worst 0.18s |
| 13 | Stremio: Ben (extension) in sync with host | ✅ avg 0.100s, worst 0.20s |
| 14–15 | Ana and Ben received the video **through the public link** | ✅ 66 / 64 requests, 36 MB measured |
| 16–17 | Ben's pause and play (extension) reach everyone | ✅ |
| 18 | Ana's +10s reaches everyone | ✅ |
| 19 | Subtitles added by host show for all three | ✅ same line |
| 20 | **3-way voice call**: connected, everyone receives audio | ✅ |
| 21–22 | Ana leaves, a message is sent, Ana rejoins → full chat incl. the missed message | ✅ |
| 23 | Host quits → Ana and Ben see "The host closed the room" | ✅ within 1–2s |

## 2. Other tests (all PASS)

| Test | Result |
|---|---|
| Unit + room tests (`npm test`) | ✅ 11/11 |
| Two app windows, YouTube 1080p | ✅ avg 0.004s apart |
| Two app windows, Stremio MKV with AC3 audio, shared, Stremio app closed | ✅ avg 0.001s apart |
| Subtitles between windows | ✅ |
| mpv backup player | ✅ 5/5 |
| Extension panel: 150 messages, leave, rejoin, nothing lost | ✅ |
| **Host crashes** (force-killed, no clean-up) | ✅ both guests told "Lost the connection…" after ~35s |
| Earlier live test with **your real Chrome**: invite page join, YouTube tab sync both ways, panel chat, Stremio in the player tab | ✅ |

## 3. Bugs found by this testing — all fixed and re-tested

1. **Auto-start began before guests had loaded the video.** After "load", the room only waited for people who had already reported in, so the host's own fast report made it start alone. Guests then joined 3–6s late and had to jump to catch up. Fix: after a load, everyone counts as a player until they say otherwise; a 45-second safety net still starts the video if someone is stuck, and names them in chat.
2. **Host crash wasn't noticed by the extension.** Cloudflare kept the connection looking alive. Fix: the app and the extension expect a heartbeat reply every few seconds and treat 15s of silence as a lost connection.
3. **Extension retried forever after a crash.** Chrome restarts idle extension workers, which reset the retry counter. Fix: the retry count is kept in session storage; the extension gives up after ~1 minute with a clear message.
4. **Guests gave up when joining a brand-new link right away.** Fix: on first join they keep trying for ~3 minutes; the host also waits a few extra seconds before showing a new link.
5. **"Room closed" message couldn't reach guests** because the host closed the tunnel first. Fix: the host tells everyone, waits, then closes the tunnel. This also happens when the app is killed rather than quit.
6. **Extension player tab vanished when the room ended.** Fix: it stays open and shows the reason ("The host closed the room." / "Lost the connection…").

Also fixed while testing: a race that could make an extension user appear twice when it rejoined a remembered room while joining a new one.

> All extension fixes need **one more reload** of the extension in Chrome (`chrome://extensions` → Couchline → ↻).

## 4. Added after this report (1 Dec, later) — tested

| Feature | Test | Result |
|---|---|---|
| Clean extension icon (no white corners) | Rendered with a transparent background; checked on a dark and a light toolbar | ✅ |
| **Sync menu**: Resync my video (R), Bring everyone to my position | Unit test (resync jumps to the room position, resets speed); screenshot | ✅ |
| **Pause for anyone buffering** (room-wide, on by default) | Unit test: a hiccup under 2s is ignored; a real stall pauses everyone and resumes from the same spot once they've caught up; turning it off stops it | ✅ |
| **Closed room detection** | A guest opens an invite after the host closed the room: the app says "This room has ended…" in **2s**, the extension in **3s** (it used to retry for minutes). An invite page with an old room code shows "This room has ended" instead of Join | ✅ |
| Full internet suite rerun on this build | `test/e2e/full.py` | ✅ 23/23 — Stremio sync avg **0.038s** (worst 0.12s), YouTube avg 0.078s |

## 5. Not tested yet

- **Netflix** in a real Netflix tab (needs a Netflix account). It was tested only against a stand-in page that mimics Netflix's player.
- **Voice between different homes and networks.** Strict networks (some offices, mobile hotspots) may need a relay server (TURN), which is in the backlog.
- **Windows** (the app build and Windows friends).
- **YouTube while an ad plays.**
- **Real friends on other internet connections.** Upload speed matters for "Stream from my computer": about 5–8 Mbps per friend at 1080p.
