// End-to-end: two real Couchline app windows (host + friend) on this Mac.
// Host loads a link, both built-in players should start together and stay in sync.
//   node test/e2e-app.mjs <screenshot-dir> <url> [shared]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const [outDir, url, sharedArg] = process.argv.slice(2);
const shared = sharedArg === 'shared';
const electron = path.join(root, 'node_modules/.bin/electron');
const RUN_MS = Number(process.env.RUN_MS || 45000);

// Runs inside each app window: report player state to stderr every 2s.
const reporter = (who) => `
  const R = (m) => console.log('[E2E ${who}] ' + m);
  const __send = WebSocket.prototype.send;
  WebSocket.prototype.send = function (d) { window.__ws = this; if (/"control"/.test(d)) R('SENT ' + d); return __send.call(this, d); };
  const __v = document.getElementById('video');
  for (const ev of ['play', 'pause', 'waiting', 'canplay']) __v.addEventListener(ev, () => R('video ' + ev + ' @' + __v.currentTime.toFixed(2)));
  setInterval(() => {
    const v = document.getElementById('video');
    const pill = document.getElementById('readyPill').textContent;
    const msg = document.getElementById('stageMsg').classList.contains('hidden') ? '' : document.getElementById('msgText').textContent;
    const sub = document.getElementById('subsLayer')?.textContent || '';
    R(JSON.stringify({ t: +v.currentTime.toFixed(2), paused: v.paused, w: v.videoWidth, h: v.videoHeight, pill, msg, sub, at: Date.now() }));
  }, 2000);`;

function launch(who, js, extraEnv = {}) {
  const env = {
    ...process.env, COUCHLINE_NO_TUNNEL: '1', COUCHLINE_WINDOW: '1100x680',
    COUCHLINE_USER_DATA: fs.mkdtempSync(path.join(os.tmpdir(), `wp-${who}-`)),
    COUCHLINE_SCREENSHOT: path.join(outDir, `e2e-${who}.png`), COUCHLINE_SCREENSHOT_DELAY: String(RUN_MS),
    COUCHLINE_SCREENSHOT_JS: js, ...extraEnv,
  };
  const p = spawn(electron, ['--enable-logging', '.'], { cwd: root, env });
  p.lines = [];
  const onData = (d) => {
    for (const line of d.toString().split('\n')) {
      const m = line.match(/\[E2E (\w+)\] (.*?)(", source:|$)/);
      if (m) { p.lines.push(m[2]); p.emit('line', m[2]); }
    }
  };
  p.stdout.on('data', onData);
  p.stderr.on('data', onData);
  return p;
}

const hostJs = `
  ${reporter('host')}
  document.getElementById('name').value = 'Host';
  document.getElementById('hostBtn').click();
  setTimeout(() => {
    R('INVITE ' + document.getElementById('inviteLink').textContent);
  }, 1500);
  setTimeout(() => {
    const u = document.getElementById('urlInput');
    u.value = ${JSON.stringify(url)}; u.oninput();
    document.getElementById('shareChk').checked = ${shared};
    document.getElementById('titleInput').value = 'E2E test';
    document.getElementById('loadForm').requestSubmit();
    R('LOADED');
  }, 4000);
  ${process.env.EXTRA_HOST_JS || ''}
  1`;

const host = launch('host', hostJs);
const invite = await new Promise((resolve) => host.on('line', (l) => { if (l.startsWith('INVITE ')) resolve(l.slice(7)); }));
console.log('invite ready');
const friendJs = `
  ${reporter('friend')}
  document.getElementById('name').value = 'Friend';
  document.getElementById('inviteInput').value = ${JSON.stringify(invite)};
  document.getElementById('joinBtn').click();
  1`;
const friend = launch('friend', friendJs, { COUCHLINE_SCREENSHOT_DELAY: String(RUN_MS - 3000) });

const last = {};
const samples = { host: [], friend: [] };
for (const [who, p] of [['host', host], ['friend', friend]]) {
  p.on('line', (l) => {
    if (/^(SENT|video) /.test(l)) return console.log(`${who.padEnd(6)} ${l}`);
    if (!l.startsWith('{')) return console.log(`${who.padEnd(6)} ${l}`);
    const s = JSON.parse(l);
    last[who] = s;
    samples[who].push(s);
    console.log(`${who.padEnd(6)} t=${String(s.t).padStart(6)} ${s.paused ? 'paused ' : 'playing'} ${s.w}x${s.h} | ${s.pill}${s.msg ? ' | ' + s.msg : ''}${s.sub ? ' | SUB: ' + s.sub.replace(/\n/g, ' / ') : ''}`);
  });
}
await Promise.all([host, friend].map((p) => new Promise((r) => p.on('exit', r))));
// Sync check: for each friend sample, compare with the host's position at the same instant.
const diffs = [];
for (const f of samples.friend) {
  if (f.paused || !f.w) continue;
  const h = samples.host.filter((x) => !x.paused && x.w).sort((x, y) => Math.abs(x.at - f.at) - Math.abs(y.at - f.at))[0];
  if (!h || Math.abs(h.at - f.at) > 1500) continue;
  diffs.push(Math.abs(h.t + (f.at - h.at) / 1000 - f.t));
}
const steady = diffs.slice(2); // ignore the first seconds while joining
const worst = steady.length ? Math.max(...steady) : NaN;
const avg = steady.length ? steady.reduce((a, b) => a + b, 0) / steady.length : NaN;
const played = samples.friend.length && samples.friend[samples.friend.length - 1].t > 5;
console.log(`\nRESULT ${played && worst < 0.35 ? 'PASS' : 'FAIL'}: friend played to ${samples.friend.at(-1)?.t}s, ${steady.length} sync samples, avg diff ${avg.toFixed(3)}s, worst ${worst.toFixed(3)}s, video ${samples.friend.at(-1)?.w}x${samples.friend.at(-1)?.h}`);
