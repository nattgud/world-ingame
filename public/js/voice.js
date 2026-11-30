/*
 * voice.js – Röstchatt: mikrofonen i mobilen, ljudet spelas upp från spelarens fordon på TV:n.
 *
 * Mobilen (VoiceCapture):
 *  - Mikrofonen är alltid på, men skickar bara när ljudnivån går över en brytpunkt (röstaktivering),
 *    så att bakgrundsbrus inte skickas. Lite "efterhäng" (0,45 s) så att ord inte klipps.
 *  - Ljudet samplas ned till 12 kHz och komprimeras med IMA-ADPCM (4 bit/sampel = 48 kbit/s,
 *    bara medan man pratar). Ett paket = 60 ms. Webbläsarens eko- och brusreducering används.
 * TV:n (VoiceDecode): avkodar ADPCM till ljud (se tv/voiceplay.js för uppspelningen).
 *
 * Paket (binärt, mobil → server): [3][sekvens u16][flaggor u8][prediktor i16][index u8][ADPCM-data]
 */
(function () {
  'use strict';

  var RATE = 12000, FRAME = 240, FRAMES_PER_PACKET = 3;     // 20 ms ramar, 60 ms per paket

  // ---------------------------------------------------------------------------
  // IMA-ADPCM
  // ---------------------------------------------------------------------------
  var STEP = [7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97,
    107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
    1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484,
    7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767];
  var IDX = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8];

  function encode(pcm, st, out, o) {      // pcm: Float32 −1..1, st: {pred, index}, out: Uint8Array
    var pred = st.pred, index = st.index;
    for (var i = 0; i < pcm.length; i++) {
      var s = Math.max(-32768, Math.min(32767, Math.round(pcm[i] * 32767)));
      var step = STEP[index], diff = s - pred, code = 0;
      if (diff < 0) { code = 8; diff = -diff; }
      var d = step >> 3;
      if (diff >= step) { code |= 4; diff -= step; d += step; }
      step >>= 1;
      if (diff >= step) { code |= 2; diff -= step; d += step; }
      step >>= 1;
      if (diff >= step) { code |= 1; d += step; }
      pred += (code & 8) ? -d : d;
      pred = pred < -32768 ? -32768 : pred > 32767 ? 32767 : pred;
      index += IDX[code];
      index = index < 0 ? 0 : index > 88 ? 88 : index;
      if (i & 1) out[o + (i >> 1)] |= code << 4; else out[o + (i >> 1)] = code;
    }
    st.pred = pred; st.index = index;
  }

  function decode(data, o, n, pred, index, out) {   // n = antal sampel
    for (var i = 0; i < n; i++) {
      var b = data[o + (i >> 1)], code = (i & 1) ? b >> 4 : b & 15;
      var step = STEP[index], d = step >> 3;
      if (code & 4) d += step;
      if (code & 2) d += step >> 1;
      if (code & 1) d += step >> 2;
      pred += (code & 8) ? -d : d;
      pred = pred < -32768 ? -32768 : pred > 32767 ? 32767 : pred;
      index += IDX[code];
      index = index < 0 ? 0 : index > 88 ? 88 : index;
      out[i] = pred / 32768;
    }
  }

  // ---------------------------------------------------------------------------
  // Mikrofon med röstaktivering
  // ---------------------------------------------------------------------------
  // AudioWorklet: samplar ned till 12 kHz (medelvärde/linjär interpolation) och skickar 20 ms-ramar
  var WORKLET = [
    'class Down extends AudioWorkletProcessor {',
    '  constructor() { super(); this.step = sampleRate / ' + RATE + '; this.pos = 0; this.acc = 0; this.n = 0;',
    '    this.buf = new Float32Array(' + FRAME + '); this.k = 0; }',
    '  process(inputs) {',
    '    const ch = inputs[0] && inputs[0][0]; if (!ch) return true;',
    '    for (let i = 0; i < ch.length; i++) {',
    '      this.acc += ch[i]; this.n++; this.pos += 1;',
    '      if (this.pos >= this.step) { this.pos -= this.step;',
    '        this.buf[this.k++] = this.acc / this.n; this.acc = 0; this.n = 0;',
    '        if (this.k === ' + FRAME + ') { this.port.postMessage(this.buf); this.buf = new Float32Array(' + FRAME + '); this.k = 0; } } }',
    '    return true; } }',
    'registerProcessor("down12k", Down);'].join('\n');

  function VoiceCapture(opts) {
    this.opts = opts;          // { onPacket(Uint8Array), onLevel(db, open), threshold() -> dB }
    this.ctx = null; this.stream = null; this.node = null;
    this.on = false; this.open = false; this.hang = 0; this.pre = [];
    this.frames = []; this.seq = 0; this.st = { pred: 0, index: 0 }; this.lastLevel = 0; this.startFlag = 1;
    this.error = '';
  }

  // Måste anropas direkt i ett knapptryck (ljud får bara startas av användaren)
  VoiceCapture.prototype.prepare = function () {
    if (this.ctx) { if (this.ctx.state === 'suspended') this.ctx.resume(); return; }
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try { this.ctx = new AC(); this.ctx.resume(); } catch (e) { this.ctx = null; }
  };

  VoiceCapture.prototype.start = function () {
    var self = this;
    if (this.on) return Promise.resolve();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { this.error = 'Mikrofon kräver HTTPS och en modern webbläsare.'; return Promise.reject(new Error(this.error)); }
    this.prepare();
    if (!this.ctx) { this.error = 'Webbläsaren saknar ljudstöd.'; return Promise.reject(new Error(this.error)); }
    this.on = true;
    return navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } })
      .then(function (stream) {
        if (!self.on) { stream.getTracks().forEach(function (t) { t.stop(); }); return; }
        self.stream = stream;
        var src = self.ctx.createMediaStreamSource(stream);
        var url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
        if (self.ctx.audioWorklet) {
          return self.ctx.audioWorklet.addModule(url).then(function () {
            var node = new AudioWorkletNode(self.ctx, 'down12k');
            node.port.onmessage = function (e) { self.frame(e.data); };
            src.connect(node);
            self.node = node; self.src = src;
          });
        }
        // Reserv för gamla webbläsare: ScriptProcessor med samma nedsampling
        var sp = self.ctx.createScriptProcessor(2048, 1, 1), step = self.ctx.sampleRate / RATE, pos = 0, acc = 0, n = 0, buf = new Float32Array(FRAME), k = 0;
        sp.onaudioprocess = function (e) {
          var ch = e.inputBuffer.getChannelData(0);
          for (var i = 0; i < ch.length; i++) {
            acc += ch[i]; n++; pos += 1;
            if (pos >= step) { pos -= step; buf[k++] = acc / n; acc = 0; n = 0; if (k === FRAME) { self.frame(buf); buf = new Float32Array(FRAME); k = 0; } }
          }
        };
        src.connect(sp); sp.connect(self.ctx.destination);
        self.node = sp; self.src = src;
      })
      .catch(function (e) {
        self.on = false;
        self.error = e && e.name === 'NotAllowedError' ? 'Mikrofonen är blockerad. Tillåt mikrofon för sidan i webbläsarens inställningar.' : 'Mikrofonen kunde inte startas.';
        throw e;
      });
  };

  VoiceCapture.prototype.stop = function () {
    this.on = false;
    if (this.node) { try { this.node.disconnect(); this.src.disconnect(); } catch (e) { } this.node = null; }
    if (this.stream) { this.stream.getTracks().forEach(function (t) { t.stop(); }); this.stream = null; }
    this.open = false; this.frames = []; this.pre = [];
    if (this.opts.onLevel) this.opts.onLevel(-100, false);
  };

  // Paus (t.ex. när tal-till-text använder mikrofonen) utan att stänga strömmen
  VoiceCapture.prototype.setMuted = function (m) { this.muted = m; };

  VoiceCapture.prototype.frame = function (f) {
    var sum = 0;
    for (var i = 0; i < f.length; i++) sum += f[i] * f[i];
    var db = 10 * Math.log10(sum / f.length + 1e-10);
    var thr = this.opts.threshold();
    var now = performance.now();
    if (!this.muted && db > thr) { this.open = true; this.hang = now + 450; }
    else if (this.open && now > this.hang) {
      this.open = false;
      if (this.frames.length) this.flush();       // sista biten
      this.startFlag = 1;
    }
    if (this.opts.onLevel && now - this.lastLevel > 80) { this.lastLevel = now; this.opts.onLevel(db, this.open); }
    if (!this.open) {
      // Förhäng: de två senaste ramarna skickas med när rösten startar (första stavelsen klipps inte)
      this.pre.push(f); if (this.pre.length > 2) this.pre.shift();
      return;
    }
    if (this.pre.length) { this.frames = this.pre.concat(this.frames); this.pre = []; }
    this.frames.push(f);
    if (this.frames.length >= FRAMES_PER_PACKET) this.flush();
  };

  VoiceCapture.prototype.flush = function () {
    var n = this.frames.length * FRAME;
    var pcm = new Float32Array(n);
    for (var i = 0; i < this.frames.length; i++) pcm.set(this.frames[i], i * FRAME);
    this.frames = [];
    if (this.startFlag) this.st = { pred: 0, index: 0 };
    var out = new Uint8Array(7 + (n >> 1));
    out[0] = 3;
    out[1] = this.seq & 255; out[2] = (this.seq >> 8) & 255; this.seq = (this.seq + 1) & 0xffff;
    out[3] = this.startFlag;
    this.startFlag = 0;
    var p = this.st.pred & 0xffff;
    out[4] = p & 255; out[5] = p >> 8; out[6] = this.st.index;
    encode(pcm, this.st, out, 7);
    this.opts.onPacket(out);
  };

  window.Voice = { VoiceCapture: VoiceCapture, decode: decode, RATE: RATE };
})();
