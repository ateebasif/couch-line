import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import WebSocket from 'ws';
import { createRoomServer } from '../src/main/roomServer.js';

function client(port, hello) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const inbox = [];
  const waiters = [];
  ws.on('message', (d) => {
    const m = JSON.parse(d);
    const i = waiters.findIndex((w) => w.pred(m));
    if (i >= 0) waiters.splice(i, 1)[0].resolve(m); else inbox.push(m);
  });
  const next = (type, pred = () => true) => {
    const i = inbox.findIndex((m) => m.type === type && pred(m));
    if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${type}`)), 3000);
      waiters.push({ pred: (m) => m.type === type && pred(m), resolve: (m) => { clearTimeout(timer); resolve(m); } });
    });
  };
  const sendMsg = (m) => ws.send(JSON.stringify(m));
  const opened = new Promise((r) => ws.on('open', () => { sendMsg({ type: 'hello', ...hello }); r(); }));
  const inboxHas = (type, pred = () => true) => inbox.some((m) => m.type === type && pred(m));
  return { ws, next, send: sendMsg, opened, inboxHas, closed: new Promise((r) => ws.on('close', (code) => r(code))) };
}

// A tiny "Stremio" that serves 1000 bytes with Range support.
function fakeStremio() {
  const body = Buffer.alloc(1000, 7);
  const srv = http.createServer((req, res) => {
    if (req.url === '/redirect') { res.writeHead(302, { location: '/file' }); return res.end(); }
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    if (m) {
      const s = Number(m[1]); const e = m[2] ? Number(m[2]) : body.length - 1;
      res.writeHead(206, { 'content-range': `bytes ${s}-${e}/${body.length}`, 'accept-ranges': 'bytes', 'content-length': e - s + 1, 'content-type': 'video/mp4' });
      return res.end(body.subarray(s, e + 1));
    }
    res.writeHead(200, { 'content-length': body.length, 'content-type': 'video/mp4' });
    res.end(body);
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv)));
}

test('rooms: auth, chat, playback, shared stream proxy', async (t) => {
  const room = createRoomServer();
  const port = await room.listen();
  const src = await fakeStremio();
  t.after(async () => { await room.close(); src.close(); });

  // Wrong key is rejected.
  const bad = client(port, { key: 'nope', name: 'x' });
  assert.equal(await bad.closed, 4003);

  const host = client(port, { key: room.secret, name: 'Host', hostToken: room.hostToken });
  const w1 = await host.next('welcome');
  assert.equal(w1.isHost, true);
  const friend = client(port, { key: room.secret, name: 'Friend' });
  const w2 = await friend.next('welcome');
  assert.equal(w2.isHost, false);

  // Friend cannot share a stream from "their" computer.
  friend.send({ type: 'load', url: 'http://127.0.0.1:11470/abc/0', shared: true });
  assert.match((await friend.next('error')).text, /Only the host/);

  // Host shares a local stream; friend gets a proxied path, not the localhost URL.
  host.send({ type: 'load', url: `http://127.0.0.1:${src.address().port}/redirect`, title: 'Movie', shared: true });
  const media = await friend.next('media');
  assert.equal(media.media.shared, true);
  assert.equal(media.media.url, undefined);
  assert.match(media.media.path, /^\/media\//);

  const res = await fetch(`http://127.0.0.1:${port}${media.media.path}`, { headers: { range: 'bytes=100-199' } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-range'), 'bytes 100-199/1000');
  assert.equal((await res.arrayBuffer()).byteLength, 100);

  // Wrong secret on media path is a 404.
  assert.equal((await fetch(`http://127.0.0.1:${port}/media/wrong/1`)).status, 404);

  // Auto-start: once every app player is ready, the room starts by itself.
  assert.equal(media.autoStart, true);
  host.send({ type: 'status', ready: true, watching: true });
  // The friend hasn't reported yet: the room must not start without them.
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(host.inboxHas('playback', (m) => m.by === 'Couchline'), false, 'must not auto-start before the friend reports');
  friend.send({ type: 'status', ready: false, watching: false }); // only browsing: not waited for
  const auto = await host.next('playback', (m) => m.by === 'Couchline');
  assert.equal(auto.playback.playing, true);
  assert.equal(auto.playback.position, 0);

  // Playback control broadcasts to everyone.
  friend.send({ type: 'control', action: 'play', position: 12.5 });
  const pb = await host.next('playback', (m) => m.action === 'play');
  assert.equal(pb.playback.playing, true);
  assert.equal(pb.playback.position, 12.5);
  assert.equal(pb.by, 'Friend');

  // Subtitles: a file's text is served from the room; a link is passed along.
  host.send({ type: 'sub-add', text: '1\n00:00:01,000 --> 00:00:02,000\nHello\n', label: 'English', lang: 'eng' });
  const s1 = await friend.next('subs');
  assert.equal(s1.added.label, 'English');
  assert.equal(s1.added.by, 'Host');
  const subText = await (await fetch(`http://127.0.0.1:${port}${s1.added.path}`)).text();
  assert.match(subText, /Hello/);
  friend.send({ type: 'sub-add', url: 'https://example.com/a.srt', label: 'French', lang: 'fre' });
  const s2 = await host.next('subs', (m) => m.added?.label === 'French');
  assert.equal(s2.subtitles.length, 2);
  assert.equal((await fetch(`http://127.0.0.1:${port}/subs/wrong/1`)).status, 404);

  // Chat
  host.send({ type: 'chat', text: 'hi <b>' });
  const chat = await friend.next('chat', (m) => !m.system && m.name === 'Host');
  assert.equal(chat.text, 'hi <b>');
  assert.ok(chat.id > 0, 'chat messages carry an id');

  // Voice signalling relay
  host.send({ type: 'voice', on: true });
  assert.deepEqual((await host.next('voice-peers')).peers, []);
  friend.send({ type: 'voice', on: true });
  assert.deepEqual((await friend.next('voice-peers')).peers, [w1.id]);
  friend.send({ type: 'signal', to: w1.id, data: { sdp: 'x' } });
  const sig = await host.next('signal');
  assert.equal(sig.from, w2.id);

  // Chat history survives someone leaving: the room keeps it, and a member
  // who rejoins gets all of it back (well past 100 messages).
  for (let i = 1; i <= 150; i++) host.send({ type: 'chat', text: `msg ${i}` });
  await friend.next('chat', (m) => m.text === 'msg 150');
  friend.ws.close();
  await host.next('chat', (m) => m.system && /Friend left/.test(m.text));
  const again = client(port, { key: room.secret, name: 'Friend' });
  const w3 = await again.next('welcome');
  const texts = w3.chat.map((m) => m.text);
  assert.ok(texts.includes('msg 1') && texts.includes('msg 150'), 'rejoining member gets the whole history');
  assert.ok(texts.includes('hi <b>'), 'earlier messages are still there');
  again.ws.close();

  host.ws.close(); friend.ws.close();
});

test('room exists check + pause for anyone buffering', async (t) => {
  const room = createRoomServer();
  const port = await room.listen();
  t.after(() => room.close());
  const base = `http://127.0.0.1:${port}`;

  // "Does this room exist?"
  const ok = await fetch(`${base}/api/room/${room.secret}`);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).exists, true);
  assert.equal((await fetch(`${base}/api/room/not-this-room`)).status, 404);

  const host = client(port, { key: room.secret, name: 'Host', hostToken: room.hostToken });
  const ana = client(port, { key: room.secret, name: 'Ana' });
  const w = await host.next('welcome');
  assert.equal(w.settings.waitForBuffering, true, 'on by default');
  await ana.next('welcome');
  host.send({ type: 'load', url: 'https://example.com/v.mp4', title: 'V' });
  await ana.next('media');
  host.send({ type: 'status', ready: true, watching: true });
  ana.send({ type: 'status', ready: true, watching: true });
  await host.next('playback', (m) => m.by === 'Couchline' && m.action === 'play'); // auto-start

  // A short hiccup (< 2s) doesn't pause anyone.
  ana.send({ type: 'status', ready: true, buffering: true, watching: true });
  await new Promise((r) => setTimeout(r, 800));
  ana.send({ type: 'status', ready: true, buffering: false, watching: true });
  await new Promise((r) => setTimeout(r, 1600));
  assert.equal(host.inboxHas('playback', (m) => m.reason === 'buffering'), false, 'short hiccups are ignored');

  // A real stall pauses everyone, then resumes when Ana has caught up.
  ana.send({ type: 'status', ready: true, buffering: true, watching: true });
  const paused = await host.next('playback', (m) => m.reason === 'buffering' && m.action === 'pause');
  assert.equal(paused.playback.playing, false);
  const waitMsg = await host.next('chat', (m) => m.system && /Waiting for Ana/.test(m.text));
  assert.ok(waitMsg);
  ana.send({ type: 'status', ready: true, buffering: false, watching: true });
  const resumed = await host.next('playback', (m) => m.reason === 'buffering' && m.action === 'play');
  assert.equal(resumed.playback.playing, true);
  assert.equal(resumed.playback.position, paused.playback.position, 'resumes from where it paused');

  // Anyone can turn it off; then stalls don't pause the room.
  ana.send({ type: 'settings', waitForBuffering: false });
  const s = await host.next('settings');
  assert.equal(s.settings.waitForBuffering, false);
  ana.send({ type: 'status', ready: true, buffering: true, watching: true });
  await new Promise((r) => setTimeout(r, 2600));
  assert.equal(host.inboxHas('playback', (m) => m.reason === 'buffering' && m.action === 'pause' && m !== paused), false);

  host.ws.close(); ana.ws.close();
});
