// The invite link's page. Friends with the Couchline Chrome extension get a
// "Join in this browser" button here (the extension adds it); everyone else
// gets instructions for the app.
export const JOIN_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Join on Couchline</title>
<meta name="robots" content="noindex">
<meta name="description" content="Open the link to join the room.">
<meta property="og:title" content="You're invited to watch together">
<meta property="og:description" content="Open the link to join the room on Couchline.">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Couchline">
<meta property="og:image" content="https://couchline.app/share-invite.jpg">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<style>
  :root { color-scheme: dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; box-sizing: border-box;
    font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #f4f4f7;
    background: radial-gradient(800px 400px at 0% -10%, rgba(106,61,240,.25), transparent 60%), radial-gradient(600px 400px at 110% 0%, rgba(255,77,141,.15), transparent 60%), #0b0b10; }
  .card { width: min(460px, 100%); padding: 32px 28px; border-radius: 22px; background: #15151d; border: 1px solid rgba(255,255,255,.12);
    box-shadow: 0 20px 60px rgba(0,0,0,.5); text-align: center; display: flex; flex-direction: column; gap: 14px; align-items: center; }
  .logo { width: 64px; height: 64px; border-radius: 20px; display: grid; place-items: center; color: #fff;
    background: linear-gradient(135deg, #6a3df0, #b62ef0 50%, #ff4d8d); box-shadow: 0 12px 40px rgba(182,46,240,.4); }
  h1 { margin: 4px 0 0; font-size: 22px; } p { margin: 0; color: #a7a7b5; }
  .opt { width: 100%; text-align: left; padding: 14px 16px; border-radius: 14px; background: rgba(255,255,255,.04); border: 1px solid rgba(255,255,255,.08); }
  .opt b { color: #f4f4f7; } code { font-size: 12px; color: #ddd6fe; word-break: break-all; }
  #couchline-join:empty { display: none; }
</style></head><body><div class="card">
  <div class="logo"><svg viewBox="214 300 596 440" width="40" height="30"><defs><mask id="m"><rect width="1024" height="1024" fill="#fff"/><path d="M 478 392 C 478 376 494 367 508 375 L 572 418 C 584 426 584 444 572 452 L 508 495 C 494 503 478 494 478 478 Z" fill="#000"/></mask></defs><g fill="#fff" mask="url(#m)"><rect x="302" y="318" width="420" height="250" rx="78"/><rect x="226" y="462" width="124" height="214" rx="62"/><rect x="674" y="462" width="124" height="214" rx="62"/><rect x="318" y="560" width="388" height="116" rx="34"/><rect x="268" y="660" width="44" height="66" rx="18"/><rect x="712" y="660" width="44" height="66" rx="18"/></g></svg></div>
  <h1>You're invited to watch together</h1>
  <div class="opt" id="now" hidden><b id="nowTitle"></b><p id="nowNote"></p></div>
  <script>
    // What the room is watching, kept up to date while this page is open.
    async function showNow() {
      const r = await fetch('/api/room/' + location.pathname.split('/').pop(), { cache: 'no-store' }).then((x) => x.json()).catch(() => null);
      if (!r) return;
      const note = { netflix: 'This plays on Netflix in Chrome, so you need the Couchline extension and your own Netflix account.' }[r.kind] || '';
      document.getElementById('nowTitle').textContent = 'Watching: ' + r.title;
      document.getElementById('nowNote').textContent = note;
      document.getElementById('nowNote').hidden = !note;
      document.getElementById('now').hidden = !r.title;
    }
    showNow();
    setInterval(() => { if (!document.hidden) showNow(); }, 4000);
  </script>
  <div id="couchline-join" style="width:100%"></div>
  <div class="opt"><b>Have the Couchline app?</b><p>Open it, choose <b>Join a room</b> and paste this page's link.</p></div>
  <div class="opt" id="couchline-ext-hint"><b>Want to join from Chrome?</b><p>Install the Couchline extension, then reload this page.</p></div><script>if (new URLSearchParams(location.search).has('pair')) { const h = document.getElementById('couchline-ext-hint'); if (h) h.innerHTML = '<b>Watching Netflix from the Couchline app?</b><p>It plays in Chrome with the Couchline extension. <a href="https://github.com/ateebasif/couch-line/blob/main/INSTALL.md#b-just-the-chrome-extension" style="color:#c4b5fd">Install the extension</a>, then click <b>Watch in Chrome</b> in the app again.</p>'; }</script>
</div></body></html>`;
