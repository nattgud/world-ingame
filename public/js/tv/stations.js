/*
 * stations.js – Järnvägsstationer under marken (t.ex. Triangeln i Malmö).
 *
 * Perrongerna, uppgångarna och namnen kommer från OpenStreetMap (api/stationer). Bara perronger vid ett spår i en
 * tunnel (tunnels.js) byggs: hallen följer tunneln, PLAT m över spåret, mellan två spår (ö) eller vid sidan av ett.
 * Från hallens ändar går trappor till de riktiga uppgångarna: först upp över spåren, sedan en gång och en trappa
 * till ytan, som mynnar i ett öppet schakt med räcke och skylt. Hall, gångar och trappor är rör som tunnlarna
 * (st: true), så golv, väggar, kamera och hålet i marken sköts av Tunnels.
 */
import * as THREE from '../../lib/three/three.module.js';
import { geo } from './geo.js';
import { roadWidth } from './roadmesh.js';

const PLAT = 0.9;            // perrongens höjd över spårets golv
const EDGE = 1.65;           // från spårets mitt till perrongkanten
const SL = 0.55;             // trappornas lutning
const UP = 9;                // så högt går trappan innan den svänger (över tågens tunnlar)
const HW = 2.2, H = 3;       // gångarnas halva bredd och höjd
const STEP = 1.5;

export class Stations {
  constructor(tunnels) { this.U = tunnels; this.T = tunnels.T; this.mats = new Map(); this.clear(); }
  clear() { this.data = new Map(); this.halls = []; this.tubes = []; this.key = ''; this.t = 0; }

  // Data runt fordonet (z12-rutor), bara där det finns spår i tunnel
  load(pos) {
    for (const [dx, dz] of [[0, 0], [700, 0], [-700, 0], [0, 700], [0, -700]]) {
      const c = geo.worldToTile(12, pos.x + dx, pos.z + dz), k = c.tx + '/' + c.ty;
      const d = this.data.get(k);
      if (d && (d.p || performance.now() < d.next)) continue;
      const e = { p: null, next: performance.now() + 60000 };
      this.data.set(k, e);
      const o = geo.tileOrigin(12, c.tx, c.ty), sc = geo.tileSize(12) / 16384, ox = this.U.ox, oz = this.U.oz, gen = this.U.gen;
      fetch('api/stationer/' + k + '.json?v=1').then((r) => (r.ok ? r.json() : null)).then((j) => {
        if (!j || gen !== this.U.gen) return;
        const X = (v) => o.x + v * sc + ox, Z = (v) => o.z + v * sc + oz;
        e.p = j.p.map((l) => { const P = []; for (let i = 0; i + 1 < l.length; i += 2) P.push([X(l[i]), Z(l[i + 1])]); return P; });
        e.e = j.e.map((q) => [X(q[0]), Z(q[1]), q[2]]); e.s = j.s.map((q) => [X(q[0]), Z(q[1]), q[2]]);
        this.key = '';
      }, () => {});
    }
  }

  // Närmaste punkt på en tunnel: { d, lat (+ = åt normalens håll), s }
  proj(t, x, z) {
    let b = null;
    for (let i = t.pa0 ?? 0, e = t.pb0 ?? t.n - 1; i < e; i++) {
      const ax = t.x[i], az = t.z[i], ex = t.x[i + 1] - ax, ez = t.z[i + 1] - az, el = ex * ex + ez * ez || 1;
      const q = Math.max(0, Math.min(1, ((x - ax) * ex + (z - az) * ez) / el)), dx = x - ax - ex * q, dz = z - az - ez * q, d = Math.hypot(dx, dz);
      if (!b || d < b.d) b = { d, lat: dx * t.nx[i] + dz * t.nz[i] < 0 ? -d : d, s: t.s[i] + (t.s[i + 1] - t.s[i]) * q };
    }
    return b;
  }
  at(t, s) {
    let i = t.pa0 ?? 0;
    while (i < (t.pb0 ?? t.n - 1) - 1 && t.s[i + 1] < s) i++;
    const q = Math.max(0, Math.min(1, (s - t.s[i]) / (t.s[i + 1] - t.s[i] || 1))), m = (v) => v[i] + (v[i + 1] - v[i]) * q;
    return { x: m(t.x), z: m(t.z), nx: m(t.nx), nz: m(t.nz), f: m(t.f) };
  }

  // Hallarna: en per par av spår (eller spår och sida)
  findHalls(rails, px, pz) {
    const G = new Map();
    for (const d of this.data.values()) for (const P of d.p || []) {
      let cx = 0, cz = 0;
      for (const p of P) { cx += p[0] / P.length; cz += p[1] / P.length; }
      if (Math.hypot(cx - px, cz - pz) > 1200) continue;
      let A = null, a = null;
      for (const t of rails) { const q = this.proj(t, cx, cz); if (q && q.d < 14 && (!a || q.d < a.d)) { A = t; a = q; } }
      if (!A) continue;
      const mid = this.at(A, a.s), side = a.lat < 0 ? -1 : 1;
      let B = null, bd = 22;                                          // spåret på andra sidan perrongen
      for (const t of rails) {
        if (t === A) continue;
        const q = this.proj(t, mid.x + mid.nx * side * 8, mid.z + mid.nz * side * 8), p = q && this.at(t, q.s);
        if (!q || q.d > 14 || Math.abs(p.f - mid.f) > 1.5) continue;
        const D = ((p.x - mid.x) * mid.nx + (p.z - mid.z) * mid.nz) * side;
        if (D > 2 * EDGE + 2.4 && D < bd) { bd = D; B = t; }
      }
      let t = A, o = B, sg = side;
      if (B && rails.indexOf(B) < rails.indexOf(A)) { t = B; o = A; const q = this.proj(B, mid.x, mid.z); sg = q.lat < 0 ? -1 : 1; }
      let s0 = Infinity, s1 = -Infinity, w = 0;
      for (const p of P) { const q = this.proj(t, p[0], p[1]); s0 = Math.min(s0, q.s); s1 = Math.max(s1, q.s); w = Math.max(w, q.lat * sg); }
      if (s1 - s0 < 25 || s1 - s0 > 600) continue;
      const k = rails.indexOf(t) + ',' + rails.indexOf(o) + ',' + sg, L = G.get(k) || [], h = L.find((h) => s0 < h.s1 + 30 && s1 > h.s0 - 30);
      if (h) { h.s0 = Math.min(h.s0, s0); h.s1 = Math.max(h.s1, s1); h.w = Math.max(h.w, w); } else L.push({ t, o, sg, s0, s1, w });
      G.set(k, L);
    }
    return [...G.values()].flat();
  }

  // Ett rör ur en linje (rundade hörn). f fylls i av den som anropar
  tube(P, hw, h, extra) {
    const X = [], Z = [];
    for (let i = 0; i + 1 < P.length; i++) {
      const d = Math.hypot(P[i + 1][0] - P[i][0], P[i + 1][1] - P[i][1]), m = Math.max(1, Math.round(d / STEP));
      for (let k = i ? 1 : 0; k <= m; k++) { X.push(P[i][0] + (P[i + 1][0] - P[i][0]) * k / m); Z.push(P[i][1] + (P[i + 1][1] - P[i][1]) * k / m); }
    }
    const n = X.length;
    if (P.length > 2) for (let r = 0; r < 4; r++) for (const V of [X, Z]) { const c = V.slice(); for (let i = 1; i < n - 1; i++) V[i] = (c[i - 1] + 2 * c[i] + c[i + 1]) / 4; }
    const nx = new Float32Array(n), nz = new Float32Array(n), s = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, i - 1), b = Math.min(n - 1, i + 1), dx = X[b] - X[a], dz = Z[b] - Z[a], q = Math.hypot(dx, dz) || 1;
      nx[i] = dz / q; nz[i] = -dx / q;
      if (i) s[i] = s[i - 1] + Math.hypot(X[i] - X[i - 1], Z[i] - Z[i - 1]);
    }
    return { st: true, rail: false, code: 7, L: s[n - 1], n, x: Float64Array.from(X), z: Float64Array.from(Z), nx, nz, s, pa: 0, pb: n - 1, mA: false, mB: false, fA: false, fB: false,
      A: P[0], B: P[P.length - 1], hw, H: h, f: new Float32Array(n), hard: false, ...extra };
  }

  // Vägen (utan höjd) från s = trappans topp S åt hållet a till uppgången E, minst N m lång
  route(S, a, E, N) {
    const P = [S], len = () => { let l = 0; for (let i = 1; i < P.length; i++) l += Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]); return l; };
    let dx = E[0] - S[0], dz = E[1] - S[1], d = Math.hypot(dx, dz) || 1;
    if ((dx * a[0] + dz * a[1]) / d < 0.2) {                          // bakåt: först ut åt sidan, sedan jämsides
      const sd = dx * -a[1] + dz * a[0] < 0 ? -1 : 1;
      P.push([S[0] - a[1] * sd * 8 + a[0] * 2, S[1] + a[0] * sd * 8 + a[1] * 2]);
    }
    const C = P[P.length - 1];
    dx = E[0] - C[0]; dz = E[1] - C[1]; d = Math.hypot(dx, dz) || 1;
    const need = N - len();
    if (d < need) {                                                   // för nära: en omväg så att trappan får plats
      let wx = -dz / d, wz = dx / d;
      if (wx * a[0] + wz * a[1] < 0) { wx = -wx; wz = -wz; }
      const h = Math.sqrt(need * need - d * d) / 2;
      P.push([C[0] + dx / 2 + wx * h, C[1] + dz / 2 + wz * h]);
    }
    P.push(E);
    return P;
  }

  // En plats för schaktet nära uppgången: utanför hus, bilvägar och vatten. null = ingen, undefined = data saknas
  spot(E, make) {
    const { T, U } = this, ox = U.ox, oz = U.oz, c = geo.worldToTile(14, E[0] - ox, E[1] - oz), k = c.tx + '/' + c.ty, rd = T.roadData.get(k), bt = U.B && U.B.tiles.get(k);
    if (T.heightAt(E[0] - ox, E[1] - oz) == null || !rd || !bt || bt.state !== 'ok') return undefined;
    const o = geo.tileOrigin(14, c.tx, c.ty), sc = geo.tileSize(14) / 4096, R = [];
    for (const l of rd) {
      const q = l[0] & 15;
      if (q === 7 || (l[0] & 0x200 && q !== 8)) continue;
      for (let i = 1; i + 3 < l.length; i += 2) {
        const ax = o.x + l[i] * sc + ox, az = o.z + l[i + 1] * sc + oz, ex = (l[i + 2] - l[i]) * sc, ez = (l[i + 3] - l[i + 1]) * sc;
        if (E[0] < Math.min(ax, ax + ex) - 70 || E[0] > Math.max(ax, ax + ex) + 70 || E[1] < Math.min(az, az + ez) - 70 || E[1] > Math.max(az, az + ez) + 70) continue;
        R.push([ax, az, ex, ez, ex * ex + ez * ez || 1, (q === 8 ? 2 : roadWidth(l[0]) / 2) + HW + 0.5]);
      }
    }
    const free = (x, z) => {
      for (const [ax, az, ex, ez, el, w] of R) { const q = Math.max(0, Math.min(1, ((x - ax) * ex + (z - az) * ez) / el)); if (Math.hypot(ax + ex * q - x, az + ez * q - z) < w) return false; }
      if (T.waterAt(x - ox, z - oz)) return false;
      for (const [u, v] of [[0, 0], [HW + 0.6, 0], [-HW - 0.6, 0], [0, HW + 0.6], [0, -HW - 0.6]]) if (U.B.hit(x + u - ox, z + v - oz) != null) return false;
      return true;
    };
    for (let r = 0; r <= 60; r += 3) for (let i = 0, n = r ? Math.min(20, Math.ceil(r * 1.5)) : 1; i < n; i++) {
      const e = [E[0] + Math.cos(i / n * 6.2832) * r, E[1] + Math.sin(i / n * 6.2832) * r];
      if (!free(e[0], e[1])) continue;
      const P = make(e);
      if (!P) continue;
      const q = P[P.length - 2], d = Math.hypot(q[0] - e[0], q[1] - e[1]) || 1, ux = (q[0] - e[0]) / d, uz = (q[1] - e[1]) / d;
      if ([-2.5, 2.5, 5, 7.5].every((s) => free(e[0] + ux * s, e[1] + uz * s))) return P;
    }
    return null;
  }

  // Trappans höjder: plant på nivån f0, sedan upp till marken vid uppgången (index 0)
  fit(t, h) {
    const L = t.s[t.n - 1] - 1, k = Math.max(SL, (h - t.f0) / Math.max(1, L));
    t.hA = h;
    for (let i = 0; i < t.n; i++) t.f[i] = Math.max(t.f0, h - k * Math.max(0, t.s[i] - 1));
    t.pa = t.f.findIndex((f) => h - f > H + 0.5);
    if (t.pa < 1) t.pa = Math.min(5, t.n - 2);
  }

  // Kortar hallen till den längsta delen som ligger under marken. Ger vilka ändar som kortats
  deepPart(h) {
    const L = h.s1 - h.s0, n = Math.ceil(L / 5), U = this.U;
    let a = -1, best = [0, -1];
    for (let i = 0; i <= n + 1; i++) {
      let ok = i <= n;
      if (ok) { const p = this.at(h.t, h.s0 + L * i / n); for (const u of [2, 8]) { const g = this.T.heightAt(p.x + p.nx * h.sg * u - U.ox, p.z + p.nz * h.sg * u - U.oz); if (g != null && g - p.f < PLAT + 3.2) ok = false; } }
      if (ok && a < 0) a = i;
      if (!ok && a >= 0) { if (i - 1 - a > best[1] - best[0]) best = [a, i - 1]; a = -1; }
    }
    const s0 = h.s0;
    h.s0 = s0 + L * Math.max(0, best[0]) / n; h.s1 = s0 + L * Math.max(0, best[1]) / n;
    return [best[0] > 0, best[1] < n];
  }

  build(px, pz) {
    const U = this.U, rails = U.list.filter((t) => t.rail && t.f);
    this.halls = this.findHalls(rails, px, pz).sort((a, b) => !!b.o - !!a.o || b.s1 - b.s0 - a.s1 + a.s0);     // öarna och de längsta först
    this.tubes = [];
    let wait = false;
    const near = (L, x, z, R) => L.map((e) => [Math.hypot(e[0] - x, e[1] - z), e]).filter((q) => q[0] < R).sort((a, b) => a[0] - b[0]).map((q) => q[1]);
    const all = (k) => [...this.data.values()].flatMap((d) => d[k] || []);
    for (const h of this.halls) {
      const { t, o, sg } = h, cut = this.deepPart(h), L = h.s1 - h.s0, m = Math.max(8, Math.round(L / 3));
      if (L < 40 || (cut[0] && cut[1])) continue;
      let hw = Math.max(1.5, Math.min(6, (Math.max(h.w, 5.5) - EDGE) / 2));
      if (o) { let D = 22; for (let i = 0; i <= 8; i++) { const p = this.at(t, h.s0 + L * i / 8); D = Math.min(D, this.proj(o, p.x, p.z).d); } hw = (D - 2 * EDGE) / 2; if (hw < 1.1) continue; }
      // Bara där spåret verkligen går under marken, och aldrig över ett annat spår eller en annan perrong
      let ok = true, dep = 99;
      for (let i = 0; i <= 10 && ok; i++) {
        const p = this.at(t, h.s0 + L * i / 10), x = p.x + p.nx * sg * (EDGE + hw), z = p.z + p.nz * sg * (EDGE + hw), g = this.T.heightAt(x - U.ox, z - U.oz);
        if (g != null) { dep = Math.min(dep, g - p.f - PLAT - 0.3); if (dep < 2.8) ok = false; }
        for (const r of rails) if (ok && r !== t && r !== o && Math.hypot(r.A[0] - x, r.A[1] - z) < r.L + 50) { const q = this.proj(r, x, z); if (q.d < hw + EDGE - 0.3 && Math.abs(this.at(r, q.s).f - p.f) < 6) ok = false; }
        for (const r of this.tubes) if (ok && r.hall) { const q = this.proj(r, x, z); if (q.d < hw + r.hw && Math.abs(this.at(r, q.s).f - p.f - PLAT) < 6) ok = false; }
      }
      if (!ok) continue;
      const P = [], F = [];
      for (let i = 0; i <= m; i++) { const p = this.at(t, h.s0 + L * i / m); P.push([p.x + p.nx * sg * (EDGE + hw), p.z + p.nz * sg * (EDGE + hw)]); F.push(p.f + PLAT); }
      const hall = this.tube(P, hw, Math.min(5.45, dep), { hard: true, hall: true, island: !!o });
      for (let i = 0; i < hall.n; i++) { const q = hall.s[i] / hall.L * m, a = Math.min(m - 1, Math.floor(q)); hall.f[i] = F[a] + (F[a + 1] - F[a]) * (q - a); }
      const cx = P[m >> 1][0], cz = P[m >> 1][1], nm = near(all('s'), cx, cz, 400)[0];
      hall.name = (nm && nm[2]) || '';
      this.tubes.push(hall);
      // Uppgångarna till närmaste ände av hallen
      const n = hall.n, ends = [[0, 1], [n - 1, n - 2]].map(([i, j]) => {
        const d = Math.hypot(hall.x[i] - hall.x[j], hall.z[i] - hall.z[j]) || 1;
        return { p: [hall.x[i], hall.z[i]], a: [(hall.x[i] - hall.x[j]) / d, (hall.z[i] - hall.z[j]) / d], f: hall.f[i], E: [] };
      });
      for (const e of near(all('e'), cx, cz, L / 2 + 250)) {
        const en = ends.reduce((a, b) => (Math.hypot(a.p[0] - e[0], a.p[1] - e[1]) < Math.hypot(b.p[0] - e[0], b.p[1] - e[1]) ? a : b));
        if (en.E.length < 3 && !ends.some((q) => q.E.some((v) => Math.hypot(v[0] - e[0], v[1] - e[1]) < 25))) en.E.push(e);
      }
      if (!ends[0].E.length && !ends[1].E.length) for (const e of ends) e.E.push([e.p[0] + e.a[0] * 45, e.p[1] + e.a[1] * 45, '']);
      if (cut[0]) ends[0].E = []; if (cut[1]) ends[1].E = [];         // (där spåret går ut ur jorden: ingen trappa)
      for (const e of ends) {
        if (!e.E.length) continue;
        const T = this.T, w = Math.min(HW, hw - 0.2), g = T.heightAt(e.p[0] - U.ox, e.p[1] - U.oz);
        if (g == null) { wait = true; continue; }
        const deep = g - e.f > UP + 4, up = deep ? UP : 0, S0 = up / SL;
        let trunk = null;
        const S = deep ? [e.p[0] + e.a[0] * (S0 + 3), e.p[1] + e.a[1] * (S0 + 3)] : e.p;
        for (const E of deep ? e.E : e.E.slice(0, 1)) {
          const top = deep ? E : [e.p[0] + e.a[0] * ((g - e.f) / SL + 2), e.p[1] + e.a[1] * ((g - e.f) / SL + 2)];
          const R = this.spot(top, (q) => {
            const y = T.heightAt(q[0] - U.ox, q[1] - U.oz);
            if (y == null || y - e.f - up < H + 1) return null;
            return this.route(S, e.a, q, (y - e.f - up) / SL + 3);
          });
          if (R === undefined) { wait = true; continue; }
          if (!R) continue;
          if (deep && !trunk) {
            trunk = this.tube([e.p, [e.p[0] + e.a[0] * (S0 + 5), e.p[1] + e.a[1] * (S0 + 5)]], w, H, {});
            for (let i = 0; i < trunk.n; i++) trunk.f[i] = e.f + Math.min(up, trunk.s[i] * SL);
            this.tubes.push(trunk);
          }
          const b = this.tube(R.reverse(), w, H, { mA: true, fA: true, f0: e.f + up, name: hall.name, sub: E[2] && E[2] !== hall.name ? E[2] : '' });
          this.fit(b, T.heightAt(b.x[0] - U.ox, b.z[0] - U.oz));
          this.tubes.push(b);
        }
      }
    }
    return !wait;
  }

  // Bygger om när spåren, datan eller marken ändrats. Sant om något ändrats
  update(pos, now) {
    const U = this.U, px = pos.x + U.ox, pz = pos.z + U.oz, rails = U.list.filter((t) => t.rail && t.f && t.d < 1500);
    if (!rails.length) return false;
    this.load(pos);
    if (![...this.data.values()].some((d) => d.p && d.p.length)) return false;
    let ch = false;
    const key = U.ver + '/' + [...this.data.values()].filter((d) => d.p).length + '/' + Math.round(px / 400) + '/' + Math.round(pz / 400);
    if (key !== this.key || (this.wait && now > this.wait)) {
      this.key = key;
      const n = this.tubes.length;
      this.wait = this.build(px, pz) ? 0 : now + 2500;
      ch = n > 0 || this.tubes.length > 0;
      if (ch) U.index(this.tubes);
    }
    for (const t of this.tubes) if (t.mA) {
      const h = this.T.heightAt(t.x[0] - U.ox, t.z[0] - U.oz);
      if (h != null && Math.abs(h - t.hA) > 0.08) { this.fit(t, h); ch = true; }
    }
    for (const t of this.tubes) t.d = Math.min(Math.hypot(t.A[0] - px, t.A[1] - pz), Math.hypot(t.B[0] - px, t.B[1] - pz), Math.hypot(t.x[t.n >> 1] - px, t.z[t.n >> 1] - pz));
    return ch;
  }

  // --- Ritningen -------------------------------------------------------------------------------
  draw(t, V, F, quad) {
    const U = this.U, T = this.T, { hw, n } = t, h = t.H;
    const pt = (i, u, y) => { const a = Math.min(n - 1, Math.floor(i)), b = Math.min(n - 1, a + 1), k = i - a, m = (v) => v[a] + (v[b] - v[a]) * k; return [m(t.x) + m(t.nx) * u, m(t.f) + y, m(t.z) + m(t.nz) * u]; };
    const G = (i, u) => { const p = pt(i, u, 0), g = T.heightAt(p[0] - U.ox, p[2] - U.oz); return g == null ? 0 : g - p[1]; };
    const tile = [0.74, 0.73, 0.7], dark = [0.32, 0.36, 0.42], floor = t.hall ? [0.5, 0.49, 0.47] : [0.44, 0.43, 0.42];
    for (let i = 0; i + 1 < n; i++) {
      const pit = i < t.pa, M = pit ? F : V, dy = t.f[i + 1] - t.f[i], ds = t.s[i + 1] - t.s[i];
      if (Math.abs(dy) > ds * 0.2) {                                  // trappsteg
        const m = Math.max(1, Math.round(Math.abs(dy) / 0.17));
        for (let k = 0; k < m; k++) {
          const a = i + k / m, b = i + (k + 1) / m, y = t.f[i] + dy * (k + 0.5) / m, L = pt(a, -hw, 0), R = pt(a, hw, 0), L1 = pt(b, -hw, 0), R1 = pt(b, hw, 0);
          for (const p of [L, R, L1, R1]) p[1] = y;
          quad(M, L, R, R1, L1, k & 1 ? floor : [0.56, 0.55, 0.53]);
          const y0 = y - dy / m;
          quad(M, [L[0], y0, L[2]], [R[0], y0, R[2]], R, L, [0.27, 0.27, 0.27]);
          const e = dy < 0 ? y0 : y;                                  // ljus kant på varje steg
          quad(M, [L[0], e - 0.04, L[2]], [R[0], e - 0.04, R[2]], [R[0], e + 0.005, R[2]], [L[0], e + 0.005, L[2]], [0.85, 0.82, 0.7]);
        }
      } else quad(M, pt(i, -hw, 0), pt(i, hw, 0), pt(i + 1, hw, 0), pt(i + 1, -hw, 0), floor);
      if (pit) {                                                      // schaktet: väggar upp till ett räcke
        for (const s of [-1, 1]) {
          const a = G(i, s * (hw + 0.3)) + 0.95, b = G(i + 1, s * (hw + 0.3)) + 0.95, c = [0.62, 0.61, 0.58];
          quad(F, pt(i, s * hw, -0.3), pt(i + 1, s * hw, -0.3), pt(i + 1, s * hw, b), pt(i, s * hw, a), c);
          quad(F, pt(i, s * hw, a), pt(i + 1, s * hw, b), pt(i + 1, s * (hw + 0.25), b), pt(i, s * (hw + 0.25), a), [0.5, 0.5, 0.49]);
          quad(F, pt(i, s * (hw + 0.25), a - 1.3), pt(i + 1, s * (hw + 0.25), b - 1.3), pt(i + 1, s * (hw + 0.25), b), pt(i, s * (hw + 0.25), a), c);
          if (i === 0) quad(F, pt(0, s * hw, -0.3), pt(0, s * (hw + 0.25), -0.3), pt(0, s * (hw + 0.25), a), pt(0, s * hw, a), c);
        }
        continue;
      }
      quad(V, pt(i, -hw, h), pt(i, hw, h), pt(i + 1, hw, h), pt(i + 1, -hw, h), [0.42, 0.42, 0.42]);
      if (t.hall) for (const s of [-1, 1]) {
        const o = s * (hw - 1);
        quad(V, pt(i, o - 0.12, 0.02), pt(i, o + 0.12, 0.02), pt(i + 1, o + 0.12, 0.02), pt(i + 1, o - 0.12, 0.02), [0.95, 0.93, 0.85]);
        quad(V, pt(i, s * hw, -PLAT), pt(i + 1, s * hw, -PLAT), pt(i + 1, s * hw, 0), pt(i, s * hw, 0), [0.36, 0.36, 0.36]);
      }
      for (const u of t.hall ? [-hw * 0.5, hw * 0.5] : [0]) if (t.hall || i % 3 < 2) quad(V, pt(i, u - 0.13, h - 0.05), pt(i, u + 0.13, h - 0.05), pt(i + 1, u + 0.13, h - 0.05), pt(i + 1, u - 0.13, h - 0.05), [1, 0.98, 0.92]);
      for (const s of [-1, 1]) for (let k = 0; k < 3; k++) {
        if (U.open(t, i + (k + 0.5) / 3, s * (hw + 0.3))) continue;
        const a = i + k / 3, b = i + (k + 1) / 3, w = (y0, y1, c) => quad(V, pt(a, s * hw, y0), pt(b, s * hw, y0), pt(b, s * hw, y1), pt(a, s * hw, y1), c);
        w(-0.3, 0.35, dark); w(0.35, 2.1, tile); w(2.1, 2.3, dark); w(2.3, h, tile);
      }
    }
    // Ändarna: vägg där inget annat rör tar vid, och över öppningen där det är lägre
    for (const [i, d] of [[0, 1], [n - 1, -1]]) {
      if (!d || (d === 1 && t.mA)) continue;
      const l = Math.hypot(t.x[i] - t.x[i + d], t.z[i] - t.z[i + d]) || 1, ex = (t.x[i] - t.x[i + d]) / l * 0.5, ez = (t.z[i] - t.z[i + d]) / l * 0.5, m = Math.ceil(hw * 5);
      for (let k = 0; k < m; k++) {
        const u0 = -hw + 2 * hw * k / m, u1 = u0 + 2 * hw / m, um = (u0 + u1) / 2, q = U.near(t.x[i] + t.nx[i] * um + ex, t.z[i] + t.nz[i] * um + ez, t.f[i] + 1, t, 0, false);
        const y = q ? q.f + q.h - t.f[i] : -PLAT;
        if (y < h) quad(V, pt(i, u0, y), pt(i, u1, y), pt(i, u1, h), pt(i, u0, h), tile);
      }
    }
    if (t.mA) {                                                       // väggen ovanför där schaktet blir en gång
      const i = t.pa, a = G(i, -hw) + 0.95, b = G(i, hw) + 0.95;
      quad(F, pt(i, -hw, h), pt(i, hw, h), pt(i, hw, b), pt(i, -hw, a), [0.6, 0.59, 0.57]);
    }
  }

  mat(name) {
    let m = this.mats.get(name);
    if (!m) {
      const c = document.createElement('canvas'), g = c.getContext('2d');
      c.width = 512; c.height = 96;
      g.fillStyle = '#12438c'; g.fillRect(0, 0, 512, 96);
      g.fillStyle = '#fff'; g.textAlign = 'center'; g.textBaseline = 'middle';
      let s = 62;
      do { g.font = `bold ${s}px Arial, sans-serif`; s -= 4; } while (s > 18 && g.measureText(name).width > 480);
      g.fillText(name, 256, 50);
      const x = new THREE.CanvasTexture(c);
      x.colorSpace = THREE.SRGBColorSpace; x.anisotropy = 4;
      this.mats.set(name, m = new THREE.MeshBasicMaterial({ map: x }));
    }
    return m;
  }
  // Skyltar: namnet i hallen och på en stolpe vid varje uppgång
  signs(px, pz, quad, F) {
    const by = new Map(), out = [];
    const add = (name, x, y, z, ux, uz, w) => {                      // två sidor, ux/uz = skyltens riktning åt sidan
      let M = by.get(name);
      if (!M) by.set(name, M = { p: [], u: [], i: [] });
      const h = w * 96 / 512 / 2;
      for (const s of [1, -1]) {
        const n = M.p.length / 3, ox = -uz * 0.03 * s, oz = ux * 0.03 * s;
        for (const [a, b, u, v] of [[-1, -1, 0, 0], [1, -1, 1, 0], [1, 1, 1, 1], [-1, 1, 0, 1]]) { M.p.push(x + ux * a * s * w / 2 + ox - px, y + b * h, z + uz * a * s * w / 2 + oz - pz); M.u.push(u, v); }
        M.i.push(n, n + 1, n + 2, n, n + 2, n + 3);
      }
    };
    for (const t of this.tubes) {
      if (!t.name) continue;
      if (t.hall) for (let s = 12; s < t.L - 6; s += 24) { const i = Math.min(t.n - 1, Math.round(s / t.L * (t.n - 1))); add(t.name, t.x[i], t.f[i] + 3.3, t.z[i], t.nx[i], t.nz[i], 3); }
      if (!t.mA) continue;
      const g = this.T.heightAt(t.x[0] - this.U.ox, t.z[0] - this.U.oz), x = t.x[0] + t.nx[0] * (t.hw + 0.7), z = t.z[0] + t.nz[0] * (t.hw + 0.7);
      if (g == null) continue;
      add(t.name, x, g + 3.4, z, t.nx[0], t.nz[0], 2.6);
      if (t.sub) add(t.sub, x, g + 2.85, z, t.nx[0], t.nz[0], 2.6);
      for (const [a, b, c, d] of [[-1, -1, 1, -1], [1, -1, 1, 1], [1, 1, -1, 1], [-1, 1, -1, -1]]) { const p = (u, v, y) => [x + u * 0.05, y, z + v * 0.05]; quad(F, p(a, b, g - 0.5), p(c, d, g - 0.5), p(c, d, g + (t.sub ? 2.62 : 3.17)), p(a, b, g + (t.sub ? 2.62 : 3.17)), [0.35, 0.36, 0.38]); }
    }
    for (const [name, M] of by) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(M.p, 3));
      g.setAttribute('uv', new THREE.Float32BufferAttribute(M.u, 2));
      g.setIndex(M.i);
      const me = new THREE.Mesh(g, this.mat(name));
      me.position.set(px, 0, pz);
      out.push(me);
    }
    return out;
  }
}
