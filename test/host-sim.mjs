// A pretend host for manual testing: runs a room on this computer, loads a
// video, and lets you drive it by writing commands to a file. Logs everything.
//   node test/host-sim.mjs <log-file> <command-file>
// Commands (one per line, appended to the command file):
//   load <url> [shared]   play <sec>   pause <sec>   seek <sec>   chat <text>
import fs from 'node:fs';
import WebSocket from 'ws';
import { createRoomServer } from '../src/main/roomServer.js';

const [logFile, cmdFile] = process.argv.slice(2);
const log = (...a) => fs.appendFileSync(logFile, `${new Date().toISOString().slice(11, 19)} ${a.join(' ')}\n`);
fs.writeFileSync(logFile, '');
fs.writeFileSync(cmdFile, '');

const room = createRoomServer();
const port = await room.listen(47321);
log('INVITE', `http://127.0.0.1:${port}/join/${room.secret}`);

const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
const send = (m) => ws.send(JSON.stringify(m));
let playback = null;
ws.on('open', () => send({ type: 'hello', key: room.secret, name: 'Host', hostToken: room.hostToken }));
ws.on('message', (d) => {
  const m = JSON.parse(d);
  if (m.type === 'members') log('MEMBERS', m.members.map((x) => `${x.name}[${x.client}${x.watching ? ' watching' : ''}${x.ready ? ' ready' : ''}${x.buffering ? ' buffering' : ''}${x.voice ? ' voice' : ''}]`).join(' '));
  if (m.type === 'playback') { playback = m.playback; log('PLAYBACK', m.action, 'by', m.by, JSON.stringify(m.playback)); }
  if (m.type === 'media') log('MEDIA', m.media.kind, m.media.title, m.media.shared ? '(shared)' : '');
  if (m.type === 'chat') log('CHAT', m.system ? '(system)' : m.name + ':', m.text);
  if (m.type === 'error') log('ERROR', m.text);
});

// Where the room thinks the video is right now.
setInterval(() => {
  if (!playback) return;
  const pos = playback.playing ? playback.position + (Date.now() - playback.updatedAt) / 1000 : playback.position;
  log('ROOM-POS', pos.toFixed(1), playback.playing ? 'playing' : 'paused');
}, 5000);

let done = 0;
setInterval(() => {
  const lines = fs.readFileSync(cmdFile, 'utf8').split('\n').filter(Boolean);
  for (const line of lines.slice(done)) {
    const [cmd, ...rest] = line.split(' ');
    log('CMD', line);
    if (cmd === 'load') send({ type: 'load', url: rest[0], title: rest.slice(2).join(' ') || '', shared: rest[1] === 'shared' });
    else if (cmd === 'play' || cmd === 'pause' || cmd === 'seek') send({ type: 'control', action: cmd, position: Number(rest[0]) });
    else if (cmd === 'chat') send({ type: 'chat', text: rest.join(' ') });
  }
  done = lines.length;
}, 500);
