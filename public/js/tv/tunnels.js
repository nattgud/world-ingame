/*
 * tunnels.js – Tunnlar för vägar och tåg.
 *
 * Vägrutan (api/vagar) har tunnlarna för sig (t), hela från mynning till mynning även när de går genom flera
 * rutor, med de närmaste metrarna väg utanför (a, b; 0 = fortsätter i en annan tunnel). Tunnlar som möts löses
 * som ett nät (solve), så att golven möts. Utanför mynningen är golvet en öppen ramp (skärning) från vägen in i
 * röret. Golvet går från mynning till mynning men minst COVER m under marken på vägen, med högst SLOPE lutning
 * (tunnlar under en stad eller ett sund dyker alltså ner). Runt fordonet ritas ett rör med golv, väggar, tak
 * och lampor. Där marken ligger inne i röret (mynningen) klipps den bort i markens shader (headlight.js).
 * Fysiken: terrain.surfaceAt ger golvet för den som är inne i röret, och väggarna är väggar (wallAt).
 */
import * as THREE from '../../lib/three/three.module.js';
import { geo } from './geo.js';
import { roadWidth } from './roadmesh.js';
import { tunnelUniforms, TUNNEL_MAX } from './headlight.js';
import { Stations } from './stations.js';

const STEP = 5;              // m mellan tvärsnitten
const SLOPE = 0.07, SLOPE_IN = 0.14, SLOPE_RAIL = 0.03;    // lutning: väg, väg nära mynningen, spår
const COVER = 7.5;           // m från marken ner till golvet
const DRAW = 900;            // m åt varje håll som ritas
const CELL = 40;
const breathe = () => new Promise((r) => setTimeout(r, 8));
const sm = (t) => { t = Math.max(0, Math.min(1, t)); return t * t * (3 - 2 * t); };

export class Tunnels {
  constructor(scene, terrain) {
    this.T = terrain;
    terrain.tunnels = this;
    this.group = new THREE.Group();
    scene.add(this.group);
    this.mat = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide });
    this.face = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide });   // mynningarna (dagsljus)
    this.dem = new Map();
    this.wallMat = null;         // husens väggar: får hål där en tunnel går in (main.js)
    this.ver = 0;                // ändras när en tunnel kommit till
    this.st = new Stations(this);    // stationer under marken (stations.js)
    this.clear();
  }

  setTint(c) { this.face.color.copy(c); }

  clear() {
    this.list = []; this.cells = new Map(); this.ox = this.oz = 0; this.cuts = []; this.group.position.set(0, 0, 0);
    this.last = null; this.t = 0; this.seen = new Set(); this.passes = []; this.pcells = new Map(); this.gen = (this.gen || 0) + 1;
    this.st.clear(); this.dispose(); this.upload(null);
  }
  // Stationernas rör läggs in bland cellerna (de förra tas bort)
  index(L) {
    for (const [k, q] of this.cells) if (q.some((e) => e[0].st)) this.cells.set(k, q.filter((e) => !e[0].st));
    for (const t of L) this.addCells(t);
  }
  dispose() { for (const m of [...this.group.children]) { this.group.remove(m); m.geometry.dispose(); } }

  // Allt sparas i koordinater som inte flyttas: x här = världens x + ox
  shift(dx, dz) {
    this.ox += dx; this.oz += dz;
    this.group.position.set(-this.ox, 0, -this.oz);
    this.upload(this.lastPos);
  }

  // Nya tunnlar ur vägrutorna runt fordonet
  collect(pos) {
    const c = geo.worldToTile(14, pos.x, pos.z), sc = geo.tileSize(14) / 4096;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const k = (c.tx + dx) + '/' + (c.ty + dy), L = this.T.tunnelData.get(k), G = this.T.passData.get(k);
      if (G && !this.seen.has(G)) { this.seen.add(G); this.addPasses(G, c.tx + dx, c.ty + dy, sc); }
      if (!L || this.seen.has(L)) continue;
      this.seen.add(L);
      const o = geo.tileOrigin(14, c.tx + dx, c.ty + dy);
      const pts = (l, i0) => { const P = []; for (let i = i0; i + 1 < l.length; i += 2) P.push([o.x + l[i] * sc + this.ox, o.z + l[i + 1] * sc + this.oz]); return P; };
      for (const { l, a: ra, b: rb } of L) {
        const P = pts(l, 1);
        if (P.length < 2) continue;
        const a = P[0], b = P[P.length - 1], near = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]) < 5;
        if (this.list.some((t) => (t.code & 15) === (l[0] & 15) && ((near(t.A, a) && near(t.B, b)) || (near(t.A, b) && near(t.B, a))))) continue;
        const t = this.make(l[0], P, ra ? pts(ra, 0) : null, rb ? pts(rb, 0) : null);
        if (t) this.list.push(t);
      }
    }
  }

  // Korta passager genom hus: vägen är vanlig väg på marken, huset får bara en öppning med väggar och tak
  addPasses(G, tx, ty, sc) {
    const o = geo.tileOrigin(14, tx, ty);
    for (const l of G) {
      const P = [], c = l[0] & 15;
      for (let i = 1; i + 1 < l.length; i += 2) P.push([o.x + l[i] * sc + this.ox, o.z + l[i + 1] * sc + this.oz]);
      let L = 0;
      for (let i = 1; i < P.length; i++) L += Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]);
      if (P.length < 2 || L < 1 || L > 250) continue;
      const p = { P, hw: c === 8 ? 2.6 : Math.max(1.5, roadWidth(l[0]) / 2 + 0.6), H: c === 7 ? 3 : c === 8 ? 6 : 4.4, A: P[0], B: P[P.length - 1] };
      this.passes.push(p);
      for (let i = 0; i + 1 < P.length; i++) {
        const x0 = Math.floor((Math.min(P[i][0], P[i + 1][0]) - 26) / CELL), x1 = Math.floor((Math.max(P[i][0], P[i + 1][0]) + 26) / CELL), z0 = Math.floor((Math.min(P[i][1], P[i + 1][1]) - 26) / CELL), z1 = Math.floor((Math.max(P[i][1], P[i + 1][1]) + 26) / CELL);
        for (let a = x0; a <= x1; a++) for (let b = z0; b <= z1; b++) { const k = a + ',' + b, q = this.pcells.get(k); if (q) q.push([p, i]); else this.pcells.set(k, [[p, i]]); }
      }
    }
    this.last = null;
  }
  // Passagen går hela vägen ut ur huset, även där den är för kort i kartan (högst 22 m till åt varje håll)
  fitPass(p) {
    const n = p.P.length, B = this.B;
    for (const [i, j, a] of [[0, 1, p.A], [n - 1, n - 2, p.B]]) {
      const b = n === 2 ? (i ? p.A : p.B) : p.P[j], d = Math.hypot(a[0] - b[0], a[1] - b[1]) || 1, ux = (a[0] - b[0]) / d, uz = (a[1] - b[1]) / d;
      let e = 1;
      const inB = (s) => [0, -p.hw * 0.8, p.hw * 0.8].some((u) => B.hit(a[0] + ux * s + uz * u - this.ox, a[1] + uz * s - ux * u - this.oz) != null);
      if (B && inB(0.2)) { let s = 0.5; while (s < 22 && inB(s)) s += 0.5; if (s < 22) e = s + 1; }
      p.P[i] = [a[0] + ux * e, a[1] + uz * e];
    }
  }
  // Är (x, z) i höjden y i en passage genom ett hus?
  passAt(x, z, y) {
    if (!this.pcells.size) return false;
    const X = x + this.ox, Z = z + this.oz, C = this.pcells.get(Math.floor(X / CELL) + ',' + Math.floor(Z / CELL));
    if (!C) return false;
    for (const [p, i] of C) {
      const [ax, az] = p.P[i], ex = p.P[i + 1][0] - ax, ez = p.P[i + 1][1] - az, el = ex * ex + ez * ez || 1;
      let q = ((X - ax) * ex + (Z - az) * ez) / el;
      if ((q < 0 && i === 0) || (q > 1 && i === p.P.length - 2)) continue;
      q = Math.max(0, Math.min(1, q));
      if (Math.hypot(ax + ex * q - X, az + ez * q - Z) > p.hw) continue;
      const g = this.T.heightAt(x, z);
      return g == null || (y > g - 3 && y < g + p.H - 0.2);
    }
    return false;
  }
  // Väggar och tak i passagen, bara där huset är
  drawPass(p, quad, F) {
    const T = this.T, B = this.B;
    for (let i = 0; i + 1 < p.P.length; i++) {
      const [ax, az] = p.P[i], ex = p.P[i + 1][0] - ax, ez = p.P[i + 1][1] - az, L = Math.hypot(ex, ez);
      if (L < 0.1) continue;
      const m = Math.ceil(L / 1.5), nx = ez / L, nz = -ex / L;
      for (let k = 0; k < m; k++) {
        const v = (q, u, h) => { const x = ax + ex * q + nx * u, z = az + ez * q + nz * u; return [x, (T.heightAt(ax + ex * q - this.ox, az + ez * q - this.oz) || 0) + h, z]; };
        const q0 = k / m, q1 = (k + 1) / m, qm = (q0 + q1) / 2, inB = (u) => B && B.hit(ax + ex * qm + nx * u - this.ox, az + ez * qm + nz * u - this.oz) != null;
        if (!inB(0)) continue;
        quad(F, v(q0, -p.hw, p.H), v(q1, -p.hw, p.H), v(q1, p.hw, p.H), v(q0, p.hw, p.H), [0.4, 0.39, 0.37]);
        for (const s of [-1, 1]) if (inB(s * (p.hw + 0.5))) quad(F, v(q0, s * p.hw, -0.5), v(q1, s * p.hw, -0.5), v(q1, s * p.hw, p.H), v(q0, s * p.hw, p.H), [0.5, 0.48, 0.45]);
      }
    }
  }

  // Punkter ungefär var STEP m: rampen utanför A (0..pa), röret (pa..pb) och rampen utanför B (pb..n-1)
  make(code, P, ra, rb) {
    const len = (Q) => { let s = 0; for (let i = 1; i < Q.length; i++) s += Math.hypot(Q[i][0] - Q[i - 1][0], Q[i][1] - Q[i - 1][1]); return s; };
    const TL = len(P);
    if (TL < 0.5 || TL > 60000) return null;
    const X = [], Z = [];
    const sample = (Q) => {
      const L = len(Q), m = Math.max(1, Math.round(L / STEP));
      let k = 1, s0 = 0, sl = Math.hypot(Q[1][0] - Q[0][0], Q[1][1] - Q[0][1]);
      for (let i = X.length ? 1 : 0; i <= m; i++) {
        const s = L * i / m;
        while (k < Q.length - 1 && s > s0 + sl) { s0 += sl; k++; sl = Math.hypot(Q[k][0] - Q[k - 1][0], Q[k][1] - Q[k - 1][1]); }
        const f = sl ? Math.min(1, (s - s0) / sl) : 0;
        X.push(Q[k - 1][0] + (Q[k][0] - Q[k - 1][0]) * f); Z.push(Q[k - 1][1] + (Q[k][1] - Q[k - 1][1]) * f);
      }
    };
    // Utan känd väg utanför: rakt ut
    const ramp = (r, p, q) => {
      if (r && r.length && len([p, ...r]) > 8) return [p, ...r];
      const d = Math.hypot(p[0] - q[0], p[1] - q[1]) || 1;
      return [p, [p[0] + (p[0] - q[0]) / d * 14, p[1] + (p[1] - q[1]) / d * 14]];
    };
    if (ra) sample(ramp(ra, P[0], P[1]).reverse());
    const pa = ra ? X.length - 1 : 0;
    sample(P);
    const pb = X.length - 1;
    if (rb) sample(ramp(rb, P[P.length - 1], P[P.length - 2]));
    const n = X.length, x = Float64Array.from(X), z = Float64Array.from(Z), nx = new Float32Array(n), nz = new Float32Array(n), s = new Float64Array(n);
    for (let i = 0; i < n; i++) {                                     // normalen åt vänster (sett framåt)
      const a = Math.max(0, i - 1), b = Math.min(n - 1, i + 1), dx = x[b] - x[a], dz = z[b] - z[a], q = Math.hypot(dx, dz) || 1;
      nx[i] = dz / q; nz[i] = -dx / q;
      if (i) s[i] = s[i - 1] + Math.hypot(x[i] - x[i - 1], z[i] - z[i - 1]);
    }
    const c = code & 15, rail = c === 8, deep = Math.max(1, Math.min(4, (code >> 10) & 7));
    // Korta passager (genom ett hus) ligger i markhöjd, resten under marken
    const cover = ra && rb ? COVER * sm((TL - 50) / 80) : COVER;
    return { code, rail, L: TL, n, x, z, nx, nz, s, pa, pb, pa0: pa, pb0: pb, h: null, mA: !!ra, mB: !!rb, A: P[0], B: P[P.length - 1],
      hw: rail ? 2.9 : roadWidth(code) / 2 + 0.9, H: rail ? 6.4 : c === 7 ? 3.2 : 5.4, cover: cover + (cover > 7 ? (deep - 1) * 7 : 0), g: null, f: null, hA: null, hB: null };
  }

  // Höjden ur en grov höjdruta (räcker för marken över tunneln; samma för alla oavsett vad som laddats)
  async demTile(z, tx, ty) {
    const k = z + '/' + tx + '/' + ty;
    let p = this.dem.get(k);
    if (!p) {
      p = (async () => {
        let r = await fetch('tiles/dem/' + k + '.webp');                // samma höjddata som marken, annars reserven
        if (!r.ok) r = await fetch('tiles/terrain/' + k + '.png');
        if (!r.ok) throw new Error('höjd ' + r.status);
        const im = await createImageBitmap(await r.blob()), W = im.width, c = document.createElement('canvas');
        c.width = c.height = W;
        const g = c.getContext('2d', { willReadFrequently: true });
        g.drawImage(im, 0, 0); im.close();
        const px = g.getImageData(0, 0, W, W).data, h = new Float32Array(W * W);
        for (let i = 0; i < h.length; i++) h[i] = px[i * 4] * 256 + px[i * 4 + 1] + px[i * 4 + 2] / 256 - 32768;
        return { W, h };
      })();
      p.catch(() => this.dem.delete(k));
      this.dem.set(k, p);
      if (this.dem.size > 40) this.dem.delete(this.dem.keys().next().value);
    }
    return p;
  }

  // Bilvägarna kring (x, z) (egna koordinater): [ax, az, ex, ez, halva bredden]
  roadsNear(x, z, R) {
    const T = this.T, out = [], sc = geo.tileSize(14) / 4096, seen = new Set();
    for (const [u, v] of [[-R, -R], [R, -R], [-R, R], [R, R]]) {
      const c = geo.worldToTile(14, x - this.ox + u, z - this.oz + v), k = c.tx + '/' + c.ty, rd = T.roadData.get(k);
      if (!rd || seen.has(k)) continue;
      seen.add(k);
      const o = geo.tileOrigin(14, c.tx, c.ty), px = (x - this.ox - o.x) / sc, pz = (z - this.oz - o.z) / sc, r = R / sc;
      for (const l of rd) {
        const q = l[0] & 15;
        if (q === 7 || q === 8 || l[0] & 0x200) continue;            // inte stigar, spår och broar
        for (let i = 1; i + 3 < l.length; i += 2) {
          if (Math.min(l[i], l[i + 2]) > px + r || Math.max(l[i], l[i + 2]) < px - r || Math.min(l[i + 1], l[i + 3]) > pz + r || Math.max(l[i + 1], l[i + 3]) < pz - r) continue;
          out.push([o.x + l[i] * sc + this.ox, o.z + l[i + 1] * sc + this.oz, (l[i + 2] - l[i]) * sc, (l[i + 3] - l[i + 1]) * sc, roadWidth(l[0]) / 2]);
        }
      }
    }
    return out;
  }
  // Rampen börjar innanför en väg som korsar den, så att den vägen är hel (minst två steg ramp blir kvar)
  trim(t) {
    const R = [];
    if (t.mA) R.push(...this.roadsNear(t.x[t.pa], t.z[t.pa], 45));
    if (t.mB) R.push(...this.roadsNear(t.x[t.pb], t.z[t.pb], 45));
    if (!R.length) return;
    const cross = (i) => {
      const dx = t.nz[i], dz = -t.nx[i];
      return R.some(([ax, az, ex, ez, w]) => {
        const l = Math.hypot(ex, ez) || 1;
        if (Math.abs(ex * dx + ez * dz) / l > 0.75) return false;     // åt samma håll: samma väg
        const q = Math.max(0, Math.min(1, ((t.x[i] - ax) * ex + (t.z[i] - az) * ez) / (l * l)));
        return Math.hypot(ax + ex * q - t.x[i], az + ez * q - t.z[i]) < w + 3;
      });
    };
    let a = 0, b = t.n - 1;
    if (t.mA) for (let i = t.pa - 2; i >= 0; i--) if (cross(i)) { a = Math.min(i + 1, t.pa - 2); break; }
    if (t.mB) for (let i = t.pb + 2; i < t.n; i++) if (cross(i)) { b = Math.max(i - 1, t.pb + 2); break; }
    if (a <= 0 && b >= t.n - 1) return;
    a = Math.max(0, a);
    for (const k of ['x', 'z', 'nx', 'nz', 's']) t[k] = t[k].slice(a, b + 1);
    for (let i = t.s.length - 1; i >= 0; i--) t.s[i] -= t.s[0];
    t.n = b - a + 1; t.pa = t.pa0 = t.pa - a; t.pb = t.pb0 = t.pb - a;
  }
  // Taket: alltid under markytan, utom inne i ett hus. Är det för grunt för ett tak närmast mynningen fortsätter
  // den öppna skärningen inåt (pa/pb flyttas), men aldrig tvärs över en vanlig väg
  roofs(t) {
    const T = this.T, B = this.B, n = t.n, h = t.h || (t.h = new Float32Array(n)), low = t.rail ? 4.7 : t.H < 4 ? 2.4 : 2.9, shallow = new Uint8Array(n);
    t.pa = t.pa0; t.pb = t.pb0;
    for (let i = 0; i < n; i++) {
      h[i] = t.H;
      if (i < t.pa || i > t.pb) continue;
      let d = t.g[i] - t.f[i];
      if (d < t.H + 12 || i < t.pa0 + 10 || i > t.pb0 - 10) for (const u of [0, -t.hw, t.hw]) { const g = T.heightAt(t.x[i] + t.nx[i] * u - this.ox, t.z[i] + t.nz[i] * u - this.oz); if (g != null) d = Math.min(d, g - t.f[i]); }
      d -= 0.3;
      if (d >= t.H || (B && B.hit(t.x[i] - this.ox, t.z[i] - this.oz) != null)) continue;
      if (d < low) shallow[i] = 1;
      h[i] = Math.max(0.1, d);
    }
    const road = (i) => this.roadsNear(t.x[i], t.z[i], t.hw + 12).some(([ax, az, ex, ez, w]) => {
      if ((i < t.pa0 + 6 || i > t.pb0 - 6) && Math.abs(ex * t.nz[i] - ez * t.nx[i]) > 0.75 * Math.hypot(ex, ez)) return false;   // den egna vägen
      const q = Math.max(0, Math.min(1, ((t.x[i] - ax) * ex + (t.z[i] - az) * ez) / (ex * ex + ez * ez || 1)));
      return Math.hypot(ax + ex * q - t.x[i], az + ez * q - t.z[i]) < w + t.hw;
    });
    // (närmast mynningen är vägen den egna)
    while (t.pa < t.pb && shallow[t.pa] && (t.pa < t.pa0 + 2 || !road(t.pa))) t.pa++;
    while (t.pb > t.pa && shallow[t.pb] && (t.pb > t.pb0 - 2 || !road(t.pb))) t.pb--;
  }
  // Takets höjd över golvet vid läget q på biten i
  gone(t, i) { return !!t.h && i >= t.pa && i < t.pb && Math.min(t.h[i], t.h[i + 1]) < 0.5; }     // golvet når markytan: inget rör där
  hAt(t, i, q) { return t.h ? t.h[i] + (t.h[i + 1] - t.h[i]) * q : t.H; }

  async profile(t) {
    this.trim(t);
    const gen = this.gen, z = t.L > 20000 ? 11 : t.L > 8000 ? 12 : 13, n = t.n, g = new Float32Array(n);
    const at = async (x, zz) => {
      const q = geo.worldToTile(z, x - this.ox, zz - this.oz), d = await this.demTile(z, q.tx, q.ty), W = d.W;
      const fx = Math.max(0, Math.min(W - 1.001, q.u * W - 0.5)), fy = Math.max(0, Math.min(W - 1.001, q.v * W - 0.5)), i = Math.floor(fx), j = Math.floor(fy), a = fx - i, b = fy - j, k = j * W + i;
      return (d.h[k] * (1 - a) + d.h[k + 1] * a) * (1 - b) + (d.h[k + W] * (1 - a) + d.h[k + W + 1] * a) * b;
    };
    for (let i = 0; i < n; i++) {
      g[i] = await at(t.x[i], t.z[i]);
      if (i % 200 === 199) await breathe();
      if (gen !== this.gen) return;
    }
    if (gen !== this.gen) return;
    t.g = g; t.hA = g[0]; t.hB = g[n - 1];
    this.addCells(t);
    this.need = true;
  }
  addCells(t) {
    const n = t.n;
    for (let i = 0; i + 1 < n; i++) {
      const add = (k) => { const q = this.cells.get(k); if (q) q.push([t, i]); else this.cells.set(k, [[t, i]]); };
      const x0 = Math.floor((Math.min(t.x[i], t.x[i + 1]) - 14) / CELL), x1 = Math.floor((Math.max(t.x[i], t.x[i + 1]) + 14) / CELL);
      const z0 = Math.floor((Math.min(t.z[i], t.z[i + 1]) - 14) / CELL), z1 = Math.floor((Math.max(t.z[i], t.z[i + 1]) + 14) / CELL);
      for (let a = x0; a <= x1; a++) for (let b = z0; b <= z1; b++) add(a + ',' + b);
    }
  }

  // Rampens yttre ände ska ligga på den mark (eller bro) som visas där
  fitEnds(t) {
    const T = this.T;
    let ch = false;
    for (const [m, k, i] of [[t.mA, 'hA', 0], [t.mB, 'hB', t.n - 1]]) {
      if (!m) continue;
      const x = t.x[i] - this.ox, z = t.z[i] - this.oz;
      let h = T.meshHeight(x, z);
      if (h == null) continue;
      // (en bro som fortsätter utåt, inte en som bara korsar)
      const j = i ? i - 1 : 1, b = T.bridgeAt(x, z, h + 0.5), c = b != null && b > h ? T.bridgeAt(x + (t.x[i] - t.x[j]) * 1.6, z + (t.z[i] - t.z[j]) * 1.6, b + 0.3) : null;
      if (c != null) h = b;
      if (Math.abs(h - t[k]) > 0.08) { t[k] = h; ch = true; }
    }
    return ch;
  }

  // Golven i alla tunnlar på en gång. Tunnlar som möts delar en knut, och där är höjden densamma.
  solve() {
    const L = this.list.filter((t) => t.g), par = [], mem = [];
    const root = (a) => { while (par[a] !== a) a = par[a]; return a; };
    for (const t of L) { t.br = new Map(); t.pa = t.pa0; t.pb = t.pb0; }
    const node = (t, i) => { let k = t.br.get(i); if (k == null) { k = par.length; par.push(k); mem.push([t, i]); t.br.set(i, k); } return k; };
    // En ramp som slutar i en annan tunnels ramp (tätt mellan två tunnlar) går inte upp till marken emellan
    const outer = (u, k) => (u.mA && k < u.pa + 3) || (u.mB && k > u.pb - 3);
    const meets = (t, i) => L.some((u) => {
      if (u === t || u.rail !== t.rail) return false;
      for (let k = 0; k < u.n; k++) if (outer(u, k) && Math.abs(u.x[k] - t.x[i]) < 4 && Math.abs(u.z[k] - t.z[i]) < 4) return true;
      return false;
    });
    for (const t of L) { t.fA = t.mA && !meets(t, 0); t.fB = t.mB && !meets(t, t.n - 1); }
    for (const t of L) for (const [m, i] of [[t.fA, t.mA ? 0 : t.pa], [t.fB, t.mB ? t.n - 1 : t.pb]]) {
      if (m) continue;
      const a = node(t, i), ramp = i < t.pa || i > t.pb;
      for (const u of L) {
        if (u === t || u.rail !== t.rail) continue;
        let bd = 6, bk = -1;
        for (let k = ramp ? 0 : u.pa, e = ramp ? u.n - 1 : u.pb; k <= e; k++) { if (ramp && !outer(u, k)) continue; const d = Math.hypot(u.x[k] - t.x[i], u.z[k] - t.z[i]); if (d < bd) { bd = d; bk = k; } }
        if (bk < 0) continue;
        if (!u.mA && bk <= u.pa + 1) bk = u.pa; else if (!u.mB && bk >= u.pb - 1) bk = u.pb;
        const p = root(a), q = root(node(u, bk));
        if (p !== q) par[q] = p;
      }
    }
    // Rak linje mellan mynningarna (ett nät: varje knut är medelvärdet av grannarna, viktat med avståndet)
    const val = new Map(), adj = new Map();
    for (let k = 0; k < par.length; k++) if (root(k) === k) { val.set(k, null); adj.set(k, []); }
    for (const t of L) {
      const q = [...t.br].map(([i, k]) => [i, root(k)]).sort((a, b) => a[0] - b[0]);
      if (t.fA) q.unshift([0, -1, t.hA]);
      if (t.fB) q.push([t.n - 1, -1, t.hB]);
      t.kn = q;
      for (let j = 1; j < q.length; j++) {
        const a = q[j - 1], b = q[j], d = Math.max(1, t.s[b[0]] - t.s[a[0]]);
        if (a[1] >= 0) adj.get(a[1]).push([b, 1 / d]);
        if (b[1] >= 0) adj.get(b[1]).push([a, 1 / d]);
      }
    }
    const hOf = (q) => (q[1] < 0 ? q[2] : val.get(q[1]));
    for (let r = 0; r < 150; r++) for (const [k, A] of adj) {
      let s = 0, w = 0;
      for (const [q, c] of A) { const h = hOf(q); if (h != null) { s += h * c; w += c; } }
      if (w) val.set(k, s / w);
    }
    for (const t of L) {
      const { n, s, kn } = t, f = t.w1 = new Float32Array(n), lo = t.w2 = new Float32Array(n).fill(-1e9), m = t.m = new Float32Array(n);
      let j = 0;
      for (let i = 0; i < n; i++) {
        while (j < kn.length - 2 && i > kn[j + 1][0]) j++;
        const a = kn[j], b = kn[j + 1], ha = a && hOf(a), hb = b && hOf(b);
        let c = 1e9;
        if (ha != null && hb != null) c = ha + (hb - ha) * Math.max(0, Math.min(1, (s[i] - s[a[0]]) / Math.max(1, s[b[0]] - s[a[0]])));
        else if (ha != null || hb != null) c = ha != null ? ha : hb;
        f[i] = i < t.pa || i > t.pb ? c : Math.min(c, t.g[i] - t.cover);
        const e = Math.min(t.fA ? s[i] : 1e9, t.fB ? s[n - 1] - s[i] : 1e9);
        m[i] = i ? (s[i] - s[i - 1]) * (t.rail ? SLOPE_RAIL : e < 75 ? SLOPE_IN : SLOPE) : 0;
      }
      if (t.fA) { f[0] = Math.min(f[0], t.hA); lo[0] = t.hA; }
      if (t.fB) { f[n - 1] = Math.min(f[n - 1], t.hB); lo[n - 1] = t.hB; }
    }
    // Högst tillåten lutning, genom hela nätet: först nedåt (under marken), sedan uppåt (når mynningarna)
    const groups = new Map();
    mem.forEach((q, k) => { const r = root(k); if (groups.has(r)) groups.get(r).push(q); else groups.set(r, [q]); });
    for (const [w, sg] of [['w1', 1], ['w2', -1]]) for (let r = 0; r < 40; r++) {
      let ch = false;
      for (const t of L) {
        const f = t[w], m = t.m;
        for (let i = 1; i < t.n; i++) if ((f[i] - f[i - 1]) * sg > m[i] + 1e-3) f[i] = f[i - 1] + m[i] * sg;
        for (let i = t.n - 2; i >= 0; i--) if ((f[i] - f[i + 1]) * sg > m[i + 1] + 1e-3) f[i] = f[i + 1] + m[i + 1] * sg;
      }
      for (const G of groups.values()) {
        let v = sg * 1e9;
        for (const [t, i] of G) v = sg > 0 ? Math.min(v, t[w][i]) : Math.max(v, t[w][i]);
        for (const [t, i] of G) if (Math.abs(t[w][i] - v) > 0.01) { t[w][i] = v; ch = true; }
      }
      if (!ch) break;
    }
    for (const t of L) {
      const { n, s } = t, f = t.w1, c = new Float64Array(n + 1), out = new Float32Array(n);
      for (let i = 0; i < n; i++) f[i] = Math.max(f[i], t.w2[i]);
      // Går det inte ihop (för brant): felet tonas ut från mynningen
      const eA = t.fA ? t.hA - f[0] : 0, eB = t.fB ? t.hB - f[n - 1] : 0, R = Math.min(100, s[n - 1]);
      if (eA || eB) for (let i = 0; i < n; i++) f[i] += eA * (1 - sm(s[i] / R)) + eB * (1 - sm((s[n - 1] - s[i]) / R));
      // Mjuka övergångar (medelvärde över ±20 m, mindre nära knutar och ändar)
      for (let i = 0; i < n; i++) c[i + 1] = c[i] + f[i];
      const K = t.kn.map((q) => q[0]);
      for (let i = 0; i < n; i++) {
        let w = Math.min(4, i, n - 1 - i);
        for (const k of K) w = Math.min(w, Math.abs(i - k));
        out[i] = (c[i + w + 1] - c[i - w]) / (2 * w + 1);
      }
      t.f = out; t.w1 = t.w2 = t.m = null;
      this.roofs(t);
    }
    this.ver++;
  }

  update(pos, now) {
    this.lastPos = pos;
    if (now - this.t < 500) return;
    this.t = now;
    this.collect(pos);
    const px = pos.x + this.ox, pz = pos.z + this.oz;
    let near = false;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const t = this.list[i];
      let d = Infinity;
      for (let k = 0; k < t.n; k += 20) d = Math.min(d, Math.hypot(t.x[k] - px, t.z[k] - pz));
      t.d = Math.min(d, Math.hypot(t.B[0] - px, t.B[1] - pz));
      if (t.d < 2000 && !t.g && (!t.job || now > t.job)) { t.job = now + 20000; this.profile(t).catch(() => {}); }
      if (t.f && t.d < DRAW + 100) near = true;
    }
    if (this.need) { this.need = false; for (const t of this.list) if (t.g) this.fitEnds(t); this.solve(); this.last = null; near = this.list.some((t) => t.f && t.d < DRAW + 100); }
    const seenP = this.passes.some((p) => Math.hypot(p.P[0][0] - px, p.P[0][1] - pz) < 400);
    if (seenP) { near = true; const bn = this.B ? this.B.tiles.size + [...this.B.tiles.values()].filter((t) => t.state === 'ok').length * 100 : 0; if (bn !== this.bn) { this.bn = bn; this.last = null; } }
    if (!near) { if (this.group.children.length) { this.dispose(); this.cuts = []; this.upload(pos); } this.last = null; this.markChunks(); return; }
    let fit = false;
    for (const t of this.list) if (t.f && t.d < 1000 && this.fitEnds(t)) fit = true;
    if (fit && !this.busy) this.solve(); else if (fit) this.need = true;
    if (this.st.update(pos, now)) this.last = null;
    if (!this.busy && (fit || !this.last || Math.hypot(px - this.last[0], pz - this.last[1]) > 250)) { this.last = [px, pz]; this.build(px, pz); }
    else if (now - (this.cutT || 0) > 2000) {
      this.cutT = now;
      let ch = false;                                                 // marken har blivit finare: taket och nedfarterna efter den
      for (const t of this.list) if (t.f && t.d < 500 && !this.busy) {
        const a = t.pa, b = t.pb, h = t.h.slice();
        this.roofs(t);
        if (a !== t.pa || b !== t.pb || h.some((v, i) => Math.abs(v - t.h[i]) > 0.3)) ch = true;
      }
      if (ch) this.last = null;
      this.findCuts(px, pz);
    }
    this.upload(pos);
    this.markChunks();
    const W = this.wallMat;                              // (en gång: sedan kostar det nästan inget)
    if (W && this.cuts.length && !(W.defines && W.defines.TUNNEL_CUT)) { W.defines = { ...W.defines, TUNNEL_CUT: 1 }; W.needsUpdate = true; }
  }

  // Röret (i, åt sidan u) ligger i en annan tunnel (två spår bredvid varandra, en avfart): ingen vägg där
  open(t, i, u) {
    const a = Math.floor(i), b = Math.min(t.n - 1, a + 1), k = i - a, mix = (v) => v[a] + (v[b] - v[a]) * k;
    const q = this.near(mix(t.x) + mix(t.nx) * u, mix(t.z) + mix(t.nz) * u, mix(t.f) + 1, t, 0, t.rail);
    return q ? { f: q.f - mix(t.f), H: q.h, o: q.o } : null;
  }

  async build(px, pz) {
    this.busy = true;
    const gen = this.gen;
    try {
      const V = { p: [], c: [], i: [] }, F = { p: [], c: [], i: [] };
      const quad = (M, a, b, c, d, col) => {
        const n = M.p.length / 3;
        for (const q of [a, b, c, d]) { M.p.push(q[0], q[1], q[2]); M.c.push(col[0], col[1], col[2]); }
        M.i.push(n, n + 1, n + 2, n, n + 2, n + 3);
      };
      let t0 = performance.now();
      for (const t of this.list) if (t.f && t.d <= DRAW + 100) this.roofs(t);
      for (const t of this.list) {
        if (!t.f || t.d > DRAW + 100) continue;
        const { hw, H, rail, n } = t;
        const pt = (i, u, h) => [t.x[i] + t.nx[i] * u, t.f[i] + h, t.z[i] + t.nz[i] * u];
        const strip = (i, u0, h0, u1, h1, col, M = V) => { if (M === F) { h0 += 0.04; h1 += 0.04; } quad(M, pt(i, u0, h0), pt(i + 1, u0, h0), pt(i + 1, u1, h1), pt(i, u1, h1), col); };
        const part = (i, a, b, u, h0, h1, col) => {
          const A = pt(i, u, 0), B = pt(i + 1, u, 0), p = (k, y) => [A[0] + (B[0] - A[0]) * k, A[1] + (B[1] - A[1]) * k + Math.min(y, this.hAt(t, i, k)), A[2] + (B[2] - A[2]) * k];
          quad(V, p(a, h0), p(b, h0), p(b, h1), p(a, h1), col);
        };
        const marks = (i, M) => {
          if (rail) for (const s of [-0.72, 0.72]) { strip(i, s - 0.05, 0.14, s + 0.05, 0.14, [0.62, 0.6, 0.58], M); strip(i, s - 0.05, 0, s - 0.05, 0.14, [0.3, 0.25, 0.22], M); strip(i, s + 0.05, 0, s + 0.05, 0.14, [0.3, 0.25, 0.22], M); }
          else if ((t.code & 15) < 5) {
            for (const s of [-1, 1]) strip(i, s * (hw - 0.75) - 0.06, 0.02, s * (hw - 0.75) + 0.06, 0.02, [0.8, 0.8, 0.8], M);
            if (i % 2 && (t.code >> 8 & 1 ? hw > 4 : true)) strip(i, -0.06, 0.02, 0.06, 0.02, [0.8, 0.8, 0.8], M);
          }
        };
        const ground = (i, u) => { const p = pt(i, u, 0), h = this.T.heightAt(p[0] - this.ox, p[2] - this.oz); return h == null ? 0 : h - p[1]; };
        const inR = (i) => Math.hypot(t.x[i] - px, t.z[i] - pz) < DRAW;
        for (let i = 0; i + 1 < n; i++) {
          if (!inR(i)) continue;
          if (performance.now() - t0 > 2.5) { await breathe(); if (gen !== this.gen) return; t0 = performance.now(); }
          if (i < t.pa || i >= t.pb) {                                // rampen: vägbana och sidor upp (eller ner) till marken
            for (let k = 0; k < 4; k++) {
              const u0 = -hw + hw * k / 2, u1 = u0 + hw / 2, v = (j, u) => { const p = pt(j, u, 0), h = this.T.heightAt(p[0] - this.ox, p[2] - this.oz); if (h != null) p[1] = this.blend(t, t.s[j], p[1], h) + 0.03; return p; };
              quad(F, v(i, u0), v(i + 1, u0), v(i + 1, u1), v(i, u1), rail ? [0.36, 0.33, 0.31] : [0.3, 0.3, 0.31]);
            }
            marks(i, F);
            for (const s of [-1, 1]) {
              if (this.open(t, i + 0.5, s * (hw + 0.3))) continue;
              const g0 = ground(i, s * (hw + 0.4)), g1 = ground(i + 1, s * (hw + 0.4)), lip = Math.max(g0, g1) > 0.5 ? 0.25 : 0.03;
              if (Math.abs(g0) > 20 || Math.abs(g1) > 20) continue;
              quad(F, pt(i, s * hw, 0), pt(i + 1, s * hw, 0), pt(i + 1, s * hw, g1 + lip), pt(i, s * hw, g0 + lip), [0.55, 0.54, 0.52]);
              quad(F, pt(i, s * hw, g0 + lip), pt(i + 1, s * hw, g1 + lip), pt(i + 1, s * (hw + 0.5), g1 + lip), pt(i, s * (hw + 0.5), g0 + lip), [0.6, 0.59, 0.57]);
            }
            continue;
          }
          if (this.gone(t, i)) continue;
          const g = i & 1 ? 0.015 : 0;                                // fogar mellan elementen
          strip(i, -hw, 0, hw, 0, rail ? [0.23, 0.21, 0.2] : [0.2, 0.2, 0.21]);
          const h0 = t.h[i], h1 = t.h[i + 1];
          quad(V, pt(i, -hw, h0), pt(i + 1, -hw, h1), pt(i + 1, hw, h1), pt(i, hw, h0), [0.24 + g, 0.24 + g, 0.24 + g]);
          for (const s of [-1, 1]) {
            const u = s * (hw + 0.3), wall = (a, b) => {
              part(i, a, b, s * hw, 0, 1.1, [0.36 + g, 0.36 + g, 0.36 + g]);
              part(i, a, b, s * hw, 1.1, H - 1.2, [0.52 + g, 0.51 + g, 0.48 + g]);
              part(i, a, b, s * hw, H - 1.2, H, [0.34 + g, 0.33 + g, 0.31 + g]);
            };
            if (!this.open(t, i, u) && !this.open(t, i + 0.5, u) && !this.open(t, i + 1, u)) wall(0, 1);
            else for (let k = 0; k < 5; k++) {
              const a = k / 5, b = (k + 1) / 5, q = this.open(t, i + (a + b) / 2, u);
              if (!q) { wall(a, b); continue; }
              // Den andra tunneln ligger lite högre eller lägre: kant och överkant där emellan
              if (q.f > 0.05) part(i, a, b, s * hw, -0.1, q.f + 0.1, [0.36, 0.36, 0.36]);
              if (!q.o && q.f + q.H < H - 0.05) part(i, a, b, s * hw, q.f + q.H - 0.1, H, [0.34, 0.33, 0.31]);
            }
          }
          if (i % 2 === 0) for (const s of rail ? [0] : [-0.45, 0.45]) quad(V, pt(i, s * hw - 0.14, h0 - 0.04), pt(i + 1, s * hw - 0.14, h1 - 0.04), pt(i + 1, s * hw + 0.14, h1 - 0.04), pt(i, s * hw + 0.14, h0 - 0.04), [1, 0.94, 0.78]);
          marks(i, V);
        }
        // Mynningen: en betongram runt öppningen
        for (const [i, dir, mouth] of [[t.pa, 1, t.mA || t.pa > t.pa0], [t.pb, -1, t.mB || t.pb < t.pb0]]) {
          if (!inR(i) || (mouth && t.pa === t.pb)) continue;
          const H = t.h[i];
          if (!mouth) {                                               // fortsätter i en annan tunnel: vägg bara där den är smalare
            const nu = Math.ceil(hw * 4), D = 0.5 / Math.max(1, Math.hypot(t.x[i] - t.x[i + dir], t.z[i] - t.z[i + dir]));
            const ex = (t.x[i] - t.x[i + dir]) * D, ez = (t.z[i] - t.z[i + dir]) * D;
            for (let k = 0; k < nu; k++) {
              const u0 = -hw + 2 * hw * k / nu, u1 = -hw + 2 * hw * (k + 1) / nu, um = (u0 + u1) / 2;
              if (!this.near(t.x[i] + t.nx[i] * um + ex, t.z[i] + t.nz[i] * um + ez, t.f[i] + 1, t, 1.5, rail)) quad(V, pt(i, u0, 0), pt(i, u1, 0), pt(i, u1, H), pt(i, u0, H), [0.45, 0.44, 0.42]);
            }
            continue;
          }
          const col = [0.6, 0.59, 0.57], dk = [0.45, 0.44, 0.43], w = 1.1, tx = -t.nz[i] * dir, tz = t.nx[i] * dir;
          const q = (u, h, d) => [t.x[i] + t.nx[i] * u - tx * d, t.f[i] + h, t.z[i] + t.nz[i] * u - tz * d];
          const blk = (u0, u1, h0, h1) => {
            quad(F, q(u0, h0, 0.6), q(u1, h0, 0.6), q(u1, h1, 0.6), q(u0, h1, 0.6), col);
            quad(F, q(u0, h1, 0.6), q(u1, h1, 0.6), q(u1, h1, -0.6), q(u0, h1, -0.6), col);
            quad(F, q(u0, h0, 0.6), q(u1, h0, 0.6), q(u1, h0, -0.6), q(u0, h0, -0.6), dk);
            for (const u of [u0, u1]) quad(F, q(u, h0, 0.6), q(u, h0, -0.6), q(u, h1, -0.6), q(u, h1, 0.6), dk);
          };
          const sL = this.open(t, i + dir, -(hw + 0.3)), sR = this.open(t, i + dir, hw + 0.3);
          if (!sL) blk(-hw - w, -hw, -1.5, H);
          if (!sR) blk(hw, hw + w, -1.5, H);
          // Muren ovanför går precis upp till marken bakom (utom på ett hus)
          const top = this.B && this.B.hit(t.x[i] - this.ox, t.z[i] - this.oz) != null ? 1.1 : Math.max(0.35, Math.min(18, Math.max(ground(i, -hw), ground(i, 0), ground(i, hw)) + 0.3 - H));
          blk(sL ? -hw : -hw - w, sR ? hw : hw + w, H, H + top);
        }
      }
      for (const t of this.st.tubes) {
        if (t.d > DRAW) continue;
        this.st.draw(t, V, F, quad);
        if (performance.now() - t0 > 2.5) { await breathe(); if (gen !== this.gen) return; t0 = performance.now(); }
      }
      const plates = this.st.signs(px, pz, quad, F);
      for (const p of this.passes) if (Math.hypot(p.P[0][0] - px, p.P[0][1] - pz) < 400) { this.fitPass(p); this.drawPass(p, quad, F); }
      if (performance.now() - t0 > 4) { await breathe(); if (gen !== this.gen) return; }
      this.dispose();
      for (const m of plates) this.group.add(m);
      for (const [M, mat] of [[V, this.mat], [F, this.face]]) {
        if (!M.i.length) continue;
        const g = new THREE.BufferGeometry();
        for (let k = 0; k < M.p.length; k += 3) { M.p[k] -= px; M.p[k + 2] -= pz; }
        g.setAttribute('position', new THREE.Float32BufferAttribute(M.p, 3));
        g.setAttribute('color', new THREE.Float32BufferAttribute(M.c, 3));
        g.setIndex(M.i);
        const me = new THREE.Mesh(g, mat);
        me.position.set(px, 0, pz);
        this.group.add(me);
      }
      this.findCuts(px, pz);
      this.upload(this.lastPos);
    } finally { this.busy = false; }
  }

  // Bitar av rören där marken ligger inne i dem: där klipps marken bort
  findCuts(px, pz) {
    const out = [], T = this.T, K = 5;
    for (const t of [...this.list, ...this.st.tubes]) {
      if (!t.f || t.d > DRAW) continue;
      const hit = (i) => {
        for (const u of [0, -t.hw, t.hw]) {
          const h = T.heightAt(t.x[i] + t.nx[i] * u - this.ox, t.z[i] + t.nz[i] * u - this.oz);
          if (h != null && h > t.f[i] - 1 && h < t.f[i] + (t.h ? t.h[i] : t.H) + 2) return true;
        }
        return false;
      };
      const inR = (i) => Math.hypot(t.x[i] - px, t.z[i] - pz) < DRAW;
      const h = new Uint8Array(t.n);
      for (let i = t.pa; i <= t.pb; i++) if (inR(i)) h[i] = hit(i) ? 1 : 0;
      const add = (i, j, H) => out.push([t.x[i], t.f[i], t.z[i], t.hw, t.x[j], t.f[j], t.z[j], H]);
      for (let i = t.pa, j; i < t.pb; i = j) {
        let any = false, top = t.H;
        for (j = i; ; j++) { any = any || h[j]; if (t.h) top = Math.min(top, t.h[j]); if (j >= t.pb || j - i >= (top < t.H ? 2 : K)) break; }
        if (any && top >= 0.5) add(i, j, top < t.H ? top - 0.1 : top);
      }
      for (const [a, b] of [[0, t.pa], [t.pb, t.n - 1]]) for (let i = a; i < b; i += 2) if (inR(i)) add(i, Math.min(b, i + 2), 30);   // rampen: allt ovanför bort
    }
    // Passagerna: bara husens väggar klipps (negativ höjd, se headlight.js)
    for (const p of this.passes) if (Math.hypot(p.P[0][0] - px, p.P[0][1] - pz) < 400) for (let i = 0; i + 1 < p.P.length; i++) {
      const [a, b] = [p.P[i], p.P[i + 1]], ha = T.heightAt(a[0] - this.ox, a[1] - this.oz), hb = T.heightAt(b[0] - this.ox, b[1] - this.oz);
      if (ha != null && hb != null) out.push([a[0], ha, a[1], p.hw, b[0], hb, b[1], -p.H]);
    }
    this.cuts = out;
  }

  // De närmaste till shadern
  upload(pos) {
    const U = tunnelUniforms, ox = this.ox, oz = this.oz;
    let L = this.cuts;
    if (pos && L.length > TUNNEL_MAX) {
      const d = (c) => Math.hypot((c[0] + c[4]) / 2 - ox - pos.x, (c[2] + c[6]) / 2 - oz - pos.z);
      L = L.map((c) => [d(c), c]).sort((a, b) => a[0] - b[0]).slice(0, TUNNEL_MAX).map((q) => q[1]);
    }
    L.forEach((c, i) => { U.uTunA.value[i].set(c[0] - ox, c[1], c[2] - oz, c[3]); U.uTunB.value[i].set(c[4] - ox, c[5], c[6] - oz, c[7]); });
    U.uTunN.value = L.length;
    this.used = L;
  }

  // Bara markens rutor vid en mynning får shadern som klipper (resten behåller den snabba)
  markChunks() {
    const L = this.used || [];
    for (const ch of this.T.chunks.values()) {
      const m = ch.mesh && ch.mesh.material;
      if (!m || Array.isArray(m)) continue;
      let on = false;
      if (L.length) {
        const g = ch.mesh.geometry;
        if (!g.boundingSphere) g.computeBoundingSphere();
        if (!g.boundingSphere) continue;
        const s = g.boundingSphere, x = s.center.x + ch.mesh.position.x + this.ox, z = s.center.z + ch.mesh.position.z + this.oz;
        on = L.some((c) => Math.hypot(c[0] - x, c[2] - z) < s.radius + 30);
      }
      if (on && !(m.defines && m.defines.TUNNEL_CUT)) { m.defines = { ...m.defines, TUNNEL_CUT: 1 }; m.needsUpdate = true; }
    }
  }

  // Tunneln vid (x, z) (egna koordinater) i höjden y: { t, f, lat, s } eller null. skip: inte den
  near(x, z, y, skip, extra = 0, rail = null) {
    const C = this.cells.get(Math.floor(x / CELL) + ',' + Math.floor(z / CELL));
    if (!C) return null;
    let best = null, bd = Infinity;
    for (const [t, i] of C) {
      if (t === skip || !t.f || this.gone(t, i) || (rail != null && (t.rail || !!t.st) !== (rail || !!(skip && skip.st)))) continue;
      const o = i < t.pa || i >= t.pb;                               // rampen utanför mynningen
      const ax = t.x[i], az = t.z[i], ex = t.x[i + 1] - ax, ez = t.z[i + 1] - az, el = ex * ex + ez * ez || 1;
      let q = ((x - ax) * ex + (z - az) * ez) / el;
      if (t.hard && ((q < 0 && i === 0) || (q > 1 && i === t.n - 2))) continue;
      if ((q < 0 && ((i === 0 && t.mA) || i === t.pa && t.mA)) || (q > 1 && ((i === t.n - 2 && t.mB) || i === t.pb - 1 && t.mB))) continue;
      if ((q < 0 && i < 4 && t.mA && this.past(t, 0, 1, x, z)) || (q > 1 && i > t.n - 6 && t.mB && this.past(t, t.n - 1, -1, x, z))) continue;
      q = Math.max(0, Math.min(1, q));
      const lat = Math.hypot(ax + ex * q - x, az + ez * q - z);
      if (lat > t.hw + extra) continue;
      const f = t.f[i] + (t.f[i + 1] - t.f[i]) * q;
      const h = o ? t.H : this.hAt(t, i, q);
      if (y != null && (y < f - 3 || y > f + h - 0.3)) continue;
      const d = (y == null ? 0 : Math.abs(y - f)) * 4 + lat / t.hw;
      if (d < bd) { bd = d; best = { t, f, h, lat, i, o, s: t.s[i] + (t.s[i + 1] - t.s[i]) * q }; }
    }
    return best;
  }

  // Rampens yttersta metrar går över i marken: s = läget längs tunneln
  blend(t, s, f, g) {
    const d = Math.min(t.fA ? s : 99, t.fB ? t.s[t.n - 1] - s : 99);
    if (t.st) return d >= 1 ? f : f + (g - f) * (1 - d);
    return d >= 8 ? f : f + Math.max(-1, Math.min(1, g - f)) * (1 - sm(d / 8));
  }
  // Är punkten utanför rampens yttre ände?
  past(t, i, d, x, z) { return (x - t.x[i]) * (t.x[i] - t.x[i + d]) + (z - t.z[i]) * (t.z[i] - t.z[i + d]) > 0; }

  // Golvets höjd för den som är i höjden y vid (x, z), annars null
  floorAt(x, z, y) {
    if (y == null || !this.cells.size) return null;
    const q = this.near(x + this.ox, z + this.oz, y);
    if (!q) return null;
    const g = q.o ? this.T.heightAt(x, z) : null;
    return g != null ? this.blend(q.t, q.s, q.f, g) : q.f;
  }
  // Marken g vid (x, z) där en ramp eller ett rör skär den: rampens golv, eller rörets tak. Annars null
  openAt(x, z, g) {
    if (!this.cells.size) return null;
    x += this.ox; z += this.oz;
    const C = this.cells.get(Math.floor(x / CELL) + ',' + Math.floor(z / CELL));
    if (!C) return null;
    let r = null, bl = Infinity;
    for (const [t, i] of C) {
      if (!t.f || this.gone(t, i)) continue;
      const ax = t.x[i], az = t.z[i], ex = t.x[i + 1] - ax, ez = t.z[i + 1] - az, el = ex * ex + ez * ez || 1, q = ((x - ax) * ex + (z - az) * ez) / el;
      const o = i < t.pa || i >= t.pb, sl = i === t.pa || i === t.pb - 1 || i === 0 || i === t.n - 2 ? 0.001 : 0.3;
      if (q < -sl || q > 1 + sl) continue;
      const lat = Math.abs((x - ax) * ez - (z - az) * ex) / Math.sqrt(el);
      if (lat > t.hw) continue;
      const f = t.f[i] + (t.f[i + 1] - t.f[i]) * Math.max(0, Math.min(1, q));
      if (o) { if (g > f - 4 && lat < bl) { bl = lat; r = this.blend(t, t.s[i] + (t.s[i + 1] - t.s[i]) * q, f, g); } } else if (bl === Infinity && g > f - 1 && g < f + this.hAt(t, i, Math.max(0, Math.min(1, q)))) r = Math.max(r == null ? -1e9 : r, f + t.H);
    }
    return r;
  }
  ceilAt(x, z, y) {
    if (y == null || !this.cells.size) return null;
    const q = this.near(x + this.ox, z + this.oz, y);
    return q && !q.o ? q.f + q.h : null;
  }

  // Går en tunnel med taket över höjden y under rutan?
  under(x0, z0, x1, z1, y) {
    if (!this.cells.size) return false;
    x0 += this.ox; x1 += this.ox; z0 += this.oz; z1 += this.oz;
    for (let a = Math.floor(x0 / CELL); a <= Math.floor(x1 / CELL); a++) for (let b = Math.floor(z0 / CELL); b <= Math.floor(z1 / CELL); b++) {
      for (const [t, i] of this.cells.get(a + ',' + b) || []) if (t.f && t.f[i] + t.H > y - 0.1 && t.x[i] > x0 - t.hw && t.x[i] < x1 + t.hw && t.z[i] > z0 - t.hw && t.z[i] < z1 + t.hw) return true;
    }
    return false;
  }

  // Är (x, z) i en tunnelvägg, eller i jorden utanför den, i höjden y?
  wallAt(x, z, y) {
    if (!this.cells.size) return false;
    const X = x + this.ox, Z = z + this.oz, b = this.near(X, Z, y, null, 4);
    if (!b || b.lat <= b.t.hw || this.near(X, Z, y)) return false;
    if (b.t.st && b.o && b.lat < b.t.hw + 0.3) return true;         // räcket runt en stationstrappa
    const g = this.T.heightAt(x, z), deep = g != null && g > y + 0.8;
    return deep || (!b.o && b.lat < b.t.hw + 0.8 && y > b.f - 1);
  }

  // Plats för ett fordon i tunneln vid (x, z, y): golvet, minst r m från väggarna. null = ingen tunnel där
  place(x, z, y, r) {
    const q = y == null || !this.cells.size ? null : this.near(x + this.ox, z + this.oz, y + 0.3);
    if (!q) return null;
    const t = q.t, a = q.i, m = Math.max(0, t.hw - r);
    if (q.lat > m) {
      const L = Math.hypot(t.x[a + 1] - t.x[a], t.z[a + 1] - t.z[a]) || 1, k = Math.max(0, Math.min(1, (q.s - t.s[a]) / L)), cx = t.x[a] + (t.x[a + 1] - t.x[a]) * k - this.ox, cz = t.z[a] + (t.z[a + 1] - t.z[a]) * k - this.oz;
      x = cx + (x - cx) * m / q.lat; z = cz + (z - cz) * m / q.lat;
    }
    const f = this.floorAt(x, z, y + 0.3);
    return f == null ? null : { x, y: f, z };
  }

  // Kameran 'to' för den som är i en tunnel vid 'from': dras in så att den inte går genom väggar och tak
  keep(from, to) {
    if (this.floorAt(from.x, from.z, from.y) == null) return false;
    const x = from.x, z = from.z, y = from.y + 1.6, dx = to.x - x, dy = to.y - y, dz = to.z - z, L = Math.hypot(dx, dy, dz) || 1;
    let ok = 0.3;
    for (let d = 0.4; d <= L; d += 0.4) {
      const px = x + dx * d / L, py = y + dy * d / L, pz = z + dz * d / L, q = this.near(px + this.ox, pz + this.oz, py, null);
      if (q ? q.lat > q.t.hw - 0.3 || py < q.f + 0.4 || (!q.o && py > q.f + q.h - 0.5) : this.solid(px, py, pz)) break;
      ok = d;
    }
    to.set(x + dx * ok / L, y + dy * ok / L, z + dz * ok / L);
    return true;
  }
  solid(x, y, z) {
    if (this.near(x + this.ox, z + this.oz, y - 0.8) || this.wallAt(x, z, y)) return true;    // taket, väggen
    let g = this.T.heightAt(x, z);
    if (g == null) return false;
    const o = this.openAt(x, z, g);
    if (o != null) g = o;
    return y < g + 0.6;
  }

  // Närmaste spår i en tunnel inom R m (för tågen)
  railNear(x, z, R) {
    if (!this.cells.size) return null;
    x += this.ox; z += this.oz;
    let best = null, bd = R;
    const seen = new Set();
    for (let a = Math.floor((x - R) / CELL); a <= Math.floor((x + R) / CELL); a++) for (let b = Math.floor((z - R) / CELL); b <= Math.floor((z + R) / CELL); b++) {
      for (const [t, i] of this.cells.get(a + ',' + b) || []) {
        if (!t.rail || !t.f) continue;
        const ax = t.x[i], az = t.z[i], ex = t.x[i + 1] - ax, ez = t.z[i + 1] - az, el = ex * ex + ez * ez || 1;
        const q = Math.max(0, Math.min(1, ((x - ax) * ex + (z - az) * ez) / el)), qx = ax + ex * q, qz = az + ez * q, d = Math.hypot(qx - x, qz - z);
        if (d < bd) { bd = d; const L = Math.sqrt(el); best = { x: qx - this.ox, z: qz - this.oz, tx: ex / L, tz: ez / L, d, tun: t.f[i] + (t.f[i + 1] - t.f[i]) * q }; }
      }
    }
    return best;
  }
}
