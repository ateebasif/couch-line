// Runs on Couchline invite pages (…/join/<code>). Adds a "Join in this
// browser" button so friends with the extension can join with one click.
(async () => {
  const slot = document.getElementById('couchline-join');
  if (!slot || !/\/join\/[\w-]+$/.test(location.pathname)) return;
  document.getElementById('couchline-ext-hint')?.remove();

  // Is this room still open?
  const secret = location.pathname.split('/').pop();
  let kind = null; // what the room is watching: 'netflix', 'youtube'…
  const check = () => fetch(`/api/room/${secret}`, { cache: 'no-store' })
    .then(async (r) => { if (r.ok) kind = (await r.json()).kind || null; return r.status; }).catch(() => 0);
  const status = await check();
  if (status === 404) {
    slot.innerHTML = '<div style="padding:14px 16px;border-radius:14px;background:rgba(248,113,113,.1);border:1px solid rgba(248,113,113,.25);color:#fca5a5">This room has ended. Ask the host for a new invite link.</div>';
    return;
  }
  // From the Couchline app's "Watch in Chrome": join as that same person, automatically.
  const params = new URLSearchParams(location.search);
  const pair = params.get('pair');
  const { name: savedName = '' } = await chrome.storage.local.get('name');
  const name = (pair && params.get('name')) || savedName;
  slot.innerHTML = `
    <style>
      .cl-row { display: flex; flex-direction: column; gap: 10px; width: 100%; }
      .cl-row input { height: 46px; padding: 0 14px; border-radius: 12px; border: 1px solid rgba(255,255,255,.12);
        background: rgba(0,0,0,.4); color: #fff; font: inherit; outline: none; }
      .cl-row input:focus { border-color: rgba(139,92,246,.8); box-shadow: 0 0 0 4px rgba(139,92,246,.18); }
      .cl-row button { height: 48px; border: 0; border-radius: 12px; font: inherit; font-weight: 700; color: #fff; cursor: pointer;
        background: linear-gradient(135deg, #6a3df0, #b62ef0 50%, #ff4d8d); box-shadow: 0 8px 24px rgba(182,46,240,.35); }
      .cl-row button:disabled { opacity: .6; cursor: progress; }
      .cl-note { font-size: 13px; color: #a7a7b5; }
    </style>
    <form class="cl-row" id="clForm">
      <input id="clName" maxlength="24" placeholder="Your name" autocomplete="off">
      <button id="clBtn">Join in this browser</button>
      <div class="cl-note" id="clNote">Opens the Couchline player with chat and voice.</div>
    </form>`;
  // Known before the click: Chrome only opens the side panel straight from it.
  const note = document.getElementById('clNote');
  const describe = () => { note.textContent = kind === 'netflix' ? 'Opens Netflix, with chat and voice beside it.' : 'Opens the Couchline player with chat and voice.'; };
  describe();
  let joining = false;
  setInterval(async () => { if (joining || document.hidden) return; await check(); if (!joining) describe(); }, 4000);
  const input = document.getElementById('clName');
  input.value = name;
  if (!name) input.focus();
  document.getElementById('clForm').onsubmit = async (e) => {
    e.preventDefault();
    const btn = document.getElementById('clBtn');
    joining = true;
    btn.disabled = true;
    btn.textContent = 'Joining…';
    const res = await chrome.runtime.sendMessage({ type: 'join-and-open', invite: location.origin + location.pathname, name: input.value.trim() || 'Guest', pair, netflix: kind === 'netflix' }).catch((err) => ({ error: String(err.message || err) }));
    if (res?.error) {
      joining = false;
      btn.disabled = false;
      btn.textContent = 'Join in this browser';
      document.getElementById('clNote').textContent = res.error;
    } else {
      btn.textContent = 'Joined ✓';
      document.getElementById('clNote').textContent = 'Opening…';
    }
  };
  if (pair) {
    document.getElementById('clNote').textContent = 'Connecting this browser to your Couchline app…';
    document.getElementById('clForm').requestSubmit();
  }
})();
