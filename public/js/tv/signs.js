/*
 * signs.js – Hastighetsskyltar längs vägarna.
 *
 * Vägdatan har OSM:s maxspeed (km/h / 10, bit 15–18 i vägkoden). En skylt sätts ~8 m in på en
 * väglinje där ingen anslutande väg (i linjens ändpunkt) har samma hastighet men minst en har en
 * annan känd hastighet – alltså där hastigheten ändras, eller där man svänger in på en väg med
 * annan hastighet. Skylten står till höger i färdriktningen och vänd mot trafiken; för
 * dubbelriktade vägar även i motsatt riktning. Svensk utformning: vit skiva, röd kant, svart tal.
 * En draw call per hastighet (instansierade), byggs om när fordonet flyttat sig en bit.
 */
import * as THREE from '../../lib/three/three.module.js';
import { geo } from './geo.js';
import { work } from './work.js';
import { roadWidth } from './roadmesh.js';

const RADIUS = 1200;          // m runt fordonet
const MAX_SIGNS = 600;
const INTO = 16;              // m in på vägen (förbi korsningens hörnrundning)
const H = 2.1;                // skivans mitt över marken
const R = 0.4;                // skivans radie
const drivable = (c) => c <= 6 || c === 9;

function signTexture(kmh) {
  const S = 128, cv = document.createElement('canvas');
  cv.width = cv.height = S;
  const g = cv.getContext('2d');
  g.fillStyle = '#7d8084'; g.fillRect(0, 0, S, S);              // hörnen: stolpe och baksida
  g.beginPath(); g.arc(S / 2, S / 2, S / 2 - 1, 0, Math.PI * 2); g.fillStyle = '#d6262b'; g.fill();
  g.beginPath(); g.arc(S / 2, S / 2, S * 0.36, 0, Math.PI * 2); g.fillStyle = '#ffffff'; g.fill();
  g.fillStyle = '#111'; g.textAlign = 'center'; g.textBaseline = 'middle';
  const txt = String(kmh);
  g.font = `bold ${txt.length > 2 ? 40 : 54}px Arial, sans-serif`;
  g.fillText(txt, S / 2, S / 2 + 3);
  const t = new THREE.CanvasTexture(cv);
  t.anisotropy = 4;
  return t;
}

// Stolpe + skiva fram (vänd mot +z) + grå baksida, i en geometri med UV in i skylttexturen
function signGeometry() {
  const pos = [], uv = [], G = [0.02, 0.02];
  const tri = (a, b, c, ua, ub, uc) => { pos.push(...a, ...b, ...c); uv.push(...ua, ...ub, ...uc); };
  const N = 24;
  for (let i = 0; i < N; i++) {
    const a0 = (i / N) * Math.PI * 2, a1 = ((i + 1) / N) * Math.PI * 2;
    const p0 = [Math.cos(a0) * R, H + Math.sin(a0) * R], p1 = [Math.cos(a1) * R, H + Math.sin(a1) * R];
    const u0 = [0.5 + Math.cos(a0) * 0.5, 0.5 + Math.sin(a0) * 0.5], u1 = [0.5 + Math.cos(a1) * 0.5, 0.5 + Math.sin(a1) * 0.5];
    tri([0, H, 0.03], [p0[0], p0[1], 0.03], [p1[0], p1[1], 0.03], [0.5, 0.5], u0, u1);       // framsida
    tri([0, H, 0.01], [p1[0], p1[1], 0.01], [p0[0], p0[1], 0.01], G, G, G);                 // baksida
  }
  // Stolpen (fyrkantig, 6 cm)
  const w = 0.03, top = H;
  const c = [[-w, -w], [w, -w], [w, w], [-w, w]];
  for (let i = 0; i < 4; i++) {
    const [x0, z0] = c[i], [x1, z1] = c[(i + 1) % 4];
    tri([x0, 0, z0 - 0.03], [x1, 0, z1 - 0.03], [x1, top, z1 - 0.03], G, G, G);
    tri([x0, 0, z0 - 0.03], [x1, top, z1 - 0.03], [x0, top, z0 - 0.03], G, G, G);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  return g;
}

export class SpeedSigns {
  constructor(scene, terrain) {
    this.terrain = terrain;
    this.group = new THREE.Group();
    scene.add(this.group);
    this.geom = signGeometry();
    this.mats = new Map();       // km/h -> material
    this.tint = new THREE.Color(1, 1, 1);
    this.meshes = [];
    this.last = { x: 1e9, z: 1e9, t: 0 };
    this.busy = false;
    this.count = 0;
  }

  mat(kmh) {
    let m = this.mats.get(kmh);
    if (!m) {
      m = new THREE.MeshBasicMaterial({ map: signTexture(kmh), side: THREE.DoubleSide });
      m.color.copy(this.tint);
      this.mats.set(kmh, m);
    }
    return m;
  }

  setTint(c) {
    this.tint.copy(c);
    for (const m of this.mats.values()) m.color.copy(c);
  }

  shift(dx, dz) {
    this.group.position.x -= dx; this.group.position.z -= dz;
    this.last.x -= dx; this.last.z -= dz;
  }

  clear() { this.dispose(); this.last.x = 1e9; }

  dispose() {
    for (const m of this.meshes) { this.group.remove(m); m.dispose(); }
    this.meshes = [];
    this.count = 0;
  }

  update(pos, now) {
    const moved = Math.hypot(pos.x - this.last.x, pos.z - this.last.z);
    if (this.busy || (moved < 250 && now - this.last.t < 20000) || now - this.last.t < 1500) return;
    this.last.x = pos.x; this.last.z = pos.z; this.last.t = now;
    this.rebuild(pos.x, pos.z);
  }

  async rebuild(px, pz) {
    this.busy = true;
    try {
      const RZ = 14, s = geo.tileSize(RZ), m = s / 4096;
      const a = geo.worldToTile(RZ, px - RADIUS, pz - RADIUS), b = geo.worldToTile(RZ, px + RADIUS, pz + RADIUS);
      const tiles = [];
      for (let ty = a.ty; ty <= b.ty; ty++) for (let tx = a.tx; tx <= b.tx; tx++) tiles.push([tx, ty, this.terrain.roadTile(tx, ty)]);
      const res = await Promise.all(tiles.map((t) => t[2]));
      const signs = [];
      for (let n = 0; n < tiles.length; n++) {
        const list = res[n];
        if (!list) continue;
        const o = geo.tileOrigin(RZ, tiles[n][0], tiles[n][1]);
        // Alla punkter på körbara vägar med känd hastighet, för att hitta anslutningar
        const at = new Map();
        const key = (x, y) => Math.round(x) + ',' + Math.round(y);
        list.forEach((l, li) => {
          const c = l[0] & 15, v = (l[0] >> 15) & 15;
          if (!drivable(c) || !v) return;
          for (let i = 1; i < l.length; i += 2) {
            const k = key(l[i], l[i + 1]);
            let e = at.get(k);
            if (!e) at.set(k, (e = []));
            e.push(li, v);
          }
        });
        // Hastigheterna på andra vägar som ansluter i punkten (inom ~1 enhet ≈ 0,6 m)
        const near = (x, y, self) => {
          const out = [];
          const rx = Math.round(x), ry = Math.round(y);
          for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
            const e = at.get((rx + i) + ',' + (ry + j));
            if (e) for (let q = 0; q < e.length; q += 2) if (e[q] !== self) out.push(e[q + 1]);
          }
          return out;
        };
        list.forEach((l, li) => {
          const code = l[0], c = code & 15, v = (code >> 15) & 15;
          if (!drivable(c) || v < 2 || code & 0x200) return;
          const ow = (code >> 8) & 1, half = roadWidth(code) / 2;
          const ends = ow ? [1] : [1, l.length - 2];
          for (const e of ends) {
            const X = l[e], Y = l[e + 1];
            if (X < 0 || Y < 0 || X >= 4096 || Y >= 4096) continue;       // ändpunkten i granntilen
            const nb = near(X, Y, li);
            if (!nb.length || nb.includes(v)) continue;
            // Gå INTO m in längs linjen från ändpunkten
            const dir = e === 1 ? 2 : -2;
            let d = INTO / m, i = e, hit = null;
            while (i + dir >= 1 && i + dir < l.length) {
              const x0 = l[i], y0 = l[i + 1], x1 = l[i + dir], y1 = l[i + dir + 1];
              const len = Math.hypot(x1 - x0, y1 - y0);
              if (len >= d) { const t = d / len; hit = [x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, (x1 - x0) / len, (y1 - y0) / len]; break; }
              d -= len; i += dir;
            }
            if (!hit) continue;                                           // för kort väg
            const [hx, hy, dx, dy] = hit;
            if (hx < 0 || hy < 0 || hx >= 4096 || hy >= 4096) continue;
            const off = half + 1.8;                                       // bredvid vägen, inte på vägrenen
            const wx = o.x + hx * m - dy * off, wz = o.z + hy * m + dx * off;   // höger om färdriktningen
            if (Math.abs(wx - px) > RADIUS || Math.abs(wz - pz) > RADIUS) continue;
            signs.push([wx, wz, Math.atan2(-dx, -dy), v * 10, Math.hypot(wx - px, wz - pz)]);
          }
        });
      }
      if (signs.length > MAX_SIGNS) { signs.sort((p, q) => p[4] - q[4]); signs.length = MAX_SIGNS; }
      await this.build(signs);
    } finally { this.busy = false; }
  }

  // I bitar om ~2 ms (de gamla skyltarna står kvar tills de nya är klara)
  async build(signs) {
    const by = new Map(), X = this.last.x, Z = this.last.z;
    let t0 = performance.now();
    for (const sg of signs) {
      if (performance.now() - t0 > 2) {
        await new Promise((r) => setTimeout(r, 8));
        if (this.last.x !== X || this.last.z !== Z) { this.last.x = 1e9; return; }      // origo flyttades: börja om
        t0 = performance.now();
      }
      if (this.terrain.roadNear(sg[0], sg[1], 1.0)) continue;          // minst 1 m från alla vägar (även den egna)
      const g = this.terrain.heightAt(sg[0], sg[1]);
      if (g == null) continue;
      sg.push(g);
      let a = by.get(sg[3]);
      if (!a) by.set(sg[3], (a = []));
      a.push(sg);
    }
    this.dispose();
    this.group.position.set(0, 0, 0);
    const mtx = new THREE.Matrix4(), rot = new THREE.Matrix4();
    for (const [kmh, list] of by) {
      const im = new THREE.InstancedMesh(this.geom, this.mat(kmh), list.length);
      list.forEach((sg, i) => {
        rot.makeRotationY(sg[2]);
        mtx.makeTranslation(sg[0], sg[5] - 0.1, sg[1]).multiply(rot);
        im.setMatrixAt(i, mtx);
      });
      im.instanceMatrix.needsUpdate = true;
      im.frustumCulled = false;
      this.meshes.push(im);
      this.group.add(im);
      this.count += list.length;
    }
  }
}
