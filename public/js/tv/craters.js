/*
 * craters.js – Kratrar efter explosioner nära marken.
 *
 * Marken, vägarna och broarna (headlight.js) slänger bort sina pixlar inom kratern, och under hålet
 * ritas en skål av jord och grus med en upptryckt kant runt om. Fysiken (terrain.surfaceAt) följer
 * samma form, så fordon och figurer kör ned i kratern. Servern håller kratrarna (samma för alla) och
 * återställer marken när ingen spelare är inom 2 km; här visas de CRATER_MAX närmaste.
 */
import * as THREE from '../../lib/three/three.module.js';
import { craterUniforms, CRATER_MAX } from './headlight.js';

const RINGS = 9, SEGS = 28, OUT = 1.35;      // skålen + kanten ut till OUT × radien

// Formen: djup ned till mitten, en kant (lip) strax utanför radien. t = avstånd / radie
function profile(t, depth) {
  const lip = depth * 0.28 * Math.exp(-(((t - 1) / 0.2) ** 2));
  return (t < 1 ? -depth * (1 - t * t) : 0) + lip;
}

// Jord och grus: brun jord med småsten, klumpar och lite mörkare fläckar (ritas en gång)
function soilTexture() {
  const S = 256, c = document.createElement('canvas');
  c.width = c.height = S;
  const g = c.getContext('2d'), img = g.createImageData(S, S), d = img.data;
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < S * S; i++) {
    const n = rnd() * 0.25 + 0.75;
    d[i * 4] = 104 * n; d[i * 4 + 1] = 84 * n; d[i * 4 + 2] = 64 * n; d[i * 4 + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  for (let i = 0; i < 900; i++) {                       // grus: grå småsten
    const v = 110 + rnd() * 70, r = 0.6 + rnd() * 1.8;
    g.fillStyle = `rgb(${v},${v * 0.97},${v * 0.92})`;
    g.beginPath(); g.arc(rnd() * S, rnd() * S, r, 0, 7); g.fill();
  }
  for (let i = 0; i < 120; i++) {                       // jordklumpar: mörkare
    const r = 2 + rnd() * 6;
    g.fillStyle = `rgba(55,42,30,${0.25 + rnd() * 0.3})`;
    g.beginPath(); g.ellipse(rnd() * S, rnd() * S, r, r * (0.5 + rnd() * 0.5), rnd() * 3, 0, 7); g.fill();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export class Craters {
  constructor(scene, terrain, geo) {
    this.scene = scene; this.terrain = terrain; this.geo = geo;
    this.all = new Map();                               // id -> { id, lat, lon, alt, r } (från servern)
    this.list = [];                                     // de som visas: { id, x, z, y, r, depth, mesh }
    this.air = new Set();                               // explosioner i luften: ingen krater
    this.mat = new THREE.MeshBasicMaterial({ map: soilTexture(), vertexColors: true, transparent: true });
    this.lastUpd = 0;
    terrain.craterAt = (x, z) => this.at(x, z);
  }

  // Från servern: alla kratrar (när man ansluter), en ny (med explosionen) eller en som återställts
  setAll(list) { for (const c of list) this.all.set(c.id, c); this.lastUpd = 0; }
  addOne(c) { this.all.set(c.id, c); this.lastUpd = 0; }
  removeOne(id) {
    this.all.delete(id); this.air.delete(id);
    const c = this.list.find((o) => o.id === id);
    if (c) this.drop(c);
  }

  // Varje sekund: de CRATER_MAX närmaste inom 2 km visas (och byggs när marken där har laddats)
  update(pos, now) {
    if (now - this.lastUpd < 1000) return;
    this.lastUpd = now;
    const T = this.terrain, want = [];
    for (const c of this.all.values()) {
      if (this.air.has(c.id)) continue;
      const w = this.geo.toWorld(c.lat, c.lon), d = Math.hypot(w.x - pos.x, w.z - pos.z);
      if (d < 2000) want.push([d, c, w]);
    }
    want.sort((a, b) => a[0] - b[0]);
    want.length = Math.min(want.length, CRATER_MAX);
    const keep = new Set(want.map((x) => x[1].id));
    for (const c of [...this.list]) if (!keep.has(c.id)) this.drop(c);
    for (const [, c, w] of want) {
      if (this.list.some((o) => o.id === c.id)) continue;
      const y = T.heightAt(w.x, w.z);
      if (y == null) continue;                                       // marken har inte laddats
      if (c.alt - y > Math.max(3, c.r * 1.5) || (T.isWaterAt && T.isWaterAt(w.x, w.z))) { this.air.add(c.id); continue; }
      this.build(c.id, w.x, w.z, y, c.r);
    }
  }

  build(id, x, z, y, r) {
    const T = this.terrain, depth = r * 0.38;
    // Skålen: ringar ut från mitten, höjden från marken (utan kratrar) plus formen; kanten tonas ut
    const n = (RINGS + 1) * SEGS + 1, P = new Float32Array(n * 3), C = new Float32Array(n * 4), U = new Float32Array(n * 2);
    const idx = [];
    const put = (k, dx, dz, t) => {
      const g = T.heightAt(x + dx, z + dz);
      P[k * 3] = dx; P[k * 3 + 1] = (g != null ? g : y) + profile(t, depth) + 0.06 - y; P[k * 3 + 2] = dz;
      U[k * 2] = (x + dx) / 3; U[k * 2 + 1] = (z + dz) / 3;
      const sh = t < 1 ? 0.45 + 0.55 * t : 1;                   // mörkare (sotigt) ned mot mitten
      C[k * 4] = C[k * 4 + 1] = C[k * 4 + 2] = sh;
      C[k * 4 + 3] = t <= 1.08 ? 1 : Math.max(0, 1 - (t - 1.08) / (OUT - 1.08));
    };
    put(0, 0, 0, 0);
    for (let i = 1; i <= RINGS + 1; i++) {
      const tt = i <= RINGS ? i / RINGS : OUT;
      for (let s = 0; s < SEGS; s++) {
        const a = s / SEGS * Math.PI * 2, jag = 1 + 0.08 * Math.sin(a * 5 + id) * Math.min(1, tt);
        put(1 + (i - 1) * SEGS + s, Math.cos(a) * r * tt * jag, Math.sin(a) * r * tt * jag, tt);
      }
    }
    for (let s = 0; s < SEGS; s++) idx.push(0, 1 + (s + 1) % SEGS, 1 + s);
    for (let i = 1; i <= RINGS; i++) {
      const a0 = 1 + (i - 1) * SEGS, b0 = 1 + i * SEGS;
      for (let s = 0; s < SEGS; s++) {
        const s1 = (s + 1) % SEGS;
        idx.push(a0 + s, a0 + s1, b0 + s, a0 + s1, b0 + s1, b0 + s);
      }
    }
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(P, 3));
    geom.setAttribute('color', new THREE.BufferAttribute(C, 4));
    geom.setAttribute('uv', new THREE.BufferAttribute(U, 2));
    geom.setIndex(idx);
    const mesh = new THREE.Mesh(geom, this.mat);
    mesh.position.set(x, y, z);
    mesh.renderOrder = 3;
    this.scene.add(mesh);
    this.list.push({ id, x, z, y, r, depth, mesh });
    this.sync();
  }

  drop(c) {
    this.scene.remove(c.mesh); c.mesh.geometry.dispose();
    this.list.splice(this.list.indexOf(c), 1);
    this.sync();
  }

  // Hålen i marken (shadern): lite innanför skålens kant, så att ingen springa syns
  sync() {
    const U = craterUniforms.uCrater.value;
    for (let i = 0; i < CRATER_MAX; i++) {
      const c = this.list[i];
      if (c) U[i].set(c.x, c.y, c.z, c.r * 0.97); else U[i].set(0, 0, 0, 0);
    }
  }

  // Höjdändringen i (x, z) från kratrarna (för fysiken)
  at(x, z) {
    let h = 0;
    for (const c of this.list) {
      const dx = x - c.x, dz = z - c.z, R = c.r * OUT;
      if (dx * dx + dz * dz < R * R) h += profile(Math.hypot(dx, dz) / c.r, c.depth);
    }
    return h;
  }

  shift(dx, dz) {
    for (const c of this.list) { c.x -= dx; c.z -= dz; c.mesh.position.x -= dx; c.mesh.position.z -= dz; }
    this.sync();
  }

  setTint(col) { this.mat.color.copy(col); }

  // Ny startplats (marken laddas om): skålarna byggs igen när marken finns
  reset() { while (this.list.length) this.drop(this.list[0]); this.air.clear(); this.lastUpd = 0; }
}
