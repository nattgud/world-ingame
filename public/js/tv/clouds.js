/*
 * clouds.js – Moln som följer det verkliga vädret (MET Norway via servern, /api/vader).
 *
 * Två nivåer:
 *  1. Molntäcke: ett stort plan högt upp (~4 km) med brus i shadern – medelhöga och höga moln.
 *     Kostar i stort sett inget och ritas på alla kvalitetsnivåer.
 *  2. Molntussar: låga moln (~1 km) av mjuka, halvgenomskinliga skivor som alltid vänds mot kameran
 *     (en enda instansierad draw call). Man kan flyga igenom dem – inne i ett moln blir det dimmigt.
 *     Bara på Medel/Hög, och stängs av när den automatiska kvaliteten sänkts mycket.
 *
 * Molnen driver med vinden. Placeringen räknas i absoluta koordinater (oberoende av flytande origo)
 * och i "vindens ram", så att alla spelare på samma plats ser samma moln. Väderändringar tonas in.
 */
import * as THREE from '../../lib/three/three.module.js';
import { geo } from './geo.js';

const CELL = 1600;              // rutnät för molntussarna (m)
const LOW_BASE = 950;           // molnbas för de låga molnen (m ö.h.)
const LAYER_Y = 4200;           // molntäcket
const LAYER_SIZE = 60000;
const PERIOD = 64 * 3000;       // brusets period (m) – shadern får bara små tal

function hash(a, b, c) {
  let h = (a * 374761393 + b * 668265263 + c * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

// Molnatlas: 4 × 2 olika moln (bomullsmoln med platt undersida), ritade i koden – som trädens bildatlas.
// R = ljus (ljus ovansida, grå undersida), A = täthet med mjuka kanter.
function cloudAtlas() {
  const CW = 256, CH = 128, cv = document.createElement('canvas');
  cv.width = CW * 4; cv.height = CH * 2;
  const g = cv.getContext('2d');
  let seed = 11;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  for (let c = 0; c < 8; c++) {
    const ox = (c % 4) * CW, oy = Math.floor(c / 4) * CH;
    const layer = document.createElement('canvas');
    layer.width = CW; layer.height = CH;
    const l = layer.getContext('2d');
    const base = CH * 0.8;
    const n = 9 + Math.floor(rnd() * 8);
    for (let i = 0; i < n; i++) {
      const u = 0.14 + rnd() * 0.72;
      const mid = 1 - Math.abs(u - 0.5) * 1.7;                // högre på mitten
      const r = CH * (0.12 + rnd() * 0.14 + mid * 0.16);
      const x = u * CW, y = base - r * (0.35 + rnd() * 0.6) - mid * CH * 0.12;
      const gr = l.createRadialGradient(x, y, 0, x, y, r);
      gr.addColorStop(0, 'rgba(255,255,255,0.95)');
      gr.addColorStop(0.55, 'rgba(255,255,255,0.75)');
      gr.addColorStop(1, 'rgba(255,255,255,0)');
      l.fillStyle = gr;
      l.fillRect(0, 0, CW, CH);
    }
    // Platt undersida: tona bort allt under basen
    l.globalCompositeOperation = 'destination-out';
    const cut = l.createLinearGradient(0, base - CH * 0.06, 0, base + CH * 0.04);
    cut.addColorStop(0, 'rgba(0,0,0,0)'); cut.addColorStop(1, 'rgba(0,0,0,1)');
    l.fillStyle = cut; l.fillRect(0, 0, CW, CH);
    // Ljus: ljus ovansida, grå undersida (färgen sätts i shadern)
    l.globalCompositeOperation = 'source-atop';
    const sh = l.createLinearGradient(0, CH * 0.15, 0, base);
    sh.addColorStop(0, 'rgb(255,255,255)'); sh.addColorStop(0.6, 'rgb(215,215,215)'); sh.addColorStop(1, 'rgb(120,120,120)');
    l.fillStyle = sh; l.fillRect(0, 0, CW, CH);
    g.drawImage(layer, ox, oy);
  }
  const t = new THREE.CanvasTexture(cv);
  return t;
}

const PUFF_VS = `
attribute vec4 iPos;     // xyz (molnets mitt, relativt referenspunkten), bredd
attribute float iCell;   // vilken bild i atlasen
uniform vec3 uShift;
uniform float uFar;
varying vec2 vUv;
varying float vFade;
void main() {
  vUv = (uv + vec2(mod(iCell, 4.0), 1.0 - floor(iCell / 4.0))) * vec2(0.25, 0.5);
  vec3 c = iPos.xyz + uShift;
  vec4 mv = viewMatrix * vec4(c, 1.0);
  float w = iPos.w;
  mv.xy += position.xy * vec2(w, w * 0.5);
  float d = length(mv.xyz);
  vFade = (1.0 - smoothstep(uFar * 0.55, uFar, d)) * smoothstep(w * 0.2, w * 0.7, d);
  gl_Position = projectionMatrix * mv;
}`;
const PUFF_FS = `
uniform sampler2D uMap;
uniform vec3 uTop;
uniform vec3 uBase;
uniform float uOpacity;
varying vec2 vUv;
varying float vFade;
void main() {
  vec4 t = texture2D(uMap, vUv);
  float a = t.a * vFade * uOpacity;
  if (a < 0.02) discard;
  gl_FragColor = vec4(mix(uBase, uTop, t.r), a);
}`;

const LAYER_VS = `
varying vec2 vP;
varying float vD;
uniform vec2 uOff;
void main() {
  vec4 w = modelMatrix * vec4(position, 1.0);
  vP = position.xy * ${LAYER_SIZE.toFixed(1)} + uOff;
  vec4 mv = viewMatrix * w;
  vD = length(mv.xyz);
  gl_Position = projectionMatrix * mv;
  // Molntäcket når längre än kamerans far-plan: lägg det precis innanför i stället för att klippa bort det
  // (annars slutar molnen i en skarp kant mot himlen). Marken och husen ligger närmare och skymmer det ändå.
  gl_Position.z = min(gl_Position.z, gl_Position.w * 0.99999);
}`;
const LAYER_FS = `
varying vec2 vP;
varying float vD;
uniform float uCover;
uniform float uThick;
uniform float uFar;
uniform vec3 uTop;
uniform vec3 uBase;
float h2(vec2 i) { i = mod(i, 64.0); return fract(sin(dot(i, vec2(127.1, 311.7))) * 43758.5453); }
float vn(vec2 p, float per) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  vec2 m = vec2(per);
  float a = h2(mod(i, m)), b = h2(mod(i + vec2(1.0, 0.0), m)), c = h2(mod(i + vec2(0.0, 1.0), m)), d = h2(mod(i + vec2(1.0, 1.0), m));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
void main() {
  vec2 p = vP / 3000.0;
  float n = vn(p, 64.0) * 0.5 + vn(p * 2.0, 128.0) * 0.25 + vn(p * 4.0, 256.0) * 0.15 + vn(p * 8.0, 512.0) * 0.1;
  float edge = 1.0 - uCover;
  float a = smoothstep(edge - 0.05, edge + 0.2, n) * uThick;
  a *= 1.0 - smoothstep(uFar * 0.5, uFar, vD);
  if (a < 0.01) discard;
  gl_FragColor = vec4(mix(uBase, uTop, smoothstep(0.3, 0.9, n)), a);
}`;

// Valbart väder (inställningen Väder); 'real' = prognosen från MET Norway
const WEATHER = {
  sun: { low: 0, mid: 0, high: 0.12, total: 0.05, fog: 0, rain: 0 },
  cloudy: { low: 0.7, mid: 0.6, high: 0.4, total: 0.85, fog: 0, rain: 0 },
  rain: { low: 1, mid: 0.9, high: 0.6, total: 1, fog: 0, rain: 1 },
};

export class Clouds {
  constructor(scene) {
    this.scene = scene;
    // Väder: aktuella (tonade) och mål-värden
    this.w = { low: 0, mid: 0, high: 0, total: 0, fog: 0, rain: 0, wx: 0, wz: 0, base: LOW_BASE };
    this.mode = 'real';       // väderinställningen: real (prognosen), sun, cloudy, rain
    this.target = null;
    this.lastFetch = 0; this.fetchAt = null; this.fetching = false;
    this.cover = 0;           // total molnighet (påverkar ljuset)
    this.inside = 0;          // 0..1, hur djupt inne i ett moln kameran är
    this.color = new THREE.Color(1, 1, 1);
    this.drift = { x: 0, z: 0 };   // vindens förflyttning (m), absolut
    this.lastT = 0;

    // --- Nivå 1: molntäcket
    this.layerU = {
      uOff: { value: new THREE.Vector2() }, uCover: { value: 0 }, uThick: { value: 0 }, uFar: { value: 30000 },
      uTop: { value: new THREE.Color(1, 1, 1) }, uBase: { value: new THREE.Color(0.8, 0.82, 0.86) },
    };
    this.layer = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.ShaderMaterial({
      uniforms: this.layerU, vertexShader: LAYER_VS, fragmentShader: LAYER_FS,
      transparent: true, depthWrite: false, side: THREE.DoubleSide,
    }));
    this.layer.rotation.x = -Math.PI / 2;
    this.layer.scale.set(LAYER_SIZE, LAYER_SIZE, 1);
    this.layer.frustumCulled = false;
    this.layer.renderOrder = 5;
    this.layer.visible = false;
    scene.add(this.layer);
    // Lågt molntäcke (mulet): samma billiga brusplan strax ovanför molnbasen – i stället för tusentals tussar
    this.lowU = Object.assign({}, this.layerU, { uOff: { value: new THREE.Vector2() }, uCover: { value: 0 }, uThick: { value: 0 } });
    this.low = new THREE.Mesh(this.layer.geometry, new THREE.ShaderMaterial({
      uniforms: this.lowU, vertexShader: LAYER_VS, fragmentShader: LAYER_FS,
      transparent: true, depthWrite: false, side: THREE.DoubleSide,
    }));
    this.low.rotation.x = -Math.PI / 2;
    this.low.scale.set(LAYER_SIZE, LAYER_SIZE, 1);
    this.low.frustumCulled = false;
    this.low.renderOrder = 5;
    this.low.visible = false;
    scene.add(this.low);

    // --- Nivå 2: molntussar
    this.max = 1200;
    const g = new THREE.InstancedBufferGeometry();
    const base = new THREE.PlaneGeometry(1, 1);
    g.index = base.index;
    g.setAttribute('position', base.getAttribute('position'));
    g.setAttribute('uv', base.getAttribute('uv'));
    this.iPos = new THREE.InstancedBufferAttribute(new Float32Array(this.max * 4), 4);
    this.iCell = new THREE.InstancedBufferAttribute(new Float32Array(this.max), 1);
    g.setAttribute('iPos', this.iPos);
    g.setAttribute('iCell', this.iCell);
    g.instanceCount = 0;
    this.puffU = {
      uShift: { value: new THREE.Vector3() }, uFar: { value: 20000 }, uMap: { value: cloudAtlas() },
      uTop: { value: new THREE.Color(1, 1, 1) }, uBase: { value: new THREE.Color(0.75, 0.77, 0.82) }, uOpacity: { value: 1 },
    };
    this.puffs = new THREE.Mesh(g, new THREE.ShaderMaterial({
      uniforms: this.puffU, vertexShader: PUFF_VS, fragmentShader: PUFF_FS,
      transparent: true, depthWrite: false,
    }));
    this.puffs.frustumCulled = false;
    this.puffs.renderOrder = 6;
    scene.add(this.puffs);
    this.list = [];            // tussarna (relativt ref) för "inne i moln"-kollen
    this.ref = null;           // referenspunkt i vindens ram (absolut, m)
    this.key = '';
    this.level = 2;            // 0 = av, 1 = bara molntäcket, 2 = även tussar
    this.radius = 9000;
    this.budget = 1500;
  }

  // level: 1 = molntäcke, 2 = även tussar. radius: hur långt bort tussar läggs ut, budget: högst så många
  // tussar (varje tuss är en stor genomskinlig skiva – många ovanpå varandra kostar mycket i grafikkortet)
  setQuality(level, radius, budget) {
    this.level = level;
    this.radius = radius;
    this.budget = Math.min(this.max, budget || 1500);
    this.key = '';
  }

  fetchWeather(px, pz, now) {
    if (this.fetching) return;
    this.fetching = true;
    this.lastFetch = now;
    const ll = geo.toLatLon(px, pz);
    this.fetchAt = { x: geo.X0 * geo.M + px, z: geo.Y0 * geo.M + pz };
    fetch('api/vader?lat=' + ll.lat.toFixed(2) + '&lon=' + ll.lon.toFixed(2))
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (!j) return;
        if (j.tz) this.tz = j.tz;           // platsens tidszon (klockan i daynight.js)
        // Vinden blåser FRÅN windDir (grader, 0 = norr). Världen: x = öster, z = söder.
        // Vid molnbasen (~1 km) blåser det ungefär 1,4 gånger mer än vid marken (prognosen gäller 10 m)
        const a = j.windDir * Math.PI / 180, s = Math.min(18, j.wind || 0) * 1.4;
        const base = isFinite(j.base) && j.base > 0 ? j.base : LOW_BASE;
        this.target = { low: j.low, mid: j.mid, high: j.high, total: j.total, fog: j.fog || 0, rain: j.rain || 0, wx: -Math.sin(a) * s, wz: Math.cos(a) * s, base };
      })
      .catch(() => {})
      .finally(() => { this.fetching = false; });
  }

  // Väderinställningen: valt väder byts direkt, vinden och molnbasen kommer fortfarande från prognosen
  setMode(m) { this.mode = WEATHER[m] ? m : 'real'; this.w.init = false; }

  // p = kamerans position, light = dygnsrytmens ljus (tint), sky = himlens färg, far = synligt avstånd
  update(p, now, light, sky, far) {
    const AX = geo.X0 * geo.M + p.x, AZ = geo.Y0 * geo.M + p.z;
    // Nytt väder var 10:e minut, eller när man flyttat sig 15 km
    const moved = this.fetchAt ? Math.hypot(AX - this.fetchAt.x, AZ - this.fetchAt.z) : 1e9;
    if (!this.fetching && (now - this.lastFetch > 600000 || moved > 15000) && now - this.lastFetch > 5000) this.fetchWeather(p.x, p.z, now);

    const dt = this.lastT ? Math.min(1, (now - this.lastT) / 1000) : 0;
    this.lastT = now;
    const tg = WEATHER[this.mode] ? Object.assign({ wx: 0, wz: 0, base: LOW_BASE }, this.target, WEATHER[this.mode]) : this.target;
    if (tg) {
      const k = Math.min(1, dt / 20);   // tonas in över ~20 s
      for (const f of ['low', 'mid', 'high', 'total', 'fog', 'rain', 'wx', 'wz', 'base']) this.w[f] += ((tg[f] || 0) - this.w[f]) * (this.w.init ? k : 1);
      this.w.init = true;
    }
    const w = this.w;
    this.cover = w.total + 0.45 * w.rain;   // regn: mörkare himmel och ljus
    // Vindens förflyttning: läget börjar från klockan (spelare på samma plats ser ungefär samma moln) och
    // flyttas sedan med vinden varje bildruta – molnen rör sig alltid i vindens fart, även när vinden ändras
    if (!this.driftInit && this.target) {
      const t = Date.now() / 1000 % 3600;
      this.drift.x = this.target.wx * t; this.drift.z = this.target.wz * t;
      this.driftInit = true;
    } else { this.drift.x += w.wx * dt; this.drift.z += w.wz * dt; }
    const B = w.base;                     // molnbasen (m ö.h.)

    // Färger: ljus ovansida, mörkare undersida; på natten nästan himlens färg
    const top = this.layerU.uTop.value, bot = this.layerU.uBase.value;
    top.copy(light).lerp(sky, 0.15).multiplyScalar(1 - 0.5 * w.rain);           // regnmoln: mörkgrå
    bot.copy(top).multiplyScalar((0.68 - 0.2 * w.total) * (1 - 0.45 * w.rain)).lerp(sky, 0.2 * (1 - w.rain));
    this.puffU.uTop.value.copy(top);
    this.puffU.uBase.value.copy(bot);
    this.color.copy(top).lerp(bot, 0.5);

    // --- Nivå 1
    const lc = Math.max(w.mid, w.high * 0.8);
    this.layer.visible = this.level >= 1 && lc > 0.03;
    if (this.layer.visible) {
      this.layer.position.set(p.x, LAYER_Y, p.z);
      // Shaderns position.xy = (x, -z) efter rotationen; brusets koordinater = absolut minus vinden
      const ox = ((AX - this.drift.x) % PERIOD + PERIOD) % PERIOD, oz = ((-(AZ - this.drift.z)) % PERIOD + PERIOD) % PERIOD;
      this.layerU.uOff.value.set(ox, oz);
      this.layerU.uCover.value = lc;
      this.layerU.uThick.value = 0.35 + 0.6 * Math.min(1, w.mid * 1.3);
      this.layerU.uFar.value = Math.max(far * 2.5, 20000);
    }

    // Mulet (låga moln): ett lågt molntäcke
    const lowOn = this.level >= 1 && w.low > 0.45;
    this.low.visible = lowOn;
    const LY = B + 250;
    if (lowOn) {
      this.low.position.set(p.x, LY, p.z);
      const ox = ((AX - this.drift.x + 50000) % PERIOD + PERIOD) % PERIOD, oz = ((-(AZ - this.drift.z) + 70000) % PERIOD + PERIOD) % PERIOD;
      this.lowU.uOff.value.set(ox, oz);
      this.lowU.uCover.value = Math.min(1, (w.low - 0.45) * 1.9 + 0.1);
      this.lowU.uThick.value = 0.55 + 0.4 * w.low;
    }

    // --- Nivå 2 (vid mulet bara spridda tussar under/i molntäcket)
    const puffCover = w.low > 0.45 ? 0.3 : w.low;
    const on = this.level >= 2 && w.low > 0.03;
    this.puffs.visible = on;
    this.inside = 0;
    if (!on) return;
    const R = Math.min(this.radius, far * 1.2);
    // Tussarna ligger i vindens ram: q = absolut - drift
    const qx = AX - this.drift.x, qz = AZ - this.drift.z;
    const cx = Math.floor(qx / CELL), cz = Math.floor(qz / CELL);
    const key = cx + ',' + cz + ',' + Math.round(puffCover * 20) + ',' + Math.round(R / 500) + ',' + this.budget;
    if (key !== this.key) { this.key = key; this.build(cx, cz, R, puffCover); }
    // Referenspunkten (i vindens ram) flyttad till världen
    this.puffU.uShift.value.set(this.ref.x + this.drift.x - geo.X0 * geo.M, B, this.ref.z + this.drift.z - geo.Y0 * geo.M);
    this.puffU.uFar.value = R;
    this.puffU.uOpacity.value = Math.min(1, 0.55 + w.low * 0.6);

    // Inne i ett moln? (för dimman)
    const sx = this.puffU.uShift.value.x, sz = this.puffU.uShift.value.z;
    if (p.y > B - 200 && p.y < B + 1400) {
      const L = this.list;
      let best = 0;
      for (let i = 0; i < L.length; i += 4) {
        const dx = L[i] + sx - p.x, dy = L[i + 1] + B - p.y, dz = L[i + 2] + sz - p.z, r = L[i + 3] * 0.42;
        const d2 = dx * dx + dy * dy * 2.2 + dz * dz;
        if (d2 < r * r) best = Math.max(best, 1 - Math.sqrt(d2) / r);
      }
      this.inside = Math.min(1, best * 1.6);
    }
    if (lowOn) {
      const dy = Math.abs(p.y - LY);
      if (dy < 120) this.inside = Math.max(this.inside, (1 - dy / 120) * Math.min(1, w.low * 1.2));
    }
  }

  // Ett moln = en bild (som träden): position, bredd och bild bestäms av rutan (samma för alla spelare)
  build(cx, cz, R, cover) {
    this.ref = { x: cx * CELL, z: cz * CELL };
    const n = Math.ceil(R / CELL);
    const P = this.iPos.array, S = this.iCell.array, L = [];
    let k = 0;
    const max = this.budget;
    // Närmaste rutorna först, så att budgeten räcker runt om (inte bara åt ett håll)
    const cells = [];
    for (let gz = -n; gz <= n; gz++) for (let gx = -n; gx <= n; gx++) if (Math.hypot(gx, gz) * CELL <= R + CELL) cells.push([gx * gx + gz * gz, gx, gz]);
    cells.sort((a, b) => a[0] - b[0]);
    const tries = 1 + Math.floor(cover * 3);
    for (const [, gx, gz] of cells) {
      if (k >= max) break;
      const X = cx + gx, Z = cz + gz;
      for (let c = 0; c < tries && k < max; c++) {
        if (hash(X, Z, 11 + c) > cover * 0.95) continue;
        const px = (X + hash(X, Z, 21 + c)) * CELL - this.ref.x, pz = (Z + hash(X, Z, 31 + c)) * CELL - this.ref.z;
        const w = 450 + hash(X, Z, 41 + c) * 900;
        const y = hash(X, Z, 61 + c) * 250 + w * 0.16;     // bildens mitt över molnbasen (uShift.y); undersidan ~ basen
        P[k * 4] = px; P[k * 4 + 1] = y; P[k * 4 + 2] = pz; P[k * 4 + 3] = w;
        S[k] = Math.floor(hash(X, Z, 71 + c) * 8);
        L.push(px, y, pz, w * 0.8);
        k++;
      }
    }
    this.list = L;
    this.puffs.geometry.instanceCount = k;
    this.iPos.needsUpdate = true;
    this.iCell.needsUpdate = true;
  }
}
