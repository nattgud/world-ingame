/*
 * tunnels.js – Tunnlar för vägar och tåg.
 *
 * Vägrutan (api/vagar) har tunnlarna för sig (t), hela från mynning till mynning även när de går genom flera
 * rutor. Golvet går från mynning till mynning men minst COVER m under marken på vägen, med högst SLOPE lutning
 * (tunnlar under en stad eller ett sund dyker alltså ner). Runt fordonet ritas ett rör med golv, väggar, tak
 * och lampor. Där marken ligger inne i röret (mynningen) klipps den bort i markens shader (headlight.js).
 * Fysiken: terrain.surfaceAt ger golvet för den som är inne i röret, och väggarna är väggar (wallAt).
 */
import * as THREE from '../../lib/three/three.module.js';
import { geo } from './geo.js';
import { roadWidth } from './roadmesh.js';
import { tunnelUniforms, TUNNEL_MAX } from './headlight.js';

const STEP = 5;              // m mellan tvärsnitten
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
    this.ver = 0;                // ändras när en tunnel kommit till
    this.clear();
  }

  setTint(c) { this.face.color.copy(c); }

  clear() {
    this.list = []; this.cells = new Map(); this.ox = this.oz = 0; this.cuts = []; this.group.position.set(0, 0, 0);
    this.last = null; this.t = 0; this.seen = new Set(); this.gen = (this.gen || 0) + 1;
    this.dispose(); this.upload(null);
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
      const k = (c.tx + dx) + '/' + (c.ty + dy), L = this.T.tunnelData.get(k);
      if (!L || this.seen.has(L)) continue;
      this.seen.add(L);
      const o = geo.tileOrigin(14, c.tx + dx, c.ty + dy);
      for (const l of L) {
        const P = [];
        for (let i = 1; i + 1 < l.length; i += 2) P.push([o.x + l[i] * sc + this.ox, o.z + l[i + 1] * sc + this.oz]);
        const a = P[0], b = P[P.length - 1], near = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]) < 5;
        if (this.list.some((t) => (t.code & 15) === (l[0] & 15) && ((near(t.A, a) && near(t.B, b)) || (near(t.A, b) && near(t.B, a))))) continue;
        const t = this.make(l[0], P);
        if (t) this.list.push(t);
      }
    }
  }

  // Punkter var STEP m längs linjen med riktning
  make(code, P) {
    let L = 0;
    for (let i = 1; i < P.length; i++) L += Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]);
    if (L < 10 || L > 60000) return null;
    const n = Math.max(2, Math.round(L / STEP)) + 1, x = new Float64Array(n), z = new Float64Array(n), nx = new Float32Array(n), nz = new Float32Array(n);
    let k = 1, s0 = 0, sl = Math.hypot(P[1][0] - P[0][0], P[1][1] - P[0][1]);
    for (let i = 0; i < n; i++) {
      const s = L * i / (n - 1);
      while (k < P.length - 1 && s > s0 + sl) { s0 += sl; k++; sl = Math.hypot(P[k][0] - P[k - 1][0], P[k][1] - P[k - 1][1]); }
      const f = sl ? Math.min(1, (s - s0) / sl) : 0;
      x[i] = P[k - 1][0] + (P[k][0] - P[k - 1][0]) * f; z[i] = P[k - 1][1] + (P[k][1] - P[k - 1][1]) * f;
    }
    for (let i = 0; i < n; i++) {                                     // normalen åt vänster (sett framåt)
      const a = Math.max(0, i - 1), b = Math.min(n - 1, i + 1), dx = x[b] - x[a], dz = z[b] - z[a], q = Math.hypot(dx, dz) || 1;
      nx[i] = dz / q; nz[i] = -dx / q;
    }
    const rail = (code & 15) === 8;
    return { code, rail, L, n, x, z, nx, nz, A: P[0], B: P[P.length - 1], hw: rail ? 2.9 : roadWidth(code) / 2 + 0.9, H: rail ? 6.4 : 5.4, base: null, f: null, dA: 0, dB: 0 };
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

  async profile(t) {
    const gen = this.gen, z = t.L > 20000 ? 11 : t.L > 8000 ? 12 : 13, n = t.n, g = new Float32Array(n), ds = t.L / (n - 1);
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
    // Mynningarnas höjd: en bit utanför
    const e = n - 1, hA = await at(t.x[0] + t.nz[0] * 6, t.z[0] - t.nx[0] * 6), hB = await at(t.x[e] - t.nz[e] * 6, t.z[e] + t.nx[e] * 6);
    if (gen !== this.gen) return;
    const m = (t.rail ? 0.025 : 0.055) * ds, f = new Float32Array(n);
    for (let i = 0; i < n; i++) f[i] = Math.min(hA + (hB - hA) * i / e, g[i] - COVER);
    for (let i = 1; i < n; i++) f[i] = Math.min(f[i], f[i - 1] + m);
    for (let i = e - 1; i >= 0; i--) f[i] = Math.min(f[i], f[i + 1] + m);
    for (let i = 0; i < n; i++) f[i] = Math.max(f[i], hA - m * i, hB - m * (e - i));
    f[0] = hA; f[e] = hB;
    // Mjuka övergångar (medelvärde över ±30 m, mindre nära mynningarna)
    const c = new Float64Array(n + 1), out = new Float32Array(n);
    for (let i = 0; i < n; i++) c[i + 1] = c[i] + f[i];
    for (let i = 0; i < n; i++) { const w = Math.min(6, i, e - i); out[i] = (c[i + w + 1] - c[i - w]) / (2 * w + 1); }
    t.hA = hA; t.hB = hB; t.base = out; t.f = out.slice();
    for (let i = 0; i + 1 < n; i++) {
      const add = (k) => { const q = this.cells.get(k); if (q) q.push([t, i]); else this.cells.set(k, [[t, i]]); };
      const x0 = Math.floor((Math.min(t.x[i], t.x[i + 1]) - 9) / CELL), x1 = Math.floor((Math.max(t.x[i], t.x[i + 1]) + 9) / CELL);
      const z0 = Math.floor((Math.min(t.z[i], t.z[i + 1]) - 9) / CELL), z1 = Math.floor((Math.max(t.z[i], t.z[i + 1]) + 9) / CELL);
      for (let a = x0; a <= x1; a++) for (let b = z0; b <= z1; b++) add(a + ',' + b);
    }
    this.ver++;
    this.last = null;                                    // rita
  }

  // Mynningarna rättas efter den finaste marken (vägen där är utjämnad): felet tonas bort över 150 m
  fitEnds(t) {
    const e = t.n - 1, T = this.T;
    const hA = T.meshHeight(t.x[0] + t.nz[0] * 3 - this.ox, t.z[0] - t.nx[0] * 3 - this.oz), hB = T.meshHeight(t.x[e] - t.nz[e] * 3 - this.ox, t.z[e] + t.nx[e] * 3 - this.oz);
    const dA = hA == null ? t.dA : hA - t.hA, dB = hB == null ? t.dB : hB - t.hB;
    if (Math.abs(dA - t.dA) < 0.08 && Math.abs(dB - t.dB) < 0.08) return false;
    t.dA = dA; t.dB = dB;
    const ds = t.L / e, R = Math.min(150, t.L);
    for (let i = 0; i <= e; i++) t.f[i] = t.base[i] + dA * (1 - sm(i * ds / R)) + dB * (1 - sm((e - i) * ds / R));
    return true;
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
      if (t.d < 2000 && !t.f && (!t.job || now > t.job)) { t.job = now + 20000; this.profile(t).catch(() => {}); }
      if (t.f && t.d < DRAW + 100) near = true;
    }
    if (!near) { if (this.group.children.length) { this.dispose(); this.cuts = []; this.upload(pos); } this.last = null; this.markChunks(); return; }
    let fit = false;
    for (const t of this.list) if (t.f && t.d < 1000 && this.fitEnds(t)) fit = true;
    if (!this.busy && (fit || !this.last || Math.hypot(px - this.last[0], pz - this.last[1]) > 250)) { this.last = [px, pz]; this.build(px, pz); }
    else if (now - (this.cutT || 0) > 2000) { this.cutT = now; this.findCuts(px, pz); }
    this.upload(pos);
    this.markChunks();
  }

  // Röret (i, åt sidan u) ligger i en annan tunnel (två spår bredvid varandra, en avfart): ingen vägg där
  open(t, i, u) {
    const q = this.near(t.x[i] + t.nx[i] * u, t.z[i] + t.nz[i] * u, t.f[i] + 1, t);
    return !!q;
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
      for (const t of this.list) {
        if (!t.f || t.d > DRAW + 100) continue;
        const { hw, H, rail, n } = t;
        const pt = (i, u, h) => [t.x[i] + t.nx[i] * u, t.f[i] + h, t.z[i] + t.nz[i] * u];
        const strip = (i, u0, h0, u1, h1, col) => quad(V, pt(i, u0, h0), pt(i + 1, u0, h0), pt(i + 1, u1, h1), pt(i, u1, h1), col);
        const inR = (i) => Math.hypot(t.x[i] - px, t.z[i] - pz) < DRAW;
        for (let i = 0; i + 1 < n; i++) {
          if (!inR(i)) continue;
          if (performance.now() - t0 > 2.5) { await breathe(); if (gen !== this.gen) return; t0 = performance.now(); }
          const g = i & 1 ? 0.015 : 0;                                // fogar mellan elementen
          strip(i, -hw, 0, hw, 0, rail ? [0.23, 0.21, 0.2] : [0.2, 0.2, 0.21]);
          strip(i, -hw, H, hw, H, [0.24 + g, 0.24 + g, 0.24 + g]);
          for (const s of [-1, 1]) {
            if (this.open(t, i, s * (hw + 0.3)) && this.open(t, i + 1, s * (hw + 0.3))) continue;
            strip(i, s * hw, 0, s * hw, 1.1, [0.36 + g, 0.36 + g, 0.36 + g]);
            strip(i, s * hw, 1.1, s * hw, H - 1.2, [0.52 + g, 0.51 + g, 0.48 + g]);
            strip(i, s * hw, H - 1.2, s * hw, H, [0.34 + g, 0.33 + g, 0.31 + g]);
          }
          if (i % 2 === 0) for (const s of rail ? [0] : [-0.45, 0.45]) strip(i, s * hw - 0.14, H - 0.04, s * hw + 0.14, H - 0.04, [1, 0.94, 0.78]);
          if (rail) for (const s of [-0.72, 0.72]) { strip(i, s - 0.05, 0.14, s + 0.05, 0.14, [0.62, 0.6, 0.58]); strip(i, s - 0.05, 0, s - 0.05, 0.14, [0.3, 0.25, 0.22]); strip(i, s + 0.05, 0, s + 0.05, 0.14, [0.3, 0.25, 0.22]); }
          else {
            for (const s of [-1, 1]) strip(i, s * (hw - 0.75) - 0.06, 0.02, s * (hw - 0.75) + 0.06, 0.02, [0.8, 0.8, 0.8]);
            if (i % 2 && (t.code >> 8 & 1 ? hw > 4 : true)) strip(i, -0.06, 0.02, 0.06, 0.02, [0.8, 0.8, 0.8]);
          }
        }
        // Mynningen: en betongram runt öppningen
        for (const [i, dir] of [[0, 1], [n - 1, -1]]) {
          if (!inR(i)) continue;
          const col = [0.6, 0.59, 0.57], dk = [0.45, 0.44, 0.43], w = 1.1, tx = -t.nz[i] * dir, tz = t.nx[i] * dir;
          const q = (u, h, d) => [t.x[i] + t.nx[i] * u - tx * d, t.f[i] + h, t.z[i] + t.nz[i] * u - tz * d];
          const blk = (u0, u1, h0, h1) => {
            quad(F, q(u0, h0, 0.6), q(u1, h0, 0.6), q(u1, h1, 0.6), q(u0, h1, 0.6), col);
            quad(F, q(u0, h1, 0.6), q(u1, h1, 0.6), q(u1, h1, -0.6), q(u0, h1, -0.6), col);
            quad(F, q(u0, h0, 0.6), q(u1, h0, 0.6), q(u1, h0, -0.6), q(u0, h0, -0.6), dk);
            for (const u of [u0, u1]) quad(F, q(u, h0, 0.6), q(u, h0, -0.6), q(u, h1, -0.6), q(u, h1, 0.6), dk);
          };
          const sL = this.open(t, i ? i - 1 : 1, -(hw + 0.3)), sR = this.open(t, i ? i - 1 : 1, hw + 0.3);
          if (!sL) blk(-hw - w, -hw, -1.5, H);
          if (!sR) blk(hw, hw + w, -1.5, H);
          blk(sL ? -hw : -hw - w, sR ? hw : hw + w, H, H + 1.1);
        }
      }
      this.dispose();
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
    for (const t of this.list) {
      if (!t.f || t.d > DRAW) continue;
      const hit = (i) => {
        for (const u of [0, -t.hw, t.hw]) {
          const h = T.heightAt(t.x[i] + t.nx[i] * u - this.ox, t.z[i] + t.nz[i] * u - this.oz);
          if (h != null && h > t.f[i] - 1 && h < t.f[i] + t.H + 2) return true;
        }
        return false;
      };
      const h = new Uint8Array(t.n);
      for (let i = 0; i < t.n; i++) if (Math.hypot(t.x[i] - px, t.z[i] - pz) < DRAW) h[i] = hit(i) ? 1 : 0;
      for (let i = 0; i + 1 < t.n; i += K) {
        const j = Math.min(t.n - 1, i + K);
        let any = false;
        for (let k = i; k <= j; k++) any = any || h[k];
        if (any) out.push([t.x[i], t.f[i], t.z[i], t.hw, t.x[j], t.f[j], t.z[j], t.H]);
      }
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
  near(x, z, y, skip, extra = 0) {
    const C = this.cells.get(Math.floor(x / CELL) + ',' + Math.floor(z / CELL));
    if (!C) return null;
    let best = null, bd = Infinity;
    for (const [t, i] of C) {
      if (t === skip) continue;
      const ax = t.x[i], az = t.z[i], ex = t.x[i + 1] - ax, ez = t.z[i + 1] - az, el = ex * ex + ez * ez || 1;
      let q = ((x - ax) * ex + (z - az) * ez) / el;
      if ((q < 0 && i === 0) || (q > 1 && i === t.n - 2)) continue;
      q = Math.max(0, Math.min(1, q));
      const lat = Math.hypot(ax + ex * q - x, az + ez * q - z);
      if (lat > t.hw + extra) continue;
      const f = t.f[i] + (t.f[i + 1] - t.f[i]) * q;
      if (y != null && (y < f - 3 || y > f + t.H - 0.3)) continue;
      const d = (y == null ? 0 : Math.abs(y - f)) * 4 + lat;
      if (d < bd) { bd = d; best = { t, f, lat, i }; }
    }
    return best;
  }

  // Golvets höjd för den som är i höjden y vid (x, z), annars null
  floorAt(x, z, y) {
    if (y == null || !this.cells.size) return null;
    const q = this.near(x + this.ox, z + this.oz, y);
    return q ? q.f : null;
  }
  ceilAt(x, z, y) {
    if (y == null || !this.cells.size) return null;
    const q = this.near(x + this.ox, z + this.oz, y);
    return q ? q.f + q.t.H : null;
  }

  // Går en tunnel med taket över höjden y under rutan?
  under(x0, z0, x1, z1, y) {
    if (!this.cells.size) return false;
    x0 += this.ox; x1 += this.ox; z0 += this.oz; z1 += this.oz;
    for (let a = Math.floor(x0 / CELL); a <= Math.floor(x1 / CELL); a++) for (let b = Math.floor(z0 / CELL); b <= Math.floor(z1 / CELL); b++) {
      for (const [t, i] of this.cells.get(a + ',' + b) || []) if (t.f[i] + t.H > y - 0.1 && t.x[i] > x0 - t.hw && t.x[i] < x1 + t.hw && t.z[i] > z0 - t.hw && t.z[i] < z1 + t.hw) return true;
    }
    return false;
  }

  // Är (x, z) i väggen för den som är inne i röret vid (px, pz, y)? (utanför mynningen är det fritt)
  wallAt(x, z, px, pz, y) {
    const a = this.near(px + this.ox, pz + this.oz, y);
    if (!a) return false;
    x += this.ox; z += this.oz;
    const b = this.near(x, z, y, null, 4);
    if (!b) return false;
    return b.lat > b.t.hw && !this.near(x, z, y);
  }

  // Närmaste spår i en tunnel inom R m (för tågen)
  railNear(x, z, R) {
    if (!this.cells.size) return null;
    x += this.ox; z += this.oz;
    let best = null, bd = R;
    const seen = new Set();
    for (let a = Math.floor((x - R) / CELL); a <= Math.floor((x + R) / CELL); a++) for (let b = Math.floor((z - R) / CELL); b <= Math.floor((z + R) / CELL); b++) {
      for (const [t, i] of this.cells.get(a + ',' + b) || []) {
        if (!t.rail) continue;
        const ax = t.x[i], az = t.z[i], ex = t.x[i + 1] - ax, ez = t.z[i + 1] - az, el = ex * ex + ez * ez || 1;
        const q = Math.max(0, Math.min(1, ((x - ax) * ex + (z - az) * ez) / el)), qx = ax + ex * q, qz = az + ez * q, d = Math.hypot(qx - x, qz - z);
        if (d < bd) { bd = d; const L = Math.sqrt(el); best = { x: qx - this.ox, z: qz - this.oz, tx: ex / L, tz: ez / L, d, tun: t.f[i] + (t.f[i + 1] - t.f[i]) * q }; }
      }
    }
    return best;
  }
}
