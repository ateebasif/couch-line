// Gives the room its invite link through Couchline's own server (relay/server.js):
// this app connects out to it, and it passes friends' messages to the room
// server on this computer. The room itself never leaves this computer.
import crypto from 'node:crypto';
import WebSocket from 'ws';

export const RELAY_URL = 'https://watch.couchline.app';
const QUIET = 40000; // it pings every 15s; silence means the connection is dead

export function startRelay(base, port, code, { timeoutMs = 8000, quietMs = QUIET, log = () => {} } = {}) {
  const local = `127.0.0.1:${port}`;
  const key = crypto.randomBytes(24).toString('base64url'); // proves it's still us after a reconnect
  let ws = null;
  let stopped = false;
  let ready = false;
  let delay = 1000;
  let video = null;
  let resolveUrl, rejectUrl;
  const url = new Promise((res, rej) => { resolveUrl = res; rejectUrl = rej; });
  const timer = setTimeout(() => fail(new Error('Couchline\'s link server didn\'t answer.')), timeoutMs);
  function fail(e) { clearTimeout(timer); if (!ready) { stop(); rejectUrl(e); } }

  async function answer({ kind, body }) {
    const at = `http://${local}`;
    if (kind === 'room') return (await fetch(`${at}/api/room/${code}`)).json();
    if (kind === 'rejoin') return (await fetch(`${at}/api/room/${code}/rejoin`, { method: 'POST', body: String(body) })).json();
    if (kind === 'subs') { const r = await fetch(`${at}/subs/${code}/${Number(body)}`); return r.ok ? { text: await r.text() } : {}; }
    return null;
  }

  function connect() {
    const guests = new Map(); // id -> their connection to the room on this computer
    const link = new WebSocket(`${base.replace(/^http/, 'ws')}/host`, { handshakeTimeout: timeoutMs, maxPayload: 4 * 1024 * 1024 });
    ws = link;
    let quiet;
    const heard = () => { clearTimeout(quiet); quiet = setTimeout(() => link.terminate(), quietMs); };
    const tell = (m) => { if (link.readyState === 1) link.send(JSON.stringify(m)); };

    link.on('open', () => { heard(); tell({ t: 'open', code, key }); });
    link.on('ping', heard);
    link.on('error', (e) => log('relay', e.message));
    link.on('message', (data, binary) => {
      heard();
      if (binary) {
        const g = guests.get(data.readUInt32BE(0));
        if (!g) return;
        const msg = [data.subarray(5), { binary: data[4] === 1 }];
        if (g.readyState === 1) g.send(...msg); else g.early?.push(msg);
        return;
      }
      const m = JSON.parse(data);
      if (m.t === 'ready') {
        ready = true; delay = 1000;
        clearTimeout(timer);
        if (video) tell({ t: 'video', base: video });
        resolveUrl(base);
      } else if (m.t === 'error') fail(new Error(`Couchline's link server said no (${m.why}).`));
      else if (m.t === 'guest') {
        const g = new WebSocket(`ws://${local}/ws`);
        g.early = []; // messages that arrive before it's open
        guests.set(m.id, g);
        g.on('open', () => { for (const x of g.early) g.send(...x); g.early = null; });
        g.on('message', (d, bin) => {
          if (link.readyState !== 1) return;
          const head = Buffer.alloc(5);
          head.writeUInt32BE(m.id, 0);
          head[4] = bin ? 1 : 0;
          link.send(Buffer.concat([head, d]));
        });
        g.on('error', () => {});
        g.on('close', (c, reason) => { if (guests.delete(m.id)) tell({ t: 'close', id: m.id, code: c, reason: String(reason) }); });
      } else if (m.t === 'left') { const g = guests.get(m.id); guests.delete(m.id); g?.close(); }
      else if (m.t === 'req') answer(m).catch(() => null).then((body) => tell({ t: 'res', id: m.id, body }));
    });
    link.on('close', () => {
      clearTimeout(quiet);
      const left = [...guests.values()];
      guests.clear();
      for (const g of left) g.close();
      if (stopped || ws !== link) return;
      if (!ready) return fail(new Error('Couldn\'t reach Couchline\'s link server.'));
      setTimeout(() => { if (!stopped) connect(); }, delay);
      delay = Math.min(delay * 2, 15000);
    });
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    const link = ws;
    if (link?.readyState === 1) {
      link.send(JSON.stringify({ t: 'end' }));
      setTimeout(() => link.terminate(), 1500).unref?.();
    } else link?.terminate();
  }

  connect();
  return {
    url,
    // Where friends fetch the host's own video from (the Cloudflare link).
    setVideo(link) { video = link; if (ready && ws?.readyState === 1) ws.send(JSON.stringify({ t: 'video', base: link })); },
    stop,
  };
}
