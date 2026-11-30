/*
 * voiceplay.js – Spelar upp andra spelares röster från deras fordon (3D-ljud).
 *
 * Paket från servern: [4][talare u16][sekvens u16][flaggor u8][prediktor i16][index u8][ADPCM]
 * Varje talare får en PannerNode som flyttas med fordonet varje bildruta; lyssnaren är kameran.
 * Ljudet hörs inom ~100 m och tonar ut linjärt med avståndet. En liten buffert (~120 ms) jämnar ut
 * ojämn nätverkstrafik.
 */
const JITTER = 0.12;

export class VoicePlayer {
  constructor() {
    this.ctx = null;
    this.talkers = new Map();     // id -> { panner, next, lastT }
    this.master = null;
    this.volume = 1;
  }

  // Skapa/återuppta ljudet (kräver ett knapptryck/klick i vanliga webbläsare)
  resume() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      try { this.ctx = new AC(); } catch (e) { return; }
      this.master = this.ctx.createGain();
      this.master.gain.value = this.volume;
      this.master.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
  }

  setVolume(v) { this.volume = v; if (this.master) this.master.gain.value = v; }

  onPacket(ab) {
    if (!window.Voice) return;
    this.resume();
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running') return;
    const d = new Uint8Array(ab);
    if (d.length < 10) return;
    const id = d[1] | (d[2] << 8);
    let pred = d[6] | (d[7] << 8); if (pred > 32767) pred -= 65536;
    const index = d[8], n = (d.length - 9) * 2;
    let t = this.talkers.get(id);
    if (!t) {
      const panner = ctx.createPanner();
      panner.panningModel = 'equalpower';
      panner.distanceModel = 'linear';
      panner.refDistance = 6;
      panner.maxDistance = 110;
      panner.rolloffFactor = 1;
      const gain = ctx.createGain();
      gain.gain.value = 1.6;          // röster lite starkare än spelljudet
      panner.connect(gain); gain.connect(this.master);
      t = { panner, gain, next: 0, lastT: 0 };
      this.talkers.set(id, t);
    }
    t.lastT = performance.now();
    const buf = ctx.createBuffer(1, n, window.Voice.RATE);
    window.Voice.decode(d, 9, n, pred, index, buf.getChannelData(0));
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(t.panner);
    const now = ctx.currentTime;
    if (t.next < now + 0.02 || t.next > now + 1) t.next = now + JITTER;   // nytt yttrande eller glapp
    src.start(t.next);
    t.next += buf.duration;
  }

  // Pratar någon just nu? (motorljuden dämpas då)
  anySpeaking() { const now = performance.now(); for (const t of this.talkers.values()) if (now - t.lastT < 400) return true; return false; }
  speaking(id) { const t = this.talkers.get(id); return !!t && performance.now() - t.lastT < 300; }

  // Varje bildruta: flytta talarna med fordonen och lyssnaren med kameran
  update(camera, positionOf) {
    const ctx = this.ctx;
    if (!ctx || !this.talkers.size) return;
    const L = ctx.listener;
    const e = camera.matrixWorld.elements;
    setPos(L, camera.position.x, camera.position.y, camera.position.z);
    if (L.forwardX) {
      L.forwardX.value = -e[8]; L.forwardY.value = -e[9]; L.forwardZ.value = -e[10];
      L.upX.value = e[4]; L.upY.value = e[5]; L.upZ.value = e[6];
    } else if (L.setOrientation) L.setOrientation(-e[8], -e[9], -e[10], e[4], e[5], e[6]);
    const now = performance.now();
    for (const [id, t] of this.talkers) {
      if (now - t.lastT > 30000) { t.panner.disconnect(); t.gain.disconnect(); this.talkers.delete(id); continue; }
      const p = positionOf(id);
      if (p) setPos(t.panner, p.x, p.y + 1.5, p.z);
      else setPos(t.panner, 1e6, 0, 0);          // spelaren syns inte (längre bort): tyst
    }
  }
}

function setPos(n, x, y, z) {
  if (n.positionX) { n.positionX.value = x; n.positionY.value = y; n.positionZ.value = z; }
  else n.setPosition(x, y, z);
}
