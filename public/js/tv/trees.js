/*
 * trees.js – 3D-träd från Meta/WRI:s globala trädhöjdskarta (1 m upplösning, via serverns cache).
 *
 * - Servern skickar trädtoppar per z15-tile (samma rutor som terrängens minsta chunks):
 *   5 byte per träd: x, y (uint16 inom tilen) och höjd i meter (uint8).
 * - Varje träd är en bild med alfakanal på två korsade plan. Alla bilder ligger i en atlas, så varje
 *   tile blir en enda InstancedMesh (ett draw call oavsett antal träd). Trädens fot placeras på exakt
 *   den terrängmesh som syns.
 *   - Granar: "high-res tree textures" av rubberduck (OpenGameArt, CC0).
 *   - Lövträd: renderingar av Poly Havens CC0-modeller island_tree_01, island_tree_02, tree_small_02.
 * - Bara samlade träd ritas (skog, dungar, alléer). Ensamma "träd" i trädhöjdskartan är ofta fel
 *   (lyktstolpar, hus, broar) och hamnar annars mitt på vägar.
 * - Trädhöjdskartan hittar bara de högsta topparna (~ett träd per 7 m) och missar en del skog (ung skog,
 *   äldre flygbilder). Därför fylls skogen ut: i skogsytor från OpenStreetMap (servern: api/skog) och runt
 *   tät skog i trädhöjdskartan sätts extra träd på ett ojämnt rutnät (~5,5 m), utom nära vägar.
 * - Bara tiles närmast fordonet ritas, inom en budget för antal träd.
 */
import * as THREE from '../../lib/three/three.module.js';
import { geo } from './geo.js';
import { work } from './work.js';

const TZ = 15;
const MAX_LOADS = 3;

// Skogsfilter: ett träd ritas bara om minst MIN_NEIGHBOURS andra träd står inom NEIGHBOUR_R meter
const NEIGHBOUR_R = 15;
const MIN_NEIGHBOURS = 4;
// Trädhöjdskartan hittar bara de högsta topparna (~ett träd per 7 m), så skogen blir gles. Därför ritas
// träden större än toppen ensam: bredare kronor (och lite högre) så att de växer ihop till sluten skog.
// I riktig skog (minst DENSE_NEIGHBOURS grannar) blir kronorna bredast. Ingen extra data, inga fler träd.
const DENSE_NEIGHBOURS = 6;
const CROWN = 1.1, CROWN_DENSE = 1.25, TALL = 1.08;
// Utfyllnad: skogsmasken har celler på MASK_M meter; utfyllnadsträd står på ett rutnät med FILL_M meter
// (± slump), minst CLEAR_M från trädhöjdskartans träd och ROAD_GAP meter utanför vägkanten.
const MASK_M = 3, FILL_M = 5.5, CLEAR_M = 3.5, DENSE_REACH = 6, ROAD_GAP = 2.5;
// Små skogsytor (dungar och skogspartier inne i städer, under SMALL_WOOD m²) fylls mycket tätare:
// rutnät på FILL_SMALL m och bara ~1,75 m fritt runt trädhöjdskartans träd (maskvärde 3)
const SMALL_WOOD = 30000, FILL_SMALL = 3.2;
const ROAD_W = [14, 11, 9, 7.5, 6.5, 5, 3.2, 1.6, 2.2, 3];    // samma bredder som på kartan (m)

// Trädatlasen: 4 × 2 celler à 512 × 512 px. Trädets fot står i cellens underkant, mitt i cellen.
// c = cell, h = hur stor del av cellens höjd trädet fyller, k = ljusstyrka (granfotona är mörka)
const ATLAS_COLS = 4, ATLAS_ROWS = 2;
// r = hur långt kronan når ut från stammen, i andel av bildens bredd (uppmätt ur atlasens alfakanal)
const SPRUCES = [{ c: 0, h: 0.996, r: 0.24 }, { c: 1, h: 0.996, r: 0.26 }, { c: 2, h: 0.996, r: 0.22 }, { c: 3, h: 0.996, r: 0.15 }, { c: 4, h: 0.996, r: 0.2 }];
const LEAFY = [{ c: 5, h: 0.996, r: 0.48 }, { c: 6, h: 0.621, r: 0.49 }, { c: 7, h: 0.996, r: 0.34 }];
// Träd vid vägen: kronan får nå högst OVERHANG meter in över vägkanten. Får den inte plats smalnas den av
// (ned till MIN_SLIM av bredden), sedan krymps hela trädet; blir det lägre än MIN_H meter ritas det inte.
const OVERHANG = 0.3, MIN_SLIM = 0.6, MIN_H = 4, ROAD_CELL = 16, ROAD_LOOK = 16;

// De yttersta 35 m av varje tunnel (u: meter per z14-enhet)
function mouths(tun, u) {
  const out = [];
  for (const T of tun) if (T.a && T.a.length) out.push([T.l[0], T.l[1], T.l[2], ...T.a]);
  for (const T of tun) if (T.b && T.b.length) out.push([T.l[0], ...T.l.slice(-2), ...T.b]);
  for (const { l, a, b } of tun) for (const rev of [0, 1]) {
    if (!(rev ? b : a)) continue;                                 // ingen mynning: fortsätter i en annan tunnel
    const o = [l[0]], n = (l.length - 1) >> 1;
    let L = 0;
    for (let k = 0; k < n; k++) {
      const i = 1 + (rev ? n - 1 - k : k) * 2, m = o.length;
      if (m > 1) {
        const dx = l[i] - o[m - 2], dy = l[i + 1] - o[m - 1], d = Math.hypot(dx, dy) * u, f = d ? Math.min(1, (35 - L) / d) : 0;
        o.push(o[m - 2] + dx * f, o[m - 1] + dy * f); L += d;
        if (L >= 35) break;
      } else o.push(l[i], l[i + 1]);
    }
    out.push(o);
  }
  return out;
}

// Avstånd till närmaste vägkant (m) för punkter i en trädruta. Vägarna kommer per z14-ruta (z14-enheter,
// 0..4096 med marginal); qx, qy, u räknar om till trädrutans meter. Utan väg inom ROAD_LOOK m: Infinity.
function roadEdgeDist(roads, qx, qy, u, s) {
  if (!roads || !roads.length) return () => Infinity;
  const N = Math.ceil(s / ROAD_CELL) + 2, cells = new Map();
  for (const l of roads) {
    const half = (ROAD_W[l[0] & 15] || 3) / 2;
    for (let j = 1; j + 3 < l.length; j += 2) {
      const ax = (l[j] - qx) * u, az = (l[j + 1] - qy) * u, bx = (l[j + 2] - qx) * u, bz = (l[j + 3] - qy) * u;
      const m = half + ROAD_LOOK;
      const a0 = Math.max(-1, Math.floor((Math.min(ax, bx) - m) / ROAD_CELL)), a1 = Math.min(N - 2, Math.floor((Math.max(ax, bx) + m) / ROAD_CELL));
      const b0 = Math.max(-1, Math.floor((Math.min(az, bz) - m) / ROAD_CELL)), b1 = Math.min(N - 2, Math.floor((Math.max(az, bz) + m) / ROAD_CELL));
      for (let b = b0; b <= b1; b++) for (let a = a0; a <= a1; a++) {
        const k = (b + 1) * N + a + 1;
        let arr = cells.get(k);
        if (!arr) cells.set(k, arr = []);
        arr.push(ax, az, bx, bz, half);
      }
    }
  }
  return (x, z) => {
    const arr = cells.get((Math.floor(z / ROAD_CELL) + 1) * N + Math.floor(x / ROAD_CELL) + 1);
    if (!arr) return Infinity;
    let best = Infinity;
    for (let i = 0; i < arr.length; i += 5) {
      const ax = arr[i], az = arr[i + 1], sx = arr[i + 2] - ax, sz = arr[i + 3] - az;
      const v = Math.max(0, Math.min(1, ((x - ax) * sx + (z - az) * sz) / (sx * sx + sz * sz || 1)));
      const ex = x - ax - sx * v, ez = z - az - sz * v;
      const e = Math.sqrt(ex * ex + ez * ez) - arr[i + 4];
      if (e < best) best = e;
    }
    return best;
  };
}

// Två korsade plan (X sett ovanifrån), bredd 1 och höjd 0..1. Lite mörkare nedtill.
function crossGeometry() {
  const a = new THREE.PlaneGeometry(1, 1);
  a.translate(0, 0.5, 0);
  const b = a.clone();
  b.rotateY(Math.PI / 2);
  const g = new THREE.BufferGeometry();
  for (const name of ['position', 'uv']) {
    const x = a.attributes[name], y = b.attributes[name];
    const arr = new Float32Array(x.array.length + y.array.length);
    arr.set(x.array); arr.set(y.array, x.array.length);
    g.setAttribute(name, new THREE.BufferAttribute(arr, x.itemSize));
  }
  const ia = a.index.array, ib = b.index.array, off = a.attributes.position.count;
  const idx = new Uint16Array(ia.length + ib.length);
  idx.set(ia); for (let i = 0; i < ib.length; i++) idx[ia.length + i] = ib[i] + off;
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  const p = g.attributes.position, c = new Float32Array(p.count * 3);
  for (let i = 0; i < p.count; i++) c[i * 3] = c[i * 3 + 1] = c[i * 3 + 2] = 0.8 + 0.25 * p.getY(i);
  g.setAttribute('color', new THREE.BufferAttribute(c, 3));
  return g;
}

// Material: atlasen med alfatest; attributet aCell väljer cell per instans
// Alfatest med mipmappar: på avstånd medelvärdesbildas bladens alfa i mipnivåerna, så kronorna tunnas ut
// till genomskinliga prickar. Skala upp alfan med mipnivån (Ben Golus metod) så att täckningen behålls.
export const ALPHA_MIP_FIX = '#include <map_fragment>\n#ifdef USE_MAP\n{ vec2 tsz = vec2(textureSize(map, 0));\n' +
  'vec2 dd = max(abs(dFdx(vMapUv * tsz)), abs(dFdy(vMapUv * tsz)));\n' +
  'diffuseColor.a *= 1.0 + max(0.0, log2(max(dd.x, dd.y))) * 0.3; }\n#endif';
function treeMaterial() {
  const tex = new THREE.TextureLoader().load('img/trees-atlas.png');
  tex.anisotropy = 4;
  const mat = new THREE.MeshBasicMaterial({ map: tex, alphaTest: 0.45, side: THREE.DoubleSide, vertexColors: true });
  const C = ATLAS_COLS.toFixed(1), R = ATLAS_ROWS.toFixed(1);
  mat.onBeforeCompile = (sh) => {
    sh.fragmentShader = sh.fragmentShader.replace('#include <map_fragment>', ALPHA_MIP_FIX);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aCell;')
      .replace('#include <uv_vertex>', '#include <uv_vertex>\n#ifdef USE_MAP\n' +
        'float aRow = floor(aCell / ' + C + ');\n' +
        'vMapUv = vec2((uv.x + aCell - aRow * ' + C + ') / ' + C + ', (uv.y + ' + R + ' - 1.0 - aRow) / ' + R + ');\n#endif');
  };
  return mat;
}

// Små pseudoslumptal från trädets position (samma träd ser alltid likadant ut)
function rnd(a, b) {
  const s = Math.sin(a * 12.9898 + b * 78.233) * 43758.5453;
  return s - Math.floor(s);
}

const UP = new THREE.Vector3(0, 1, 0);

export class Trees {
  constructor(scene, terrain) {
    this.scene = scene;
    this.terrain = terrain;
    this.tiles = new Map();         // "x/y" -> { tx, ty, state, data, meshes, chunk, count, retryAt }
    this.geoCross = crossGeometry();
    this.mat = treeMaterial();
    this.loading = 0;
    this.count = 0;                 // träd som ritas just nu
    this.lastPlan = 0;
    this.cover = 0;                 // hur långt de nära träden täcker (m), se update
  }

  abortJob() {
    if (this.job) { this.job.abort(); this.job = null; }
  }

  clear() {
    this.abortJob();
    for (const t of this.tiles.values()) this.disposeMeshes(t);
    this.tiles.clear();
  }

  shift(dx, dz) {
    this.abortJob();            // jobbet räknar i de gamla koordinaterna: börja om
    for (const t of this.tiles.values()) {
      for (const m of t.meshes) { m.position.x -= dx; m.position.z -= dz; m.updateMatrix(); }
    }
  }

  disposeMeshes(t) {
    for (const m of t.meshes) { this.scene.remove(m); m.geometry.dispose(); m.dispose(); }
    t.meshes = [];
    t.chunk = null;
  }

  // budget = max antal träd som ritas, radius = hur långt bort (m). budget 0 = inga träd.
  update(pos, budget, radius, now) {
    if (!budget) {
      if (this.tiles.size) this.clear();
      this.count = 0;
      return;
    }
    if (now - this.lastPlan < 250) { this.buildOne(pos, radius); return; }
    this.lastPlan = now;
    const s = geo.tileSize(TZ);
    const r = radius + s * 0.5;
    const a = geo.worldToTile(TZ, pos.x - r, pos.z - r), b = geo.worldToTile(TZ, pos.x + r, pos.z + r);
    const list = [];
    for (let ty = a.ty; ty <= b.ty; ty++) for (let tx = a.tx; tx <= b.tx; tx++) {
      const o = geo.tileOrigin(TZ, tx, ty);
      const dx = Math.max(o.x - pos.x, 0, pos.x - (o.x + s)), dz = Math.max(o.z - pos.z, 0, pos.z - (o.z + s));
      const d = Math.hypot(dx, dz);
      if (d <= radius) list.push({ tx, ty, d });
    }
    list.sort((p, q) => p.d - q.d);
    const want = new Set();
    let total = 0;
    for (const L of list) {
      const key = L.tx + '/' + L.ty;
      want.add(key);
      let t = this.tiles.get(key);
      if (!t || (t.state === 'err' && now > t.retryAt)) t = this.request(L.tx, L.ty, key);
      if (!t) continue;
      t.d = L.d;
      // Synlig om tilen ryms i budgeten (närmast först)
      // Budgeten räknar med utfyllnadsträden (uppskattning tills tilen byggts)
      const est = t.est != null ? t.est : t.count * 2;
      const show = t.state === 'ok' && total + est <= budget;
      if (show) total += est;
      t.show = show;
      for (const m of t.meshes) m.visible = show;
    }
    // Ta bort tiles som hamnat utanför radien
    for (const [key, t] of Array.from(this.tiles)) {
      if (want.has(key)) continue;
      if (t.state === 'loading') { t.show = false; continue; }
      this.disposeMeshes(t);
      this.tiles.delete(key);
    }
    // Hur långt de nära träden täcker utan lucka (närmast först): där tar fjärrskogen (farforest.js) vid
    this.cover = radius;
    for (const L of list) {
      const t = this.tiles.get(L.tx + '/' + L.ty);
      if (t && t.state === 'ok' && t.show && (!t.count || t.chunk)) continue;
      this.cover = L.d; break;
    }
    let drawn = 0;
    for (const t of this.tiles.values()) if (t.show && t.meshes.length) drawn += t.drawn || 0;
    this.count = drawn;
    this.buildOne(pos, radius);
  }

  request(tx, ty, key) {
    if (this.loading >= MAX_LOADS) return null;
    const t = { tx, ty, state: 'loading', data: null, meshes: [], chunk: null, count: 0, retryAt: 0, d: 0, show: false };
    this.tiles.set(key, t);
    this.loading++;
    const chm = fetch('api/trad/' + tx + '/' + ty + '.bin')
      .then((r) => { if (!r.ok) throw new Error(r.status); return r.arrayBuffer(); });
    // Skogsytor och vägar finns per z14-ruta (= 2 × 2 trädrutor); saknas de blir det bara ingen utfyllnad
    Promise.all([chm, this.wood(tx >> 1, ty >> 1), this.terrain.roadTile(tx >> 1, ty >> 1).catch(() => null)])
      .then(([buf, wood, roads]) => {
        if (this.tiles.get(key) !== t) return;
        t.data = new Uint8Array(buf);
        t.count = Math.floor(t.data.length / 5);
        // Tunnlarnas mynningar räknas som väg (inga träd i öppningen); längre in står skogen kvar ovanpå
        const tun = this.terrain.tunnelData.get((tx >> 1) + '/' + (ty >> 1));
        t.wood = wood; t.roads = tun ? (roads || []).concat(mouths(tun, geo.tileSize(14) / 4096)) : roads;
        t.state = 'ok';
      })
      .catch(() => { t.state = 'err'; t.retryAt = performance.now() + 8000; })
      .finally(() => { this.loading--; });
    return t;
  }

  // Skogsytor för z14-rutan (wx, wy): lista med ringar i rutans enheter 0..4096, eller null
  wood(wx, wy) {
    if (!this.woodCache) this.woodCache = new Map();
    const k = wx + '/' + wy;
    let p = this.woodCache.get(k);
    if (!p) {
      // Servern nere eller nätet borta: avvisa (rutan försöker igen), annars blir skogen gles för gott.
      // 404 och liknande = ingen skog här (null).
      p = fetch('api/skog/' + k + '.json').then((r) => {
        if (r.status >= 500) throw new Error('skog ' + r.status);
        return r.ok ? r.json() : null;
      }).then((j) => (j ? j.w : null));
      p.then((v) => { if (!v && this.woodCache.get(k) === p) this.woodCache.delete(k); }, () => { if (this.woodCache.get(k) === p) this.woodCache.delete(k); });
      this.woodCache.set(k, p);
      if (this.woodCache.size > 100) this.woodCache.delete(this.woodCache.keys().next().value);
    }
    return p;
  }

  // Skogsytorna för z14-rutan direkt: lista (kan vara tom) eller undefined om de inte har kommit än
  // (då hämtas de, och terrain.forestLoaded anropas när de finns)
  woodNow(wx, wy) {
    if (!this.woodVal) this.woodVal = new Map();
    const k = wx + '/' + wy;
    const v = this.woodVal.get(k);
    if (v) return v;
    if (!this.woodWait) this.woodWait = new Set();
    if (!this.woodWait.has(k)) {
      this.woodWait.add(k);
      this.wood(wx, wy).then((w) => {
        this.woodWait.delete(k);
        this.woodVal.set(k, w || []);
        if (this.woodVal.size > 300) this.woodVal.delete(this.woodVal.keys().next().value);
        this.terrain.forestLoaded(k);
      }, () => { this.woodWait.delete(k); });          // misslyckades: försök igen nästa gång rutan behövs
    }
    return undefined;
  }

  // Bygg (om) högst en tile per bildruta: när terrängen under den syns, eller har byggts om
  buildOne(pos, radius) {
    if (this.stepJob()) return;
    let best = null;
    for (const t of this.tiles.values()) {
      if (t.state !== 'ok' || !t.show || !t.count) continue;
      const ch = this.terrain.chunks.get(TZ + '/' + t.tx + '/' + t.ty);
      if (!ch || !ch.mesh.visible || ch === t.chunk || ch === t.building) continue;
      if (!best || t.d < best.d) best = t;
    }
    if (best) this.build(best, this.terrain.chunks.get(TZ + '/' + best.tx + '/' + best.ty));
  }

  // Bygget av en tät skogsruta tar några ms: det delas upp över flera bildrutor (work.js).
  // Den gamla meshen ligger kvar tills den nya är klar.
  stepJob() {
    const j = this.job;
    if (!j) return false;
    if (this.tiles.get(j.t.tx + '/' + j.t.ty) !== j.t || this.terrain.chunks.get(TZ + '/' + j.t.tx + '/' + j.t.ty) !== j.chunk) {
      j.abort(); this.job = null; return true;               // tilen eller terrängen under den är borta
    }
    do { if (j.gen.next().done) { this.job = null; break; } } while (work.ok());
    return true;
  }

  // Skogsfilter: vilka träd har minst MIN_NEIGHBOURS grannar inom NEIGHBOUR_R meter?
  // Träd i grannrutorna (om de är laddade) räknas också, så att skogen inte glesnar vid rutkanterna.
  forestMask(t, s) {
    const R = NEIGHBOUR_R, R2 = R * R, cells = Math.ceil(s / R) + 2;
    const grid = new Map();                       // cell -> [x, z, x, z, ...] i tilens lokala meter
    const add = (x, z, h) => {
      if (x < -R || z < -R || x > s + R || z > s + R) return;
      const k = (Math.floor(x / R) + 1) * cells + (Math.floor(z / R) + 1);
      let arr = grid.get(k);
      if (!arr) grid.set(k, arr = []);
      arr.push(x, z, h);
    };
    for (let oy = -1; oy <= 1; oy++) for (let ox = -1; ox <= 1; ox++) {
      const nb = ox || oy ? this.tiles.get((t.tx + ox) + '/' + (t.ty + oy)) : t;
      if (!nb || nb.state !== 'ok') continue;
      const d = nb.data, n = nb.count;
      for (let i = 0; i < n; i++) {
        add(((d[i * 5] | (d[i * 5 + 1] << 8)) / 65535 + ox) * s, ((d[i * 5 + 2] | (d[i * 5 + 3] << 8)) / 65535 + oy) * s, d[i * 5 + 4]);
      }
    }
    const d = t.data, n = t.count, keep = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const x = (d[i * 5] | (d[i * 5 + 1] << 8)) / 65535 * s, z = (d[i * 5 + 2] | (d[i * 5 + 3] << 8)) / 65535 * s;
      const cx = Math.floor(x / R) + 1, cz = Math.floor(z / R) + 1;
      let found = -1;                             // trädet självt räknas en gång
      for (let gx = cx - 1; gx <= cx + 1 && found < DENSE_NEIGHBOURS; gx++) {
        for (let gz = cz - 1; gz <= cz + 1; gz++) {
          const arr = grid.get(gx * cells + gz);
          if (!arr) continue;
          for (let k = 0; k < arr.length; k += 3) {
            const ex = arr[k] - x, ez = arr[k + 1] - z;
            if (ex * ex + ez * ez <= R2) found++;
          }
        }
      }
      keep[i] = found >= DENSE_NEIGHBOURS ? 2 : found >= MIN_NEIGHBOURS ? 1 : 0;
    }
    return { keep, grid, cells };
  }

  // Fyller cellerna inne i ringarna (udda–jämn-regeln, en cellrad i taget) med val, bara där mask = only
  // (eller överallt om only = 0)
  scanRings(rings, mask, N, val, only) {
    const xs = [];
    for (let j = 0; j < N && rings.length; j++) {
      const gy = (j + 0.5) * MASK_M;
      xs.length = 0;
      for (const q of rings) {
        const n = q.length / 2;
        for (let i = 0, k = n - 1; i < n; k = i++) {
          const ay = q[k * 2 + 1], by = q[i * 2 + 1];
          if ((ay > gy) !== (by > gy)) xs.push(q[k * 2] + (gy - ay) / (by - ay) * (q[i * 2] - q[k * 2]));
        }
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const c0 = Math.max(0, Math.ceil(xs[k] / MASK_M - 0.5)), c1 = Math.min(N - 1, Math.floor(xs[k + 1] / MASK_M - 0.5));
        for (let c = c0; c <= c1; c++) if (!only || mask[j * N + c] === only) mask[j * N + c] = val;
      }
    }
  }

  // Skogsmask för tilen: celler à MASK_M meter. 1 = skogsyta i OpenStreetMap (3 = liten skogsyta), 2 = nära tät skog i
  // trädhöjdskartan. Vägar (med marginal) nollas, så att utfyllnaden aldrig hamnar på vägen.
  *woodMask(t, s, keep) {
    const N = Math.ceil(s / MASK_M), mask = new Uint8Array(N * N);
    const qx = (t.tx & 1) * 2048, qy = (t.ty & 1) * 2048, u = s / 2048;     // z14-enheter -> tilens meter
    if (t.wood && t.wood.length) {
      // Ringarna som når in i tilen, i tilens meter
      const rings = [], small = [];
      for (const r of t.wood) {
        let y0 = Infinity, y1 = -Infinity, x0 = Infinity, x1 = -Infinity, area = 0, edge = false;
        const q = new Float32Array(r.length);
        for (let i = 0, k = r.length - 2; i < r.length; k = i, i += 2) {
          const x = (r[i] - qx) * u, y = (r[i + 1] - qy) * u;
          q[i] = x; q[i + 1] = y;
          if (y < y0) y0 = y; if (y > y1) y1 = y; if (x < x0) x0 = x; if (x > x1) x1 = x;
          area += (r[k] - r[i]) * (r[k + 1] + r[i + 1]);
          if (r[i] <= 2 || r[i] >= 4094 || r[i + 1] <= 2 || r[i + 1] >= 4094) edge = true;   // klippt vid rutkanten
        }
        if (x1 < 0 || y1 < 0 || x0 > s || y0 > s) continue;
        rings.push(q);
        if (!edge && Math.abs(area / 2) * u * u < SMALL_WOOD) small.push(q);
      }
      this.scanRings(rings, mask, N, 1, 0);
      this.scanRings(small, mask, N, 3, 1);       // små ytor (bara där det redan är skog)
    }
    yield;
    // Runt tät skog i trädhöjdskartan: en skiva per cell som har något sådant träd (inte per träd)
    const d = t.data, R = Math.ceil(DENSE_REACH / MASK_M), done = new Uint8Array(N * N), half = [];
    for (let q = -R; q <= R; q++) half.push(Math.floor(Math.sqrt(R * R - q * q)));
    let work = 0;
    for (let i = 0; i < t.count; i++) {
      if (keep[i] !== 2) continue;
      const cx = Math.floor((d[i * 5] | (d[i * 5 + 1] << 8)) / 65535 * s / MASK_M);
      const cz = Math.floor((d[i * 5 + 2] | (d[i * 5 + 3] << 8)) / 65535 * s / MASK_M);
      const ck = Math.min(N - 1, cz) * N + Math.min(N - 1, cx);
      if (done[ck]) continue;
      done[ck] = 1;
      for (let b = Math.max(0, cz - R), b1 = Math.min(N - 1, cz + R); b <= b1; b++) {
        const w = half[b - cz + R], o = b * N;
        for (let a = o + Math.max(0, cx - w), a1 = o + Math.min(N - 1, cx + w); a <= a1; a++) if (!mask[a]) mask[a] = 2;
      }
      if ((++work & 127) === 0) yield;
    }
    // Vägar: nolla cellerna inom halva vägbredden + ROAD_GAP (järnväg också)
    if (t.roads) {
      let n = 0;
      for (const l of t.roads) {
        if ((++n & 63) === 0) yield;
        const half = ROAD_W[l[0] & 15] / 2 + ROAD_GAP + MASK_M * 0.7;
        for (let j = 1; j + 3 < l.length; j += 2) {
          const ax = (l[j] - qx) * u, az = (l[j + 1] - qy) * u, bx = (l[j + 2] - qx) * u, bz = (l[j + 3] - qy) * u;
          if (Math.max(ax, bx) < -half || Math.max(az, bz) < -half || Math.min(ax, bx) > s + half || Math.min(az, bz) > s + half) continue;
          const sx = bx - ax, sz = bz - az, l2 = sx * sx + sz * sz || 1;
          const a0 = Math.max(0, Math.floor((Math.min(ax, bx) - half) / MASK_M)), a1 = Math.min(N - 1, Math.floor((Math.max(ax, bx) + half) / MASK_M));
          const b0 = Math.max(0, Math.floor((Math.min(az, bz) - half) / MASK_M)), b1 = Math.min(N - 1, Math.floor((Math.max(az, bz) + half) / MASK_M));
          for (let b = b0; b <= b1; b++) for (let a = a0; a <= a1; a++) {
            if (!mask[b * N + a]) continue;
            const px = (a + 0.5) * MASK_M, pz = (b + 0.5) * MASK_M;
            const v = Math.max(0, Math.min(1, ((px - ax) * sx + (pz - az) * sz) / l2));
            const ex = px - ax - sx * v, ez = pz - az - sz * v;
            if (ex * ex + ez * ez < half * half) mask[b * N + a] = 0;
          }
        }
      }
    }
    return { mask, N };
  }

  // Utfyllnadsträd: [x, z, höjd, sort (0 = gran, 1 = löv), ...] i tilens meter
  // Generator (delas upp över bildrutor); returnerar listan
  *fillTrees(t, s, fm) {
    const { mask, N } = yield* this.woodMask(t, s, fm.keep);
    yield;
    const { grid, cells } = fm, R = NEIGHBOUR_R, out = [];
    // Hjälprutnät (räknas en gång i stället för per utfyllnadsträd):
    //  - hsum/hcnt: trädhöjdskartans träd per R-cell (summa höjd, antal)
    //  - busy: fina celler (CLEAR_M / 2) som redan har ett träd inom ungefär CLEAR_M
    const hsum = new Float32Array(cells * cells), hcnt = new Uint16Array(cells * cells);
    const B = CLEAR_M / 2, NB = Math.ceil(s / B), busy = new Uint8Array(NB * NB), near = new Uint8Array(NB * NB);
    for (const [k, arr] of grid) {
      for (let i = 0; i < arr.length; i += 3) {
        hsum[k] += arr[i + 2]; hcnt[k]++;
        const bx = Math.floor(arr[i] / B), bz = Math.floor(arr[i + 1] / B);
        if (bx >= 0 && bz >= 0 && bx < NB && bz < NB) near[bz * NB + bx] = 1;
        for (let b = Math.max(0, bz - 2); b <= Math.min(NB - 1, bz + 2); b++) {
          for (let a = Math.max(0, bx - 2); a <= Math.min(NB - 1, bx + 2); a++) {
            if ((a - bx) * (a - bx) + (b - bz) * (b - bz) <= 4) busy[b * NB + a] = 1;
          }
        }
      }
    }
    yield;
    const G = Math.floor(s / FILL_M);
    for (let gj = 0; gj < G; gj++, (gj & 15) || (yield)) for (let gi = 0; gi < G; gi++) {
      const x = (gi + 0.15 + 0.7 * rnd(gi + t.tx * 977, gj + t.ty * 131)) * FILL_M;
      const z = (gj + 0.15 + 0.7 * rnd(gj + t.ty * 613, gi + t.tx * 389)) * FILL_M;
      const mv = mask[Math.floor(z / MASK_M) * N + Math.floor(x / MASK_M)];
      if (!mv || mv === 3) continue;
      if (busy[Math.floor(z / B) * NB + Math.floor(x / B)]) continue;
      // Höjd från trädhöjdskartans träd runt omkring (3 × 3 R-celler)
      const cx = Math.floor(x / R) + 1, cz = Math.floor(z / R) + 1;
      let hs = 0, hn = 0;
      for (let gx = cx - 1; gx <= cx + 1; gx++) for (let gz = cz - 1; gz <= cz + 1; gz++) {
        const k = gx * cells + gz; hs += hsum[k]; hn += hcnt[k];
      }
      const r1 = rnd(x * 3.1 + t.tx, z * 1.7 + t.ty);
      // Utan grannar (bara OSM-skog): 10–22 m. Med grannar: 60–100 % av grannarnas medelhöjd.
      const h = hn ? (hs / hn) * (0.6 + 0.4 * r1) : 10 + 12 * r1;
      out.push(x, z, h, rnd(z + t.ty * 7, x + t.tx * 13) < 0.7 ? 0 : 1);
    }
    // Små skogsytor: tätt rutnät
    const GS = Math.floor(s / FILL_SMALL);
    for (let gj = 0; gj < GS; gj++, (gj & 31) || (yield)) for (let gi = 0; gi < GS; gi++) {
      const x = (gi + 0.15 + 0.7 * rnd(gi + t.tx * 571, gj + t.ty * 233)) * FILL_SMALL;
      const z = (gj + 0.15 + 0.7 * rnd(gj + t.ty * 419, gi + t.tx * 197)) * FILL_SMALL;
      if (mask[Math.floor(z / MASK_M) * N + Math.floor(x / MASK_M)] !== 3) continue;
      if (near[Math.floor(z / B) * NB + Math.floor(x / B)]) continue;
      const cx = Math.floor(x / R) + 1, cz = Math.floor(z / R) + 1;
      let hs = 0, hn = 0;
      for (let gx = cx - 1; gx <= cx + 1; gx++) for (let gz = cz - 1; gz <= cz + 1; gz++) {
        const k = gx * cells + gz; hs += hsum[k]; hn += hcnt[k];
      }
      const r1 = rnd(x * 2.3 + t.tx, z * 1.9 + t.ty);
      const h = hn ? (hs / hn) * (0.55 + 0.45 * r1) : 8 + 10 * r1;
      out.push(x, z, h, rnd(z + t.ty * 5, x + t.tx * 11) < 0.35 ? 0 : 1);     // stadsdungar: mest lövträd
    }
    // Trädhöjdskartans träd inne i skogen ritas alltid (även utan grannar), annars blir det hål där
    const d = t.data, keep = fm.keep;
    for (let i = 0; i < t.count; i++) {
      if (keep[i]) continue;
      const cx = Math.min(N - 1, Math.floor((d[i * 5] | (d[i * 5 + 1] << 8)) / 65535 * s / MASK_M));
      const cz = Math.min(N - 1, Math.floor((d[i * 5 + 2] | (d[i * 5 + 3] << 8)) / 65535 * s / MASK_M));
      if (mask[cz * N + cx]) keep[i] = 1;
    }
    return out;
  }

  build(t, chunk) {
    t.building = chunk;
    const gen = this.buildGen(t, chunk);
    this.job = { t, chunk, gen, abort: () => { gen.return(); if (t.building === chunk) t.building = null; } };
    this.stepJob();
  }

  *buildGen(t, chunk) {
    const s = geo.tileSize(TZ), o = geo.tileOrigin(TZ, t.tx, t.ty), d = t.data, n = t.count;
    const fm = this.forestMask(t, s), keep = fm.keep;
    yield;
    const fill = yield* this.fillTrees(t, s, fm), nFill = fill.length / 4;     // ändrar också keep
    let nKeep = 0;
    for (let i = 0; i < n; i++) if (keep[i]) nKeep++;
    t.filtered = n - nKeep;
    const total = nKeep + nFill;
    yield;
    const done = (mesh) => {
      this.disposeMeshes(t);
      t.chunk = chunk; t.building = null;
      t.drawn = mesh ? mesh.count : total; t.est = t.drawn;
      if (mesh) { this.scene.add(mesh); t.meshes.push(mesh); }
    };
    if (!total) { done(null); return; }
    // Varje tile får en egen kopia av geometrin för att kunna bära attributet aCell
    const geom = this.geoCross.clone();
    const cells = new Float32Array(total);
    geom.setAttribute('aCell', new THREE.InstancedBufferAttribute(cells, 1));
    const mesh = new THREE.InstancedMesh(geom, this.mat, total);
    const m = new THREE.Matrix4(), col = new THREE.Color();
    const rot = new THREE.Quaternion(), sc = new THREE.Vector3(), pp = new THREE.Vector3();
    let j = 0;
    let step = 0;
    const edge = roadEdgeDist(t.roads, (t.tx & 1) * 2048, (t.ty & 1) * 2048, s / 2048, s);
    // lx, lz: plats i tilen (m), h: höjd (m), conifer: barrträd, crown: kronans bredd, r1/r2: slumptal 0..1
    const put = (lx, lz, h, conifer, crown, r1, r2) => {
      const set = conifer ? SPRUCES : LEAFY;
      const g = this.terrain.heightAt(o.x + lx, o.z + lz);
      const base = (g == null ? 0 : g) - 0.4;
      const v = set[Math.floor(r1 * set.length) % set.length];
      let qh = (h + 0.6) * TALL / v.h, qw = qh * (0.9 + 0.2 * r2) * crown;
      // Nära väg: kronan får inte hänga in över vägen
      const room = edge(lx, lz) + OVERHANG, reach = qw * v.r;
      if (reach > room) {
        const f = room / reach;
        if (f < MIN_SLIM) { qh *= f / MIN_SLIM; qw *= f; } else qw *= f;
        if (qh * v.h < MIN_H) return;
      }
      rot.setFromAxisAngle(UP, r2 * Math.PI);
      sc.set(qw, qh, qw); pp.set(lx, base, lz);
      m.compose(pp, rot, sc);
      mesh.setMatrixAt(j, m);
      cells[j] = v.c;
      const k = conifer ? 1.45 + 0.25 * r1 : 0.95 + 0.15 * r1;   // granfotona är mörka: ljusa upp dem
      col.setRGB(k * 0.97, k * 1.05, k * 0.92);
      mesh.setColorAt(j++, col);
    };
    for (let i = 0; i < n; i++) {
      if (!keep[i]) continue;
      const xi = d[i * 5] | (d[i * 5 + 1] << 8), yi = d[i * 5 + 2] | (d[i * 5 + 3] << 8);
      // Barrträd (~70 %) eller lövträd
      const conifer = rnd(xi + t.tx * 7, yi + t.ty * 13) < 0.7;
      put(xi / 65535 * s, yi / 65535 * s, d[i * 5 + 4], conifer, keep[i] === 2 ? CROWN_DENSE : CROWN, rnd(xi, yi), rnd(yi, xi));
      if ((++step & 511) === 0) yield;
    }
    for (let i = 0; i < fill.length; i += 4) {
      const x = fill[i], z = fill[i + 1];
      put(x, z, fill[i + 2], fill[i + 3] === 0, CROWN_DENSE, rnd(x * 1.3, z * 0.7), rnd(z * 2.1, x * 0.3));
      if ((++step & 511) === 0) yield;
    }
    mesh.count = j;                     // träd vid vägar kan ha hoppats över
    mesh.position.set(o.x, 0, o.z);
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    mesh.computeBoundingSphere();
    mesh.visible = t.show;
    done(mesh);
  }
}
