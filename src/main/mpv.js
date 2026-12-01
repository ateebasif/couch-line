// Drives an mpv window over its JSON IPC socket (Unix socket on macOS,
// named pipe on Windows). Emits 'event' with { type, ... } for the UI.
import { spawn } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';

const SELF_SEEK_WINDOW_MS = 1500;

export class Mpv extends EventEmitter {
  constructor({ mpvPath, ytdlPath, extraArgs = [], log = () => {} }) {
    super();
    this.mpvPath = mpvPath;
    this.ytdlPath = ytdlPath;
    this.extraArgs = extraArgs;
    this.log = log;
    this.proc = null;
    this.sock = null;
    this.reqId = 0;
    this.pending = new Map();
    this.loading = false;
    this.ready = false;
    this.selfSeekUntil = 0;
    this.userSeeking = false;
    this.ipcPath = process.platform === 'win32'
      ? `\\\\.\\pipe\\couchline-mpv-${process.pid}-${Date.now()}`
      : path.join(os.tmpdir(), `couchline-mpv-${process.pid}-${Date.now()}.sock`);
  }

  async ensure() {
    if (this.sock) return;
    if (!this.mpvPath) throw new Error('mpv was not found. Install it (macOS: brew install mpv).');
    const args = [
      '--idle=yes', '--force-window=yes', '--keep-open=yes', '--pause=yes',
      `--input-ipc-server=${this.ipcPath}`, '--title=Couchline — ${media-title}',
      '--no-terminal', '--cache=yes', '--demuxer-max-bytes=200MiB', '--demuxer-readahead-secs=30',
      '--ytdl-format=bestvideo[height<=?1080]+bestaudio/best',
      ...this.extraArgs,
    ];
    if (this.ytdlPath) args.push(`--script-opts=ytdl_hook-ytdl_path=${this.ytdlPath}`);
    this.proc = spawn(this.mpvPath, args, { stdio: 'ignore', windowsHide: false });
    this.proc.on('exit', () => this.teardown());
    this.sock = await this.connect();
    let buf = '';
    this.sock.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (line.trim()) { try { this.onMessage(JSON.parse(line)); } catch {} }
      }
    });
    this.sock.on('close', () => this.teardown());
    await this.command('observe_property', 1, 'pause');
    await this.command('observe_property', 2, 'paused-for-cache');
  }

  connect() {
    const deadline = Date.now() + 8000;
    return new Promise((resolve, reject) => {
      const attempt = () => {
        const s = net.connect(this.ipcPath);
        s.once('connect', () => resolve(s));
        s.once('error', () => {
          if (!this.proc || Date.now() > deadline) return reject(new Error('Could not connect to mpv.'));
          setTimeout(attempt, 100);
        });
      };
      attempt();
    });
  }

  teardown() {
    const wasOpen = Boolean(this.sock || this.proc);
    try { this.sock?.destroy(); } catch {}
    try { this.proc?.kill(); } catch {}
    this.sock = null; this.proc = null; this.ready = false; this.loading = false;
    for (const { reject } of this.pending.values()) reject(new Error('mpv closed'));
    this.pending.clear();
    if (process.platform !== 'win32') { try { fs.unlinkSync(this.ipcPath); } catch {} }
    if (wasOpen) this.emit('event', { type: 'closed' });
  }

  command(...args) {
    if (!this.sock) return Promise.reject(new Error('mpv is not running'));
    const request_id = ++this.reqId;
    return new Promise((resolve, reject) => {
      this.pending.set(request_id, { resolve, reject });
      this.sock.write(JSON.stringify({ command: args, request_id }) + '\n');
    });
  }

  onMessage(msg) {
    if (msg.request_id && this.pending.has(msg.request_id)) {
      const p = this.pending.get(msg.request_id);
      this.pending.delete(msg.request_id);
      return msg.error === 'success' ? p.resolve(msg.data) : p.reject(new Error(msg.error));
    }
    switch (msg.event) {
      case 'property-change':
        if (msg.name === 'pause' && this.ready) this.emit('event', { type: 'pause', value: Boolean(msg.data) });
        if (msg.name === 'paused-for-cache') this.emit('event', { type: 'buffering', value: Boolean(msg.data) });
        break;
      case 'seek':
        if (!this.loading && Date.now() > this.selfSeekUntil) this.userSeeking = true;
        break;
      case 'playback-restart':
        if (this.loading) {
          this.loading = false; this.ready = true;
          this.emit('event', { type: 'ready' });
        } else if (this.userSeeking) {
          this.userSeeking = false;
          this.getProp('time-pos').then((t) => {
            if (typeof t === 'number') this.emit('event', { type: 'user-seek', time: t });
          }).catch(() => {});
        }
        break;
      case 'end-file':
        if (msg.reason === 'error') this.emit('event', { type: 'error', text: 'mpv could not play this link.' });
        break;
    }
  }

  getProp(name) { return this.command('get_property', name); }

  async load(url, title) {
    await this.ensure();
    this.ready = false; this.loading = true; this.userSeeking = false;
    await this.command('set_property', 'pause', true);
    await this.command('loadfile', url, 'replace');
    if (title) await this.command('set_property', 'force-media-title', title).catch(() => {});
  }

  setPause(paused) { return this.command('set_property', 'pause', Boolean(paused)); }

  seek(seconds) {
    this.selfSeekUntil = Date.now() + SELF_SEEK_WINDOW_MS;
    return this.command('seek', Math.max(0, seconds), 'absolute+exact');
  }

  setSpeed(speed) { return this.command('set_property', 'speed', speed); }

  async getState() {
    if (!this.sock) return { running: false };
    const safe = (n) => this.getProp(n).catch(() => null);
    const [time, paused, duration, buffering, idle] = await Promise.all([
      safe('time-pos'), safe('pause'), safe('duration'), safe('paused-for-cache'), safe('idle-active'),
    ]);
    return { running: true, ready: this.ready, time, paused, duration, buffering: Boolean(buffering), idle: Boolean(idle) };
  }

  async stop() { if (this.sock) await this.command('stop').catch(() => {}); this.ready = false; }

  quit() { if (this.sock) this.command('quit').catch(() => {}); setTimeout(() => this.teardown(), 500); }
}
