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

test('quality for friends, connection speed, slow-connection hint', async (t) => {
  const room = createRoomServer();
  const port = await room.listen();
  t.after(() => room.close());
  const host = client(port, { key: room.secret, name: 'Host', hostToken: room.hostToken });
  const ana = client(port, { key: room.secret, name: 'Ana' });
  await host.next('welcome'); await ana.next('welcome');

  // Host shares a Stremio stream at 720p.
  host.send({ type: 'load', url: 'http://127.0.0.1:11470/abc/0', title: 'Film', shared: true, quality: 1280 });
  const m1 = await ana.next('media');
  assert.equal(m1.media.quality, 1280);
  assert.ok(await ana.next('chat', (m) => m.system && /at 720p/.test(m.text)));

  // Each player's download speed is shared with the room (cleaned up).
  ana.send({ type: 'status', ready: true, watching: true, net: { mbps: 3.14159, need: 6.02 } });
  const mem = await host.next('members', (m) => m.members.some((x) => x.name === 'Ana' && x.net));
  assert.deepEqual(mem.members.find((x) => x.name === 'Ana').net, { mbps: 3.1, need: 6 });
  ana.send({ type: 'status', ready: true, watching: true, net: { mbps: 'lots', need: -1 } });
  const mem2 = await host.next('members', (m) => m.members.some((x) => x.name === 'Ana' && !x.net));
  assert.equal(mem2.members.find((x) => x.name === 'Ana').net, null, 'junk speed values are dropped');

  // Only the host can change quality; it reloads at the same position.
  ana.send({ type: 'quality', quality: 854 });
  assert.match((await ana.next('error')).text, /Only the host/);
  host.send({ type: 'status', ready: true, watching: true });
  ana.send({ type: 'status', ready: true, watching: true });
  await host.next('playback', (m) => m.action === 'play' && m.by === 'Couchline'); // auto-start
  await new Promise((r) => setTimeout(r, 1200));
  host.send({ type: 'quality', quality: 854 });
  const m2 = await ana.next('media', (m) => m.media.quality === 854);
  assert.equal(m2.media.version, m1.media.version + 1, 'new version, so everyone reloads');
  assert.ok(m2.playback.position > 0.5, 'keeps the current position');
  assert.equal(m2.playback.playing, false);
  assert.equal(m2.autoStart, true, 'starts again once everyone has reloaded');
  assert.ok(await ana.next('chat', (m) => m.system && /switched to 480p/.test(m.text)));

  // Someone who keeps stalling gets one plain explanation, with their speed.
  host.send({ type: 'status', ready: true, watching: true });
  ana.send({ type: 'status', ready: true, watching: true, net: { mbps: 2, need: 5 } });
  await host.next('playback', (m) => m.action === 'play' && m.by === 'Couchline');
  for (let i = 0; i < 3; i++) {
    ana.send({ type: 'status', ready: true, buffering: true, watching: true, net: { mbps: 2, need: 5 } });
    await host.next('playback', (m) => m.reason === 'buffering' && m.action === 'pause');
    ana.send({ type: 'status', ready: true, buffering: false, watching: true, net: { mbps: 2, need: 5 } });
    await host.next('playback', (m) => m.reason === 'buffering' && m.action === 'play');
  }
  const hint = await host.next('chat', (m) => m.system && /can't keep up/.test(m.text));
  assert.match(hint.text, /Ana's connection.*2 Mbps.*5 Mbps.*Quality for friends/);

  host.ws.close(); ana.ws.close();
});

test('host-only controls: lock, give control, take back', async (t) => {
  const room = createRoomServer();
  const port = await room.listen();
  t.after(() => room.close());
  const host = client(port, { key: room.secret, name: 'Host', hostToken: room.hostToken });
  const ana = client(port, { key: room.secret, name: 'Ana' });
  const w = await host.next('welcome'); await ana.next('welcome');
  assert.equal(w.settings.hostOnly, false, 'anyone controls by default');
  host.send({ type: 'load', url: 'https://example.com/v.mp4', title: 'V' });
  await ana.next('media');

  // Only the host can lock.
  ana.send({ type: 'settings', hostOnly: true });
  assert.match((await ana.next('error')).text, /Only the host/);
  host.send({ type: 'settings', hostOnly: true });
  assert.equal((await ana.next('settings')).settings.hostOnly, true);
  assert.ok(await ana.next('chat', (m) => m.system && /locked the controls/.test(m.text)));

  // Locked: Ana's pause, load and buffering toggle are refused, and her player is put back.
  ana.send({ type: 'control', action: 'pause', position: 3 });
  assert.equal((await ana.next('error')).code, 'locked');
  assert.equal((await ana.next('playback', (m) => m.action === 'revert')).by, 'Couchline');
  ana.send({ type: 'load', url: 'https://example.com/other.mp4' });
  assert.equal((await ana.next('error')).code, 'locked');
  ana.send({ type: 'settings', waitForBuffering: false });
  assert.equal((await ana.next('error')).code, 'locked');
  assert.equal(host.inboxHas('playback', (m) => m.by === 'Ana'), false, 'nobody else saw it');
  host.send({ type: 'control', action: 'play', position: 0 });
  await ana.next('playback', (m) => m.by === 'Host' && m.action === 'play');

  // The host gives Ana control; now she can pause.
  const anaId = (await host.next('members', (m) => m.members.some((x) => x.name === 'Ana'))).members.find((x) => x.name === 'Ana').id;
  host.send({ type: 'grant-control', id: anaId, allow: true });
  await host.next('members', (m) => m.members.find((x) => x.name === 'Ana')?.canControl);
  ana.send({ type: 'control', action: 'pause', position: 1 });
  assert.equal((await host.next('playback', (m) => m.by === 'Ana')).action, 'pause');

  // Taking it back locks her out again.
  host.send({ type: 'grant-control', id: anaId, allow: false });
  await host.next('members', (m) => m.members.find((x) => x.name === 'Ana')?.canControl === false);
  ana.send({ type: 'control', action: 'play', position: 1 });
  assert.equal((await ana.next('error')).code, 'locked');

  // Unlock: anyone can control again.
  host.send({ type: 'settings', hostOnly: false });
  await ana.next('settings', (m) => m.settings.hostOnly === false);
  ana.send({ type: 'control', action: 'play', position: 1 });
  assert.equal((await host.next('playback', (m) => m.by === 'Ana' && m.action === 'play')).action, 'play');
  host.ws.close(); ana.ws.close();
});

test('Watch in Chrome: the extension joins as the same person', async (t) => {
  const room = createRoomServer();
  const port = await room.listen();
  t.after(() => room.close());
  const base = `http://127.0.0.1:${port}`;
  const host = client(port, { key: room.secret, name: 'Host', hostToken: room.hostToken });
  const ana = client(port, { key: room.secret, name: 'Ana' });
  await host.next('welcome');
  const anaWelcome = await ana.next('welcome');
  host.send({ type: 'load', url: 'https://www.netflix.com/watch/81234567?trackId=1', title: 'Show' });
  await ana.next('media');
  host.send({ type: 'status', ready: false, watching: false });
  ana.send({ type: 'status', ready: false, watching: false });

  // Ana's app asks for a pairing code; her extension joins with it.
  ana.send({ type: 'pair-code' });
  const { code } = await ana.next('pair-code');
  assert.ok(code && code.length >= 12);
  const tab = client(port, { key: room.secret, name: 'Someone', client: 'extension', pair: code });
  const tw = await tab.next('welcome');
  assert.equal(tw.companion, true);
  assert.equal(tw.id, anaWelcome.id, "the tab acts as Ana's app");

  // Still one Ana; her Chrome tab's status shows as hers.
  tab.send({ type: 'status', ready: true, buffering: false, watching: true });
  const mem = await host.next('members', (m) => m.members.find((x) => x.name === 'Ana')?.ready);
  assert.equal(mem.members.length, 2, 'no extra person');
  const a = mem.members.find((x) => x.name === 'Ana');
  assert.equal(a.chrome, true);
  assert.equal(a.watching, true);
  assert.ok(await host.next('chat', (m) => m.system && /Ana opened the video in Chrome/.test(m.text)));
  assert.equal((await (await fetch(`${base}/api/room/${room.secret}`)).json()).people, 2);

  // Controls from the tab count as Ana's.
  tab.send({ type: 'control', action: 'pause', position: 2 });
  assert.equal((await host.next('playback', (m) => m.action === 'pause' && m.by !== 'Couchline')).by, 'Ana');

  // A bad or reused-by-someone-else code just joins as a normal guest.
  const stranger = client(port, { key: room.secret, name: 'Eve', client: 'extension', pair: 'not-a-code' });
  assert.equal((await stranger.next('welcome')).companion, false);
  stranger.ws.close();

  // Closing the tab leaves Ana in the room; it doesn't announce a departure.
  tab.ws.close();
  const after = await host.next('members', (m) => m.members.find((x) => x.name === 'Ana' && !x.chrome) && m.members.length === 2);
  assert.ok(after);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(host.inboxHas('chat', (m) => m.system && /^Ana left/.test(m.text)), false);
  host.ws.close(); ana.ws.close();
});
