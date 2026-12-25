/*
 * farforest.js – skog långt bort, bortom de vanliga träden (trees.js).
 *
 * - Bara skogsytorna från OpenStreetMap (samma data som färgar marken), inte trädhöjdskartan: ingen
 *   extra hämtning per träd. Vägar hålls fria precis som för de nära träden (trees.woodMask).
 * - Glesare rutnät (GRID m) och bredare kronor: på flera kilometers håll syns ändå bara silhuetten.
 * - En InstancedMesh per z14-ruta (ett draw call per ~1,4 km-ruta) med samma trädatlas som de nära träden.
 * - Övergången: shadern ritar bara fjärrträd längre bort än de nära trädens täckning (uInner) och tonar
 *   ut dem mot ytterkanten (uOuter), med dithering så att det inte blir någon hård kant.
 */
import * as THREE from '../../lib/three/three.module.js';
import { geo } from './geo.js';
import { work } from './work.js';
import { ALPHA_MIP_FIX } from './trees.js';

const FZ = 14;
const GRID = 15;            // m mellan fjärrträden (± slump)
const MAX_LOADS = 2;
const CELLS_SPRUCE = [0, 1, 2, 4], CELLS_LEAFY = [5, 7];
const R_SPRUCE = 0.22, R_LEAFY = 0.42;     // kronans räckvidd i andel av bildens bredd (ungefär, se trees.js)

function rnd(a, b) {
  const s = Math.sin(a * 12.9898 + b * 78.233) * 43758.5453;
  return s - Math.floor(s);
}

function farMaterial(map, uni) {
  const mat = new THREE.MeshBasicMaterial({ map, alphaTest: 0.45, side: THREE.DoubleSide, vertexColors: true });
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uInner = uni.uInner;
    sh.uniforms.uOuter = uni.uOuter;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aCell;\nvarying float vFarD;')
      .replace('#include <uv_vertex>', '#include <uv_vertex>\n#ifdef USE_MAP\n' +
        'float aRow = floor(aCell / 4.0);\n' +
        'vMapUv = vec2((uv.x + aCell - aRow * 4.0) / 4.0, (uv.y + 1.0 - aRow) / 2.0);\n#endif')
      .replace('#include <fog_vertex>', '#include <fog_vertex>\n' +
        'vec4 fo = modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);\n' +
        'vFarD = length(fo.xz - cameraPosition.xz);');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vFarD;\nuniform float uInner;\nuniform float uOuter;')
      .replace('#include <clipping_planes_fragment>', '#include <clipping_planes_fragment>\n' +
        'float fh = fract(sin(dot(floor(gl_FragCoord.xy), vec2(12.9898, 78.233))) * 43758.5453);\n' +
        // Övergångarna (prickade) får högst en femtedel resp. en tredjedel av fjärrskogens bredd, annars blir
        // hela skogen prickig när trädavståndet är kort (medelkvalitet, automatisk sänkning)
        'float span = max(1.0, uOuter - uInner);\n' +
        'if (vFarD < uInner + fh * min(120.0, span * 0.2) || vFarD > uOuter - fh * min(400.0, span * 0.33)) discard;')
      .replace('#include <map_fragment>', ALPHA_MIP_FIX);
  };
  return mat;
}

export class FarForest {
  constructor(scene, terrain, trees) {
    this.scene = scene;
    this.terrain = terrain;
    this.trees = trees;
    this.tiles = new Map();         // "x/y" -> { wx, wy, state, wood, roads, mesh, d, built }
    this.uni = { uInner: { value: 0 }, uOuter: { value: 0 } };
    this.mat = farMaterial(trees.mat.map, this.uni);
    this.job = null;
    this.loading = 0;
    this.count = 0;
    this.lastPlan = 0;
  }

  clear() {
    if (this.job) { this.job.gen.return(); this.job = null; }
    for (const t of this.tiles.values()) this.dispose(t);
    this.tiles.clear();
    this.count = 0;
  }

  dispose(t) {
    if (t.mesh) { this.scene.remove(t.mesh); t.mesh.geometry.dispose(); t.mesh.dispose(); t.mesh = null; }
  }

  shift(dx, dz) {
    if (this.job) { this.job.gen.return(); this.job.t.built = false; this.job = null; }
    for (const t of this.tiles.values()) if (t.mesh) { t.mesh.position.x -= dx; t.mesh.position.z -= dz; t.mesh.updateMatrix(); }
  }

  // radius: hur långt bort fjärrskogen når (0 = av). inner: hur långt de nära träden täcker.
  update(pos, radius, inner, now) {
    if (!radius) { if (this.tiles.size) this.clear(); return; }
    this.mat.color.copy(this.trees.mat.color);
    this.uni.uInner.value = inner;
    this.uni.uOuter.value = radius;
    if (now - this.lastPlan > 500) this.plan(pos, radius, inner, now);
    this.step();
  }

  plan(pos, radius, inner, now) {
    this.lastPlan = now;
    const s = geo.tileSize(FZ), r = radius + s;
    const a = geo.worldToTile(FZ, pos.x - r, pos.z - r), b = geo.worldToTile(FZ, pos.x + r, pos.z + r);
    const want = new Set();
    for (let ty = a.ty; ty <= b.ty; ty++) for (let tx = a.tx; tx <= b.tx; tx++) {
      const o = geo.tileOrigin(FZ, tx, ty);
      const dx = Math.max(o.x - pos.x, 0, pos.x - (o.x + s)), dz = Math.max(o.z - pos.z, 0, pos.z - (o.z + s));
      const d = Math.hypot(dx, dz);
      const fx = Math.max(Math.abs(o.x - pos.x), Math.abs(o.x + s - pos.x)), fz = Math.max(Math.abs(o.z - pos.z), Math.abs(o.z + s - pos.z));
      const key = tx + '/' + ty;
      const t = this.tiles.get(key);
      // Behåll med lite marginal (hysteres) så att rutor inte byggs om fram och tillbaka
      const lim = t ? radius + s * 0.5 : radius;
      if (d > lim || Math.hypot(fx, fz) < inner * 0.8) continue;
      want.add(key);
      if (t) { t.d = d; if (t.state === 'err' && now > t.retryAt) this.request(t); continue; }
      const nt = { wx: tx, wy: ty, state: 'new', wood: null, roads: null, mesh: null, d, built: false, retryAt: 0 };
      this.tiles.set(key, nt);
      this.request(nt);
    }
    for (const [key, t] of Array.from(this.tiles)) {
      if (want.has(key) || t.state === 'loading') continue;
      if (this.job && this.job.t === t) { this.job.gen.return(); this.job = null; }
      this.dispose(t);
      this.tiles.delete(key);
    }
    // Rutor som väntar på att få laddas (max MAX_LOADS samtidigt), närmast först
    const wait = [];
    for (const t of this.tiles.values()) if (t.state === 'new') wait.push(t);
    wait.sort((p, q) => p.d - q.d);
    for (const t of wait) this.request(t);
    let n = 0;
    for (const t of this.tiles.values()) if (t.mesh) n += t.mesh.count;
    this.count = n;
  }

  request(t) {
    if (this.loading >= MAX_LOADS) { t.state = 'new'; return; }
    t.state = 'loading';
    this.loading++;
    Promise.all([this.trees.wood(t.wx, t.wy), this.terrain.roadTile(t.wx, t.wy).catch(() => null)])
      .then(([wood, roads]) => { t.wood = wood; t.roads = roads; t.state = 'ok'; })
      .catch(() => { t.state = 'err'; t.retryAt = performance.now() + 8000; })
      .finally(() => { this.loading--; });
  }

  // Bygg högst en ruta åt gången, närmast först, inom bildrutans tidsbudget
  step() {
    if (!this.job) {
      let best = null;
      for (const t of this.tiles.values()) {
        if (t.state !== 'ok' || t.built) continue;
        if (!best || t.d < best.d) best = t;
      }
      if (!best) return;
      best.built = true;
      this.job = { t: best, gen: this.buildGen(best) };
    }
    if (!work.ok()) return;
    do { if (this.job.gen.next().done) { this.job = null; break; } } while (work.ok());
  }

  *buildGen(t) {
    if (!t.wood || !t.wood.length) return;          // ingen skog i rutan
    const s15 = geo.tileSize(FZ + 1), o = geo.tileOrigin(FZ, t.wx, t.wy);
    const pts = [];
    const G = Math.floor(s15 / GRID), empty = new Uint8Array(0);
    for (let q = 0; q < 4; q++) {
      const qx = q & 1, qy = q >> 1;
      const sub = { tx: t.wx * 2 + qx, ty: t.wy * 2 + qy, wood: t.wood, roads: t.roads, data: empty, count: 0 };
      const { mask, N } = yield* this.trees.woodMask(sub, s15, empty);
      yield;
      const M = s15 / N;
      for (let gj = 0; gj < G; gj++) {
        for (let gi = 0; gi < G; gi++) {
          const x = (gi + 0.1 + 0.8 * rnd(gi + sub.tx * 977, gj + sub.ty * 131)) * GRID;
          const z = (gj + 0.1 + 0.8 * rnd(gj + sub.ty * 613, gi + sub.tx * 389)) * GRID;
          if (mask[Math.min(N - 1, Math.floor(z / M)) * N + Math.min(N - 1, Math.floor(x / M))]) pts.push(x + qx * s15, z + qy * s15);
        }
        if ((gj & 15) === 15) yield;
      }
    }
    if (!pts.length) return;
    const total = pts.length / 2;
    const geom = this.trees.geoCross.clone();
    const cells = new Float32Array(total);
    geom.setAttribute('aCell', new THREE.InstancedBufferAttribute(cells, 1));
    const mesh = new THREE.InstancedMesh(geom, this.mat, total);
    const m = new THREE.Matrix4(), col = new THREE.Color(), rot = new THREE.Quaternion();
    const sc = new THREE.Vector3(), pp = new THREE.Vector3(), UP = new THREE.Vector3(0, 1, 0);
    let j = 0, miss = 0;
    for (let i = 0; i < pts.length; i += 2) {
      const x = pts[i], z = pts[i + 1];
      const g = this.terrain.heightAt(o.x + x, o.z + z);
      if (g == null) { miss++; continue; }
      const r1 = rnd(x * 1.3 + t.wx, z * 0.7 + t.wy), r2 = rnd(z * 2.1 + t.wy, x * 0.3 + t.wx);
      const conifer = rnd(z + t.wy * 7, x + t.wx * 13) < 0.7;
      const set = conifer ? CELLS_SPRUCE : CELLS_LEAFY;
      const h = (13 + 9 * r1) * 1.08;
      // Kronan så bred att grannarna (GRID m bort) nästan når varandra
      const w = Math.max(h * (0.9 + 0.2 * r2) * 1.3, GRID * 0.62 / (conifer ? R_SPRUCE : R_LEAFY) * (0.85 + 0.3 * r2));
      rot.setFromAxisAngle(UP, r2 * Math.PI);
      sc.set(w, h, w); pp.set(x, g - 1.2, z);
      m.compose(pp, rot, sc);
      mesh.setMatrixAt(j, m);
      cells[j] = set[Math.floor(r1 * 7.3 * set.length) % set.length];
      const k = conifer ? 1.45 + 0.25 * r1 : 0.95 + 0.15 * r1;
      col.setRGB(k * 0.97, k * 1.05, k * 0.92);
      mesh.setColorAt(j++, col);
      if ((j & 1023) === 0) yield;
    }
    // Terrängen under rutan fanns inte än: försök igen om en stund
    if (miss > total * 0.2) setTimeout(() => { if (this.tiles.get(t.wx + '/' + t.wy) === t) t.built = false; }, 4000);
    if (!j) { geom.dispose(); mesh.dispose(); return; }
    mesh.count = j;
    mesh.position.set(o.x, 0, o.z);
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    mesh.computeBoundingSphere();
    this.dispose(t);
    t.mesh = mesh;
    this.scene.add(mesh);
  }
}
