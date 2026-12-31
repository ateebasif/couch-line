// The link server (relay/server.js) between a real room and its friends.
import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createRelay } from '../relay/server.js';
import { startRelay } from '../src/main/relay.js';
import { createRoomServer } from '../src/main/roomServer.js';
import { checkRoom } from '../src/renderer/roomcheck.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 4000) { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(20); } return null; }

function friend(base, key, name = 'Ben', extra = {}) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`);
  const got = [];
  ws.on('message', (d) => got.push(JSON.parse(d)));
  ws.on('error', () => {});
  ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', key, name, ...extra })));
  return {
    ws, got, send: (m) => ws.send(JSON.stringify(m)),
    next: (type, pred = () => true) => until(() => got.find((m) => m.type === type && pred(m))),
    closed: new Promise((r) => ws.on('close', (c) => r(c))),
  };
}
async function setup(t, { relay: opts = {}, start = {} } = {}) {
  const relay = createRelay({ videoLink: /^http:\/\/127\.0\.0\.1:\d+$/, ...opts, times: { boot: 0, ...opts.times } });
  const base = `http://127.0.0.1:${await relay.listen()}`;
  const room = createRoomServer();
  const port = await room.listen();
  const link = startRelay(base, port, room.secret, start);
  t.after(async () => { link.stop(); await room.close(); await relay.close(); });
  assert.equal(await link.url, base);
  return { relay, base, room, port, link, api: (p, o) => fetch(base + p, { redirect: 'manual', ...o }) };
}

test('relay: friends join, chat and play through it', async (t) => {
  const { base, room, port, api } = await setup(t);
  const host = friend(`http://127.0.0.1:${port}`, room.secret, 'Host', { hostToken: room.hostToken });
  await host.next('welcome');
  const ben = friend(base, room.secret, 'Ben');
  const cat = friend(base, room.secret, 'Cat');
  assert.equal((await ben.next('welcome')).isHost, false);
  assert.ok(await cat.next('welcome'));
  host.send({ type: 'load', url: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ', title: 'Bunny' });
  assert.equal((await ben.next('media')).media.title, 'Bunny');
  ben.send({ type: 'control', action: 'seek', position: 42 });
  assert.equal((await cat.next('playback', (m) => m.action === 'seek')).playback.position, 42);
  ben.send({ type: 'chat', text: 'hé 👋' });
  assert.equal((await host.next('chat', (m) => m.name === 'Ben')).text, 'hé 👋');
  assert.deepEqual(await (await api(`/api/room/${room.secret}`)).json(), { exists: true, people: 3, title: 'Bunny', kind: 'youtube' });
  // Subtitles, which are big and fetched over http.
  const text = `1\n00:00:01,000 --> 00:00:02,000\nhej\n${'x'.repeat(1.5e6)}`;
  ben.send({ type: 'sub-add', label: 'Svenska', text });
  const sub = await cat.next('subs');
  assert.equal(await (await api(sub.added.path)).text(), text);
  // Someone leaving is noticed; removing someone reaches them with the reason.
  cat.ws.close();
  assert.ok(await host.next('chat', (m) => m.text === 'Cat left'));
  host.send({ type: 'remove', id: ben.got.find((m) => m.type === 'welcome').id });
  assert.ok(await ben.next('removed'));
  assert.equal(await ben.closed, 4000);
});

test('relay: a wrong link, and a closed room', async (t) => {
  const { base, room, link } = await setup(t);
  assert.equal(await friend(base, 'not-a-real-room').closed, 4003);
  assert.equal(await checkRoom(base, 'not-a-real-room'), 'ended');
  assert.equal(await checkRoom(base, room.secret), 'ok');
  const ben = friend(base, room.secret);
  await ben.next('welcome');
  room.close();
  assert.equal(await ben.closed, 4000);
  link.stop();
  assert.ok(await until(async () => (await checkRoom(base, room.secret)) === 'ended'));
});

test('relay: the invite page is ours, whatever a host sends', async (t) => {
  const { base, api } = await setup(t);
  const page = await api('/join/anything-at-all');
  assert.match(await page.clone().text(), /property="og:image" content="https:\/\/couchline\.app\/share-invite\.jpg"/); // the preview in WhatsApp and others
  assert.match(await page.text(), /invited to watch together/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  // A made-up host that answers with whatever it likes.
  const evil = new WebSocket(`${base.replace('http', 'ws')}/host`);
  evil.on('open', () => evil.send(JSON.stringify({ t: 'open', code: 'evil-room-123456', key: 'k'.repeat(32) })));
  evil.on('message', (d) => {
    const m = JSON.parse(d);
    if (m.t === 'ready') evil.send(JSON.stringify({ t: 'video', base: 'https://phish.example.com' }));
    if (m.t === 'req') evil.send(JSON.stringify({ t: 'res', id: m.id, body: m.kind === 'subs' ? { text: '<script>1</script>' } : { exists: true, title: 'x'.repeat(999), kind: '<b>', people: 'lots', extra: 1 } }));
  });
  await until(async () => (await api('/api/room/evil-room-123456')).status === 200);
  assert.deepEqual(await (await api('/api/room/evil-room-123456')).json(), { exists: true, people: 0, title: 'x'.repeat(120), kind: null });
  const sub = await api('/subs/evil-room-123456/1');
  assert.match(sub.headers.get('content-type'), /^text\/plain/);
  assert.equal(sub.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await api('/media/evil-room-123456/1')).status, 503); // no redirect to another site
  evil.close();
});

test('relay: nobody can take over a room, and hosts have limits', async (t) => {
  const { base, room } = await setup(t, { relay: { limits: { roomsPerIp: 2, guestsPerRoom: 1 } } });
  const { url } = startRelay(base, 1, room.secret);
  await assert.rejects(url, /said no \(taken\)/);
  const second = startRelay(base, 1, 'second-room-1234');
  await second.url;
  await assert.rejects(startRelay(base, 1, 'third-room-12345').url, /too many rooms/);
  second.stop();
  const a = friend(base, room.secret);
  await a.next('welcome');
  assert.equal(await friend(base, room.secret).closed, 1013);
});

test('relay: the host drops out and comes back to the same link', async (t) => {
  const { relay, base, room, port } = await setup(t);
  const ben = friend(base, room.secret);
  await ben.next('welcome');
  const at = Number(new URL(base).port);
  await relay.close(); // the link server restarts
  assert.ok(await ben.closed);
  const again = createRelay({ times: { boot: 3000 } });
  await again.listen(at);
  t.after(() => again.close());
  // Until the host is back this is "try again", not "the room has ended".
  assert.equal(await checkRoom(base, 'some-other-room'), 'unreachable');
  assert.ok(await until(async () => (await checkRoom(base, room.secret)) === 'ok', 6000));
  const back = friend(base, room.secret);
  assert.ok(await back.next('welcome'));
  assert.ok(port);
});

test('relay: a host that vanished', async (t) => {
  const { base, link, room } = await setup(t, { relay: { times: { hostGone: 700 } } });
  const evil = 'vanishing-room-1';
  const ws = new WebSocket(`${base.replace('http', 'ws')}/host`);
  ws.on('open', () => ws.send(JSON.stringify({ t: 'open', code: evil, key: 'k'.repeat(32) })));
  await new Promise((r) => ws.once('message', r));
  ws.terminate();
  assert.ok(await until(async () => (await checkRoom(base, evil)) === 'unreachable', 600));
  assert.ok(await until(async () => (await checkRoom(base, evil)) === 'ended', 2000));
  // Its code still can't be taken by someone else.
  await assert.rejects(startRelay(base, 1, evil).url, /taken/);
  assert.equal(await checkRoom(base, room.secret), 'ok');
  assert.ok(link);
});

test('relay: the host\'s video skips it, and a late video link reloads for friends', async (t) => {
  const { base, room, port, link, api } = await setup(t);
  const host = friend(`http://127.0.0.1:${port}`, room.secret, 'Host', { hostToken: room.hostToken });
  await host.next('welcome');
  const ben = friend(base, room.secret);
  await ben.next('welcome');
  room.setVideoLink('pending');
  host.send({ type: 'load', url: 'http://127.0.0.1:1/film.mp4', shared: true });
  const first = await ben.next('media');
  assert.ok(await ben.next('chat', (m) => /still starting/.test(m.text)));
  assert.equal((await api(first.media.path)).status, 503);
  link.setVideo(`http://127.0.0.1:${port}`);
  room.setVideoLink('ok');
  const second = await ben.next('media', (m) => m.media.version > first.media.version);
  assert.ok(second);
  const r = await until(async () => { const x = await api(`${second.media.path}/hlsv2/a.m3u8?q=1`); return x.status === 307 && x; });
  assert.equal(r.headers.get('location'), `http://127.0.0.1:${port}${second.media.path}/hlsv2/a.m3u8?q=1`);
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
});

test('relay: too fast a sender is slowed down, not disconnected', async (t) => {
  const { base, room } = await setup(t, { relay: { limits: { bytesPerSecond: 200000, burst: 100000 } } });
  const ben = friend(base, room.secret);
  await ben.next('welcome');
  const from = Date.now();
  for (let i = 0; i < 6; i++) ben.send({ type: 'chat', text: 'x'.repeat(60000) });
  ben.send({ type: 'chat', text: 'last' });
  assert.ok(await ben.next('chat', (m) => m.text === 'last'));
  assert.ok(Date.now() - from > 800, `${Date.now() - from}ms`);
});

test('relay: no server there', async () => {
  await assert.rejects(startRelay('http://127.0.0.1:1', 1, 'x'.repeat(16)).url, /Couldn't reach/);
});
