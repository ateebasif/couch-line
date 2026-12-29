# Install Couchline

Couchline lets us watch Stremio, YouTube and Netflix together, in sync, with chat and voice.

**Pick one:**

| | Get this | Good for |
|---|---|---|
| **A. The app** (recommended) | [Windows](https://github.com/ateebasif/couch-line/releases/latest/download/Couchline-Windows-Setup.exe) · [Mac](https://github.com/ateebasif/couch-line/releases/latest/download/Couchline-Mac.dmg) | Everything: Stremio, YouTube, chat, voice. Also needed to *host* a room. |
| **B. Just the Chrome extension** | [Couchline-Extension.zip](https://github.com/ateebasif/couch-line/releases/latest/download/Couchline-Extension.zip) | Joining from Chrome, Edge or Brave without installing an app. Also needed for **Netflix**. |

You can install both. Joining a room only needs one of them.

---

## A. The app

### Windows

1. Download **[Couchline-Windows-Setup.exe](https://github.com/ateebasif/couch-line/releases/latest/download/Couchline-Windows-Setup.exe)** and open it.
2. Windows will say **"Windows protected your PC"**. That's because the app isn't signed (signing costs money), not because something is wrong.
   Click **More info**, then **Run anyway**.
3. It installs by itself and opens Couchline. Next time, find it in the Start menu.
4. If Windows asks whether Couchline can use the **network** or **microphone**, click **Allow**. The microphone is only used for voice chat.

### Mac (M1, M2, M3 or newer)

1. Download **[Couchline-Mac.dmg](https://github.com/ateebasif/couch-line/releases/latest/download/Couchline-Mac.dmg)** and open it.
2. Drag **Couchline** into **Applications**.
3. Open Couchline from Applications. The Mac will block it the first time because the app isn't signed:
   - If it says **"cannot be opened because the developer cannot be verified"**: open **System Settings → Privacy & Security**, scroll down and click **Open Anyway**.
   - If it says **"Couchline is damaged and can't be opened"**: open the **Terminal** app, paste this line and press Return, then open Couchline again:
     ```bash
     xattr -cr /Applications/Couchline.app
     ```
4. Click **Allow** when it asks for the microphone (for voice chat).

### Join a room

1. Get the **invite link** from whoever is hosting. It looks like `https://something.trycloudflare.com/join/abc123`.
2. In Couchline, paste it into **Join a room**, type your name and click **Join**.
3. That's it. The video starts by itself once everyone has it loaded. Anyone can play, pause or skip, and everyone follows.

---

## B. Just the Chrome extension

Works in **Chrome, Edge and Brave**. It isn't in the Chrome Web Store, so it's installed by hand (one time, about a minute):

1. Download **[Couchline-Extension.zip](https://github.com/ateebasif/couch-line/releases/latest/download/Couchline-Extension.zip)**.
2. Unzip it. You get a folder called **Couchline-Extension**. Move it somewhere you won't delete it, like Documents. (If you delete the folder, the extension stops working.)
3. In the address bar, go to `chrome://extensions` (Edge: `edge://extensions`, Brave: `brave://extensions`).
4. Turn on **Developer mode** (top right in Chrome; left side in Edge).
5. Click **Load unpacked** and choose the **Couchline-Extension** folder.
6. Click the puzzle-piece icon in the toolbar and **pin** Couchline so it's easy to find.

### Join a room

1. Open the **invite link** in the browser.
2. Type your name and click **Join in this browser**. The Couchline player opens with chat, people and voice.
3. **Netflix:** the host picks a Netflix title, and it opens in a Netflix tab for you and follows everyone automatically. Everyone needs their own Netflix account.

### Netflix when you use the app

Netflix only plays in a browser, so it can't play inside the app. When the host loads a Netflix title, click **Watch in Chrome** in the app. You need Chrome with the extension (part B above). Chrome opens the title, the extension keeps it in sync, and chat and voice stay in the app.

(You can also click the Couchline button in the toolbar and paste the invite link there.)

---

## Updating

- **App:** download and install the new version from the same links. Your settings stay.
- **Extension:** download the new zip, replace the contents of your **Couchline-Extension** folder with the new ones, then click the **↻ reload** arrow on Couchline in `chrome://extensions`.

## Something's not working?

| Problem | Try this |
|---|---|
| "This room has ended" | The host closed the room. Ask for a new link. |
| My video is behind everyone | Click the **⟳** sync button in the player, then **Resync my video** (or press `R`). |
| Video keeps buffering | Open **People**: it shows each person's download speed and what the video needs. If someone's is too low, the host opens the **⟳** sync menu and picks a lower **Quality for friends** (720p or 480p). |
| A friend can't hear me | Check the mic button isn't muted and the app/browser is allowed to use the microphone. Use headphones to avoid echo. |
| Netflix says **"Pardon the interruption"** / error **M7702-1003** | Your browser's DRM module (Widevine), which Netflix needs, is off or missing. **Chrome and Edge** work out of the box. **Arc:** open `arc://settings/content/protectedContent` and allow protected content (if it still fails, update **Widevine** in `arc://components` and restart). **Brave:** Settings → Extensions → turn on **Widevine**, restart. Plain **Chromium** can't play Netflix; use Chrome instead. |
| Netflix doesn't follow the room | Reload the Netflix tab. Make sure the extension is turned on in `chrome://extensions`. If Netflix plays but Couchline never shows up on it, your browser runs Netflix without extensions (**Ardia** seems to do this): use Chrome or Edge for Netflix. |
| Video won't play in the app | Click **Open in mpv instead** under the player (Windows). |

Still stuck? Send the host a screenshot of what you see.
