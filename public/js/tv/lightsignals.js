/*
 * lightsignals.js – Trafikljus i korsningar och bommar med ljus vid järnvägsövergångar.
 *
 * - Trafikljus: platserna är OSM:s highway=traffic_signals (/api/trafikljus, samma Overpass-anrop som filerna).
 *   Noder nära varandra är samma korsning. Där en väg går in i korsningen står ett ljus till höger. Vägarna
 *   delas i två grupper (längs den största vägen och tvärs) som har grönt om vartannat. Tiden kommer från
 *   klockan, så alla spelare ser samma ljus.
 * - Järnvägsövergångar: där en väg och ett spår korsas i samma plan (ingen är bro) enligt vägdatan. OSM säger
 *   om det finns bommar eller ljus; annars får vanliga vägar bommar och åkervägar bara kryssmärke. Bommarna
 *   fälls när ett riktigt tåg (live.js) är på väg och lyfts när det passerat.
 * - Allt är instansierat (fem draw calls). Bara lampor och bommar som ändras laddas upp igen.
 */
import * as THREE from '../../lib/three/three.module.js';
import { geo } from './geo.js';
import { roadWidth } from './roadmesh.js';

const RADIUS = 600, MAX = 260;
const CYCLE = 44;                       // s: ett helt varv i ett trafikljus
const WARN = 25;                        // s: så långt före tåget börjar det blinka
const BOOM_T = 6;                       // s: tiden för bommen att gå ner eller upp
const OFF = [[0.16, 0.03, 0.03], [0.15, 0.11, 0.02], [0.02, 0.13, 0.05], [0.14, 0.14, 0.14]];
const ON = [[1, 0.12, 0.08], [1, 0.72, 0.05], [0.1, 1, 0.45], [1, 1, 1]];

// Lådor [b, h, d, x, y, z, färg, vridning runt z] → geometri med färg per hörn (sidorna lite mörkare)
function boxes(list) {
  const P = [], C = [];
  for (const [w, h, d, x, y, z, col, rz = 0] of list) {
    const g = new THREE.BoxGeometry(w, h, d).rotateZ(rz).translate(x, y, z).toNonIndexed();
    const p = g.attributes.position.array, n = g.attributes.normal.array;
    for (let i = 0; i < p.length; i += 3) {
      const k = 0.78 + 0.22 * Math.abs(n[i + 2]);
      P.push(p[i], p[i + 1], p[i + 2]); C.push(col[0] * k, col[1] * k, col[2] * k);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(C, 3));
  return g;
}
const GREY = [0.5, 0.52, 0.54], BLACK = [0.06, 0.06, 0.07], WHITE = [0.85, 0.85, 0.85], YELLOW = [0.95, 0.78, 0.1], RED = [0.8, 0.1, 0.1];
// Framsidan är +z (mot trafiken), vägen ligger åt −x
const signalGeo = () => boxes([[0.1, 2.6, 0.1, 0, 1.2, 0, GREY], [0.44, 1.12, 0.04, 0, 2.95, 0, WHITE], [0.38, 1.06, 0.16, 0, 2.95, 0.03, BLACK]]);
const crossGeo = () => boxes([[0.1, 3, 0.1, 0, 1.4, 0, GREY],
  [1.15, 0.2, 0.03, 0, 2.75, 0.07, RED, 0.5], [1.15, 0.2, 0.03, 0, 2.75, 0.07, RED, -0.5],
  [1.07, 0.12, 0.04, 0, 2.75, 0.075, YELLOW, 0.5], [1.07, 0.12, 0.04, 0, 2.75, 0.075, YELLOW, -0.5]]);
const boardGeo = () => boxes([[0.62, 0.62, 0.08, 0, 2.05, 0.08, BLACK]]);
const motorGeo = () => boxes([[0.3, 0.95, 0.35, 0, 0.45, -0.25, GREY]]);
const boomGeo = () => {                                   // 1 m lång (skalas i x), med ränder
  const L = [];
  for (let i = 0; i < 8; i++) L.push([0.125, 0.11, 0.05, -(i + 0.5) / 8, 0, 0, i & 1 ? YELLOW : RED]);
  return boxes(L);
};

const crossCache = new WeakMap();
// Plankorsningarna i en vägruta: [{ x, y (mitten), code, a, b }], a/b = [x, y, dx, dy] där märkena står (färdriktning in)
function crossings(rd, m) {
  let out = crossCache.get(rd);
  if (out) return out;
  crossCache.set(rd, out = []);
  const rails = [];
  for (const l of rd) if ((l[0] & 15) === 8 && !(l[0] & 0x200)) for (let i = 1; i + 3 < l.length; i += 2) rails.push([l[i], l[i + 1], l[i + 2], l[i + 3]]);
  if (!rails.length) return out;
  let bx0 = Infinity, bx1 = -Infinity, by0 = Infinity, by1 = -Infinity;
  for (const r of rails) { bx0 = Math.min(bx0, r[0], r[2]); bx1 = Math.max(bx1, r[0], r[2]); by0 = Math.min(by0, r[1], r[3]); by1 = Math.max(by1, r[1], r[3]); }
  // Punkten s enheter längs linjen (rakt ut förbi ändarna) med riktning
  const at = (l, s) => {
    let i = 1;
    for (; ; i += 2) {
      const dx = l[i + 2] - l[i], dy = l[i + 3] - l[i + 1], L = Math.hypot(dx, dy);
      if (s <= L || i + 5 >= l.length) return [l[i] + dx / (L || 1) * s, l[i + 1] + dy / (L || 1) * s, dx / (L || 1), dy / (L || 1)];
      s -= L;
    }
  };
  for (const l of rd) {
    const c = l[0] & 15;
    if (c > 6 && c !== 9 || l[0] & 0x200) continue;
    const hits = [];
    let s = 0;
    for (let i = 1; i + 3 < l.length; i += 2) {
      const ax = l[i], ay = l[i + 1], ex = l[i + 2] - ax, ey = l[i + 3] - ay, L = Math.hypot(ex, ey);
      if (L && Math.max(ax, ax + ex) >= bx0 && Math.min(ax, ax + ex) <= bx1 && Math.max(ay, ay + ey) >= by0 && Math.min(ay, ay + ey) <= by1) {
        for (const r of rails) {
          const fx = r[2] - r[0], fy = r[3] - r[1], D = ex * fy - ey * fx;
          if (!D) continue;
          const t = ((r[0] - ax) * fy - (r[1] - ay) * fx) / D, u = ((r[0] - ax) * ey - (r[1] - ay) * ex) / D;
          if (t < 0 || t > 1 || u < 0 || u > 1) continue;
          const sin = Math.abs(D) / (L * Math.hypot(fx, fy));
          if (sin > 0.25) hits.push([s + t * L, sin]);
        }
      }
      s += L;
    }
    if (!hits.length) continue;
    hits.sort((p, q) => p[0] - q[0]);
    for (let i = 0; i < hits.length;) {
      let j = i, sin = hits[i][1];
      while (j + 1 < hits.length && (hits[j + 1][0] - hits[j][0]) * m < 25) sin = Math.min(sin, hits[++j][1]);
      const s0 = hits[i][0], s1 = hits[j][0], mid = at(l, (s0 + s1) / 2);
      i = j + 1;
      if (mid[0] < 0 || mid[1] < 0 || mid[0] >= 4096 || mid[1] >= 4096) continue;
      const D = Math.min(16, 4 / sin + roadWidth(l[0]) / 2 * Math.sqrt(1 - sin * sin) / sin) / m;
      const a = at(l, s0 - D), b = at(l, s1 + D);
      const arms = [a];
      if (!((l[0] >> 8) & 1)) arms.push([b[0], b[1], -b[2], -b[3]]);
      // Inget märke mitt i ett annat spår (stationsområden)
      const free = arms.filter((p) => !rails.some((r) => {
        const ex = r[2] - r[0], ey = r[3] - r[1], t = Math.max(0, Math.min(1, ((p[0] - r[0]) * ex + (p[1] - r[1]) * ey) / (ex * ex + ey * ey || 1)));
        return Math.hypot(r[0] + ex * t - p[0], r[1] + ey * t - p[1]) * m < 2.5;
      }));
      if (free.length) out.push({ x: mid[0], y: mid[1], code: l[0], arms: free });
    }
  }
  return out;
}

const breathe = () => new Promise((r) => setTimeout(r, 8));
const _m = new THREE.Matrix4(), _r = new THREE.Matrix4(), _c = new THREE.Color();

export class LightSignals {
  constructor(scene, terrain) {
    this.terrain = terrain;
    this.group = new THREE.Group();
    scene.add(this.group);
    this.mat = new THREE.MeshBasicMaterial({ vertexColors: true });
    this.lampMat = new THREE.MeshBasicMaterial({ fog: true });
    this.geos = { signal: signalGeo(), cross: crossGeo(), board: boardGeo(), motor: motorGeo(), boom: boomGeo(), lamp: new THREE.CircleGeometry(0.13, 12) };
    this.meshes = {};
    this.nodes = new Map();              // z12-ruta → noderna, eller tidpunkt för nästa försök
    this.signals = []; this.cross = [];
    this.last = { x: 1e9, z: 1e9, t: 0 };
    this.busy = false; this.tickT = 0; this.frameT = 0;
  }

  setTint(c) { this.mat.color.copy(c).lerp(_c.setRGB(1, 1, 1), 0.15); }

  shift(dx, dz) {
    this.group.position.x -= dx; this.group.position.z -= dz;
    this.last.x -= dx; this.last.z -= dz;
    for (const o of this.cross) { o.x -= dx; o.z -= dz; }
  }

  clear() { this.dispose(); this.last.x = 1e9; }

  dispose() {
    for (const k in this.meshes) { this.group.remove(this.meshes[k]); this.meshes[k].dispose(); }
    this.meshes = {}; this.signals = []; this.cross = [];
  }

  update(pos, now, live) {
    const moved = Math.hypot(pos.x - this.last.x, pos.z - this.last.z);
    if (!this.busy && (moved > 150 || now - this.last.t > 20000) && now - this.last.t > 1500) {
      this.last.x = pos.x; this.last.z = pos.z; this.last.t = now;
      this.rebuild(pos.x, pos.z);
    }
    const dt = Math.min(0.1, (now - this.frameT) / 1000);
    this.frameT = now;
    if (now - this.tickT > 200) { this.tickT = now; this.tick(live); }
    // Bommar i rörelse
    let ch = false;
    for (const o of this.cross) {
      const to = o.on && Date.now() - o.on > 4000 ? 1 : 0;         // blinkar 4 s innan bommen går ner
      if (o.down === to) continue;
      o.down = to > o.down ? Math.min(1, o.down + dt / BOOM_T) : Math.max(0, o.down - dt / BOOM_T);
      for (const b of o.booms) this.setBoom(b, o.down);
      ch = ch || o.booms.length > 0;
    }
    if (ch) this.meshes.boom.instanceMatrix.needsUpdate = true;
  }

  setBoom(b, down) {
    const u = down * down * (3 - 2 * down);
    _m.copy(b.base).multiply(_r.makeRotationZ(-1.5 * (1 - u))).multiply(_r.makeScale(b.len, 1, 1));
    this.meshes.boom.setMatrixAt(b.i, _m);
  }

  lamp(i, kind, on) {
    const v = kind * 2 + (on ? 1 : 0);
    if (this.lampState[i] === v) return;
    this.lampState[i] = v;
    const c = (on ? ON : OFF)[kind];
    this.meshes.lamp.setColorAt(i, _c.setRGB(c[0], c[1], c[2]));
    this.meshes.lamp.instanceColor.needsUpdate = true;
  }

  // Lamporna (5 gånger i sekunden)
  tick(live) {
    if (!this.meshes.lamp) return;
    const now = Date.now(), T = now / 1000;
    for (const s of this.signals) {
      const t = (T + s.off) % CYCLE;
      let r, y = false, g = false;
      if (!s.side) { g = t < 18; y = (t >= 18 && t < 21) || t >= 43; r = t >= 21; }
      else { g = t >= 22 && t < 39; y = (t >= 39 && t < 42) || (t >= 21 && t < 22); r = t < 22 || t >= 42; }
      this.lamp(s.i, 0, r); this.lamp(s.i + 1, 1, y); this.lamp(s.i + 2, 2, g);
    }
    const blink = now % 1000 < 500, slow = now % 1500 < 750;
    for (const o of this.cross) {
      const on = live && live.enabled && this.trainComing(o, live);
      if (on) { if (!o.on) o.on = now; o.hold = now + 2000; }
      else if (o.on && now > o.hold) o.on = 0;
      for (const i of o.lamps) {
        this.lamp(i, 0, !!o.on && blink); this.lamp(i + 1, 0, !!o.on && !blink); this.lamp(i + 2, 3, !o.on && slow);
      }
    }
  }

  // Är ett tåg på väg hit (inom WARN sekunder) eller mitt i övergången?
  trainComing(o, live) {
    for (const t of live.trains.values()) {
      if (!t.shown) continue;
      const dx = o.x - (t.X - geo.X0) * geo.M, dz = o.z - (t.Y - geo.Y0) * geo.M, d = Math.hypot(dx, dz);
      if (d > 2200) continue;
      const ahead = dx * t.dir.x + dz * t.dir.z, side = Math.abs(dx * t.dir.z - dz * t.dir.x);
      if (ahead > 0 ? t.v > 0.5 && d < t.v * WARN + 30 && side < 12 + d * 0.3 : -ahead < t.cars * 25 + 12 && side < 12 - ahead * 0.3) return true;
    }
    return false;
  }

  async loadNodes(tx, ty) {
    const k = tx + '/' + ty, h = this.nodes.get(k);
    if (Array.isArray(h)) return h;
    if (h && performance.now() < h) return [];
    this.nodes.set(k, performance.now() + 30000);
    const j = await fetch('api/trafikljus/' + k + '.json').then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (!j || !j.s) return [];
    this.nodes.set(k, j.s);
    this.last.t = -1e9;                       // nya uppgifter: bygg om snart
    if (this.nodes.size > 60) this.nodes.delete(this.nodes.keys().next().value);
    return j.s;
  }

  async rebuild(px, pz) {
    this.busy = true;
    try {
      const X = this.last.x, Z = this.last.z;
      const moved = () => this.last.x !== X || this.last.z !== Z;
      const near = (x, z) => Math.abs(x - px) < RADIUS && Math.abs(z - pz) < RADIUS;
      // OSM-noderna (hämtas i bakgrunden: väntar inte på en långsam Overpass)
      const n0 = geo.worldToTile(12, px - RADIUS, pz - RADIUS), n1 = geo.worldToTile(12, px + RADIUS, pz + RADIUS), sm = geo.tileSize(12) / 16384;
      const lights = [], osm = [];
      for (let ty = n0.ty; ty <= n1.ty; ty++) for (let tx = n0.tx; tx <= n1.tx; tx++) {
        const h = this.nodes.get(tx + '/' + ty);
        if (!Array.isArray(h)) { this.loadNodes(tx, ty); continue; }
        const o = geo.tileOrigin(12, tx, ty);
        for (const [x, y, k] of h) { const wx = o.x + x * sm, wz = o.z + y * sm; if (near(wx, wz)) (k === 1 ? lights : osm).push([wx, wz, k]); }
      }
      const m = geo.tileSize(14) / 4096, a = geo.worldToTile(14, px - RADIUS, pz - RADIUS), b = geo.worldToTile(14, px + RADIUS, pz + RADIUS), tiles = [];
      for (let ty = a.ty; ty <= b.ty; ty++) for (let tx = a.tx; tx <= b.tx; tx++) tiles.push([tx, ty, this.terrain.roadTile(tx, ty)]);
      const res = await Promise.all(tiles.map((t) => t[2]));
      if (moved()) { this.last.x = 1e9; return; }
      const cross = [], sig = [], seen = new Set();
      // Järnvägsövergångar
      for (let n = 0; n < tiles.length; n++) {
        if (!res[n]) continue;
        const o = geo.tileOrigin(14, tiles[n][0], tiles[n][1]);
        for (const q of crossings(res[n], m)) {
          const x = o.x + q.x * m, z = o.z + q.y * m;
          if (!near(x, z)) continue;
          let kind = 5, bd = 30;
          for (const p of osm) { const d = Math.hypot(p[0] - x, p[1] - z); if (d < bd) { bd = d; kind = p[2]; } }
          if (kind === 5) kind = (q.code & 15) <= 5 ? 2 : 4;
          cross.push({ x, z, kind, half: roadWidth(q.code) / 2, ow: (q.code >> 8) & 1, d: Math.hypot(x - px, z - pz),
            arms: q.arms.map((r) => [o.x + r[0] * m, o.z + r[1] * m, r[2], r[3]]) });
        }
      }
      await breathe();
      // Trafikljus: noder nära varandra är samma korsning
      const groups = [];
      for (const [x, z] of lights) {
        let g = groups.find((q) => Math.hypot(q.x - x, q.z - z) < 28);
        if (!g) groups.push(g = { x, z, p: [] });
        g.p.push([x, z]);
        g.x = g.p.reduce((s, q) => s + q[0], 0) / g.p.length; g.z = g.p.reduce((s, q) => s + q[1], 0) / g.p.length;
      }
      let t0 = performance.now();
      for (const g of groups) {
        if (performance.now() - t0 > 3) { await breathe(); t0 = performance.now(); }
        let R = 0;
        for (const q of g.p) R = Math.max(R, Math.hypot(q[0] - g.x, q[1] - g.z));
        g.R = Math.max(9, R + 3);
        const arms = [];
        for (let n = 0; n < tiles.length; n++) {
          if (!res[n]) continue;
          const o = geo.tileOrigin(14, tiles[n][0], tiles[n][1]), cx = (g.x - o.x) / m, cy = (g.z - o.z) / m, r = g.R / m;
          if (cx < -r || cy < -r || cx > 4096 + r || cy > 4096 + r) continue;
          for (const l of res[n]) {
            if ((l[0] & 15) > 5 || l[0] & 0x200) continue;
            const ow = (l[0] >> 8) & 1;
            for (let i = 1; i + 3 < l.length; i += 2) {
              const ax = l[i] - cx, ay = l[i + 1] - cy, ex = l[i + 2] - l[i], ey = l[i + 3] - l[i + 1], A = ex * ex + ey * ey;
              const B = ax * ex + ay * ey, D = B * B - A * (ax * ax + ay * ay - r * r);
              if (!A || D <= 0) continue;
              const L = Math.sqrt(A), sq = Math.sqrt(D);
              for (const [t, sg] of [[(-B - sq) / A, 1], [(-B + sq) / A, -1]]) {        // in i cirkeln, ut ur den
                if (t < 0 || t > 1 || (sg < 0 && ow)) continue;
                arms.push([o.x + (l[i] + ex * t) * m, o.z + (l[i + 1] + ey * t) * m, ex / L * sg, ey / L * sg, l[0]]);
              }
            }
          }
        }
        if (!arms.length) continue;
        const main = arms.reduce((p, q) => ((q[4] & 15) < (p[4] & 15) ? q : p));
        const off = (Math.abs(Math.round(geo.toLatLon(g.x, g.z).lat * 2000)) * 7) % CYCLE;       // korsningarna växlar inte samtidigt
        for (const q of arms) {
          const side = Math.abs(q[2] * main[2] + q[3] * main[3]) < 0.7 ? 1 : 0, half = roadWidth(q[4]) / 2;
          const x = q[0] - q[3] * (half + 0.7), z = q[1] + q[2] * (half + 0.7), k = Math.round(x / 3) + ',' + Math.round(z / 3);
          if (seen.has(k)) continue;
          seen.add(k);
          sig.push({ x, z, dx: q[2], dz: q[3], side, off, d: Math.hypot(x - px, z - pz) });
        }
      }
      if (sig.length > MAX) { sig.sort((p, q) => p.d - q.d); sig.length = MAX; }
      if (cross.length > 60) { cross.sort((p, q) => p.d - q.d); cross.length = 60; }
      await this.build(sig, cross, moved);
    } finally { this.busy = false; }
  }

  async build(sig, cross, moved) {
    const T = this.terrain, S = [], posts = [];
    let t0 = performance.now(), n = 0;
    const rest = async () => { if (performance.now() - t0 > 2) { await breathe(); t0 = performance.now(); } return moved(); };
    const mtx = (x, y, z, dx, dz) => new THREE.Matrix4().makeRotationY(Math.atan2(-dx, -dz)).setPosition(x, y - 0.05, z);
    for (const s of sig) {
      if (await rest()) { this.last.x = 1e9; return; }
      let ok = !T.roadNear(s.x, s.z, 0.2);
      for (let k = 1; k < 4 && !ok; k++) { s.x -= s.dz * 1.2; s.z += s.dx * 1.2; ok = !T.roadNear(s.x, s.z, 0.2); }
      const y = ok ? T.heightAt(s.x, s.z) : null;
      if (y == null) continue;
      S.push({ m: mtx(s.x, y, s.z, s.dx, s.dz), side: s.side, off: s.off, i: n });
      n += 3;
    }
    const C = [], old = this.cross;
    for (const q of cross) {
      if (await rest()) { this.last.x = 1e9; return; }
      const o = { x: q.x, z: q.z, on: 0, hold: 0, down: 0, booms: [], lamps: [] };
      const was = old.find((p) => Math.hypot(p.x - o.x, p.z - o.z) < 4);         // stod bommen nere fortsätter den vara det
      if (was) { o.on = was.on; o.hold = was.hold; o.down = was.down; }
      for (const [x0, z0, dx, dz] of q.arms) {
        const e = q.half + 1.1, x = x0 - dz * e, z = z0 + dx * e;
        const y = T.heightAt(x, z);
        if (y == null) continue;
        const p = { m: mtx(x, y, z, dx, dz), boom: null, light: q.kind < 4 };
        posts.push(p);
        if (p.light) { o.lamps.push(n); p.i = n; n += 3; }
        if (q.kind === 2) {
          const rd = T.heightAt(x0, z0), base = p.m.clone().multiply(_r.makeTranslation(0, Math.max(1, (rd == null ? y : rd) - y + 1), -0.2));
          p.boom = { base, len: q.ow ? q.half * 2 + 1 : q.half + 0.9, i: 0 };
          o.booms.push(p.boom);
        }
      }
      if (o.booms.length || o.lamps.length) C.push(o);
    }
    this.dispose();
    this.group.position.set(0, 0, 0);
    this.signals = S; this.cross = C;
    const add = (k, list, mat = this.mat) => {
      if (!list.length) return null;
      const im = new THREE.InstancedMesh(this.geos[k], mat, list.length);
      list.forEach((q, i) => im.setMatrixAt(i, q));
      im.frustumCulled = false;
      this.meshes[k] = im;
      this.group.add(im);
      return im;
    };
    add('signal', S.map((s) => s.m));
    add('cross', posts.map((p) => p.m));
    add('board', posts.filter((p) => p.light).map((p) => p.m));
    const booms = posts.filter((p) => p.boom);
    add('motor', booms.map((p) => p.m));
    if (add('boom', booms.map((p) => p.m))) {
      booms.forEach((p, i) => { p.boom.i = i; });
      for (const o of C) for (const b of o.booms) this.setBoom(b, o.down);
    }
    const L = new Array(n);
    const at = (M, x, y, z) => M.clone().multiply(_r.makeTranslation(x, y, z));
    for (const s of S) for (let k = 0; k < 3; k++) L[s.i + k] = at(s.m, 0, 3.28 - k * 0.33, 0.12);
    for (const p of posts) if (p.light) { L[p.i] = at(p.m, -0.16, 2.17, 0.13); L[p.i + 1] = at(p.m, 0.16, 2.17, 0.13); L[p.i + 2] = at(p.m, 0, 1.9, 0.13); }
    if (add('lamp', L, this.lampMat)) {
      this.lampState = new Int8Array(n).fill(-1);
      this.meshes.lamp.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3);
      this.tickT = 0;
    }
  }
}
