/*
 * daynight.js – Dygnsrytm: dag, skymning och natt med månsken, tända fönster och gatlyktor.
 *
 * - Allt material är MeshBasicMaterial (bakat ljus), så "ljuset" är en färg som multipliceras in
 *   (material.color). Natt = svagt blått månsken – mörkt men inte svart.
 * - Fönster: väggmaterialet får en liten shadertillägg som tänder ~hälften av fönstren (slumpat per
 *   fönster) med varmt sken när det är mörkt. Kostar i stort sett inget (samma draw call).
 * - Gatlyktor: placeras längs vägarna från samma vägdata som ritas på flygbilderna (ingen extra
 *   nätverkstrafik). Vägar med lit=yes i OSM får lyktor, lit=no aldrig; saknas uppgiften används
 *   tätheten av gator (tätort). Stolparna (instansierade) står kvar dygnet runt; på natten tänds
 *   skenet (punkter) och ljuskäglorna på marken. Byggs bara om när fordonet flyttat sig en bit.
 * - Tiden: "cycle" = snabb dygnsrytm (ett dygn på 24 minuter), räknas från klockan så att alla
 *   spelare har samma tid. "real" = verklig tid där man är, "day"/"night" = fast.
 * - Solen: höjden räknas ut från platsens latitud/longitud och dagens datum (låg vintersol i norr,
 *   midnattssol i fjällen, kort dag i december). I "real" från den verkliga tiden (UTC), i "cycle" är
 *   dygnsrytmens timme platsens soltid. Klockan visas i platsens tidszon (från servern, Open-Meteo).
 */
import * as THREE from '../../lib/three/three.module.js';
import { geo } from './geo.js';
import { work } from './work.js';
import { roadWidth } from './roadmesh.js';

const DAY_SKY = new THREE.Color(0x9cc4e8);
const NIGHT_SKY = new THREE.Color(0x0b1324);
const DUSK_SKY = new THREE.Color(0xd99a78);
const DAY = new THREE.Color(1, 1, 1);
const MOON = new THREE.Color(0.13, 0.16, 0.25);   // mörkare natt (ljusen syns bättre)
const DUSK = new THREE.Color(1, 0.72, 0.55);
const OVERCAST = new THREE.Color(0x9aa3ad);   // mulen himmel
const CYCLE_MIN = 24;                 // minuter per dygn i snabbläget

function dayOfYear(d) { return Math.floor((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(d.getUTCFullYear(), 0, 0)) / 86400000); }

function smooth(a, b, x) { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); }

export class DayNight {
  constructor() {
    this.uniforms = { uNight: { value: 0 } };
    this.sky = DAY_SKY.clone();
    this.tint = DAY.clone();
    this.night = 0;            // 0 = dag, 1 = natt
    this.hours = 12;
    this.lastKey = '';
    this.tz = null;            // platsens tidszon (IANA-namn), t.ex. "Europe/Stockholm"
    this.lat = 57; this.lon = 14;
    this.mode = 'cycle';
  }

  // Solens höjd (sinus av höjdvinkeln, −1..1) vid soltiden h (timmar) på latitud lat en viss dag (0–365)
  static sunSin(lat, day, h) {
    const d = 23.44 * Math.PI / 180 * Math.sin(2 * Math.PI * (284 + day) / 365);
    const f = lat * Math.PI / 180, H = (h - 12) * Math.PI / 12;
    return Math.sin(f) * Math.sin(d) + Math.cos(f) * Math.cos(d) * Math.cos(H);
  }

  // Platsens soltid just nu (timmar) från UTC och longitud, med tidsekvationen
  static solarHours(lon, date) {
    const day = dayOfYear(date), B = 2 * Math.PI * (day - 81) / 364;
    const eot = 9.87 * Math.sin(2 * B) - 7.53 * Math.cos(B) - 1.5 * Math.sin(B);   // minuter
    const utc = date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600;
    return ((utc + lon / 15 + eot / 60) % 24 + 24) % 24;
  }

  // Soltid på platsen (timmar)
  timeOfDay(mode) {
    if (mode === 'day') return 12;
    if (mode === 'night') return 0;
    if (mode === 'real') return DayNight.solarHours(this.lon, new Date());
    return (Date.now() / 60000 / CYCLE_MIN * 24 + 10) % 24;   // +10: kl 10 vid "epokens" början
  }

  // Returnerar true om ljuset ändrats (då uppdateras materialen)
  // cover = molnighet 0..1 (clouds.js): mulet = gråare himmel och lite mattare ljus
  update(mode, cover = 0, lat = this.lat, lon = this.lon) {
    this.mode = mode; this.lat = lat; this.lon = lon;
    const h = this.timeOfDay(mode);
    this.hours = h;
    // Solens höjd på platsen ("Dag"/"Natt" är fasta: full dag resp. natt)
    const elev = mode === 'day' ? 1 : mode === 'night' ? -1 : DayNight.sunSin(lat, dayOfYear(new Date()), h);
    const day = smooth(-0.12, 0.22, elev);
    const dusk = Math.max(0, 1 - Math.abs(elev - 0.02) / 0.16) * 0.8;     // färgad skymning/gryning
    const night = 1 - day;
    const key = day.toFixed(3) + dusk.toFixed(3) + cover.toFixed(2);
    if (key === this.lastKey) return false;
    this.lastKey = key;
    this.night = night;
    this.uniforms.uNight.value = smooth(0.35, 0.9, night);
    this.tint.copy(MOON).lerp(DAY, day).lerp(DUSK, dusk * 0.5);
    this.sky.copy(NIGHT_SKY).lerp(DAY_SKY, day).lerp(DUSK_SKY, dusk);
    if (cover > 0) {
      this.sky.lerp(OVERCAST, Math.min(1, cover * 0.85) * day);   // cover kan vara > 1 vid regn
      this.tint.multiplyScalar(1 - 0.15 * cover * day);
    }
    return true;
  }

  clock() {
    // Verklig tid: platsens klocka (tidszon med sommartid); saknas tidszonen: ungefär från longituden
    if (this.mode === 'real') {
      if (this.tz) {
        try { return new Intl.DateTimeFormat('sv-SE', { timeZone: this.tz, hour: '2-digit', minute: '2-digit' }).format(new Date()); } catch (e) { /* okänd zon */ }
      }
      const d = new Date(), h = (d.getUTCHours() + d.getUTCMinutes() / 60 + Math.round(this.lon / 15) + 24) % 24;
      const m = Math.floor(h * 60) % 1440;
      return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
    }
    const m = Math.floor(this.hours * 60) % 1440;
    return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
  }
}

// Tända fönster: glaset i fönsteratlasen (facade.js) lyser varmt på natten.
// Varje fönster (heltalsruta i UV, en ruta = ett fönsterfack × en våning) tänds slumpmässigt.
export function glowWindows(mat, uniforms) {
  // Fasadshadern (facade.js) läser uNight; masken i fönsteratlasen avgör vad som är glas
  mat.userData.uNight = uniforms.uNight;
  mat.needsUpdate = true;
}

// ---------------------------------------------------------------------------
// Gatlyktor
// ---------------------------------------------------------------------------
const LAMP_SPACING = 36;      // m mellan lyktorna
const LAMP_RADIUS = 1600;     // m runt fordonet
const MAX_LAMPS = 2500;
const LAMP_H = 7;
const ARM = 1.6;              // m: armen ut över vägen
const LIT_CLASSES = [2, 3, 4, 5, 9];          // primär … villagata/infart (inte motorväg/skogsväg)

function glowTexture(inner, outer) {
  const S = 64, cv = document.createElement('canvas');
  cv.width = cv.height = S;
  const g = cv.getContext('2d');
  const gr = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
  gr.addColorStop(0, inner); gr.addColorStop(0.35, outer); gr.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = gr; g.fillRect(0, 0, S, S);
  const t = new THREE.CanvasTexture(cv);
  return t;
}

// Stolpe med arm och armatur (lokalt: foten i origo, armen pekar mot +x). Ljuset bakat per sida.
function poleGeometry() {
  const GREY = [0.5, 0.51, 0.52], DARK = [0.3, 0.31, 0.33];
  const parts = [                                    // [x0, x1, y0, y1, halv bredd i z, färg]
    [-0.09, 0.09, 0, LAMP_H, 0.09, GREY],                       // stolpen
    [0, ARM, LAMP_H - 0.12, LAMP_H - 0.02, 0.05, GREY],         // armen
    [ARM - 0.55, ARM + 0.1, LAMP_H - 0.3, LAMP_H - 0.05, 0.16, DARK],   // armaturen
  ];
  const pos = [], col = [];
  for (const [x0, x1, y0, y1, hz, c] of parts) {
    const X = [x0, x1], Y = [y0, y1], Z = [-hz, hz];
    const face = (a, b, cc, d, s) => {
      for (const v of [a, b, cc, a, cc, d]) { pos.push(X[v[0]], Y[v[1]], Z[v[2]]); col.push(c[0] * s, c[1] * s, c[2] * s); }
    };
    face([1, 0, 0], [1, 1, 0], [1, 1, 1], [1, 0, 1], 0.85);   // +x
    face([0, 0, 1], [0, 1, 1], [0, 1, 0], [0, 0, 0], 0.85);   // -x
    face([0, 1, 0], [0, 1, 1], [1, 1, 1], [1, 1, 0], 1);      // ovansida
    face([0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1], 0.55);   // undersida
    face([0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1], 0.7);    // +z
    face([1, 0, 0], [0, 0, 0], [0, 1, 0], [1, 1, 0], 0.95);   // -z
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  return g;
}

export class StreetLights {
  constructor(scene, terrain) {
    this.scene = scene;
    this.terrain = terrain;
    this.group = new THREE.Group();
    scene.add(this.group);
    this.headMat = new THREE.PointsMaterial({
      size: 5, sizeAttenuation: true, map: glowTexture('rgba(255,240,200,1)', 'rgba(255,190,110,0.55)'),
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, color: 0xffffff,
    });
    this.poolMat = new THREE.MeshBasicMaterial({
      map: glowTexture('rgba(255,200,130,0.9)', 'rgba(255,170,90,0.35)'), transparent: true, depthWrite: false,
      blending: THREE.AdditiveBlending, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4, fog: true,
    });
    this.poleMat = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide });   // färgas med dygnets ton (main.js)
    this.poolGeom = new THREE.PlaneGeometry(22, 22).rotateX(-Math.PI / 2);
    this.poleGeom = poleGeometry();
    this.heads = null; this.pools = null; this.poles = null;
    this.last = { x: 1e9, z: 1e9, t: 0 };
    this.busy = false;
    this.count = 0;
    this.items = null;           // [x, z, nx, nz] per lykta (samma ordning som instanserna)
    this.rangeMul = 1;           // den automatiska kvaliteten: kortare räckvidd och färre lyktor vid lagg
    this.gen = -1; this.snapI = 0;
  }

  setRange(mul) {
    if (Math.abs(mul - this.rangeMul) < 0.01) return;
    this.rangeMul = mul;
    this.last.t = -1e9;          // bygg om direkt
  }

  shift(dx, dz) {
    this.shifts = (this.shifts || 0) + 1;
    this.group.position.x -= dx; this.group.position.z -= dz;
    this.last.x -= dx; this.last.z -= dz;
  }

  clear() { this.shifts = (this.shifts || 0) + 1; this.dispose(); this.last.x = 1e9; }

  dispose() {
    if (this.heads) { this.group.remove(this.heads); this.heads.geometry.dispose(); this.heads = null; }
    if (this.pools) { this.group.remove(this.pools); this.pools.dispose(); this.pools = null; }
    if (this.poles) { this.group.remove(this.poles); this.poles.dispose(); this.poles = null; }
    this.count = 0; this.items = null;
  }

  // Stolparna står kvar dygnet runt; skenet och ljuskäglorna tänds på natten
  update(pos, night, now) {
    const on = night > 0.3;
    const k = Math.min(1, Math.max(0, (night - 0.3) / 0.4));
    this.headMat.opacity = k;
    this.poolMat.opacity = k * 0.5;
    if (this.heads) this.heads.visible = on;
    if (this.pools) this.pools.visible = on;
    this.snap();
    const moved = Math.hypot(pos.x - this.last.x, pos.z - this.last.z);
    if (this.busy || (moved < 300 * this.rangeMul && now - this.last.t < 20000) || now - this.last.t < 1500) return;
    this.last.x = pos.x; this.last.z = pos.z; this.last.t = now;
    this.rebuild(pos.x, pos.z);
  }

  async rebuild(px, pz) {
    this.busy = true;
    const sh = this.shifts;
    try {
      const RZ = 14, s = geo.tileSize(RZ), RAD = LAMP_RADIUS * this.rangeMul, MAX = Math.round(MAX_LAMPS * this.rangeMul * this.rangeMul);
      const a = geo.worldToTile(RZ, px - RAD, pz - RAD), b = geo.worldToTile(RZ, px + RAD, pz + RAD);
      const tiles = [];
      for (let ty = a.ty; ty <= b.ty; ty++) for (let tx = a.tx; tx <= b.tx; tx++) tiles.push([tx, ty, this.terrain.roadTile(tx, ty)]);
      const res = await Promise.all(tiles.map((t) => t[2]));
      const lamps = [];
      for (let n = 0; n < tiles.length; n++) {
        const list = res[n];
        if (!list) continue;
        const [tx, ty] = tiles[n];
        const o = geo.tileOrigin(RZ, tx, ty), m = s / 4096;
        // Täthet av mindre vägar per ruta (16 × 16, ~80 m) – utan lit-uppgift: lyktor bara i tätort
        const D = 16, dens = new Float32Array(D * D);
        for (const l of list) {
          const c = l[0] & 15;
          if (c !== 5 && c !== 9) continue;
          for (let i = 3; i < l.length; i += 2) {
            const x0 = l[i - 2], y0 = l[i - 1], x1 = l[i], y1 = l[i + 1];
            const cx = Math.floor((x0 + x1) / 2 / 256), cy = Math.floor((y0 + y1) / 2 / 256);
            if (cx >= 0 && cy >= 0 && cx < D && cy < D) dens[cy * D + cx] += Math.hypot(x1 - x0, y1 - y0) * m;
          }
        }
        const urban = (x, y) => {
          const cx = Math.floor(x / 256), cy = Math.floor(y / 256);
          let sum = 0;
          for (let j = cy - 1; j <= cy + 1; j++) for (let i = cx - 1; i <= cx + 1; i++) if (i >= 0 && j >= 0 && i < D && j < D) sum += dens[j * D + i];
          return sum > 400;
        };
        for (const l of list) {
          const code = l[0], c = code & 15, lit = (code >> 13) & 3;
          if (code & 0x200 || c === 8 || lit === 2) continue;      // broar, järnväg, lit=no
          if (lit === 0 && !LIT_CLASSES.includes(c)) continue;     // okänt: bara gatuklasser i tätort
          const off = roadWidth(code) / 2 + 1;
          let carry = LAMP_SPACING * 0.5;
          for (let i = 3; i < l.length; i += 2) {
            const x0 = l[i - 2], y0 = l[i - 1], x1 = l[i], y1 = l[i + 1];
            const len = Math.hypot(x1 - x0, y1 - y0) * m;
            if (len < 0.01) continue;
            let d = carry;
            while (d < len) {
              const t = d / len, X = x0 + (x1 - x0) * t, Y = y0 + (y1 - y0) * t;
              d += LAMP_SPACING;
              if (X < 0 || Y < 0 || X >= 4096 || Y >= 4096) continue;    // bufferten: finns i granntilen
              if (lit === 0 && !urban(X, Y)) continue;
              const wx = o.x + X * m, wz = o.z + Y * m;
              if (Math.abs(wx - px) > RAD || Math.abs(wz - pz) > RAD) continue;
              // Stolpen vid vägkanten, armen ut över körbanan
              const nx = -(y1 - y0) * m / len, nz = (x1 - x0) * m / len;
              const sx = wx + nx * off, sz = wz + nz * off;
              lamps.push([sx, sz, nx, nz, Math.hypot(wx - px, wz - pz)]);
            }
            carry = d - len;
          }
        }
      }
      // Närmaste först om de är fler än taket
      if (lamps.length > MAX) { lamps.sort((p, q) => p[4] - q[4]); lamps.length = MAX; }
      if (sh !== this.shifts) { this.last.t = -1e9; return; }      // origo flyttades: börja om
      await this.build(lamps);
    } finally { this.busy = false; }
  }

  // I bitar om några ms (de gamla lyktorna står kvar tills de nya är klara)
  async build(lamps) {
    const n = lamps.length, sh = this.shifts, gen = this.terrain.drawGen || 0;
    if (!n) { this.dispose(); return; }
    const hp = new Float32Array(n * 3);
    const pools = new THREE.InstancedMesh(this.poolGeom, this.poolMat, n);
    const poles = new THREE.InstancedMesh(this.poleGeom, this.poleMat, n);
    const items = [];
    let k = 0, t0 = performance.now();
    for (let i = 0; i < n; i++) {
      if ((i & 15) === 15 && performance.now() - t0 > 2) {
        await new Promise((r) => setTimeout(r, 8));
        if (sh !== this.shifts) { pools.dispose(); poles.dispose(); this.last.t = -1e9; return; }
        t0 = performance.now();
      }
      const [x, z, nx, nz] = lamps[i];
      if (this.terrain.roadNear(x, z, 0.3)) continue;              // stolpen skulle stå på en annan väg
      if (!this.place(poles, pools, hp, k, x, z, nx, nz)) continue;
      items.push([x, z, nx, nz]);
      k++;
    }
    this.dispose();
    this.group.position.set(0, 0, 0);
    this.items = items; this.gen = gen; this.snapI = items.length;
    for (const im of [pools, poles]) { im.count = k; im.instanceMatrix.needsUpdate = true; im.frustumCulled = false; }
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(hp, 3));
    geom.setDrawRange(0, k);
    this.heads = new THREE.Points(geom, this.headMat);
    this.heads.frustumCulled = false;
    this.pools = pools; this.poles = poles;
    this.group.add(poles, pools, this.heads);
    this.count = k;
  }

  // Lykta k på den ritade marken (terrain.drawnHeight). false om marken inte finns där än.
  // old: hoppa över (false) om höjden är densamma som förut
  place(poles, pools, hp, k, x, z, nx, nz, old) {
    const hx = x - nx * ARM, hz = z - nz * ARM;
    const g = this.terrain.drawnHeight(x, z), g2 = this.terrain.drawnHeight(hx, hz);
    if (g == null || g2 == null) return false;
    if (old && Math.abs(poles.instanceMatrix.array[k * 16 + 13] - g + 0.2) < 0.02 && Math.abs(pools.instanceMatrix.array[k * 16 + 13] - g2 - 0.35) < 0.02) return false;
    _rot.makeRotationY(Math.atan2(nz, -nx));                          // lokalt +x → mot vägen
    _mtx.makeTranslation(x, g - 0.2, z).multiply(_rot);
    poles.setMatrixAt(k, _mtx);
    hp[k * 3] = hx; hp[k * 3 + 1] = g + LAMP_H - 0.45; hp[k * 3 + 2] = hz;
    _mtx.makeTranslation(hx - nx * 1.5, g2 + 0.35, hz - nz * 1.5);
    pools.setMatrixAt(k, _mtx);
    return true;
  }

  // Marken under lyktorna har bytts (finare/grövre ruta, ny höjddata): flytta dem till den nya höjden,
  // 100 per bildruta, ett varv i taget (inte om från början vid varje byte)
  snap() {
    if (!this.items) return;
    const gen = this.terrain.drawGen || 0;
    if (this.snapI >= this.items.length) {
      if (gen === this.gen) return;
      this.gen = gen; this.snapI = 0;
    }
    const hp = this.heads.geometry.attributes.position.array, end = Math.min(this.items.length, this.snapI + 100);
    let lo = -1, hi = 0;
    for (let k = this.snapI; k < end; k++) {
      const [x, z, nx, nz] = this.items[k];
      if (this.place(this.poles, this.pools, hp, k, x, z, nx, nz, true)) { if (lo < 0) lo = k; hi = k + 1; }
    }
    this.snapI = end;
    if (lo < 0) return;
    // Bara de flyttade lyktorna laddas upp till grafikkortet
    for (const [a, n] of [[this.poles.instanceMatrix, 16], [this.pools.instanceMatrix, 16], [this.heads.geometry.attributes.position, 3]]) {
      const r = a.updateRanges[0], s = r ? Math.min(r.start, lo * n) : lo * n, e = r ? Math.max(r.start + r.count, hi * n) : hi * n;
      a.clearUpdateRanges(); a.addUpdateRange(s, e - s);
      a.needsUpdate = true;
    }
  }
}
const _mtx = new THREE.Matrix4(), _rot = new THREE.Matrix4();

// ---------------------------------------------------------------------------
// Ljus på långt håll: en lysande prick per punkt i bebyggelsen (från servern, z10-tiles ~22 km),
// ända ut till siktavståndet. Inga byggnader ritas – bara skenet, så det kostar nästan inget
// (en draw call per tile). Nära fordonet, där riktiga byggnader med tända fönster finns, tonas de bort.
// ---------------------------------------------------------------------------
const LIGHT_Z = 10;
const FAR_MAX = 60000;        // m: längst bort
const FAR_MIN = 15000;        // m: minst (även med kort sikt)
export class FarLights {
  constructor(scene, terrain) {
    this.terrain = terrain;
    this.group = new THREE.Group();
    this.group.visible = false;
    scene.add(this.group);
    this.tiles = new Map();     // "x/y" -> { state, pts, missing, obj }
    this.loading = 0;
    this.lastPlan = 0;
    this.lastFix = 0;
    this.jobs = [];             // höjdjobb som görs bit för bit inom bildrutans tidsbudget (work.js)
    this.count = 0;
    this.range = 0;
    this.rangeMul = 1;          // automatisk kvalitet: andel av räckvidden (0 = inga ljus)
    this.mat = new THREE.ShaderMaterial({
      uniforms: { uK: { value: 0 }, uNear: { value: 0 }, uFar: { value: 1e5 }, uScale: { value: 1 }, uKeep: { value: 1 } },
      vertexShader: `
        uniform float uK, uNear, uFar, uScale, uKeep;
        attribute float aR;
        varying float vA, vR;
        void main() {
          // Glesare ljus (automatisk kvalitet): en slumpad andel av punkterna ritas inte alls
          if (fract(aR * 7.31) > uKeep) { gl_PointSize = 0.0; gl_Position = vec4(2.0, 2.0, 2.0, 1.0); vA = 0.0; vR = 0.0; return; }
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          float d = -mv.z;
          vA = uK * smoothstep(uNear * 0.7, uNear * 1.3 + 1.0, d) * (1.0 - 0.55 * smoothstep(uFar * 0.25, uFar, d));
          vR = aR;
          gl_PointSize = uScale * clamp(3000.0 / d, 1.4, 3.4);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `
        varying float vA, vR;
        void main() {
          vec2 c = gl_PointCoord - 0.5;
          float a = 1.0 - smoothstep(0.1, 0.25, dot(c, c));
          if (a <= 0.0 || vA <= 0.0) discard;
          vec3 col = mix(vec3(1.0, 0.7, 0.36), vec3(0.85, 0.9, 1.0), step(0.86, vR));
          gl_FragColor = vec4(col * a * vA * (0.55 + 0.45 * vR), 1.0);
        }`,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    });
  }

  shift(dx, dz) { this.group.position.x -= dx; this.group.position.z -= dz; }

  // Automatisk kvalitet: räckvidd (andel, 0 = av) och andel ljus som ritas
  setQuality(rangeMul, keep) { this.rangeMul = rangeMul; this.mat.uniforms.uKeep.value = keep; }

  clear() {
    for (const t of this.tiles.values()) { t.dead = true; if (t.obj) { this.group.remove(t.obj); t.obj.geometry.dispose(); } }
    this.tiles.clear();
    this.jobs.length = 0;
    this.count = 0;
  }

  // nearHide: avstånd där riktiga byggnader tar över (0 = inga byggnader ritas). scale: pixeltäthet.
  update(pos, night, now, viewDist, nearHide, scale) {
    const on = night > 0.3 && this.rangeMul > 0;
    this.group.visible = on && this.count > 0;
    this.mat.uniforms.uK.value = Math.min(1, (night - 0.3) / 0.4);
    if (!on) return;
    // Längre än marken: ljusen syns över horisonten av utritad terräng (2,5 × sikten)
    const R = Math.min(FAR_MAX, Math.max(FAR_MIN, viewDist * 2.5)) * this.rangeMul;
    this.range = R;
    this.mat.uniforms.uNear.value = nearHide;
    this.mat.uniforms.uFar.value = R;
    this.mat.uniforms.uScale.value = scale;
    if (now - this.lastPlan > 1000) { this.lastPlan = now; this.plan(pos, R); }
    if (now - this.lastFix > 1500) { this.lastFix = now; this.fixHeights(); }
    this.stepJobs();
  }

  // Höjdjobben: 300 ljus i taget så länge budgeten räcker (minst en bit per bildruta)
  stepJobs() {
    let first = true;
    while (this.jobs.length && (first || work.ok())) {
      first = false;
      const j = this.jobs[0];
      if (j.t.dead) { this.jobs.shift(); continue; }
      if (j.build) { this.stepBuild(j, 2000); continue; }
      if (!j.t.obj || this.stepJob(j, 300)) { this.jobs.shift(); j.t.job = null; }
    }
  }

  queue(t, refresh) {
    if (t.job) { if (refresh) t.job.refresh = true; return; }
    t.job = { t, refresh, i: 0, sum: 0, cnt: 0, miss: 0 };
    this.jobs.push(t.job);
  }

  // En bit av ett jobb. refresh: räkna om alla ljus (marken har laddats finare), annars bara de som
  // saknar höjd. Klart → ljus som fortfarande saknar mark får rutans medelhöjd. Returnerar true när klart.
  stepJob(j, n) {
    const t = j.t, a = t.obj.geometry.attributes.position, arr = a.array, cnt = arr.length / 3;
    const gx = this.group.position.x, gz = this.group.position.z;
    const end = Math.min(cnt, j.i + n);
    for (let k = j.i; k < end; k++) {
      const i = k * 3;
      if (!j.refresh && !t.need[k]) { j.sum += arr[i + 1]; j.cnt++; continue; }
      const g = this.terrain.heightAt(arr[i] + gx, arr[i + 2] + gz);
      if (g == null) { if (t.need[k]) j.miss++; else { j.sum += arr[i + 1]; j.cnt++; } continue; }
      arr[i + 1] = g + 6; t.need[k] = 0; j.sum += g + 6; j.cnt++;
    }
    j.i = end;
    if (end < cnt) return false;
    const fb = j.cnt ? j.sum / j.cnt : 36;
    if (j.miss) for (let k = 0; k < cnt; k++) if (t.need[k]) arr[k * 3 + 1] = fb;
    t.missing = j.miss;
    a.needsUpdate = true;
    return true;
  }

  plan(pos, R) {
    const s = geo.tileSize(LIGHT_Z);
    const a = geo.worldToTile(LIGHT_Z, pos.x - R, pos.z - R), b = geo.worldToTile(LIGHT_Z, pos.x + R, pos.z + R);
    const want = [];
    for (let ty = a.ty; ty <= b.ty; ty++) for (let tx = a.tx; tx <= b.tx; tx++) {
      const o = geo.tileOrigin(LIGHT_Z, tx, ty);
      const dx = Math.max(o.x - pos.x, 0, pos.x - (o.x + s)), dz = Math.max(o.z - pos.z, 0, pos.z - (o.z + s));
      const d = Math.hypot(dx, dz);
      if (d <= R) want.push([d, tx, ty]);
      // Nära: marken laddas finare efter hand – räkna om höjderna ibland (annars kan ljus hamna under marken)
      const t = this.tiles.get(tx + '/' + ty);
      if (t && t.obj && d < 15000 && performance.now() - (t.hT || 0) > 8000) { t.hT = performance.now(); this.queue(t, true); }
    }
    want.sort((p, q) => p[0] - q[0]);
    const keep = new Set(want.map((w) => w[1] + '/' + w[2]));
    // Släng tiles som hamnat långt utanför
    for (const [k, t] of this.tiles) {
      if (keep.has(k) || t.state === 'loading') continue;
      const [tx, ty] = k.split('/').map(Number), o = geo.tileOrigin(LIGHT_Z, tx, ty);
      if (Math.hypot(o.x + s / 2 - pos.x, o.z + s / 2 - pos.z) > R * 1.3 + s) {
        if (t.obj) { this.group.remove(t.obj); t.obj.geometry.dispose(); this.count--; }
        t.dead = true;
        this.tiles.delete(k);
      }
    }
    for (const [, tx, ty] of want) {
      if (this.loading >= 3) break;
      const k = tx + '/' + ty;
      const t = this.tiles.get(k);
      if (t && (t.state !== 'err' || performance.now() < t.retry)) continue;
      this.load(k, tx, ty);
    }
  }

  load(k, tx, ty) {
    const t = { state: 'loading', obj: null, missing: 0, retry: 0 };
    this.tiles.set(k, t);
    this.loading++;
    fetch('api/ljus/' + k + '.json').then((r) => (r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)))).then((j) => {
      if (this.tiles.get(k) !== t) return;
      t.state = 'ok';
      const p = j.p || [];
      if (!p.length) return;
      // Punkterna byggs också bit för bit (stora städer har tiotusentals ljus)
      const n = p.length / 2;
      t.job = { t, build: { p, tx, ty, gx: this.group.position.x, gz: this.group.position.z, pos: new Float32Array(n * 3), rr: new Float32Array(n) }, i: 0, sum: 0, cnt: 0, miss: 0 };
      this.jobs.push(t.job);
    }).catch(() => { t.state = 'err'; t.retry = performance.now() + 60000; })
      .finally(() => { this.loading--; });
  }

  // En bit av uppbyggnaden av en ljusruta. När alla punkter finns blir jobbet ett höjdjobb.
  stepBuild(j, n) {
    const B = j.build, t = j.t, p = B.p, cnt = p.length / 2;
    const s = geo.tileSize(LIGHT_Z), o = geo.tileOrigin(LIGHT_Z, B.tx, B.ty), m = s / 4096;
    const end = Math.min(cnt, j.i + n);
    for (let i = j.i; i < end; i++) {
      B.pos[i * 3] = o.x + p[i * 2] * m - B.gx;
      B.pos[i * 3 + 2] = o.z + p[i * 2 + 1] * m - B.gz;
      B.pos[i * 3 + 1] = -1e5;                              // höjden sätts när marken finns
      const h = Math.sin((B.tx * 4096 + p[i * 2]) * 12.9898 + (B.ty * 4096 + p[i * 2 + 1]) * 78.233) * 43758.5453;
      B.rr[i] = h - Math.floor(h);
    }
    j.i = end;
    if (end < cnt) return;
    // Världen kan ha flyttats (flytande origo) medan rutan byggdes
    const dx = this.group.position.x - B.gx, dz = this.group.position.z - B.gz;
    if (dx || dz) for (let i = 0; i < cnt; i++) { B.pos[i * 3] -= dx; B.pos[i * 3 + 2] -= dz; }
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(B.pos, 3));
    geom.setAttribute('aR', new THREE.BufferAttribute(B.rr, 1));
    t.obj = new THREE.Points(geom, this.mat);
    t.obj.frustumCulled = false;
    t.need = new Uint8Array(cnt).fill(1);     // 1 = saknar riktig höjd (marken inte laddad där än)
    t.missing = cnt;
    this.group.add(t.obj);
    this.count++;
    j.build = null; j.i = 0;                  // fortsätter som höjdjobb
  }

  // Ljus som fortfarande saknar höjd: nytt försök (fjärran mark laddas ofta efter ljusen)
  fixHeights() {
    for (const t of this.tiles.values()) if (t.obj && t.missing > 0) this.queue(t, false);
  }
}
