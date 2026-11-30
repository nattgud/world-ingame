/*
 * sound.js – Syntetiska fordonsljud med Web Audio. Inga ljudfiler: allt byggs av några oscillatorer
 * och en enda loopad brusbuffert, som filtreras på olika sätt. Grafen byggs en gång och parametrarna
 * ändras mjukt (setTargetAtTime) högst ~30 gånger per sekund, så det kostar nästan ingen CPU.
 *
 *   tonA (sågtand) + tonB (fyrkant)  → lågpass → motor      (bilmotor, propeller)
 *   brus → bandpass                  → turbin               (jetens brus, helikopterns turbin)
 *   brus → lågpass → amp(LFO)        → dunk                 (rotorbladens "flapp", propellerns tuggande)
 *   brus → bandpass                  → väg / sladd          (däck mot asfalt, skrikande däck)
 *   brus → lågpass                   → vind                 (fartvind, alla fordon)
 *   sinus                            → vissel               (jetturbinens tjut)
 *   brus → lågpass, kort kuvert      → krasch (engångsljud)
 */
export class Sound {
  constructor() {
    this.ctx = null;
    this.on = true;
    this.vol = 1;
    this.last = 0;
    this.n = null;
  }

  // Bygg grafen på det delade ljudsammanhanget (det som rösterna använder)
  attach(ctx, out) {
    if (this.ctx || !ctx) return;
    this.ctx = ctx;
    const c = ctx, n = this.n = {};
    const gain = (v, to) => { const g = c.createGain(); g.gain.value = v; if (to) g.connect(to); return g; };
    const filt = (type, f, q, to) => { const b = c.createBiquadFilter(); b.type = type; b.frequency.value = f; b.Q.value = q; if (to) b.connect(to); return b; };

    n.master = gain(0, out || c.destination);
    // Lite komprimering så att toppar (krasch, full gas) inte spricker
    const comp = c.createDynamicsCompressor();
    comp.threshold.value = -18; comp.ratio.value = 4;
    comp.connect(n.master);
    const bus = gain(1, comp);

    // Brus: 2 s vitt brus i loop
    const len = c.sampleRate * 2, buf = c.createBuffer(1, len, c.sampleRate), d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    this.noiseBuf = buf;
    const noise = c.createBufferSource();
    noise.buffer = buf; noise.loop = true;

    // Motor
    n.eng = gain(0, bus);
    n.engLp = filt('lowpass', 600, 2.5, n.eng);
    n.mixA = gain(0.5, n.engLp); n.mixB = gain(0.35, n.engLp);
    n.tonA = c.createOscillator(); n.tonA.type = 'sawtooth'; n.tonA.frequency.value = 30; n.tonA.connect(n.mixA);
    n.tonB = c.createOscillator(); n.tonB.type = 'square'; n.tonB.frequency.value = 15; n.tonB.connect(n.mixB);
    // Motorns ojämnhet: ett långsamt brus på tonhöjden gör den mindre "synt"
    n.wob = gain(0, null); n.wob.connect(n.tonA.frequency); n.wob.connect(n.tonB.frequency);
    const wobSrc = filt('lowpass', 18, 0.7, n.wob);
    noise.connect(wobSrc);

    // Turbin/brus
    n.turb = gain(0, bus);
    n.turbBp = filt('bandpass', 900, 0.8, n.turb);
    noise.connect(n.turbBp);

    // Dunk: lågpassat brus vars volym pulsar med en LFO (rotorbladen / propellern)
    n.thump = gain(0, bus);
    n.am = gain(0.5, n.thump);
    n.thumpLp = filt('lowpass', 260, 1, n.am);
    noise.connect(n.thumpLp);
    n.lfo = c.createOscillator(); n.lfo.type = 'sawtooth'; n.lfo.frequency.value = 18;
    n.lfoDepth = gain(0, n.am.gain);
    n.lfo.connect(n.lfoDepth);

    // Däck mot vägen och sladd
    n.road = gain(0, bus);
    n.roadBp = filt('bandpass', 380, 0.9, n.road);
    noise.connect(n.roadBp);
    n.skid = gain(0, bus);
    n.skidBp = filt('bandpass', 1900, 9, n.skid);
    noise.connect(n.skidBp);

    // Vind
    n.wind = gain(0, bus);
    n.windLp = filt('lowpass', 500, 0.7, n.wind);
    noise.connect(n.windLp);

    // Turbinens tjut
    n.whine = gain(0, bus);
    n.whOsc = c.createOscillator(); n.whOsc.type = 'sine'; n.whOsc.frequency.value = 3000; n.whOsc.connect(n.whine);

    this.bus = bus;
    for (const o of [noise, n.tonA, n.tonB, n.lfo, n.whOsc]) o.start();
  }

  setVolume(v) { this.vol = v; this.on = v > 0; }

  // Engångsljud: krasch/smäll
  boom(size = 1) {
    const c = this.ctx;
    if (!c || !this.on || c.state !== 'running') return;
    const t = c.currentTime;
    const src = c.createBufferSource(); src.buffer = this.noiseBuf;
    const lp = c.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.setValueAtTime(1800, t); lp.frequency.exponentialRampToValueAtTime(90, t + 1.6);
    const g = c.createGain(); g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(1.4 * size, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 2.2);
    src.connect(lp); lp.connect(g); g.connect(this.bus);
    src.start(t, Math.random()); src.stop(t + 2.3);
  }

  /*
   * s = { kind: 'car'|'plane'|'heli'|null, mode, rpm, gas, kmh, speed (m/s), slide, shift, rotor (0..1),
   *       inside (förarvy), air (bilen i luften) }
   * duck: någon pratar – motorljuden sänks så att rösten hörs
   * kind null = tyst (laddar, krasch, meny)
   */
  update(s, now, duck = false) {
    const c = this.ctx, n = this.n;
    if (!c || c.state !== 'running') return;
    if (now - this.last < 33) return;
    this.last = now;
    const t = c.currentTime, T = 0.06;
    const set = (p, v, tc = T) => p.setTargetAtTime(v, t, tc);
    const kind = this.on ? s.kind : null;
    set(n.master.gain, kind ? 0.16 * this.vol * (duck ? 0.4 : 1) : 0, duck ? 0.08 : 0.3);
    if (!kind) return;

    const v = s.speed || 0;
    let eng = 0, engF = 30, lp = 600, mixA = 0.5, mixB = 0.35, wob = 0;
    let turb = 0, turbF = 900, thump = 0, thumpF = 18, thumpLp = 260, depth = 0;
    let road = 0, skid = 0, whine = 0, whF = 3000;
    // Vind: växer med farten i kvadrat, ljusare ju fortare
    let wind = Math.min(0.5, (v / 90) ** 2 * 0.35), windF = 300 + Math.min(2500, v * 9);

    if (kind === 'car') {
      // 4-cylindrig fyrtakt: två tändningar per varv
      const rpm = s.rpm || 800, load = Math.max(0, s.gas || 0);
      engF = rpm / 30;
      lp = 250 + rpm * 0.18 + load * 900;
      eng = 0.28 + load * 0.25 + rpm / 7000 * 0.12;
      if (s.shift < 0.18) eng *= 0.45;          // gasen släpps vid växling
      mixB = 0.35 + load * 0.2;
      wob = 1.5 + engF * 0.02;
      // Avgasmullret: dunk i takt med tändningarna
      thump = 0.18 + load * 0.2; thumpF = engF / 2; thumpLp = 120 + rpm * 0.03; depth = 0.45;
      if (!s.air) {
        road = Math.min(0.35, Math.abs(s.kmh) / 140 * 0.35);
        skid = s.slide > 0.4 ? Math.min(0.45, (s.slide - 0.4) * Math.min(1, Math.abs(s.kmh) / 25)) : 0;
      }
      if (s.inside) { lp *= 0.75; wind *= 0.4; road *= 0.7; }
    } else if (kind === 'plane') {
      const gas = Math.max(0, s.gas || 0);
      if (s.mode === 'slow') {
        // Kolvmotor med tvåbladig propeller
        const rpm = 1000 + gas * 1600 + Math.min(500, v * 4);
        engF = rpm / 30; lp = 300 + gas * 900; eng = 0.25 + gas * 0.3; mixB = 0.5; wob = 2;
        thump = 0.25 + gas * 0.25; thumpF = rpm / 60 * 2; thumpLp = 500; depth = 0.6;
      } else {
        // Jet: turbinbrus, tjut och dovt muller
        const n1 = 0.25 + gas * 0.75;
        turb = 0.12 + n1 * 0.45; turbF = 500 + n1 * 1300;
        whine = 0.012 + n1 * 0.03; whF = 2200 + n1 * 3800;
        thump = 0.25 * n1; thumpF = 0; thumpLp = 140 + n1 * 120; depth = 0;
        if (s.mode === 'super' || s.mode === 'extreme') { turb *= 1.15; thumpLp *= 0.8; }
      }
      if (s.ground) road = Math.min(0.25, v / 60 * 0.25);
    } else if (kind === 'heli') {
      // Rotorn: fyra blad, ~5 varv/s. Kollektivet ger tyngre "flapp".
      const col = s.gas || 0, load = 0.5 + 0.5 * Math.max(-0.6, col);
      const rev = 4.6 + 0.6 * load;
      thump = 0.9 + 0.6 * load; thumpF = rev * 2; thumpLp = 220 + load * 200; depth = 0.8;
      turb = 0.1 + load * 0.08; turbF = 1400;
      whine = 0.01 + load * 0.008; whF = 5200 + load * 500;
      eng = 0.08; engF = rev * 4 * 2; lp = 220; mixA = 0.6; mixB = 0.2;
    }

    set(n.eng.gain, eng); set(n.tonA.frequency, engF, 0.03); set(n.tonB.frequency, engF / 2, 0.03);
    set(n.engLp.frequency, lp); set(n.mixA.gain, mixA); set(n.mixB.gain, mixB); set(n.wob.gain, wob);
    set(n.turb.gain, turb); set(n.turbBp.frequency, turbF, 0.2);
    set(n.thump.gain, thump); set(n.thumpLp.frequency, thumpLp);
    set(n.lfo.frequency, Math.max(0.01, thumpF), 0.03);
    set(n.lfoDepth.gain, depth * 0.5); set(n.am.gain, depth ? 0.5 : 1);
    set(n.road.gain, road); set(n.roadBp.frequency, 250 + Math.min(500, v * 8));
    set(n.skid.gain, skid, 0.04);
    set(n.wind.gain, wind, 0.2); set(n.windLp.frequency, windF, 0.2);
    set(n.whine.gain, whine, 0.2); set(n.whOsc.frequency, whF, 0.25);
  }
}
