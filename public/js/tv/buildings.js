/*
 * buildings.js – Byggnader från OpenStreetMap (via serverns cache av OpenFreeMaps vektortiles, Overpass som reserv).
 *
 * - Hämtas per tile på zoomnivå 14 (~1,4 km) runt fordonet.
 * - Alla byggnader används för kollision (snabbt 2D-test i ett rutnät).
 * - Bara de närmaste ritas, inom en triangelbudget, sammanslagna till EN mesh (ett draw call).
 * - Ombyggnaden görs bit för bit inom bildrutans tidsbudget (work.js); de gamla husen syns tills de nya är klara.
 */
import * as THREE from '../../lib/three/three.module.js';
import { geo } from './geo.js';
import { work } from './work.js';
import { W, D, WIN, DOOR, facadeMaterial, SignAtlas, signBox, post } from './facade.js';
import { KINDS, BLANK, design, measure, mbr, regionOf, rnd, roofOf } from './bstyle.js';
import { deckHeightAt, bridgeHalfWidth } from './roadmesh.js';

const BZ = 14;              // zoomnivå för byggnads-tiles
const CELL = 32;            // rutstorlek (m) för kollisionsrutnätet
const TZ = 15;              // terrängrutorna vars flygbilder läggs på taken
const PLAIN_U = 0.04, PLAIN_V = 0.04;   // en slät (vit) punkt i fasadtexturen
const SUN = new THREE.Vector3(0.35, 0.85, 0.4).normalize();
// Byggnadstyper (från Overture, som har OSM:s building-tagg): kyrkor får torn, spira och brant sadeltak
const CHURCH = new Set(['church', 'chapel', 'cathedral']);
const CHURCH_WALL = [0.93, 0.92, 0.88], CHURCH_ROOF = [0.2, 0.21, 0.23], SPIRE = [0.16, 0.17, 0.19];
const DARK = [0.2, 0.2, 0.22], BRICK = [0.66, 0.4, 0.3];
// Verksamhet i huset (POI): hela huset får typens utseende (win), eller bara bottenvåningen blir
// butik/restaurang (gf) i högre hus. sign: fristående skylt (pylon) vid entrén eller skylt på fasaden.
const CIVIC_WIN = { win: W.CIVIC, door: D.DOUBLE, sign: 'pylon' };
const SHOP_GF = { gf: W.SHOP, door: D.GLASS, sign: 'facade' };
const SPORT = { wall: [0.76, 0.78, 0.8], roof: [0.5, 0.52, 0.55], win: W.INDUSTRY, door: D.GLASS, sign: 'pylon' };
const POI_DESIGN = {
  hospital: { wall: [0.93, 0.93, 0.9], roof: [0.55, 0.56, 0.58], win: W.CIVIC, door: D.GLASS, sign: 'pylon' },
  police: { wall: [0.72, 0.74, 0.77], roof: DARK, win: W.OFFICE, door: D.GLASS, sign: 'pylon' },
  fire_station: { wall: [0.6, 0.24, 0.18], roof: DARK, win: W.CIVIC, door: D.DOUBLE, garage: D.FIRE, sign: 'pylon' },
  school: { ...CIVIC_WIN, wall: [0.84, 0.7, 0.46], roof: [0.35, 0.3, 0.28] },
  college: { ...CIVIC_WIN, wall: BRICK },
  town_hall: { ...CIVIC_WIN, wall: BRICK },
  library: { wall: [0.8, 0.77, 0.71], win: W.OFFICE, door: D.GLASS, sign: 'pylon' },
  museum: { ...CIVIC_WIN, wall: [0.87, 0.83, 0.73] },
  railway: { ...CIVIC_WIN, wall: [0.7, 0.42, 0.32] },
  ferry_terminal: { wall: [0.86, 0.87, 0.87], win: W.OFFICE, door: D.GLASS, sign: 'pylon' },
  place_of_worship: { ...CIVIC_WIN, wall: [0.93, 0.92, 0.88], win: W.CHURCH },
  fuel: { wall: [0.95, 0.95, 0.95], roof: [0.6, 0.6, 0.62], win: W.SHOP, door: D.GLASS, sign: 'pylon', tall: true },
  sports_centre: SPORT, stadium: SPORT, swimming_pool: SPORT, ice_rink: SPORT,
  lodging: { gf: W.SHOP, door: D.GLASS, sign: 'facade' },
};
for (const c of 'grocery,shop,clothing_store,bakery,pharmacy,car,hairdresser,restaurant,fast_food,cafe,bar,beer,bank,post,cinema,theatre'.split(',')) POI_DESIGN[c] = SHOP_GF;
const WHOLE_CLS = new Set(('school,kindergarten,university,college,public,civic,government,hospital,townhall,fire_station,sports_hall,'
  + 'library,train_station,transportation,church,chapel,cathedral,mosque,temple,synagogue,religious,office,commercial,retail,museum,stadium').split(','));
const NEAR_R = 260;         // m: skorstenar, radhusdelar, ventilation och stolpar
const NO_TUNNELS = { ver: 0, under: () => false };
const SHOP_R = 220;         // m: företagens egna dörrar och skyltar
const FIX_R = 400;          // m: dörrar och skyltar ritas inom detta avstånd
// Broar genom byggnader (brotorn, förankringar, hus under en ramp – OSM/Overture ritar dem som hela
// hus): huset kapas under däcket och fortsätter först en bit ovanför (en öppning för vägen)
const CUT_UNDER = 1.6;      // m under däckets ovansida (däcket är 1,1 m tjockt)
const CUT_OVER = 6;         // fri höjd över däcket
const CUT_MIN = 3;          // tunnare överdel än så ritas inte
const RAIL_CLEAR = 7;       // m fri höjd i tunneln där ett spår går genom ett hus

// Hink med hörn och trianglar i förallokerade fält (återanvänds mellan ombyggnaderna: inget skräp, och
// fyrhörningar delar hörn – en tredjedel färre hörn att räkna på)
class Buf {
  constructor() { this.mat = null; this.n = 0; this.m = 0; this.size(2048); }
  size(c) {
    const o = this.p, i = this.i;
    this.cap = c;
    this.p = new Float32Array(c * 3); this.u = new Float32Array(c * 2); this.t = new Float32Array(c * 2); this.c = new Uint8Array(c * 3); this.i = new Uint32Array(c * 2);
    if (o) { this.p.set(o); this.u.set(this.ou); this.t.set(this.ot); this.c.set(this.oc); this.i.set(i); }
    this.ou = this.u; this.ot = this.t; this.oc = this.c;
  }
  start(mat) { this.mat = mat; this.n = this.m = 0; return this; }
  v(x, y, z, r, g, b, u, v, t, k) {
    if (this.n >= this.cap) this.size(this.cap * 2);
    const n = this.n++, a = n * 3, d = n * 2;
    this.p[a] = x; this.p[a + 1] = y; this.p[a + 2] = z;
    this.c[a] = r >= 1 ? 255 : r * 255; this.c[a + 1] = g >= 1 ? 255 : g * 255; this.c[a + 2] = b >= 1 ? 255 : b * 255;
    this.u[d] = u; this.u[d + 1] = v; this.t[d] = t; this.t[d + 1] = k;
    return n;
  }
  // Plats för en fyrhörning till i indexfältet
  need() { if (this.m + 8 > this.i.length) this.size(this.cap * 2); }
  // De senaste 3 eller 4 hörnen blir en triangel/fyrhörning
  tri() { const i = this.i, n = this.n; let m = this.m; i[m++] = n - 3; i[m++] = n - 2; i[m++] = n - 1; this.m = m; }
  quad() { const i = this.i, n = this.n; let m = this.m; i[m++] = n - 4; i[m++] = n - 3; i[m++] = n - 2; i[m++] = n - 4; i[m++] = n - 2; i[m++] = n - 1; this.m = m; }
  geometry() {
    const g = new THREE.BufferGeometry(), n = this.n;
    g.setAttribute('position', new THREE.BufferAttribute(this.p.slice(0, n * 3), 3));
    g.setAttribute('color', new THREE.BufferAttribute(this.c.slice(0, n * 3), 3, true));
    g.setAttribute('uv', new THREE.BufferAttribute(this.u.slice(0, n * 2), 2));
    g.setAttribute('wt', new THREE.BufferAttribute(this.t.slice(0, n * 2), 2));
    g.setIndex(new THREE.BufferAttribute(n < 65536 ? new Uint16Array(this.i.subarray(0, this.m)) : this.i.slice(0, this.m), 1));
    return g;
  }
}

export class Buildings {
  constructor(scene, terrain) {
    this.scene = scene;
    this.terrain = terrain;
    this.tiles = new Map();     // "x/y" -> { state, list, grid, retryAt }
    this.mesh = null;
    this.pool = [];             // hinkarna (Buf) mellan ombyggnaderna
    this.wallMat = facadeMaterial(4);
    this.signs = new SignAtlas();
    this.signMat = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide, map: this.signs.tex });
    this.ent = new Map();       // "z12x/z12y" -> löfte om ingångar
    this.roofChunks = null;
    this.lastRoofCheck = 0;
    this.lastBuild = { x: 1e9, z: 1e9, t: 0 };
    this.dirty = false;
    this.tris = 0;
    this.loading = 0;
    this.detail = true;         // typberoende utseende (kyrktorn m.m.) – av när den automatiska kvaliteten sparar
    this.ruins = new Set();     // sprängda hus ("tx/ty/n", n = husets nummer i serverns lista): ritas som ruiner
  }

  // --- Sprängda hus (moddar): ruinerna är låga, svedda väggrester utan kollision ---
  setRuin(id, on = true) {
    id = String(id);
    if (on) this.ruins.add(id); else this.ruins.delete(id);
    const m = /^(-?\d+)\/(-?\d+)\/(\d+)$/.exec(id);
    const t = m && this.tiles.get(m[1] + '/' + m[2]);
    if (t) for (const b of t.list) if (b.col === +m[3]) { b.ruin = on; this.dirty = true; }
  }

  // Hus (inte ruiner) vars grundyta ligger inom r m från punkten och som inte är helt under den.
  // [{ id, d (m till väggen, 0 = inuti), vol (m³ ungefär), x, z, top }], närmast först, högst max st.
  blastNear(x, z, y, r, max = 3) {
    const out = [], s = geo.tileSize(BZ), seen = new Set();
    const a = geo.worldToTile(BZ, x - r, z - r), c = geo.worldToTile(BZ, x + r, z + r);
    for (let ty = a.ty; ty <= c.ty; ty++) for (let tx = a.tx; tx <= c.tx; tx++) {
      const t = this.tiles.get(tx + '/' + ty);
      if (!t || t.state !== 'ok') continue;
      const o = geo.tileOrigin(BZ, tx, ty), lx = x - o.x, lz = z - o.z;
      for (let gy = Math.floor((lz - r) / CELL); gy <= Math.floor((lz + r) / CELL); gy++) {
        for (let gx = Math.floor((lx - r) / CELL); gx <= Math.floor((lx + r) / CELL); gx++) {
          const cell = t.grid.get(gx + gy * 1000);
          if (!cell) continue;
          for (const b of cell) {
            if (seen.has(b) || b.ruin) continue;
            seen.add(b);
            if (lx < b.minx - r || lx > b.maxx + r || lz < b.minz - r || lz > b.maxz + r) continue;
            const d = pointInPoly(b.pts, lx, lz) ? 0 : edgeDist(b.pts, lx, lz);
            if (d > r) continue;
            const base = b.base != null ? b.base : (this.terrain.heightAt(o.x + b.cx, o.z + b.cz) || 0);
            const top = base + b.h + (b.gable ? b.gable.rise : 0);
            if (y != null && y > top + r * 0.5) continue;                 // smällen var ovanför taket
            const vol = (b.maxx - b.minx) * (b.maxz - b.minz) * 0.75 * Math.max(3, b.h);
            out.push({ id: tx + '/' + ty + '/' + b.col, d, vol, x: o.x + b.cx, z: o.z + b.cz, top });
          }
        }
      }
    }
    out.sort((p, q) => p.d - q.d);
    return out.slice(0, max);
  }

  setDetail(on) {
    if (this.detail === on) return;
    this.detail = on;
    // Taken räknas om (med eller utan typens form)
    for (const t of this.tiles.values()) for (const b of t.list) b.church = undefined;
    this.dirty = true;
  }

  clear() {
    this.job = null;
    this.tiles.clear();
    this.removeMesh();
    this.lastBuild.x = 1e9;
    this.ent.clear();
  }

  shift(dx, dz) {
    if (this.mesh) { this.mesh.position.x -= dx; this.mesh.position.z -= dz; this.mesh.updateMatrix(); this.mesh.updateMatrixWorld(true); }
    if (this.job) { this.job = null; this.dirty = true; }     // påbörjad ombyggnad gäller den gamla origo
    this.lastBuild.x -= dx; this.lastBuild.z -= dz;
  }

  removeMesh() {
    if (!this.mesh) return;
    this.scene.remove(this.mesh);
    for (const m of this.mesh.children) m.geometry.dispose();
    this.mesh = null;
    this.tris = 0;
  }

  // active: om byggnader ska visas/kollideras (bil, eller flygplan på låg höjd)
  // near: grundavståndet (utan fps-ökningen). Längre bort än 2 × near hoppas småhus (bodar, garage) över.
  update(pos, active, budget, radius, now, near = radius) {
    if (!active) { this.job = null; this.removeMesh(); return; }
    // Ladda tiles inom synavståndet + marginal – närmaste först, så att byggnaderna runt fordonet kommer direkt
    const r = Math.max(900, radius + 400), s = geo.tileSize(BZ);
    const a = geo.worldToTile(BZ, pos.x - r, pos.z - r), b = geo.worldToTile(BZ, pos.x + r, pos.z + r);
    const c = geo.worldToTile(BZ, pos.x, pos.z);
    const list = [];
    for (let ty = a.ty; ty <= b.ty; ty++) for (let tx = a.tx; tx <= b.tx; tx++) {
      list.push({ tx, ty, d: Math.hypot(tx + 0.5 - (c.tx + c.u), ty + 0.5 - (c.ty + c.v)) });
    }
    list.sort((p, q) => p.d - q.d);
    for (const t of list) this.request(t.tx, t.ty, now);
    // Ta bort tiles långt borta
    for (const [key, t] of this.tiles) {
      const o = geo.tileOrigin(BZ, t.tx, t.ty);
      const keep = Math.max(6, Math.ceil(r / s) + 2) * s;
      if (Math.abs(o.x + s / 2 - pos.x) > keep || Math.abs(o.z + s / 2 - pos.z) > keep) this.tiles.delete(key);
    }
    // Ändrat avstånd (fps-ökningen): bygg om
    if (radius !== this.lastRadius) { if (this.lastRadius) this.dirty = true; this.lastRadius = radius; }
    const moved = Math.hypot(pos.x - this.lastBuild.x, pos.z - this.lastBuild.z);
    if (now - this.lastRoofCheck > 500) {
      this.lastRoofCheck = now;
      if (this.roofsStale()) this.dirty = true;
      if (this.bridgesStale()) this.dirty = true;
    }
    // Längre avstånd: ombyggnaden (som går igenom alla hus inom radien) görs mer sällan
    if (!this.job && (moved > 60 * Math.max(1, radius / near) || this.dirty) && now - this.lastBuild.t > 400) {
      this.dirty = false;
      this.job = this.rebuild({ x: pos.x, z: pos.z }, budget, radius, near);
      this.lastBuild.x = pos.x; this.lastBuild.z = pos.z; this.lastBuild.t = now;
    }
    // Minst 2 ms per bildruta (4 innan de första husen syns) även när terrängen tagit hela budgeten
    this.until = Math.max(work.end, performance.now() + (this.mesh ? 2 : 4));
    if (this.job && this.job.next().done) this.job = null;
  }

  request(tx, ty, now) {
    const key = tx + '/' + ty;
    let t = this.tiles.get(key);
    if (t && !(t.state === 'err' && now > t.retryAt)) return;
    if (this.loading >= 4) return;
    t = { tx, ty, state: 'loading', list: [], grid: new Map(), retryAt: 0 };
    this.tiles.set(key, t);
    this.loading++;
    fetch('api/byggnader/' + tx + '/' + ty + '.json?v=10')
      .then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); })
      .then(async (j) => {
        if (this.tiles.get(key) !== t) return;
        await this.parse(t, j.b || [], j.t, j.p, j.u, j.x);
        if (this.tiles.get(key) !== t) return;
        t.state = 'ok';
        this.dirty = true;
        this.loadEntrances(t);
        this.loadShops(t);
      })
      .catch(() => { t.state = 'err'; t.retryAt = performance.now() + 30000; })
      .finally(() => { this.loading--; });
  }

  // Omvandla serverns format (0..4096 inom tilen) till meter relativt tilens nordvästra hörn
  async parse(t, arr, types, pois, use, extra) {
    let t0 = performance.now();
    const s = geo.tileSize(BZ) / 4096;
    const cls = new Map(types || []), poi = new Map((pois || []).map((p) => [p[0], p])), ext = new Map((extra || []).map((e) => [e[0], e.slice(1)]));
    for (let n = 0; n < arr.length; n++) {
      if ((n & 31) === 31 && performance.now() - t0 > 3) { await new Promise((r) => setTimeout(r, 8)); t0 = performance.now(); }   // i bitar: inget hack
      const a = arr[n];
      const cnt = (a.length - 1) >> 1;
      if (cnt < 3) continue;
      const pts = new Float32Array(cnt * 2);
      let minx = 1e9, maxx = -1e9, minz = 1e9, maxz = -1e9, cx = 0, cz = 0;
      for (let i = 0; i < cnt; i++) {
        const x = a[1 + i * 2] * s, z = a[2 + i * 2] * s;
        pts[i * 2] = x; pts[i * 2 + 1] = z;
        if (x < minx) minx = x; if (x > maxx) maxx = x;
        if (z < minz) minz = z; if (z > maxz) maxz = z;
        cx += x; cz += z;
      }
      const u = (use && use[n]) || '-', lu = u === '_' ? '-' : u.toLowerCase();
      const b = { pts, h: a[0], h0: a[0], real: u !== lu, lu, x: ext.get(n) || null, type: null, gable: null, minx, maxx, minz, maxz, cx: cx / cnt, cz: cz / cnt, roof: null, base: null, baseZ: -1, col: n, cls: cls.get(n) || null, church: undefined, style: null, poi: null, pname: null, design: null, ent: null, front: null, ruin: this.ruins.has(t.tx + '/' + t.ty + '/' + n) };
      const pp = poi.get(n);
      if (pp) {
        b.poi = pp[1]; b.pname = pp[2] || null; b.design = POI_DESIGN[b.poi] || null;
        // Hela huset får verksamhetens utseende bara om huset självt är en sådan byggnad (eller ett lågt hus
        // utan typ). Annars (vårdcentral i bostadshus, förskola i kvarteret, bokhandel …): bottenvåningen och fasadskylt.
        const whole = b.cls ? WHOLE_CLS.has(b.cls) : b.h <= 12 && b.poi !== 'library';
        if (b.design && b.design.win && !whole) b.design = { ...SHOP_GF, door: b.design.door };
      }
      // Dubblett (samma hus två gånger: konturen och en byggnadsdel, eller OSM + Overture): bara ett ritas,
      // det högsta, med typ och verksamhet från det som har dem
      const dup = (t.grid.get(Math.floor(b.cx / CELL) + Math.floor(b.cz / CELL) * 1000) || []).find((o) =>
        Math.abs(o.cx - b.cx) < 1.5 && Math.abs(o.cz - b.cz) < 1.5 &&
        Math.abs((o.maxx - o.minx) - (maxx - minx)) < 2 && Math.abs((o.maxz - o.minz) - (maxz - minz)) < 2);
      if (dup) {
        if (b.real > dup.real || b.real === dup.real && b.h0 > dup.h0) { dup.h = dup.h0 = b.h0; dup.real = b.real; }
        if (!dup.x) dup.x = b.x;
        if (!dup.cls && b.cls) dup.cls = b.cls;
        if (!dup.poi && b.poi) { dup.poi = b.poi; dup.pname = b.pname; dup.design = b.design; }
        continue;
      }
      t.list.push(b);
      // Lägg in i kollisionsrutnätet
      for (let gy = Math.floor(minz / CELL); gy <= Math.floor(maxz / CELL); gy++) {
        for (let gx = Math.floor(minx / CELL); gx <= Math.floor(maxx / CELL); gx++) {
          const k = gx + gy * 1000;
          let c = t.grid.get(k);
          if (!c) { c = []; t.grid.set(k, c); }
          c.push(b);
        }
      }
    }
    // Typ och utseende, när grannarna är kända
    const reg = regionOf(tileLat(t.ty + 0.5), (t.tx + 0.5) / 2 ** BZ * 360 - 180);
    const M = [];
    for (let i = 0; i < t.list.length; i++) {
      if ((i & 63) === 63 && performance.now() - t0 > 3) { await new Promise((r) => setTimeout(r, 8)); t0 = performance.now(); }
      M.push(measure(t.list[i].pts));
      t.list[i].home = M[i].area > 55 && M[i].area < 330;
    }
    for (let i = 0; i < t.list.length; i++) {
      if ((i & 63) === 63 && performance.now() - t0 > 3) { await new Promise((r) => setTimeout(r, 8)); t0 = performance.now(); }
      const b = t.list[i], gx = Math.floor(b.cx / CELL), gz = Math.floor(b.cz / CELL);
      let dense = 0, homes = 0;
      for (let q = -2; q <= 2; q++) for (let w = -2; w <= 2; w++) for (const o of t.grid.get(gx + w + (gz + q) * 1000) || []) { dense++; if (o.home) homes++; }
      design(b, M[i], { dense, homes }, reg);
      // Hela huset är verksamhetens (sjukhus, skola …): dess färger
      const des = b.design;
      if (des && des.win && !(b.x && b.x[2])) { b.style.wall = des.wall || b.style.wall; b.style.roof = des.roof || b.style.roof; b.style.gable = b.style.gable && !!b.x; }
    }
  }

  // Ingångar (OSM entrance) för z12-rutan: läggs på husen vars vägg de ligger på
  loadEntrances(t) {
    const lx = t.tx >> 2, ly = t.ty >> 2, key = lx + '/' + ly;
    let p = this.ent.get(key);
    if (!p) {
      p = fetch('api/ingangar/' + key + '.json').then((r) => (r.ok ? r.json() : null)).then((j) => (j ? j.e : null), () => null);
      this.ent.set(key, p);
      p.then((l) => { if (!l) setTimeout(() => { if (this.ent.get(key) === p) this.ent.delete(key); }, 60000); });
    }
    p.then((list) => {
      if (!list || this.tiles.get(t.tx + '/' + t.ty) !== t) return;
      const s = geo.tileSize(BZ);
      let any = false;
      for (const [ex, ey, mn] of list) {
        const X = ((lx + ex / 16384) * 4 - t.tx) * s, Z = ((ly + ey / 16384) * 4 - t.ty) * s;
        if (X < 0 || Z < 0 || X >= s || Z >= s) continue;
        const cell = t.grid.get(Math.floor(X / CELL) + Math.floor(Z / CELL) * 1000);
        if (!cell) continue;
        for (const b of cell) {
          if (X < b.minx - 1.5 || X > b.maxx + 1.5 || Z < b.minz - 1.5 || Z > b.maxz + 1.5) continue;
          if (edgeDist(b.pts, X, Z) > 1.5) continue;
          (b.ent || (b.ent = [])).push([X, Z, mn]);
          any = true;
          break;
        }
      }
      if (any) {
        for (const b of t.list) if (b.ent) b.ent.sort((p, q) => p[2] - q[2]);    // huvudingången först
        this.dirty = true;
      }
    });
  }

  // Företagen (api/foretag): läggs på huset de ligger i, annars på det närmaste inom 10 m
  async loadShops(t) {
    let list = null;
    for (let k = 0; k < 3 && !list; k++) {
      if (k) await new Promise((r) => setTimeout(r, 30000));
      if (this.tiles.get(t.tx + '/' + t.ty) !== t) return;
      list = await fetch('api/foretag/' + t.tx + '/' + t.ty + '.json').then((r) => (r.ok ? r.json() : null)).then((j) => (j ? j.p : null), () => null);
    }
    if (!list || this.tiles.get(t.tx + '/' + t.ty) !== t) return;
    const s = geo.tileSize(BZ) / 4096;
    let t0 = performance.now(), any = false;
    for (const [px, py, cls, name, osm] of list) {
      if (performance.now() - t0 > 2) { await new Promise((r) => setTimeout(r, 8)); t0 = performance.now(); }
      const X = px * s, Z = py * s;
      let best = null, bd = 10;
      for (let a = Math.floor((X - 10) / CELL); a <= Math.floor((X + 10) / CELL); a++) for (let c = Math.floor((Z - 10) / CELL); c <= Math.floor((Z + 10) / CELL); c++) {
        for (const b of t.grid.get(a + c * 1000) || []) {
          if (b === best || X < b.minx - 10 || X > b.maxx + 10 || Z < b.minz - 10 || Z > b.maxz + 10) continue;
          const d = pointInPoly(b.pts, X, Z) ? 0 : edgeDist(b.pts, X, Z);
          if (d < bd) { bd = d; best = b; }
        }
      }
      // Garage och lador har inga butiker; en villa bara när OSM säger det (annars är det någons hemadress)
      const home = best && /^(house|cabin|duplex|row|garage|garages|shed|barn|green)$/.test(best.type);
      if (!best || best.h < 2.2 || (best.maxx - best.minx) * (best.maxz - best.minz) < 25) continue;
      if (!osm && home) continue;
      const L = best.shops || (best.shops = []);
      if (L.length >= 24) continue;
      L.push({ x: X, z: Z, cls, name, osm });
      best.shopPos = null;
      if (!best.design) { best.design = SHOP_GF; best.poi = cls; best.pname = name; }
      any = true;
    }
    if (any) this.dirty = true;
  }

  // Var på huset företagen sitter: [vägg, meter längs den, företaget]. Luckor var 3:e meter längs väggarna; varje
  // företag tar den närmaste lediga, helst mot en gata, aldrig mot ett grannhus.
  placeShops(c, b, S) {
    const P = b.shopPos;
    if (P && P.det === this.detail && P.n === S.length) return P;
    const loaded = this.terrain.roadData.has(c.t.tx + '/' + c.t.ty), slots = [];
    S.forEach((s, i) => {
      if (s.len < 2.6) return;
      const mx = c.o.x + s.ax + s.ux * s.len / 2, mz = c.o.z + s.az + s.uz * s.len / 2;
      const road = loaded && (this.terrain.roadNear(mx + s.nx * 6, mz + s.nz * 6, 5) || this.terrain.roadNear(mx + s.nx * 14, mz + s.nz * 14, 6));
      const n = Math.max(1, Math.floor(s.len / 3)), w = s.len / n;
      for (let k = 0; k < n; k++) {
        const t = (k + 0.5) * w, x = s.ax + s.ux * t, z = s.az + s.uz * t, ox = x + s.nx * 1.2, oz = z + s.nz * 1.2;
        if ((c.t.grid.get(Math.floor(ox / CELL) + Math.floor(oz / CELL) * 1000) || []).some((o) => o !== b && pointInPoly(o.pts, ox, oz))) continue;
        slots.push({ i, t, x, z, w, pen: road ? 0 : 14, used: false });
      }
    });
    const out = [];
    for (const sh of b.shops.slice().sort((p, q) => q.osm - p.osm)) {
      let best = null, bd = Infinity;
      for (const q of slots) { if (q.used) continue; const d = Math.hypot(q.x - sh.x, q.z - sh.z) + q.pen; if (d < bd) { bd = d; best = q; } }
      if (!best) break;
      best.used = true;
      out.push([best.i, best.t, sh, best.w]);
    }
    out.det = this.detail; out.n = S.length;
    if (loaded) b.shopPos = out;
    return out;
  }

  // Kollision: ligger punkten (x, z) inuti en byggnad? Returnerar byggnadens topphöjd eller null.
  // y (fordonets höjd): i en byggnad som en bro går igenom gäller den del som y ligger i – under
  // öppningen den nedre delens tak (eller ingenting), i öppningen och ovanför den hela husets topp.
  hit(x, z, y = null) {
    const tt = geo.worldToTile(BZ, x, z);
    const t = this.tiles.get(tt.tx + '/' + tt.ty);
    if (!t || t.state !== 'ok') return null;
    const s = geo.tileSize(BZ);
    const lx = tt.u * s, lz = tt.v * s;
    const c = t.grid.get(Math.floor(lx / CELL) + Math.floor(lz / CELL) * 1000);
    if (!c) return null;
    for (const b of c) {
      if (b.ruin || lx < b.minx || lx > b.maxx || lz < b.minz || lz > b.maxz) continue;
      if (pointInPoly(b.pts, lx, lz)) {
        const base = b.base != null ? b.base : (this.terrain.heightAt(x, z) || 0);
        if (b.type === 'canopy' && y != null && y < base + b.h - 0.5) continue;      // under skärmtaket
        const cut = this.cutFor(b, t, base);
        if (cut && base + b.h + 0.5 + (b.gable ? b.gable.rise : 0) > cut[0][0]) {
          const P = Buildings.pieces(base, base + b.h + 0.5, cut);
          if (!P.length) continue;
          if (y == null) return P[0][1];
          // Delen som fordonet är i (eller strax under): dess tak; annars taket på delen närmast under
          let below = null;
          for (const [a, c] of P) {
            if (y >= a - 1 && y < c) return c;
            if (c <= y) below = c;
          }
          if (below != null) return below;
          continue;                                               // under alla delar: i en öppning
        }
        const k = b.church;
        if (k && this.detail) return base + (pointInPoly(k.tower, lx, lz) ? k.tip : k.eave + k.rise);
        return base + b.h + (b.gable ? b.gable.rise : 0);
      }
    }
    return null;
  }

  // Broarna som går genom byggnaden b (i tile t): { lo, hi } (m) – huset ritas upp till lo och från hi,
  // eller null. Bara terrängens redan uträknade broar (bridgeListCache) används; samma z14-rutor som husen.
  // Sparas tills rutans brolista ändras.
  bridgeCut(b, t) {
    const T = this.terrain, e = T.bridgeListCache && T.bridgeListCache.get(t.tx + '/' + t.ty);
    if (!e) return b.cut || null;                // inte uträknad (eller utrensad): behåll den förra
    const L = e.list;
    if (b.cutOf === L) return b.cut;
    b.cutOf = L; b.cut = null;
    const gaps = [];
    for (const B of L) {
      let mn = Infinity, mx = -Infinity;
      const hw = bridgeHalfWidth(B.code), n = B.x.length;
      let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
      for (let i = 0; i < n; i++) { x0 = Math.min(x0, B.x[i]); x1 = Math.max(x1, B.x[i]); z0 = Math.min(z0, B.z[i]); z1 = Math.max(z1, B.z[i]); }
      if (x1 + hw < b.minx || x0 - hw > b.maxx || z1 + hw < b.minz || z0 - hw > b.maxz) continue;
      // Längs bron var 2:a m, fem punkter tvärs över däcket
      for (let k = 0; k + 1 < n; k++) {
        const ax = B.x[k], az = B.z[k], ex = B.x[k + 1] - ax, ez = B.z[k + 1] - az, L2 = Math.hypot(ex, ez);
        if (L2 < 1e-6) continue;
        if (Math.max(ax, ax + ex) + hw < b.minx || Math.min(ax, ax + ex) - hw > b.maxx || Math.max(az, az + ez) + hw < b.minz || Math.min(az, az + ez) - hw > b.maxz) continue;
        const nx = -ez / L2, nz = ex / L2;
        for (let d = 0; d <= L2; d += 2) {
          const cx = ax + ex * d / L2, cz = az + ez * d / L2;
          for (const o of [-0.95, -0.5, 0, 0.5, 0.95]) {
            const px = cx + nx * hw * o, pz = cz + nz * hw * o;
            if (px < b.minx || px > b.maxx || pz < b.minz || pz > b.maxz || !pointInPoly(b.pts, px, pz)) continue;
            const h = deckHeightAt(B, px, pz);
            if (h == null) continue;
            if (h < mn) mn = h;
            if (h > mx) mx = h;
          }
        }
      }
      if (mn !== Infinity) gaps.push([mn - CUT_UNDER, mx + CUT_OVER]);
    }
    if (!gaps.length) return null;
    // En öppning per bro (sammanslagna där de överlappar)
    gaps.sort((p, q) => p[0] - q[0]);
    const m = [gaps[0]];
    for (const g of gaps) { const l = m[m.length - 1]; if (g[0] <= l[1]) l[1] = Math.max(l[1], g[1]); else m.push(g); }
    b.cut = m;
    return m;
  }

  // Går ett spår (i marknivå, ingen bro) genom huset? Då får det en tunnel: en öppning från marken upp
  // RAIL_CLEAR m, som där en bro går igenom (tåget kör under resten av huset). Sparas tills vägdatan byts.
  railThrough(b, t) {
    const r = this.terrain.roadData && this.terrain.roadData.get(t.tx + '/' + t.ty);
    if (!r) return !!b.rail;
    if (b.railOf === r) return b.rail;
    b.railOf = r; b.rail = false;
    const sc = geo.tileSize(BZ) / 4096;
    for (const l of r) {
      if ((l[0] & 15) !== 8 || l[0] & 0x200) continue;
      for (let i = 1; i + 3 < l.length; i += 2) {
        const ax = l[i] * sc, az = l[i + 1] * sc, ex = l[i + 2] * sc - ax, ez = l[i + 3] * sc - az;
        if (Math.max(ax, ax + ex) < b.minx || Math.min(ax, ax + ex) > b.maxx || Math.max(az, az + ez) < b.minz || Math.min(az, az + ez) > b.maxz) continue;
        const L = Math.hypot(ex, ez) || 1;
        for (let d = 0; d <= L; d += 2) if (pointInPoly(b.pts, ax + ex * d / L, az + ez * d / L)) return (b.rail = true);
      }
    }
    return false;
  }

  // Öppningarna i huset: broar som går igenom (bridgeCut) och tunneln för ett spår. base: husets fot.
  cutFor(b, t, base) {
    const bc = this.bridgeCut(b, t);
    if (!this.railThrough(b, t)) return bc;
    if (b.cfB === bc && b.cfBase === base) return b.cf;
    const all = [[base - 1, base + RAIL_CLEAR], ...(bc || [])].sort((p, q) => p[0] - q[0]);
    const m = [all[0].slice()];
    for (const g of all) { const l = m[m.length - 1]; if (g[0] <= l[1]) l[1] = Math.max(l[1], g[1]); else m.push(g.slice()); }
    b.cfB = bc; b.cfBase = base; b.cf = m;
    return m;
  }

  // Delarna [y0, y1] av byggnaden mellan base och top som finns kvar när bröppningarna (cut) tagits bort.
  // Den nedersta delen behöver vara minst 1 m, de andra CUT_MIN.
  static pieces(base, top, cut) {
    const out = [];
    let y = base;
    for (const [lo, hi] of cut) {
      if (lo > y && Math.min(lo, top) - y >= (y === base ? 1 : CUT_MIN)) out.push([y, Math.min(lo, top)]);
      y = Math.max(y, hi);
      if (y >= top) break;
    }
    if (top - y >= (y === base ? 1 : CUT_MIN)) out.push([y, top]);
    return out;
  }

  // Har brolistan ändrats för någon av de laddade rutorna? (husen byggs om)
  bridgesStale() {
    const C = this.terrain.bridgeListCache;
    if (!C) return false;
    let stale = false;
    for (const t of this.tiles.values()) {
      if (t.state !== 'ok') continue;
      const e = C.get(t.tx + '/' + t.ty);
      if (e && e.list !== t.blSeen) {
        t.blSeen = e.list;
        if (e.list.length || t.hadCut) stale = true;
      }
      // Vägdatan (spåren) kom eller byttes: hus med spår genom sig får sin tunnel
      const r = this.terrain.roadData && this.terrain.roadData.get(t.tx + '/' + t.ty);
      if (r && r !== t.rdSeen) { t.rdSeen = r; if (r.some((l) => (l[0] & 15) === 8)) stale = true; }
    }
    return stale;
  }

  // Generator: gör en bit i taget och väntar (yield) när bildrutans tidsbudget är slut
  *rebuild(pos, budget, radius, near = radius) {
    const far2 = 4 * near * near;     // (2 × near)²
    // Samla närliggande byggnader sorterade på avstånd
    const cand = [];
    let step = 0;
    const s = geo.tileSize(BZ);
    for (const t of this.tiles.values()) {
      if (t.state !== 'ok') continue;
      const o = geo.tileOrigin(BZ, t.tx, t.ty);
      // Hoppa över tiles som ligger helt utanför radien (de flesta av de laddade)
      const ex = Math.max(o.x - pos.x, 0, pos.x - (o.x + s)), ez = Math.max(o.z - pos.z, 0, pos.z - (o.z + s));
      if (ex * ex + ez * ez > radius * radius) continue;
      for (const b of t.list) {
        if (++step % 2000 === 0 && performance.now() > this.until) yield;
        const dx = o.x + b.cx - pos.x, dz = o.z + b.cz - pos.z;
        const d2 = dx * dx + dz * dz;
        if (d2 >= radius * radius) continue;
        if (d2 > far2 && (b.maxx - b.minx) * (b.maxz - b.minz) < 90) continue;   // småhus långt bort syns ändå inte
        cand.push({ b, o, d2, t });
      }
    }
    cand.sort((p, q) => p.d2 - q.d2);

    const ox = Math.round(pos.x), oz = Math.round(pos.z);
    // Hinkar per material: väggar (+ tak utan flygbild), skyltar och tak med flygbild per z15-ruta.
    // T = (fasadtyp, ljus) per vertex (se facade.js).
    // Väggarna i åtta tårtbitar runt fordonet: de bakom kameran behöver inte ritas
    let used = 0;
    const buf = (mat) => (this.pool[used] || (this.pool[used] = new Buf())) && this.pool[used++].start(mat);
    const walls = Array.from({ length: 8 }, () => buf(this.wallMat));
    const sg = { mat: this.signMat, P: [], C: [], U: [], T: [] };
    const buckets = new Map();           // terrängmaterial -> hink
    const roofChunks = new Map();        // "15/x/y" -> chunk (eller null) som taken byggdes mot
    let tris = 0, missing = false;
    const z = this.terrain.shownZ;
    this.signs.begin();
    const coarse = new Map();          // hus vars grundhöjd kom från grövre mark: z15-ruta -> datanyckeln som användes
    for (const c of cand) {
      if ((c.d2 < FIX_R * FIX_R || ++step % 8 === 0) && performance.now() > this.until) yield;
      const wall = walls[Math.floor((Math.atan2(c.o.z + c.b.cz - pos.z, c.o.x + c.b.cx - pos.x) / Math.PI + 1) * 4) & 7];
      const b = c.b, n = b.pts.length >> 1;
      if (!b.roof) {
        const contour = [];
        for (let i = 0; i < n; i++) contour.push(new THREE.Vector2(b.pts[i * 2], b.pts[i * 2 + 1]));
        try { b.roof = THREE.ShapeUtils.triangulateShape(contour, []); } catch (e) { b.roof = []; }
        b.gable = roofOf(b, SUN);
        // Verklig höjd är till nocken: takfoten ligger lägre
        b.h = b.gable && b.real ? Math.max(Math.min(b.h0, 2.4), b.h0 - b.gable.rise * 0.9) : b.h0;
      }
      if (b.church === undefined) b.church = b.cls && CHURCH.has(b.cls) ? churchOf(b) : null;
      const church = this.detail ? b.church : null;
      const cost = church ? 40 : n * 2 + (b.gable ? b.gable.parts.length * 6 : b.roof.length);
      if (tris + cost > budget) break;
      // Grundhöjd = lägsta markhöjden under hörnen. Cachas per marken som syns under huset (ruta, rutnät,
      // version) – syns först en grov ruta räknas den om när den finare kommer, annars hamnar hus under marken
      const fd = this.terrain.findData(c.o.x + b.cx, c.o.z + b.cz), tun = this.terrain.tunnels || NO_TUNNELS;
      const bk = fd ? fd.data.key + ':' + fd.res + ':' + (fd.data.ver || 0) + ':' + z + ':' + tun.ver : null;
      if (b.baseZ !== bk) {
        let mn = 1e9;
        for (let i = 0; i < n; i++) {
          const hh = this.terrain.heightAt(c.o.x + b.pts[i * 2], c.o.z + b.pts[i * 2 + 1]);
          if (hh == null) { mn = null; break; }
          if (hh < mn) mn = hh;
        }
        if (mn == null) { missing = true; continue; }
        // Väggarna går normalt 0,5 m ner i marken, men inte ner genom taket på en grund tunnel under huset
        b.base = tun.under(c.o.x + b.minx, c.o.z + b.minz, c.o.x + b.maxx, c.o.z + b.maxz, mn - 0.5) ? mn : mn - 0.5; b.baseZ = bk;
      }
      if (fd && fd.data.z < 15) {
        const t15 = geo.worldToTile(15, c.o.x + b.cx, c.o.z + b.cz);
        coarse.set('15/' + t15.tx + '/' + t15.ty, fd.data.key);
      }
      tris += cost;
      const x0 = c.o.x - ox, z0 = c.o.z - oz, y0 = b.base, y1 = b.base + b.h + 0.5;
      const st = b.style, des = this.detail ? b.design : null, near = c.d2 < NEAR_R * NEAR_R && this.detail;
      const wc = st.wall, rc = church ? CHURCH_ROOF : st.roof, kind = KINDS[b.type];
      // Fönstertyp efter byggnadstypen; butik/restaurang i högre hus: skyltfönster i bottenvåningen
      let win = des && des.win && des.win !== W.CIVIC ? des.win : st.win, gf = 0;
      if (des && des.gf) { if (b.h >= 6) gf = des.gf; else if (b.type !== 'bigbox') win = des.gf; }
      if (b.h < 2.2) { win = BLANK[win] || 0; gf = 0; }
      const blank = BLANK[win] || 0;

      // Taket: flygbilden från terrängrutan under byggnadens mitt, om den är högupplöst och syns
      const wx = c.o.x + b.cx, wz = c.o.z + b.cz;
      const tt = geo.worldToTile(TZ, wx, wz), tkey = TZ + '/' + tt.tx + '/' + tt.ty;
      const ch = this.terrain.chunks.get(tkey);
      const photo = ch && ch.mesh.visible && ch.texKey && ch.texKey.charAt(0) === 'h' ? ch : null;
      roofChunks.set(tkey, photo);
      let roof = wall, ts = 0, to = null;
      if (photo) {
        const mat = photo.mesh.material;
        roof = buckets.get(mat);
        if (!roof) { roof = buf(mat); buckets.set(mat, roof); }
        ts = geo.tileSize(TZ); to = geo.tileOrigin(TZ, tt.tx, tt.ty);
      }
      // En takpunkt (lokala koordinater i byggnadens tile) med färg/ljus k
      const roofV = (lx, y, lz, k) => {
        if (photo) roof.v(x0 + lx, y, z0 + lz, k, k, k, (c.o.x + lx - to.x) / ts, 1 - (c.o.z + lz - to.z) / ts, 0, 1);
        else roof.v(x0 + lx, y, z0 + lz, rc[0] * k, rc[1] * k, rc[2] * k, PLAIN_U, PLAIN_V, 0, 1);
      };
      let rn = 0;
      const roofPt = (lx, y, lz, k) => { roofV(lx, y, lz, k); if (++rn % 3 === 0) { roof.need(); roof.tri(); } };
      // Platt yta över grundytan (tak eller undersida)
      const flat = (y, h, col) => {
        const at = h.n;
        for (let i = 0; i < n; i++) { if (col) h.v(x0 + b.pts[i * 2], y, z0 + b.pts[i * 2 + 1], col[0], col[1], col[2], PLAIN_U, PLAIN_V, 0, 1); else roofV(b.pts[i * 2], y, b.pts[i * 2 + 1], 1); }
        for (const t3 of b.roof) { h.need(); h.i[h.m++] = at + t3[0]; h.i[h.m++] = at + t3[1]; h.i[h.m++] = at + t3[2]; }
      };

      let segs;                         // väggarna i marknivå (för dörrar och skyltar)
      if (b.ruin) {
        // Sprängt: svedda väggrester i olika höjd och en låg grushög, inga fönster eller skyltar
        const dk = [wc[0] * 0.3 + 0.04, wc[1] * 0.28 + 0.04, wc[2] * 0.26 + 0.04];
        for (let i = 0; i < n; i++) {
          const j = (i + 1) % n, r = Math.abs(Math.sin(b.col * 12.9898 + i * 78.233) * 43758.5) % 1;
          wallQuad(wall, x0, z0, b.pts[i * 2], b.pts[i * 2 + 1], b.pts[j * 2], b.pts[j * 2 + 1], y0, y0 + 1.1 + r * Math.min(6, b.h * 0.45), dk, 0, 0);
        }
        flat(y0 + 1.2, wall, [dk[0] * 0.7, dk[1] * 0.7, dk[2] * 0.7]);
        continue;
      }
      const cut = this.cutFor(b, c.t, y0);
      if (cut) c.t.hadCut = true;
      if (cut && y1 + (b.gable ? b.gable.rise : 0) > cut[0][0]) {
        // En bro går igenom: nedre delen upp till däcket, övre delen från öppningen (platta tak)
        const prism = (ya, yb, under, w, g) => {
          for (let i = 0; i < n; i++) {
            const j = (i + 1) % n;
            wallQuad(wall, x0, z0, b.pts[i * 2], b.pts[i * 2 + 1], b.pts[j * 2], b.pts[j * 2 + 1], ya, yb, wc, w, g);
          }
          flat(yb, roof);
          if (under) flat(ya, wall, [wc[0] * 0.45, wc[1] * 0.45, wc[2] * 0.45]);
        };
        const P = Buildings.pieces(y0, y1, cut);
        for (const [ya, yb] of P) {
          const ground = ya === y0;
          prism(ya, yb, !ground, yb - ya > 4 ? win : blank, ground && yb - ya > 4 ? gf : 0);
        }
        if (c.d2 < FIX_R * FIX_R && P.length && P[0][0] === y0 && P[0][1] - y0 > 3) tris += this.fixtures(c, b, b.pts, kind, des, gf, wall, sg, x0, z0);
        continue;
      }
      if (church) {
        drawChurch(church, wall, roofPt, x0, z0, y0, b, n);
        segs = church.box ? church.nave : b.pts;
      } else if (st.open) {
        // Skärmtak: en skiva på stolpar
        const ya = y1 - 0.35;
        for (let i = 0; i < n; i++) { const j = (i + 1) % n; wallQuad(wall, x0, z0, b.pts[i * 2], b.pts[i * 2 + 1], b.pts[j * 2], b.pts[j * 2 + 1], ya, y1, wc, 0, 0); }
        flat(y1, roof); flat(ya, wall, [0.5, 0.5, 0.5]);
        if (near) for (let i = 0, m = Math.min(n, 8); i < m; i++) {
          const k = Math.floor(i * n / m), px = b.pts[k * 2] + (b.cx - b.pts[k * 2]) * 0.08, pz = b.pts[k * 2 + 1] + (b.cz - b.pts[k * 2 + 1]) * 0.08;
          box(wall, x0 + px, z0 + pz, 1, 0, 0.1, 0.1, y0, ya, [0.6, 0.6, 0.62], false); tris += 8;
        }
        continue;
      } else if (b.gable) {
        // Sadeltak eller valmat tak, ett per del av huset: väggar upp till takfoten, gavelspetsar och takfall
        const g = b.gable, p = g.p || b.pts, pn = p.length >> 1;
        for (let i = 0; i < pn; i++) {
          const j = (i + 1) % pn;
          this.wallRow(wall, x0, z0, p[i * 2], p[i * 2 + 1], p[j * 2], p[j * 2 + 1], y0, y1, wc, win, gf, near && kind.unit, b);
        }
        for (const q of g.parts) roofPart(q, st, y1, x0, z0, wall, wc, blank, roof, roofV);
        // Skorsten nära nocken
        if (near && st.chimney) {
          const q = g.parts[0], d = q.L * (0.3 + 0.4 * rnd(b, 21)), k = rnd(b, 22);
          box(wall, x0 + q.x0 + q.ux * d + q.vx * 0.5, z0 + q.z0 + q.uz * d + q.vz * 0.5, q.ux, q.uz, 0.32, 0.32, y1 + q.rise * 0.6, y1 + q.rise + 0.8, k < 0.6 ? [0.5, 0.27, 0.21] : [0.8, 0.79, 0.76], true);
          tris += 10;
        }
        segs = p;
      } else {
        // Stormarknad: skyltfönster på den längsta väggen
        let lw = -1;
        if (st.gfs) for (let i = 0, bl = 0; i < n; i++) { const j = (i + 1) % n, l = Math.hypot(b.pts[j * 2] - b.pts[i * 2], b.pts[j * 2 + 1] - b.pts[i * 2 + 1]); if (l > bl) { bl = l; lw = i; } }
        for (let i = 0; i < n; i++) {
          const j = (i + 1) % n;
          this.wallRow(wall, x0, z0, b.pts[i * 2], b.pts[i * 2 + 1], b.pts[j * 2], b.pts[j * 2 + 1], y0, y1, wc, win, i === lw ? st.gfs : gf, near && kind.unit, b);
        }
        flat(y1, roof);
        // Ventilation på taket till fabriker, lager och skolor
        if (near && st.vents) for (let i = 0; i < st.vents; i++) {
          const v = Math.floor(rnd(b, 30 + i) * n), px = b.cx + (b.pts[v * 2] - b.cx) * 0.5, pz = b.cz + (b.pts[v * 2 + 1] - b.cz) * 0.5;
          if (!pointInPoly(b.pts, px, pz)) continue;
          const j = (v + 1) % n, l = Math.hypot(b.pts[j * 2] - b.pts[v * 2], b.pts[j * 2 + 1] - b.pts[v * 2 + 1]) || 1;
          box(wall, x0 + px, z0 + pz, (b.pts[j * 2] - b.pts[v * 2]) / l, (b.pts[j * 2 + 1] - b.pts[v * 2 + 1]) / l, 1.6, 1, y1, y1 + 1.4, [0.7, 0.72, 0.74], true); tris += 10;
        }
        segs = b.pts;
      }
      // Dörrar och skyltar nära fordonet
      if (c.d2 < FIX_R * FIX_R && b.h > 1.9 && kind.door) tris += this.fixtures(c, b, segs, kind, des, gf, wall, sg, x0, z0);
    }

    // En mesh per hink (egen omslutande sfär): det som är utanför bilden ritas inte
    const grp = new THREE.Group();
    for (const h of [...walls, sg, ...buckets.values()]) {
      if (h === sg ? !h.P.length : !h.n) continue;
      if (performance.now() > this.until) yield;
      let g;
      if (h !== sg) g = h.geometry();
      else {
        const col = new Uint8Array(h.C.length);
        for (let i = 0; i < col.length; i++) col[i] = Math.min(255, h.C[i] * 255);
        g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(h.P), 3));
        g.setAttribute('color', new THREE.BufferAttribute(col, 3, true));
        g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(h.U), 2));
        g.setAttribute('wt', new THREE.BufferAttribute(new Float32Array(h.T), 2));
      }
      g.computeBoundingSphere();
      const m = new THREE.Mesh(g, h.mat);
      if (h === sg) m.onBeforeRender = (r) => this.signs.flush(r);
      m.matrixAutoUpdate = false;
      grp.add(m);
    }
    this.removeMesh();
    this.roofChunks = roofChunks;
    this.coarse = coarse;
    if (missing) this.dirty = true;     // marken under några hus var inte laddad – försök igen snart
    if (!grp.children.length) return;
    this.mesh = grp;
    grp.position.set(ox, 0, oz);
    grp.matrixAutoUpdate = false;
    grp.updateMatrix(); grp.updateMatrixWorld(true);
    this.scene.add(grp);
    this.tris = tris;
  }

  // En vägg; radhus delas i lika breda hus med olika färg
  wallRow(wall, x0, z0, ax, az, bx, bz, y0, y1, wc, win, gf, unit, b) {
    const L = unit ? Math.hypot(bx - ax, bz - az) : 0, k = unit ? Math.round(L / unit) : 1;
    if (k < 2) return wallQuad(wall, x0, z0, ax, az, bx, bz, y0, y1, wc, win, gf);
    for (let i = 0; i < k; i++) {
      const q = 0.82 + 0.3 * rnd(b, 40 + i), e = 0.94 + 0.12 * rnd(b, 60 + i);
      wallQuad(wall, x0, z0, ax + (bx - ax) * i / k, az + (bz - az) * i / k, ax + (bx - ax) * (i + 1) / k, az + (bz - az) * (i + 1) / k, y0, y1, [wc[0] * q, wc[1] * q * e, wc[2] * q * e], win, gf);
    }
  }

  // Dörrar (vid OSM:s ingångar, annars mitt på väggen mot gatan) och skyltar för verksamheter.
  // segs: väggarnas hörn i marknivå. Returnerar antalet trianglar.
  fixtures(c, b, segs, kind, des, gf, wall, sg, x0, z0) {
    const o = c.o, nn = segs.length >> 1;
    const S = [];
    for (let i = 0; i < nn; i++) {
      const j = (i + 1) % nn, ax = segs[i * 2], az = segs[i * 2 + 1], bx = segs[j * 2], bz = segs[j * 2 + 1];
      const len = Math.hypot(bx - ax, bz - az);
      if (len < 0.5) continue;
      const ux = (bx - ax) / len, uz = (bz - az) / len;
      let nx = uz, nz = -ux;
      if (pointInPoly(b.pts, (ax + bx) / 2 + nx * 0.4, (az + bz) / 2 + nz * 0.4)) { nx = -nx; nz = -nz; }
      S.push({ ax, az, len, ux, uz, nx, nz, used: [] });
    }
    if (!S.length) return 0;
    const ground = (x, z) => { const h = this.terrain.heightAt(o.x + x, o.z + z); return h == null ? b.base + 0.5 : h; };
    let tris = 0;
    const doors = [];
    // Lägg en dörr av typen ty på väggen s vid t m (flyttas in så att den ryms; hoppas över om den krockar)
    const door = (s, t, ty) => {
      if (!ty) return null;
      const dw = DOOR[ty][0];
      let dh = DOOR[ty][1];
      if (s.len < dw + 0.3) return null;
      t = Math.max(dw / 2 + 0.15, Math.min(s.len - dw / 2 - 0.15, t));
      for (const [a, e] of s.used) if (t + dw / 2 > a - 0.2 && t - dw / 2 < e + 0.2) return null;
      s.used.push([t - dw / 2, t + dw / 2]);
      const px = s.ax + s.ux * t, pz = s.az + s.uz * t, gy = ground(px, pz);
      dh = Math.min(dh, b.base + b.h + 0.4 - gy);
      if (dh < 1.6) return null;
      const qx = px + s.nx * 0.06, qz = pz + s.nz * 0.06;
      const ax = qx - s.ux * dw / 2, az = qz - s.uz * dw / 2, bx = qx + s.ux * dw / 2, bz = qz + s.uz * dw / 2;
      const sh = 0.55 + 0.45 * Math.abs(s.nx * SUN.x + s.nz * SUN.z) + 0.1;
      wall.v(x0 + ax, gy - 0.05, z0 + az, 1, 1, 1, 0, 0, ty, sh); wall.v(x0 + bx, gy - 0.05, z0 + bz, 1, 1, 1, 1, 0, ty, sh);
      wall.v(x0 + bx, gy + dh, z0 + bz, 1, 1, 1, 1, 1, ty, sh); wall.v(x0 + ax, gy + dh, z0 + az, 1, 1, 1, 0, 1, ty, sh);
      wall.need(); wall.quad();
      tris += 2;
      const d = { s, t, w: dw, h: dh, gy, ty };
      doors.push(d);
      return d;
    };
    const mainT = (des && des.door) || kind.door;
    const real = !!(b.ent && b.ent.length);
    if (real) {
      // Verkliga ingångar: projicera på närmaste vägg (huvudingången får verksamhetens dörr)
      for (const [ex, ez, mn] of b.ent.slice(0, 8)) {
        let best = null, bd = 3;
        for (const s of S) {
          const t = Math.max(0, Math.min(s.len, (ex - s.ax) * s.ux + (ez - s.az) * s.uz));
          const dd = Math.hypot(s.ax + s.ux * t - ex, s.az + s.uz * t - ez);
          if (dd < bd) { bd = dd; best = [s, t]; }
        }
        if (best) door(best[0], best[1], mn === 1 || !doors.length ? mainT : kind.door || D.SINGLE);
      }
    }
    // Företagen i huset: var sin dörr och skylt
    let shopSigns = 0;
    if (b.shops && c.d2 < SHOP_R * SHOP_R) {
      for (const [i, t, sh, w0] of this.placeShops(c, b, S)) {
        const s = S[i], d = door(s, t, w0 > 2.7 ? D.GLASS : D.SINGLE);
        const at = d ? d.t : t, gy = d ? d.gy : ground(s.ax + s.ux * t, s.az + s.uz * t);
        const uv = this.signs.get(sh.cls, sh.name);
        if (!uv) break;                                 // skyltkartan är full: de närmaste husen kom först
        const w = Math.min(2.8, w0 - 0.2), hh = w / 4, y = Math.min(gy + (gf ? Math.max(2.5, WIN[gf].floor - 0.35 - hh) : 2.6), b.base + b.h + 0.5 - hh);
        signBox(sg, x0 + s.ax + s.ux * at + s.nx * 0.12, y, z0 + s.az + s.uz * at + s.nz * 0.12, s.nz, -s.nx, s.nx, s.nz, w, hh, 0.12, uv, this.signs.grey, SUN, false);
        tris += 12; shopSigns++;
      }
    }
    const hasReal = doors.length > 0;
    const front = this.frontSeg(c, b, S);
    if (front) {
      // Brandstation: vagnhallsportar på gatusidan
      if (des && des.garage) {
        const [gw] = DOOR[des.garage], cnt = Math.max(1, Math.min(4, Math.floor((front.len - 3) / (gw + 0.8))));
        for (let i = 0; i < cnt; i++) door(front, front.len / 2 + (i - (cnt - 1) / 2) * (gw + 0.8), des.garage);
      }
      // Ingen känd ingång: en passande plats på gatusidan
      if (!hasReal) {
        if (kind.unit && !des) {
          // Radhus och parhus: en dörr per hus
          const k = Math.max(1, Math.round(front.len / kind.unit));
          for (let i = 0; i < k; i++) door(front, front.len * (i + 0.5) / k + (i & 1 ? 1.7 : -1.7) * (k > 1), mainT);
        } else if (kind.port && !des) {
          // Portar i rad: garage, lager och fabriker
          const k = Math.max(1, Math.min(kind.max, Math.floor((front.len - 0.1) / kind.port)));
          for (let i = 0; i < k; i++) door(front, front.len * (i + 0.5) / k, mainT);
          if (kind.extra) door(front, front.len / k * 0.5 + DOOR[mainT][0] / 2 + 1.6, kind.extra);
        } else if (kind === KINDS.flats && !des && front.len > 26) {
          // Lamellhus: ett trapphus ungefär var 14:e meter
          const k = Math.floor(front.len / 14);
          for (let i = 0; i < k; i++) door(front, front.len * (i + 0.5) / k, mainT);
        } else door(front, des && des.garage ? 1.5 : front.len / 2, mainT);
      }
    }
    // Skyltar
    if (!des || !des.sign || (shopSigns && des.sign !== 'pylon')) return tris;
    const uv = this.signs.get(b.poi, b.pname);
    if (!uv) return tris;
    const grey = this.signs.grey;
    const free = (x, z) => !pointInPoly(b.pts, x, z) && !this.terrain.roadNear(o.x + x, o.z + z, 1.0);   // bredvid vägen, aldrig på den
    if (des.sign === 'pylon') {
      // Vid huvudingången (verklig), annars en vid varje sida (högst fyra, olika väderstreck)
      const spots = [];
      const d0 = doors.find((d) => d.ty !== (des.garage || -1));
      if (real && hasReal && d0) {
        const d = d0;
        spots.push([d.s, d.t + d.w / 2 + 1.8, 2.5]);
      } else {
        const bins = new Map();
        for (const s of S) {
          if (s.len < 4) continue;
          const q = Math.round(Math.atan2(s.nz, s.nx) / (Math.PI / 2)) & 3;
          const cur = bins.get(q);
          if (!cur || s.len > cur.len) bins.set(q, s);
        }
        for (const s of bins.values()) spots.push([s, s.len / 2, 3.5]);
      }
      for (const [s, t, out] of spots) {
        const px = s.ax + s.ux * t + s.nx * out, pz = s.az + s.uz * t + s.nz * out;
        if (!free(px, pz)) continue;
        const gy = ground(px, pz) - 0.1;
        // Skylten vänd utåt (läses från gatan), u åt höger sett framifrån
        const ux = s.nz, uz = -s.nx;
        if (des.tall) {
          post(sg, x0 + px, z0 + pz, gy, gy + 5.2, 0.12, grey, SUN);
          signBox(sg, x0 + px, gy + 5.2, z0 + pz, ux, uz, s.nx, s.nz, 3.2, 0.8, 0.2, uv, grey, SUN);
        } else {
          for (const k of [-0.95, 0.95]) post(sg, x0 + px + ux * k, z0 + pz + uz * k, gy, gy + 1.5, 0.05, grey, SUN);
          signBox(sg, x0 + px, gy + 1.5, z0 + pz, ux, uz, s.nx, s.nz, 2.4, 0.6, 0.14, uv, grey, SUN);
        }
        tris += 40;
      }
    } else {
      // Skylt på fasaden över entrén
      const d = doors.find((e) => e.ty === mainT) || doors[0];
      if (!d) return tris;
      const s = d.s, w = Math.min(2.8, s.len - 0.4), hh = w / 4;
      const y = d.gy + (gf ? WIN[gf].floor - 0.35 - hh : Math.max(d.h + 0.35, 2.5));
      const px = s.ax + s.ux * d.t + s.nx * 0.12, pz = s.az + s.uz * d.t + s.nz * 0.12;
      signBox(sg, x0 + px, y, z0 + pz, s.nz, -s.nx, s.nx, s.nz, w, hh, 0.12, uv, grey, SUN, false);
      tris += 12;
    }
    return tris;
  }

  // Väggen där entrén troligen är: lång vägg mot en väg (cachas när vägdatan finns)
  frontSeg(c, b, S) {
    if (b.front && b.front.det === this.detail && b.front.n === S.length) return S[b.front.i];
    const loaded = this.terrain.roadData && this.terrain.roadData.has(c.t.tx + '/' + c.t.ty);
    let best = -1, bs = 0;
    S.forEach((s, i) => {
      if (s.len < 2.5) return;
      const mx = c.o.x + s.ax + s.ux * s.len / 2, mz = c.o.z + s.az + s.uz * s.len / 2;
      const road = loaded && (this.terrain.roadNear(mx + s.nx * 6, mz + s.nz * 6, 5) || this.terrain.roadNear(mx + s.nx * 14, mz + s.nz * 14, 6));
      const sc = (KINDS[b.type].short ? 1 / s.len : s.len) * (road ? 4 : 1);
      if (sc > bs) { bs = sc; best = i; }
    });
    if (best < 0) return null;
    if (loaded) b.front = { det: this.detail, n: S.length, i: best };
    return S[best];
  }

  // Har terrängen under taken bytts (skarpare flygbild laddad, eller rutan byggts om)? Då byggs taken om.
  roofsStale() {
    // Finare mark syns nu under hus som fick grundhöjden från grövre mark: bygg om (annars hamnar de under marken)
    if (this.coarse) for (const key of this.coarse.keys()) {
      const ch = this.terrain.chunks.get(key);
      if (ch && ch.mesh.visible) return true;
    }
    if (!this.roofChunks) return false;
    for (const [key, ch] of this.roofChunks) {
      const now = this.terrain.chunks.get(key);
      const photo = now && now.mesh.visible && now.texKey && now.texKey.charAt(0) === 'h' ? now : null;
      if (photo !== ch) return true;
    }
    return false;
  }
}

// Vägg mellan (ax,az) och (bx,bz) från y0 till y1 med fönstertypen win (0 = slät vägg).
// gf: annan fönstertyp i bottenvåningen (skyltfönster). Grunden är sänkt 0,5 m under marken.
function wallQuad(h, x0, z0, ax, az, bx, bz, y0, y1, wc, win = 0, gf = 0) {
  const nx = bz - az, nz = -(bx - ax);
  const len = Math.hypot(nx, nz) || 1;
  const sh = 0.55 + 0.45 * Math.abs((nx / len) * SUN.x + (nz / len) * SUN.z) + 0.1;
  const g0 = y0 + 0.5;
  if (gf && y1 - g0 > WIN[gf].floor + 1.5) {
    const yg = g0 + WIN[gf].floor;
    wallPart(h, x0, z0, ax, az, bx, bz, y0, yg, g0, wc, gf, sh, len);
    wallPart(h, x0, z0, ax, az, bx, bz, yg, y1, yg, wc, win, sh, len);
  } else wallPart(h, x0, z0, ax, az, bx, bz, y0, y1, g0, wc, gf || win, sh, len);
}
// Väggbit ya..yb; våningarna räknas från base och delas jämnt (hela våningar), fönsterfacken likaså
function wallPart(h, x0, z0, ax, az, bx, bz, ya, yb, base, wc, type, sh, len) {
  let d = type && WIN[type], u = 1, v0 = PLAIN_V, v1 = PLAIN_V;
  if (d && !d.blank && !(len >= d.bay * 0.6 && yb - base >= 2)) { type = BLANK[type] || 0; d = type && WIN[type]; }
  if (d && d.blank) { u = len / d.bay; v0 = (ya - base) / d.floor; v1 = (yb - base) / d.floor; }
  else if (d) {
    u = Math.max(1, Math.round(len / d.bay));
    const nf = Math.max(1, Math.round((yb - base) / d.floor)), fh = (yb - base) / nf;
    v0 = (ya - base) / fh; v1 = (yb - base) / fh;
  } else type = 0;
  const r = wc[0] * sh, g = wc[1] * sh, b = wc[2] * sh;
  h.v(x0 + ax, ya, z0 + az, r, g, b, 0, v0, type, sh); h.v(x0 + bx, ya, z0 + bz, r, g, b, u, v0, type, sh);
  h.v(x0 + bx, yb, z0 + bz, r, g, b, u, v1, type, sh); h.v(x0 + ax, yb, z0 + az, r, g, b, 0, v1, type, sh);
  h.need(); h.quad();
}

// Låda med sidorna 2·hu × 2·hv (u-riktningen ux, uz)
function box(h, x, z, ux, uz, hu, hv, y0, y1, col, top) {
  const P = [];
  for (const [a, c] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) P.push(x + ux * a * hu - uz * c * hv, z + uz * a * hu + ux * c * hv);
  for (let i = 0; i < 4; i++) { const j = (i + 1) % 4; wallQuad(h, 0, 0, P[i * 2], P[i * 2 + 1], P[j * 2], P[j * 2 + 1], y0, y1, col, 0, 0); }
  if (!top) return;
  for (let i = 0; i < 4; i++) h.v(P[i * 2], y1, P[i * 2 + 1], col[0], col[1], col[2], PLAIN_U, PLAIN_V, 0, 1);
  h.need(); h.quad();
}

// Taket på en rektangel (se roofOf): takfoten sticker ut st.eave m; valmat tak om st.hip och gaveln är fri
function roofPart(q, st, eave, x0, z0, wall, wc, blank, roof, roofV) {
  const o = st.eave, dy = q.rise / q.hw * o, hw = q.hw + o, ridge = eave + q.rise;
  const hip = st.hip ? Math.min(q.hw, q.L * 0.48) : 0;
  const ka = 0.8 + 0.2 * q.light, kb = 0.8 + 0.2 * (1 - q.light), ke = 0.88;
  const at = (d, c) => [q.x0 + q.ux * d + q.vx * c, q.z0 + q.uz * d + q.vz * c];
  const s0 = q.e0 ? 0 : -o, s1 = q.L + (q.e1 ? 0 : o);                 // takfotens ändar
  const h0 = hip && !q.e0, h1 = hip && !q.e1;
  const A = at(s0, hw), B = at(s1, hw), C = at(s1, -hw), D = at(s0, -hw);
  const R0 = at(q.e0 ? -q.e0 : h0 ? hip : s0, 0), R1 = at(q.L + (q.e1 ? q.e1 : h1 ? -hip : o), 0), lo = eave - dy;
  roofV(A[0], lo, A[1], ka); roofV(B[0], lo, B[1], ka); roofV(R1[0], ridge, R1[1], ka); roofV(R0[0], ridge, R0[1], ka); roof.need(); roof.quad();
  roofV(C[0], lo, C[1], kb); roofV(D[0], lo, D[1], kb); roofV(R0[0], ridge, R0[1], kb); roofV(R1[0], ridge, R1[1], kb); roof.need(); roof.quad();
  const end = (d, isHip, P, Q, R) => {
    if (isHip) { roofV(P[0], lo, P[1], ke); roofV(Q[0], lo, Q[1], ke); roofV(R[0], ridge, R[1], ke); roof.need(); roof.tri(); return; }
    const a = at(d, q.hw), b = at(d, -q.hw), r = at(d, 0);
    gableTri(wall, x0, z0, a[0], a[1], b[0], b[1], r[0], r[1], eave, ridge, wc, blank);
  };
  if (!q.e0) end(0, h0, D, A, R0);
  if (!q.e1) end(q.L, h1, B, C, R1);
}

// Gavelspets: triangel från takfoten (a, b) upp till nocken r
function gableTri(h, x0, z0, ax, az, bx, bz, rx, rz, eave, ridge, wc, type = 0) {
  const nx = bz - az, nz = -(bx - ax), len = Math.hypot(nx, nz) || 1;
  const sh = 0.55 + 0.45 * Math.abs((nx / len) * SUN.x + (nz / len) * SUN.z) + 0.1;
  const r = wc[0] * sh, g = wc[1] * sh, b = wc[2] * sh, d = type && WIN[type], u = d ? len / d.bay : PLAIN_U, v = d ? (ridge - eave) / d.floor : PLAIN_V;
  h.v(x0 + ax, eave, z0 + az, r, g, b, 0, 0, type, sh); h.v(x0 + bx, eave, z0 + bz, r, g, b, u, 0, type, sh); h.v(x0 + rx, ridge, z0 + rz, r, g, b, u / 2, v, type, sh);
  h.need(); h.tri();
}

const tileLat = (y) => { const k = Math.PI - 2 * Math.PI * y / 2 ** BZ; return 180 / Math.PI * Math.atan(Math.sinh(k)); };

// Avstånd från punkten till polygonens närmaste kant
function edgeDist(p, x, z) {
  const n = p.length >> 1;
  let best = Infinity;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const ax = p[j * 2], az = p[j * 2 + 1], ex = p[i * 2] - ax, ez = p[i * 2 + 1] - az, el = ex * ex + ez * ez || 1;
    const t = Math.max(0, Math.min(1, ((x - ax) * ex + (z - az) * ez) / el));
    best = Math.min(best, Math.hypot(ax + ex * t - x, az + ez * t - z));
  }
  return best;
}

// Punkt i polygon (strålmetoden)
function pointInPoly(p, x, z) {
  let inside = false;
  const n = p.length >> 1;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = p[i * 2], zi = p[i * 2 + 1], xj = p[j * 2], zj = p[j * 2 + 1];
    if ((zi > z) !== (zj > z) && x < (xj - xi) * (z - zi) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

// ---------------------------------------------------------------------------
// Kyrkor: långhus med brant sadeltak och ett fyrkantigt torn med spira i västra änden (de flesta svenska
// kyrkor har tornet i väster och koret i öster). Formen räknas fram ur grundytans minsta omskrivna rektangel.
// ---------------------------------------------------------------------------
function churchOf(b) {
  const q = b.pts, n = q.length >> 1;
  const best = mbr(q);
  if (!best) return null;
  // u = långa axeln, v = tvärs
  let { ux, uz, a0, a1, b0, b1 } = best;
  if (b1 - b0 > a1 - a0) { [ux, uz] = [-uz, ux]; [a0, a1, b0, b1] = [b0, b1, -a1, -a0]; }
  const vx = -uz, vz = ux, L = a1 - a0, W = b1 - b0;
  if (L < 6 || W < 4) return null;
  // Tornet i den västra änden (lägst x); kyrkor i nord–sydlig riktning: norra änden
  const west = Math.abs(ux) > 0.3 ? ux > 0 : uz > 0;     // true: tornet vid a0
  const P = (a, c) => [a * ux + c * vx, a * uz + c * vz];
  const s = Math.max(3.5, Math.min(7.5, W * 0.75, L * 0.35));
  const tA = west ? a0 : a1 - s, tB = west ? a0 + s : a1;      // tornets sträcka längs långa axeln
  const nA = west ? tB : a0, nB = west ? a1 : tA;              // långhuset
  const cm = (b0 + b1) / 2;
  const rect = (a, bb, c0, c1) => [...P(a, c0), ...P(bb, c0), ...P(bb, c1), ...P(a, c1)];
  // Höjder: OSM:s höjd på en kyrka är ofta hela tornets; annars gissas allt efter storleken
  const H = b.h;
  const eave = H > 14 ? Math.max(6, Math.min(12, W * 0.55)) : Math.max(6, H);
  const towerTop = H > 14 ? eave + (H - eave) * 0.55 : eave + Math.max(8, s * 1.8);
  const tip = H > 14 ? H : towerTop + s * 1.9;
  // Grundytans fyllnad: nästan rektangulär → sadeltak över långhuset, annars (korskyrka) platt tak på grundytan
  let pa = 0;
  for (let i = 0, j = n - 1; i < n; j = i++) pa += q[j * 2] * q[i * 2 + 1] - q[i * 2] * q[j * 2 + 1];
  const box = Math.abs(pa) / 2 / (L * W) > 0.78;
  // Långhusets bredd: hela rektangeln, eller (korskyrka) medelbredden längs långa axeln
  const nw = box ? W : Math.max(4, Math.min(W, Math.abs(pa) / 2 / L));
  const nave = rect(nA, nB, cm - nw / 2, cm + nw / 2);
  const light = 0.5 + 0.5 * (vx * SUN.x + vz * SUN.z);
  return {
    box, nave, eave, rise: nw * 0.55, light, tip, towerTop,
    tower: new Float32Array(rect(tA, tB, cm - s / 2, cm + s / 2)),
    ridge: [...P(nA, cm), ...P(nB, cm)],
  };
}

function drawChurch(k, wall, roofPt, x0, z0, y0, b, n) {
  const eave = y0 + 0.5 + k.eave, ridge = eave + k.rise;
  const p = k.nave;
  if (k.box) {
    for (let i = 0; i < 4; i++) {
      const j = (i + 1) % 4;
      wallQuad(wall, x0, z0, p[i * 2], p[i * 2 + 1], p[j * 2], p[j * 2 + 1], y0, eave, CHURCH_WALL, W.CHURCH);
    }
  } else {
    // Korskyrka e.d.: väggarna på grundytan, platt tak över korsarmarna och sadeltaket över långhuset
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      wallQuad(wall, x0, z0, b.pts[i * 2], b.pts[i * 2 + 1], b.pts[j * 2], b.pts[j * 2 + 1], y0, eave, CHURCH_WALL, W.CHURCH);
    }
    for (const tri of b.roof) for (let v = 0; v < 3; v++) roofPt(b.pts[tri[v] * 2], eave - 0.05, b.pts[tri[v] * 2 + 1], 0.9);
  }
  {
    // Gavlar på kortsidorna (1–2 och 3–0), takfall längs långsidorna (0–1 och 2–3)
    const [r0x, r0z, r1x, r1z] = k.ridge;
    gableTri(wall, x0, z0, p[2], p[3], p[4], p[5], r1x, r1z, eave, ridge, CHURCH_WALL);
    gableTri(wall, x0, z0, p[6], p[7], p[0], p[1], r0x, r0z, eave, ridge, CHURCH_WALL);
    const ka = 0.75 + 0.25 * k.light, kb = 0.75 + 0.25 * (1 - k.light);
    roofPt(p[0], eave, p[1], ka); roofPt(p[2], eave, p[3], ka); roofPt(r1x, ridge, r1z, ka);
    roofPt(p[0], eave, p[1], ka); roofPt(r1x, ridge, r1z, ka); roofPt(r0x, ridge, r0z, ka);
    roofPt(p[4], eave, p[5], kb); roofPt(p[6], eave, p[7], kb); roofPt(r0x, ridge, r0z, kb);
    roofPt(p[4], eave, p[5], kb); roofPt(r0x, ridge, r0z, kb); roofPt(r1x, ridge, r1z, kb);
  }
  // Tornet: fyra väggar och en spira (pyramid) i mörk plåt
  const t = k.tower, top = y0 + k.towerTop, tip = y0 + k.tip;
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    wallQuad(wall, x0, z0, t[i * 2], t[i * 2 + 1], t[j * 2], t[j * 2 + 1], y0, top, CHURCH_WALL, 0);
  }
  const cx = (t[0] + t[2] + t[4] + t[6]) / 4, cz = (t[1] + t[3] + t[5] + t[7]) / 4;
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    const ax = t[i * 2], az = t[i * 2 + 1], bx = t[j * 2], bz = t[j * 2 + 1];
    const nx = bz - az, nz = -(bx - ax), l = Math.hypot(nx, nz) || 1;
    const sh = 0.5 + 0.4 * Math.abs((nx / l) * SUN.x + (nz / l) * SUN.z) + 0.25 * SUN.y;
    for (const [x, y, z] of [[ax, top, az], [bx, top, bz], [cx, tip, cz]]) wall.v(x0 + x, y, z0 + z, SPIRE[0] * sh, SPIRE[1] * sh, SPIRE[2] * sh, PLAIN_U, PLAIN_V, 0, sh);
    wall.need(); wall.tri();
  }
}
