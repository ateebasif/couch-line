// Small-group voice chat: every person connects directly to every other
// person (a WebRTC mesh). Fine for 4–6 people; signalling goes through the
// room server.

const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

export class Voice {
  constructor({ send, getMyId, onChange = () => {} }) {
    this.send = send;
    this.getMyId = getMyId;
    this.onChange = onChange;
    this.peers = new Map(); // id -> { pc, pending, audio }
    this.stream = null;
    this.muted = false;
  }

  get active() { return Boolean(this.stream); }

  async join() {
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
    this.muted = false;
    this.send({ type: 'voice', on: true, muted: false });
    this.onChange();
  }

  leave(notify = true) {
    for (const id of [...this.peers.keys()]) this.closePeer(id);
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    if (notify) this.send({ type: 'voice', on: false, muted: false });
    this.onChange();
  }

  setMuted(muted) {
    this.muted = muted;
    this.stream?.getAudioTracks().forEach((t) => { t.enabled = !muted; });
    this.send({ type: 'voice', on: true, muted });
    this.onChange();
  }

  connectTo(ids) { for (const id of ids) { this.failed?.delete(id); this.peer(id, true); } }

  peer(id, initiator) {
    if (this.peers.has(id)) return this.peers.get(id);
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    const p = { pc, pending: [], audio: new Audio() };
    p.audio.autoplay = true;
    this.peers.set(id, p);
    this.stream.getTracks().forEach((t) => pc.addTrack(t, this.stream));
    pc.onicecandidate = (e) => { if (e.candidate) this.send({ type: 'signal', to: id, data: { candidate: e.candidate.toJSON() } }); };
    pc.ontrack = (e) => { p.audio.srcObject = e.streams[0]; p.audio.play().catch(() => {}); };
    pc.onconnectionstatechange = () => {
      // No direct route between the two networks (and no relay server):
      // remember it so the People list can say so instead of "connecting…".
      if (pc.connectionState === 'failed') { this.closePeer(id); (this.failed ||= new Set()).add(id); }
      if (pc.connectionState === 'connected') this.failed?.delete(id);
      this.onChange();
    };
    if (initiator) {
      (async () => {
        await pc.setLocalDescription(await pc.createOffer());
        this.send({ type: 'signal', to: id, data: { sdp: pc.localDescription.toJSON() } });
      })().catch((e) => console.warn('offer failed', e));
    }
    return p;
  }

  async onSignal(from, data) {
    if (!this.stream) return;
    const p = this.peer(from, false);
    const { pc } = p;
    try {
      if (data.sdp) {
        if (data.sdp.type === 'offer' && pc.signalingState !== 'stable') {
          // Both sides offered at once. The lower id backs off.
          const polite = Number(this.getMyId()) < Number(from);
          if (!polite) return;
          await pc.setLocalDescription({ type: 'rollback' });
        }
        await pc.setRemoteDescription(data.sdp);
        for (const c of p.pending.splice(0)) await pc.addIceCandidate(c).catch(() => {});
        if (data.sdp.type === 'offer') {
          await pc.setLocalDescription(await pc.createAnswer());
          this.send({ type: 'signal', to: from, data: { sdp: pc.localDescription.toJSON() } });
        }
      } else if (data.candidate) {
        if (pc.remoteDescription) await pc.addIceCandidate(data.candidate).catch(() => {});
        else p.pending.push(data.candidate);
      }
    } catch (e) {
      console.warn('voice signal error', e);
    }
  }

  syncMembers(members) {
    const inVoice = new Set(members.filter((m) => m.voice).map((m) => m.id));
    for (const id of [...this.peers.keys()]) if (!inVoice.has(id)) this.closePeer(id);
  }

  closePeer(id) {
    const p = this.peers.get(id);
    if (!p) return;
    try { p.pc.close(); } catch {}
    p.audio.srcObject = null;
    this.peers.delete(id);
  }

  peerState(id) { return this.failed?.has(id) ? 'failed' : this.peers.get(id)?.pc.connectionState; }
}
