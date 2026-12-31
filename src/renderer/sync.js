// Playback sync logic. Pure JS so it runs in the app and in Node tests.
//
// The room server holds { playing, position, updatedAt } in server time.
// Each client estimates its clock offset to the server, computes where the
// video "should" be, and nudges its player: small drift -> tweak speed by up
// to 5%, big drift -> seek. Any local pause/seek that disagrees with the room
// state is treated as the user's action and sent to everyone.

export const SEEK_THRESHOLD = 2.0;   // seconds off before hard-seeking while playing
const PAUSED_SEEK_THRESHOLD = 0.5;
const SLOW_PAUSED_SEEK_THRESHOLD = 1.5; // when a jump means loading again (slowSeeks)
const NUDGE_THRESHOLD = 0.12;  // start speed-nudging above this
const NUDGE_DONE = 0.04;       // ...and keep nudging until below this
const NUDGE_GAIN = 0.25;
const MAX_SPEED_DELTA = 0.05;
const MIN_SEEK_GAP_MS = 3000;

export class Clock {
  constructor(now = () => Date.now()) { this.now_ = now; this.samples = []; this.offset = 0; }
  sample(t0, serverTime, t1 = this.now_()) {
    const rtt = t1 - t0;
    if (rtt < 0) return;
    this.samples.push({ rtt, offset: serverTime - (t0 + t1) / 2 });
    if (this.samples.length > 10) this.samples.shift();
    this.offset = this.samples.reduce((a, b) => (b.rtt < a.rtt ? b : a)).offset;
  }
  now() { return this.now_() + this.offset; }
}

export function expectedPosition(pb, serverNow) {
  if (!pb) return 0;
  return pb.playing ? pb.position + Math.max(0, serverNow - pb.updatedAt) / 1000 : pb.position;
}

export class SyncEngine {
  // seekThreshold / maxSpeedDelta: players that keep a healthy buffer (the
  // app's built-in one) can afford a quicker jump and a firmer nudge; Netflix
  // and YouTube tabs keep the gentler defaults.
  constructor({ player, sendControl, clock, now = () => Date.now(), log = () => {}, seekThreshold = SEEK_THRESHOLD, maxSpeedDelta = MAX_SPEED_DELTA, slowSeeks = null }) {
    this.player = player;          // { getState, setPause, seek, setSpeed }
    this.seekThreshold = seekThreshold;
    this.maxSpeedDelta = maxSpeedDelta;
    // Netflix loads for seconds after every jump, longer on a slow connection:
    // jump less often, and aim ahead by the time it took last time.
    // { maxLead: () => seconds }
    this.slowSeeks = slowSeeks;
    this.jumps = [];       // when we jumped lately
    this.lead = 0;         // seconds a jump takes to load
    this.loadingJump = null; // { at, loading } until the last jump has loaded
    this.sendControl = sendControl; // (action, position) => void
    this.clock = clock;
    this.now = now;
    this.log = log;
    this.playback = null;
    this.ready = false;
    this.busy = false;
    this.speed = 1;
    this.lastSeekAt = 0;
  }

  setPlayback(pb) {
    const before = this.playback && this.expected();
    this.playback = pb;
    // A pause or play in place is no reason to jump again.
    if (!this.slowSeeks || before == null || !pb || Math.abs(this.expected() - before) > this.seekThreshold) { this.lastSeekAt = 0; this.jumps = []; }
    return this.tick();
  }
  setReady(ready) { this.ready = ready; if (!ready) this.speed = 1; return ready ? this.tick() : undefined; }
  expected() { return expectedPosition(this.playback, this.clock.now()); }

  // 3s between jumps, or 6, 12, 24… when they keep being needed (slowSeeks).
  seekGap() {
    if (!this.slowSeeks) return MIN_SEEK_GAP_MS;
    this.jumps = this.jumps.filter((t) => this.now() - t < 90000);
    return Math.min(45000, MIN_SEEK_GAP_MS * 2 ** this.jumps.length);
  }
  jump(want) {
    this.lastSeekAt = this.now();
    if (!this.slowSeeks) return this.player.seek(want);
    this.jumps.push(this.lastSeekAt);
    this.loadingJump = { at: this.lastSeekAt, loading: false };
    return this.player.seek(this.playback.playing ? want + Math.min(this.lead, this.slowSeeks.maxLead()) : want);
  }
  learnLead(st) {
    const j = this.loadingJump;
    if (!j) return;
    const took = this.now() - j.at;
    if (st.buffering) j.loading = true;
    else if (j.loading || took > 1500) { this.lead = j.loading ? took / 1000 : 0; this.loadingJump = null; }
  }

  async setSpeed(s) {
    s = Math.round(s * 1000) / 1000;
    if (s !== this.speed) { this.speed = s; await this.player.setSpeed(s); }
  }

  async tick() {
    if (!this.ready || !this.playback || this.busy) return;
    this.busy = true;
    try {
      const st = await this.player.getState();
      if (!st || st.idle || typeof st.time !== 'number') return;
      this.learnLead(st);
      const wantPaused = !this.playback.playing;
      if (st.paused !== wantPaused) await this.player.setPause(wantPaused);
      const want = this.expected();
      const diff = want - st.time; // positive = we're behind
      this.lastDiff = diff;
      const limit = wantPaused ? (this.slowSeeks ? SLOW_PAUSED_SEEK_THRESHOLD : PAUSED_SEEK_THRESHOLD) : this.seekThreshold;
      if (Math.abs(diff) > limit) {
        if (!st.buffering && this.now() - this.lastSeekAt > this.seekGap()) {
          this.log(`resync: off by ${diff.toFixed(2)}s, seeking to ${want.toFixed(1)}`);
          await this.setSpeed(1);
          await this.jump(want);
        } else if (this.slowSeeks && !wantPaused && !st.buffering) {
          await this.setSpeed(1 + Math.sign(diff) * this.maxSpeedDelta); // meanwhile, close the gap by speed
        }
      } else if (!wantPaused && !st.buffering &&
                 (Math.abs(diff) > NUDGE_THRESHOLD || (this.speed !== 1 && Math.abs(diff) > NUDGE_DONE))) {
        // Once nudging starts, keep going until we're really close (hysteresis).
        await this.setSpeed(1 + Math.max(-this.maxSpeedDelta, Math.min(this.maxSpeedDelta, diff * NUDGE_GAIN)));
      } else {
        await this.setSpeed(1);
      }
    } catch (e) {
      this.log(`sync tick failed: ${e.message}`);
    } finally {
      this.busy = false;
    }
  }

  // Local player events (from mpv). Only act when they disagree with the room.
  async onLocalPause(paused) {
    if (!this.ready || !this.playback) return;
    if (paused === !this.playback.playing) return; // matches room state: it was us
    const st = await this.player.getState();
    const pos = typeof st.time === 'number' ? st.time : this.expected();
    this.playback = { playing: !paused, position: pos, updatedAt: this.clock.now() };
    this.sendControl(paused ? 'pause' : 'play', pos);
  }

  onLocalSeek(time) {
    if (!this.ready || !this.playback) return;
    if (Math.abs(time - this.expected()) < 1) return;
    this.playback = { ...this.playback, position: time, updatedAt: this.clock.now() };
    this.lastSeekAt = this.now();
    this.sendControl('seek', time);
  }

  // "Resync my video": jump straight to where the room is, right now.
  async resync() {
    if (!this.ready || !this.playback) return false;
    this.speed = 1;
    await this.player.setSpeed(1); // always: whatever speed the player was left at
    // Already there: a jump would only make it load again.
    const st = this.slowSeeks && await this.player.getState();
    if (!st || Math.abs(st.time - this.expected()) > 0.3) await this.jump(this.expected());
    await this.player.setPause(!this.playback.playing);
    return true;
  }

  // UI buttons
  requestPlayPause() {
    if (!this.playback) return;
    const pos = this.expected();
    const action = this.playback.playing ? 'pause' : 'play';
    this.playback = { playing: action === 'play', position: pos, updatedAt: this.clock.now() };
    this.sendControl(action, pos);
    return this.tick();
  }

  requestSeek(time) {
    if (!this.playback) return;
    this.playback = { ...this.playback, position: time, updatedAt: this.clock.now() };
    this.sendControl('seek', time);
    return this.tick();
  }
}
