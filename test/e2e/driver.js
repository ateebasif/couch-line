// End-to-end test driver. Injected into a Couchline window (app or the
// extension's player tab). Logs what this participant sees every second and
// runs commands. Placeholders __ROLE__, __NAME__, __CMD_URL__ are filled in.
(() => {
  const ROLE = '__ROLE__', NAME = '__NAME__', CMD_URL = '__CMD_URL__';
  const $ = (id) => document.getElementById(id);
  const L = (kind, data) => console.log(`[E2E ${NAME}] ${kind} ${typeof data === 'string' ? data : JSON.stringify(data)}`);
  try { performance.setResourceTimingBufferSize(100000); } catch {}

  // Keep hold of voice connections and the room socket for stats / raw sends.
  const pcs = [];
  const RPC = window.RTCPeerConnection;
  window.RTCPeerConnection = function (...a) { const pc = new RPC(...a); pcs.push(pc); return pc; };
  window.RTCPeerConnection.prototype = RPC.prototype;
  const _send = WebSocket.prototype.send;
  WebSocket.prototype.send = function (d) { window.__ws = this; return _send.call(this, d); };

  if (ROLE === 'host') { $('name').value = NAME; $('hostBtn').click(); }
  if (ROLE === 'friend') {
    const tryJoin = async () => {
      const inv = (await fetch('http://127.0.0.1:8765/invite.txt?' + Date.now()).then((r) => (r.ok ? r.text() : '')).catch(() => '')).trim();
      if (!inv) return setTimeout(tryJoin, 1000);
      $('name').value = NAME; $('inviteInput').value = inv; $('joinBtn').click();
      L('JOINING', inv.replace(/\/join\/.*/, '/join/…'));
    };
    tryJoin();
  }

  let invited = false, lastChat = 0;
  async function voiceStats() {
    let bytesIn = 0; const states = [];
    for (const pc of pcs) {
      if (pc.connectionState === 'closed') continue;
      states.push(pc.connectionState);
      try { (await pc.getStats()).forEach((r) => { if (r.type === 'inbound-rtp' && r.kind === 'audio') bytesIn += r.bytesReceived || 0; }); } catch {}
    }
    return { states, bytesIn };
  }
  setInterval(async () => {
    const link = $('inviteLink')?.textContent;
    if (ROLE === 'host' && link && !invited) { invited = true; L('INVITE', link); }
    const v = $('video');
    const tunnel = performance.getEntriesByType('resource').filter((e) => e.name.includes('trycloudflare.com'));
    const people = [...document.querySelectorAll('#people .person')].map((p) => {
      const n = p.querySelector('.person-name')?.textContent || '';
      const st = p.querySelector('.state')?.textContent || '-';
      const vd = p.querySelector('.vdot') ? (p.querySelector('.vdot.muted') ? 'mic-off' : 'in-voice') : '';
      return `${n}:${st}${vd ? ':' + vd : ''}`;
    });
    const msgs = [...document.querySelectorAll('#chatLog .msg')];
    for (const m of msgs.slice(lastChat)) L('CHAT', m.innerText.replace(/\s+/g, ' '));
    lastChat = msgs.length;
    L('STATE', {
      at: Date.now(), t: +v.currentTime.toFixed(3), paused: v.paused, w: v.videoWidth, h: v.videoHeight,
      peopleSub: [...document.querySelectorAll('#people .person-sub')].map((e) => e.textContent),
      title: $('nowTitle').textContent, pill: $('readyPill').textContent,
      msg: $('stageMsg').classList.contains('hidden') ? '' : $('msgText').textContent,
      conn: $('connText').textContent, people, sub: $('subsLayer').textContent,
      screen: $('room').classList.contains('hidden') ? 'setup' : 'room', error: $('setupError').classList.contains('hidden') ? '' : $('setupError').textContent,
      chatCount: document.querySelectorAll('#chatLog .bubble').length,
      tunnelReqs: tunnel.length, tunnelKB: Math.round(tunnel.reduce((a, e) => a + (e.transferSize || e.encodedBodySize || 0), 0) / 1024),
      voice: await voiceStats(),
    });
  }, 1000);

  function seekFrac(f) {
    const bar = $('seekbar'); const r = bar.getBoundingClientRect();
    const x = r.left + r.width * f, y = r.top + r.height / 2;
    bar.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: x, clientY: y, pointerId: 1 }));
    bar.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: x, clientY: y, pointerId: 1 }));
  }
  window.__cmd = async (line) => {
    L('CMD', line);
    const [cmd, ...rest] = line.split(' ');
    if (cmd === 'load') {
      $('newBtn').click();
      const u = $('urlInput'); u.value = rest[0]; u.oninput();
      $('shareChk').checked = rest[1] === 'shared';
      $('titleInput').value = rest.slice(2).join(' ');
      $('loadForm').requestSubmit();
    } else if (cmd === 'play' && !$('playBtn').classList.contains('playing')) $('playBtn').click();
    else if (cmd === 'pause' && $('playBtn').classList.contains('playing')) $('playBtn').click();
    else if (cmd === 'fwd') $('fwdBtn').click();
    else if (cmd === 'back') $('backBtn').click();
    else if (cmd === 'seekfrac') seekFrac(Number(rest[0]));
    else if (cmd === 'chat') { $('chatInput').value = rest.join(' '); $('chatForm').requestSubmit(); }
    else if (cmd === 'voice') $('voiceBtn').click();
    else if (cmd === 'subs') {
      const p = (n) => String(n).padStart(2, '0');
      const ts = (s) => `00:${p(Math.floor(s / 60))}:${p(s % 60)},000`;
      let srt = ''; for (let i = 0; i < 120; i++) srt += `${i + 1}\n${ts(i * 2)} --> ${ts(i * 2 + 2)}\nSubtitle line ${i + 1}\n\n`;
      window.__ws.send(JSON.stringify({ type: 'sub-add', text: srt, label: 'Test subtitles', lang: 'eng' }));
    } else if (cmd === 'leave') { $('leaveBtn').click(); setTimeout(() => $('confirmYes').click(), 300); }
    else if (cmd === 'lock') { const c = $('hostOnlyChk'); c.checked = rest[0] === 'on'; c.onchange(); }
    else if (cmd === 'quality') document.querySelector(`#qualitySeg button[data-q="${rest[0] === 'original' ? '' : rest[0]}"]`)?.click();
    else if (cmd === 'rejoin') { $('inviteInput').value = rest[0]; $('name').value = NAME; $('joinBtn').click(); }
  };
  if (CMD_URL) {
    let done = 0;
    setInterval(async () => {
      const lines = (await fetch(CMD_URL + '?' + Date.now()).then((r) => (r.ok ? r.text() : '')).catch(() => '')).split('\n').filter(Boolean);
      for (const line of lines.slice(done)) await window.__cmd(line);
      done = lines.length;
    }, 700);
  }
  L('READY', ROLE);
})();
1
