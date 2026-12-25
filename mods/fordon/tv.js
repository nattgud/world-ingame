/*
 * fordon – parkerade fordon utifrån kartan.
 *
 * Bilar står på parkeringar (längs gångarna, OSM parking_aisle) och längs gatorna i tätorter; flygplan
 * och helikoptrar står på flygplatsernas plattor (aeroway=apron) och helikopterplattor. Placeringen
 * räknas ut från kartrutan (z14) med en slumpgenerator som har rutan som frö, så alla spelare ser samma
 * fordon på samma ställen utan att servern behöver något. Alla likadana fordon ritas med en InstancedMesh
 * (ett draw call per modell och färg).
 *
 * För andra moddar (game.mod('fordon')):
 *   parkedNear(x, z, r)        → [{ id, kind, x, y, z, yaw }] parkerade fordon inom r m (världskoordinater)
 *   take(id)                   → fordonet försvinner från parkeringen (t.ex. någon kör iväg med det)
 *   park(kind, x, z, yaw)      → ställer ett fordon där (id tillbaka)
 *   spawn(kind, variant)       → ett rörligt fordon { x, y, z, yaw, pitch, roll }; flytta det genom att ändra fälten
 *   despawn(h)                 → ta bort det
 * Fordonen är solida (game.setSolids): kör man på ett glider det iväg och står sedan kvar där, för alla.
 *   kinds                      → { car: antal färger, plane, jet, heli }
 */
export default function (game) {
  const { THREE, geo, terrain, scene, camera } = game;
  const Z = 14;
  const base = new URL('../../', new URL(game.url, location.href)).href;
  const RANGE = { car: 650, plane: 1600, heli: 1600, jet: 3200 };
  const CAR_NEAR = 140;                   // m: längre bort ritas bilarna som enkla lådor (24 trianglar)
  const TILE_R = 3300;                    // rutor inom så många meter laddas (flygplan syns långt)
  const CAR_GAP = 10;                     // m: minsta avstånd mellan två parkerade bilar
  const CAR_TILE_R = 1500;                //   – bilar (vägdata) bara närmare

  // --- Modeller i flera färger -----------------------------------------------------------------
  // Bilmodeller: färg, motor (W), max dragkraft (N), luftmotstånd och hur vanliga de är. Ju snabbare, desto ovanligare.
  const CARS = [
    { name: 'brun', color: [0.4, 0.26, 0.15], power: 75000, fmax: 5200, drag: 0.46, w: 30 },
    { name: 'grå', color: [0.55, 0.57, 0.6], power: 120000, fmax: 7000, drag: 0.42, w: 22 },
    { name: 'gul', color: [0.9, 0.75, 0.15], power: 120000, fmax: 7000, drag: 0.42, w: 22 },
    { name: 'grön', color: [0.12, 0.45, 0.2], power: 150000, fmax: 8800, drag: 0.42, w: 6 },
    { name: 'röd', color: [0.7, 0.1, 0.1], power: 150000, fmax: 8800, drag: 0.42, w: 6 },
    { name: 'blå', color: [0.15, 0.4, 0.85], power: 150000, fmax: 8800, drag: 0.42, w: 6 },
    { name: 'vit', color: [0.9, 0.9, 0.92], power: 165000, fmax: 6500, drag: 0.36, w: 3.5 },
    { name: 'svart', color: [0.08, 0.08, 0.09], power: 220000, fmax: 10500, drag: 0.38, w: 1.2 },
  ];
  const CAR_W = CARS.reduce((a, c) => a + c.w, 0);
  const pickCar = (x) => { x *= CAR_W; for (let i = 0; i < CARS.length; i++) { x -= CARS[i].w; if (x < 0) return i; } return 0; };
  let playerCar = 1;                   // spelarens bil börjar som en vanlig grå
  const BODY = { car: [0.15, 0.4, 0.85], plane: [0.85, 0.15, 0.12], heli: [0.92, 0.72, 0.1] };
  const COLORS = {
    car: CARS.map((c) => c.color),
    plane: [[0.85, 0.15, 0.12], [0.15, 0.35, 0.75], [0.92, 0.92, 0.94]],
    heli: [[0.92, 0.72, 0.1], [0.85, 0.15, 0.12], [0.15, 0.2, 0.3]],
    jet: [[0.12, 0.25, 0.55], [0.75, 0.1, 0.12], [0.1, 0.45, 0.3]],
  };
  const recolor = (geom, from, to) => {
    const c = geom.getAttribute('color');
    for (let i = 0; i < c.count; i++) {
      const sh = c.getX(i) / from[0];
      if (sh > 0.3 && sh < 1.05 && Math.abs(c.getY(i) - from[1] * sh) < 0.01 && Math.abs(c.getZ(i) - from[2] * sh) < 0.01) c.setXYZ(i, to[0] * sh, to[1] * sh, to[2] * sh);
    }
  };
  const make = { car: game.models.makeCar, plane: game.models.makePlane, heli: game.models.makeHeli };
  // Flygplanet och helikoptern är grupper (propeller, rotorer): slå ihop till ett mesh (står still ändå)
  const single = (o) => {
    if (o.isMesh) return o;
    o.updateMatrixWorld(true);
    const parts = [];
    o.traverse((c) => { if (c.isMesh) { const g = c.geometry.index ? c.geometry.toNonIndexed() : c.geometry.clone(); g.applyMatrix4(c.matrixWorld); parts.push(g); } });
    const names = Object.keys(parts[0].attributes).filter((n) => parts.every((g) => g.attributes[n]));
    const out = new THREE.BufferGeometry();
    for (const n of names) {
      const sz = parts[0].attributes[n].itemSize, arr = new Float32Array(parts.reduce((s, g) => s + g.attributes[n].count * sz, 0));
      let off = 0;
      for (const g of parts) { arr.set(g.attributes[n].array, off); off += g.attributes[n].array.length; }
      out.setAttribute(n, new THREE.BufferAttribute(arr, sz));
    }
    let mat = null; o.traverse((c) => { if (c.isMesh && !mat) mat = c.material; });
    return new THREE.Mesh(out, mat);
  };
  const pools = {};                       // kind -> [Pool per färg]
  class Pool {
    constructor(mesh) {
      this.geom = mesh.geometry; this.mat = mesh.material;
      this.geom.computeBoundingBox();
      this.lift = -this.geom.boundingBox.min.y;      // hjulen på marken
      this.cap = 0; this.n = 0; this.mesh = null;
      this.grow(64);
    }
    grow(cap) {
      if (this.mesh) { scene.remove(this.mesh); this.mesh.dispose(); }
      this.cap = cap;
      this.mesh = new THREE.InstancedMesh(this.geom, this.mat, cap);
      this.mesh.frustumCulled = false;
      this.mesh.count = 0;
      scene.add(this.mesh);
    }
    begin() { this.n = 0; }
    add(x, y, z, yaw, pitch, roll) {
      if (this.n >= this.cap) this.grow(this.cap * 2);
      _e.set(pitch || 0, yaw, roll || 0, 'YXZ'); _q.setFromEuler(_e);
      _m.compose(_p.set(x, y + this.lift, z), _q, _s);
      this.mesh.setMatrixAt(this.n++, _m);
    }
    end() { this.mesh.count = this.n; this.mesh.instanceMatrix.needsUpdate = true; }
    dispose() { scene.remove(this.mesh); this.mesh.dispose(); this.geom.dispose(); this.mat.dispose(); }
  }
  // Enkel bil på håll: kaross + kupé, skuggad som modellerna (färg × ljus)
  const lowCar = (col) => {
    const parts = [[1.55, 0.62, 3.8, 0.58], [1.3, 0.48, 2.1, 1.1]].map(([w, h, l, y], i) => {
      const g = new THREE.BoxGeometry(w, h, l).toNonIndexed();
      g.translate(0, y - h / 2 + (i ? 0 : 0.25), i ? 0.15 : 0);
      return g;
    });
    const pos = new Float32Array(parts[0].attributes.position.count * 3 + parts[1].attributes.position.count * 3);
    pos.set(parts[0].attributes.position.array); pos.set(parts[1].attributes.position.array, parts[0].attributes.position.array.length);
    const nrm = new Float32Array(pos.length);
    nrm.set(parts[0].attributes.normal.array); nrm.set(parts[1].attributes.normal.array, parts[0].attributes.normal.array.length);
    const colA = new Float32Array(pos.length), sun = new THREE.Vector3(0.35, 0.85, 0.4).normalize();
    const n0 = parts[0].attributes.position.count;
    for (let i = 0; i < pos.length / 3; i++) {
      const sh = 0.42 + 0.48 * Math.max(0, nrm[i * 3] * sun.x + nrm[i * 3 + 1] * sun.y + nrm[i * 3 + 2] * sun.z) + 0.1 * (0.5 + 0.5 * nrm[i * 3 + 1]);
      const glass = i >= n0 && Math.abs(nrm[i * 3 + 1]) < 0.5;          // kupéns sidor = rutor
      const c = glass ? [0.1, 0.13, 0.18] : col;
      colA[i * 3] = c[0] * sh; colA[i * 3 + 1] = c[1] * sh; colA[i * 3 + 2] = c[2] * sh;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('color', new THREE.BufferAttribute(colA, 3));
    g.scale(0.95, 0.95, 0.95);
    return new THREE.Mesh(g, new THREE.MeshBasicMaterial({ vertexColors: true }));
  };
  const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _e = new THREE.Euler(), _p = new THREE.Vector3(), _s = new THREE.Vector3(1, 1, 1);
  for (const kind of ['car', 'plane', 'heli', 'jet']) {
    pools[kind] = COLORS[kind].map((col) => {
      const m = single(kind === 'jet' ? game.models.makeAirliner(col) : make[kind]());
      if (BODY[kind]) recolor(m.geometry, BODY[kind], col);
      return new Pool(m);
    });
  }
  const lowPools = COLORS.car.map((col) => new Pool(lowCar(col)));
  // Utbrända vrak (sprängda fordon): samma modell, svedd grå-svart
  const wreckPools = {};
  for (const kind of Object.keys(pools)) {
    const src = pools[kind][0], g = src.geom.clone(), c = g.getAttribute('color');
    for (let i = 0; i < c.count; i++) {
      const l = (c.getX(i) + c.getY(i) + c.getZ(i)) / 3, k = 0.05 + l * 0.22;
      c.setXYZ(i, k * 1.05, k, k * 0.95);
    }
    wreckPools[kind] = new Pool(new THREE.Mesh(g, src.mat.clone()));
  }
  const allPools = () => [...Object.values(pools).flat(), ...lowPools, ...Object.values(wreckPools)];
  const wrecks = new Map();              // id -> { srv } (sprängda fordon, samma för alla)
  const keyOf = (v) => v.sid || v.id;

  // --- Slump med rutan som frö -----------------------------------------------------------------
  const rng = (seed) => () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const seedOf = (tx, ty, salt) => (Math.imul(tx, 73856093) ^ Math.imul(ty, 19349663) ^ salt) | 0;

  // --- Rutor -----------------------------------------------------------------------------------
  // tile: { tx, ty, spots, air: [...], cars: [...] | null }, fordon: { id, kind, v (färg), lx, lz (m från rutans hörn), yaw }
  const tiles = new Map();
  const taken = new Map(), extra = [];   // taken: id -> { x, z } (fordon någon har kört iväg med)
  const BACK_R = 300, GONE_R = 500;       // tagna fordon kommer tillbaka / lämnade försvinner när ingen är så nära
  let nextExtra = 1;

  function loadTile(tx, ty) {
    const k = tx + '/' + ty;
    if (tiles.has(k)) return tiles.get(k);
    const t = { k, tx, ty, spots: null, air: [], cars: null, roadsAsked: false };
    tiles.set(k, t);
    fetch(base + 'api/platser/' + tx + '/' + ty + '.json').then((r) => r.ok ? r.json() : null).then((j) => {
      if (tiles.get(k) !== t || !j) { if (!j) setTimeout(() => tiles.get(k) === t && tiles.delete(k), 30000); return; }
      t.spots = j; t.air = placeAir(t); dirty = true;
    }).catch(() => setTimeout(() => tiles.get(k) === t && tiles.delete(k), 30000));
    return t;
  }

  const inside = (P, x, z) => {         // udda–jämn, P = [x0, z0, x1, z1, …] i meter
    let c = false;
    for (let i = 0, j = P.length - 2; i < P.length; j = i, i += 2) {
      if ((P[i + 1] > z) !== (P[j + 1] > z) && x < (P[j] - P[i]) * (z - P[i + 1]) / (P[j + 1] - P[i + 1]) + P[i]) c = !c;
    }
    return c;
  };

  // Flygplan och helikoptrar på plattorna
  function placeAir(t) {
    const r = rng(seedOf(t.tx, t.ty, 1)), sc = geo.tileSize(Z) / 4096, S = geo.tileSize(Z), out = [];
    const inTile = (x, z) => x >= 0 && x < S && z >= 0 && z < S;
    let n = 0;
    const put = (kind, x, z, yaw) => out.push({ id: t.k + '/a' + n++, kind, v: Math.floor(r() * COLORS[kind].length), lx: x, lz: z, yaw });
    for (const a of t.spots.a || []) {
      const P = a.slice(1).map((v) => v * sc);
      if (P.length < 6) continue;
      let area = 0, best = 0, dx = 1, dz = 0;
      for (let i = 0, j = P.length - 2; i < P.length; j = i, i += 2) {
        area += P[j] * P[i + 1] - P[i] * P[j + 1];
        const ex = P[i] - P[j], ez = P[i + 1] - P[j + 1], L = Math.hypot(ex, ez);
        if (L > best) { best = L; dx = ex / L; dz = ez / L; }
      }
      area = Math.abs(area / 2);
      if (a[0] === 1) {                                     // helikopterplatta
        let cx = 0, cz = 0; for (let i = 0; i < P.length; i += 2) { cx += P[i]; cz += P[i + 1]; }
        cx /= P.length / 2; cz /= P.length / 2;
        if (inTile(cx, cz)) put('heli', cx, cz, r() * Math.PI * 2);
        continue;
      }
      const big = area > 30000, step = big ? 62 : 24;
      // Rutnät längs plattans längsta kant; en plats används bara om hela fordonet ryms på plattan
      let u0 = Infinity, u1 = -Infinity, w0 = Infinity, w1 = -Infinity;
      for (let i = 0; i < P.length; i += 2) {
        const u = P[i] * dx + P[i + 1] * dz, w = -P[i] * dz + P[i + 1] * dx;
        u0 = Math.min(u0, u); u1 = Math.max(u1, u); w0 = Math.min(w0, w); w1 = Math.max(w1, w);
      }
      if ((u1 - u0) * (w1 - w0) / (step * step) > 4000) continue;
      const h = step * 0.45;
      for (let u = u0 + step / 2; u < u1; u += step) for (let w = w0 + step / 2; w < w1; w += step) {
        const x = u * dx - w * dz, z = u * dz + w * dx;
        const p = r(), kr = r(), yr = r();
        if (p > 0.32 || !inTile(x, z)) continue;
        if (!inside(P, x + h, z + h) || !inside(P, x - h, z - h) || !inside(P, x + h, z - h) || !inside(P, x - h, z + h)) continue;
        const kind = big ? (kr < 0.85 ? 'jet' : 'plane') : (kr < 0.2 ? 'heli' : 'plane');
        put(kind, x, z, Math.atan2(-dx, -dz) + (yr < 0.5 ? 0 : Math.PI) + (yr < 0.25 || yr > 0.75 ? Math.PI / 2 : 0));
      }
    }
    for (const p of t.spots.h || []) {
      const x = p[0] * sc, z = p[1] * sc;
      if (inTile(x, z)) put('heli', x, z, r() * Math.PI * 2);
    }
    return out;
  }

  // Bilar: på parkeringarna (längs gångarna, vinkelrätt) och längs gatorna i tätorter
  function placeCars(t, roads) {
    const r = rng(seedOf(t.tx, t.ty, 2)), sc = geo.tileSize(Z) / 4096, S = geo.tileSize(Z), out = [];
    const inTile = (x, z) => x >= 0 && x < S && z >= 0 && z < S;
    let n = 0;
    // Glest: aldrig två bilar närmare än CAR_GAP m (en bil per ~10 m-cirkel räcker gott; det ska bara
    // finnas bilar inom rimligt avstånd från spelaren, inte fullsatta parkeringar)
    const grid = new Map(), cell = (x, z) => Math.floor(x / CAR_GAP) + ',' + Math.floor(z / CAR_GAP);
    const free = (x, z) => {
      const cx = Math.floor(x / CAR_GAP), cz = Math.floor(z / CAR_GAP);
      for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
        const qs = grid.get((cx + i) + ',' + (cz + j));
        if (qs) for (const q of qs) if (Math.hypot(q[0] - x, q[1] - z) < CAR_GAP) return false;
      }
      return true;
    };
    const put = (x, z, yaw) => {
      if (!free(x, z)) return;
      const k = cell(x, z); (grid.get(k) || grid.set(k, []).get(k)).push([x, z]);
      out.push({ id: t.k + '/c' + n++, kind: 'car', v: pickCar(r()), lx: x, lz: z, yaw });
    };
    const segs = [];                     // alla vägar (meter), för att inte ställa bilar på vägen
    for (const l of roads) {
      if ((l[0] & 15) === 7 || (l[0] & 0x200)) continue;
      for (let k = 1; k + 3 < l.length; k += 2) segs.push([l[k] * sc, l[k + 1] * sc, l[k + 2] * sc, l[k + 3] * sc, l[0] & 15]);
    }
    const W = [14, 11, 9, 7.5, 6.5, 5, 3.2, 1.6, 4, 3];
    const onRoad = (x, z, m) => {
      for (const s of segs) {
        const ex = s[2] - s[0], ez = s[3] - s[1], L2 = ex * ex + ez * ez || 1;
        const u = Math.max(0, Math.min(1, ((x - s[0]) * ex + (z - s[1]) * ez) / L2));
        const d = Math.hypot(s[0] + ex * u - x, s[1] + ez * u - z);
        if (d < W[s[4]] / 2 + m) return true;
      }
      return false;
    };
    // Längs en linje: var step m (inte närmare än skip m från ändarna), callback(x, z, dx, dz)
    const walk = (pts, step, skip, fn) => {
      let len = 0; const S2 = [0];
      for (let i = 2; i < pts.length; i += 2) { len += Math.hypot(pts[i] - pts[i - 2], pts[i + 1] - pts[i - 1]); S2.push(len); }
      let i = 0;
      for (let s = skip; s <= len - skip; s += step) {
        while (i + 1 < S2.length - 1 && S2[i + 1] < s) i++;
        const L = S2[i + 1] - S2[i] || 1, a = (s - S2[i]) / L;
        const x0 = pts[i * 2], z0 = pts[i * 2 + 1], x1 = pts[i * 2 + 2], z1 = pts[i * 2 + 3];
        fn(x0 + (x1 - x0) * a, z0 + (z1 - z0) * a, (x1 - x0) / L, (z1 - z0) / L);
      }
    };
    const aisles = t.spots.s || [];
    for (const l of aisles) {
      walk(l.map((v) => v * sc), 2.7, 4, (x, z, dx, dz) => {
        for (const side of [-1, 1]) {
          const p = r(), f = r();
          if (p > 0.62) continue;
          const px = x - dz * side * 5, pz = z + dx * side * 5;
          if (!inTile(px, pz) || onRoad(px, pz, 0.6)) continue;
          put(px, pz, Math.atan2(dz * side, -dx * side) + (f < 0.5 ? 0 : Math.PI));
        }
      });
    }
    // Gatuparkering bara i rutor med många parkeringar (tätort)
    if ((t.spots.p || []).length + aisles.length >= 6) {
      for (const l of roads) {
        const c = l[0] & 15;
        if (c !== 5 || (l[0] & 0x200)) continue;
        const pts = []; for (let k = 1; k < l.length; k++) pts.push(l[k] * sc);
        walk(pts, 6.2, 16, (x, z, dx, dz) => {
          for (const side of [-1, 1]) {
            const p = r();
            if (p > 0.16) continue;
            const px = x - dz * side * 4.4, pz = z + dx * side * 4.4;
            if (!inTile(px, pz)) continue;
            // Inte på en annan väg (korsningar)
            let hit = false;
            for (const s of segs) {
              if (Math.min(s[0], s[2]) > px + 12 || Math.max(s[0], s[2]) < px - 12 || Math.min(s[1], s[3]) > pz + 12 || Math.max(s[1], s[3]) < pz - 12) continue;
              const ex = s[2] - s[0], ez = s[3] - s[1], L2 = ex * ex + ez * ez || 1;
              const u = Math.max(0, Math.min(1, ((px - s[0]) * ex + (pz - s[1]) * ez) / L2));
              if (Math.hypot(s[0] + ex * u - px, s[1] + ez * u - pz) < W[s[4]] / 2 + 1) { hit = true; break; }
            }
            if (!hit) put(px, pz, side > 0 ? Math.atan2(-dx, -dz) : Math.atan2(dx, dz));
          }
        });
      }
    }
    return out;
  }

  // --- Ritning ---------------------------------------------------------------------------------
  let dirty = true, lastX = Infinity, lastZ = Infinity, lastT = 0, blockT = 0;
  const dyn = new Set();
  const blocked = new Map();             // id -> [tid, i hus?]

  function refresh(now) {
    const cx = camera.position.x, cz = camera.position.z;
    // Rutor runt kameran
    const S = geo.tileSize(Z), c = geo.worldToTile(Z, cx, cz), R = Math.ceil(TILE_R / S);
    const want = new Set();
    for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
      const tx = c.tx + dx, ty = c.ty + dy, o = geo.tileOrigin(Z, tx, ty);
      const d = Math.hypot(Math.max(o.x - cx, 0, cx - o.x - S), Math.max(o.z - cz, 0, cz - o.z - S));
      if (d > TILE_R) continue;
      want.add(tx + '/' + ty);
      const t = loadTile(tx, ty);
      if (t.spots && !t.cars && d < CAR_TILE_R && !t.roadsAsked) {
        t.roadsAsked = true;
        const have = terrain.roadData.get(t.k);
        const p = have ? Promise.resolve(have) : terrain.roadTile(tx, ty);
        Promise.resolve(p).then((roads) => {
          if (tiles.get(t.k) !== t) return;
          if (roads) { t.cars = placeCars(t, roads); dirty = true; } else setTimeout(() => { t.roadsAsked = false; }, 10000);
        });
      }
    }
    for (const k of tiles.keys()) if (!want.has(k)) tiles.delete(k);
    // Hus: en bil eller ett flygplan som hamnat i ett hus (hus som saknas i kartan över parkeringen) visas inte
    const checkHouses = now - blockT > 3000;
    if (checkHouses) blockT = now;
    for (const p of allPools()) p.begin();
    const add = (o, x, z) => {
      const rr = RANGE[o.kind];
      if (Math.abs(x - cx) > rr || Math.abs(z - cz) > rr || Math.hypot(x - cx, z - cz) > rr) return;
      const y = terrain.heightAt(x, z);
      if (y == null) return;
      if (game.world && game.world.buildingAt) {
        let b = blocked.get(o.id);
        if (!b || (checkHouses && now - b[0] > 5000)) { b = [now, game.world.buildingAt(x, z, y + 1) != null]; blocked.set(o.id, b); }
        if (b[1]) return;
      }
      if (wrecks.has(keyOf(o))) { wreckPools[o.kind].add(x, y - 0.25, z, o.yaw, 0.04, 0.06); return; }
      (o.kind === 'car' && Math.abs(x - cx) + Math.abs(z - cz) > CAR_NEAR * 1.2 && Math.hypot(x - cx, z - cz) > CAR_NEAR ? lowPools : pools[o.kind])[o.v].add(x, y, z, o.yaw);
    };
    for (const t of tiles.values()) {
      const o = geo.tileOrigin(Z, t.tx, t.ty);
      for (const list of [t.air, t.cars]) if (list) for (const v of list) if (!taken.has(v.id)) add(v, o.x + v.lx, o.z + v.lz);
    }
    for (const v of extra) add(v, v.x, v.z);
    if (blocked.size > 20000) blocked.clear();
    return { cx, cz };
  }

  function draw(now) {
    const moved = Math.hypot(camera.position.x - lastX, camera.position.z - lastZ) > 40;
    if (dirty || moved || now - lastT > 2000) {
      // Statiska fordon räknas om bara ibland; de rörliga (spawn) läggs till efter dem varje bildruta
      dirty = false; lastT = now; lastX = camera.position.x; lastZ = camera.position.z;
      refresh(now);
      for (const p of allPools()) p.base = p.n;
    } else for (const p of allPools()) p.n = p.base || 0;
    for (const h of dyn) pools[h.kind][h.v].add(h.x, h.y, h.z, h.yaw, h.pitch, h.roll);
    for (const p of allPools()) p.end();
  }

  // Ett taget fordon står på sin plats igen när spelaren är mer än BACK_R bort; ett lämnat fordon
  // (park) försvinner när spelaren är mer än GONE_R bort
  let backT = 0;
  function tidy(now) {
    if (now - backT < 2000) return;
    backT = now;
    const cx = camera.position.x, cz = camera.position.z;
    // Bara det servern inte känner till (servern bestämmer annars, utifrån alla spelare)
    for (const [id, p] of taken) if (!p.srv && Math.hypot(p.x - cx, p.z - cz) > BACK_R) { taken.delete(id); dirty = true; }
    for (let i = extra.length - 1; i >= 0; i--) if (!extra[i].sid && Math.hypot(extra[i].x - cx, extra[i].z - cz) > GONE_R) { extra.splice(i, 1); dirty = true; }
  }

  // --- Samma för alla spelare: servern håller reda på tagna och lämnade fordon -------------------
  const gone = new Set();                // egna lämnade fordon som togs innan servern hann svara
  const addPark = (d) => {
    if (!pools[d.kind] || extra.some((e) => e.sid === d.sid)) return;
    if (d.by === game.playerId) { const e = extra.find((x) => x.id === d.lid && !x.sid); if (e) { e.sid = d.sid; return; } if (gone.delete(d.lid)) { game.send({ t: 'take', id: d.sid }); return; } }
    const w = game.toWorld(d.lat, d.lon, 0);
    extra.push({ id: d.sid, sid: d.sid, kind: d.kind, v: (d.v | 0) % pools[d.kind].length, x: w.x, z: w.z, yaw: d.yaw || 0 });
  };
  game.on('server', (d) => {
    if (!d || typeof d !== 'object') return;
    if (d.t === 'all') {
      synced = true;
      for (const id of d.taken || []) taken.set(id, { srv: true });
      for (const p of d.parks || []) addPark(p);
      for (const id of d.wrecks || []) wrecks.set(id, { srv: true });
    } else if (d.t === 'wreck') { for (const id of d.ids || []) wrecks.set(id, { srv: true }); }
    else if (d.t === 'unwreck') wrecks.delete(d.id);
    else if (d.t === 'take') {
      const p = taken.get(d.id);
      if (p) p.srv = true; else taken.set(d.id, { srv: true });
    } else if (d.t === 'free') taken.delete(d.id);
    else if (d.t === 'park') addPark(d);
    else if (d.t === 'unpark') { const i = extra.findIndex((e) => e.sid === d.sid); if (i >= 0) extra.splice(i, 1); }
    else return;
    dirty = true;
  });
  let synced = false;                    // fråga tills servern svarat (anslutningen kan vara på väg upp)
  const hello = setInterval(() => { if (synced) clearInterval(hello); else game.send({ t: 'hello' }); }, 3000);
  game.send({ t: 'hello' });
  game.on('frame', () => { const now = performance.now(); tidy(now); slide(now); draw(now); });
  game.on('rebase', (dx, dz) => {
    for (const v of extra) { v.x -= dx; v.z -= dz; }
    for (const p of taken.values()) if (!p.srv) { p.x -= dx; p.z -= dz; }
    for (const h of dyn) { h.x -= dx; h.z -= dz; }
    stat.x = Infinity;
    dirty = true;
  });

  // --- För andra moddar ------------------------------------------------------------------------
  const api = {
    kinds: { car: COLORS.car.length, plane: COLORS.plane.length, jet: COLORS.jet.length, heli: COLORS.heli.length },
    parkedNear(x, z, r) {
      const out = [];
      for (const t of tiles.values()) {
        const o = geo.tileOrigin(Z, t.tx, t.ty);
        for (const list of [t.air, t.cars]) if (list) for (const v of list) {
          const px = o.x + v.lx, pz = o.z + v.lz;
          if (!taken.has(v.id) && !wrecks.has(v.id) && Math.hypot(px - x, pz - z) <= r) out.push({ id: v.id, kind: v.kind, variant: v.v, x: px, y: terrain.heightAt(px, pz), z: pz, yaw: v.yaw });
        }
      }
      for (const v of extra) if (!wrecks.has(keyOf(v)) && Math.hypot(v.x - x, v.z - z) <= r) out.push({ id: v.id, kind: v.kind, variant: v.v, x: v.x, y: terrain.heightAt(v.x, v.z), z: v.z, yaw: v.yaw });
      return out;
    },
    take(id) {
      const i = extra.findIndex((v) => v.id === id);
      if (i >= 0) {
        const [e] = extra.splice(i, 1);
        if (e.sid) game.send({ t: 'take', id: e.sid });          // ett lämnat fordon: borta för alla
        else gone.add(e.id);
      } else {
        let at = { x: camera.position.x, z: camera.position.z };
        for (const t of tiles.values()) for (const list of [t.air, t.cars]) if (list) for (const v of list) if (v.id === id) { const o = geo.tileOrigin(Z, t.tx, t.ty); at = { x: o.x + v.lx, z: o.z + v.lz }; }
        taken.set(id, at);
        const ll = game.toLatLon(new THREE.Vector3(at.x, 0, at.z));
        game.send({ t: 'take', id, lat: ll.lat, lon: ll.lon });
      }
      dirty = true;
    },
    park(kind, x, z, yaw, variant) {
      if (!pools[kind]) return null;
      const id = 'x' + nextExtra++, v = (variant | 0) % pools[kind].length;
      extra.push({ id, kind, v, x, z, yaw: yaw || 0 });
      const ll = game.toLatLon(new THREE.Vector3(x, 0, z));
      game.send({ t: 'park', lid: id, kind, v, lat: ll.lat, lon: ll.lon, yaw: yaw || 0 });
      dirty = true;
      return id;
    },
    spawn(kind, variant) {
      if (!pools[kind]) return null;
      const h = { kind, v: (variant | 0) % pools[kind].length, x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0 };
      dyn.add(h);
      return h;
    },
    despawn(h) { dyn.delete(h); },
    // Explosion: parkerade/lämnade fordon inom r m (närmast först, högst max) blir vrak för alla.
    // Returnerar [{ x, z, kind }] för de som sprängdes.
    blast(x, z, r, max = 6) {
      const hits = [];
      for (const t of tiles.values()) {
        const o = geo.tileOrigin(Z, t.tx, t.ty);
        for (const list of [t.air, t.cars]) if (list) for (const v of list) {
          const px = o.x + v.lx, pz = o.z + v.lz, d = Math.hypot(px - x, pz - z);
          if (d <= r + (v.kind === 'car' ? 1.5 : 5) && !taken.has(v.id) && !wrecks.has(v.id)) hits.push({ id: v.id, x: px, z: pz, kind: v.kind, d });
        }
      }
      for (const v of extra) { const d = Math.hypot(v.x - x, v.z - z); if (d <= r + 2 && !wrecks.has(keyOf(v))) hits.push({ id: keyOf(v), x: v.x, z: v.z, kind: v.kind, d }); }
      hits.sort((a, b) => a.d - b.d);
      const out = hits.slice(0, max);
      if (!out.length) return out;
      for (const h of out) wrecks.set(h.id, { srv: false });
      game.send({ t: 'wreck', list: out.map((h) => { const ll = game.toLatLon(new THREE.Vector3(h.x, 0, h.z)); return { id: h.id, lat: ll.lat, lon: ll.lon, alt: terrain.heightAt(h.x, h.z) ?? 0 }; }) });
      dirty = true;
      return out.map((h) => ({ x: h.x, z: h.z, kind: h.kind }));
    },
    // Bilarnas egenskaper: carSpec(variant) → { name, color, power, fmax, drag }
    carSpec: (v) => CARS[(v | 0) % CARS.length],
    // Spelarens bil: drive(variant) ger den färg och motor, playerCar = nuvarande variant
    drive(v) { playerCar = (v | 0) % CARS.length; if (game.setCarSpec) game.setCarSpec(CARS[playerCar]); },
    get playerCar() { return playerCar; },
  };

  if (game.setCarSpec) game.setCarSpec(CARS[playerCar]);

  // --- Krockar ---------------------------------------------------------------------------------
  // Fordonen nära spelaren (rutornas listor gås igenom bara när man flyttat sig 40 m eller var 2:a sekund)
  const NAMES = { car: 'en parkerad bil', plane: 'ett parkerat flygplan', heli: 'en parkerad helikopter', jet: 'ett parkerat flygplan' };
  const ZERO = { x: 0, y: 0, z: 0 }, SLIDE = 6.5;      // m/s²: däcken skrapar i sidled
  const stat = { x: Infinity, z: 0, t: 0, list: [] }, moving = [], near = [];
  const solid = (v, x, z) => {
    const y = terrain.heightAt(x, z);
    if (y == null) return null;
    const wreck = wrecks.has(keyOf(v)), o = { id: v.id, kind: v.kind, name: NAMES[v.kind], x, y: y + pools[v.kind][v.v].lift, z, yaw: v.yaw, vel: ZERO, fixed: wreck || v.kind === 'jet', solid: null };
    o.solid = (dx, dz, w) => {
      if (o.fixed || Math.hypot(dx, dz) < 0.4 || moving.length > 20) return;
      api.take(v.id);
      const h = api.spawn(v.kind, v.v);
      Object.assign(h, { x, y, z, yaw: v.yaw });
      const m = { id: v.id, kind: v.kind, name: o.name, h, vel: { x: dx, y: 0, z: dz }, w, lift: o.y - y, x, y: o.y, z, yaw: v.yaw,
        solid(ax, az, aw) { m.vel.x += ax; m.vel.z += az; m.w += aw; } };
      moving.push(m);
    };
    return o;
  };
  const solids = (x, z) => {
    const now = performance.now();
    if (Math.abs(x - stat.x) > 40 || Math.abs(z - stat.z) > 40 || now - stat.t > 2000) {
      stat.x = x; stat.z = z; stat.t = now; stat.list.length = 0;
      for (const t of tiles.values()) {
        const o = geo.tileOrigin(Z, t.tx, t.ty), S = geo.tileSize(Z);
        if (x < o.x - 100 || x > o.x + S + 100 || z < o.z - 100 || z > o.z + S + 100) continue;
        for (const list of [t.air, t.cars]) if (list) for (const v of list) {
          const px = o.x + v.lx, pz = o.z + v.lz;
          if (Math.abs(px - x) < 100 && Math.abs(pz - z) < 100) stat.list.push([v, px, pz]);
        }
      }
    }
    near.length = 0;
    const add = (v, px, pz) => {
      const r = v.kind === 'jet' ? 45 : 14;
      if (Math.abs(px - x) > r || Math.abs(pz - z) > r) return;
      const b = blocked.get(v.id);
      if (b && b[1]) return;                             // står i ett hus: syns inte
      const o = solid(v, px, pz);
      if (o) near.push(o);
    };
    for (const [v, px, pz] of stat.list) if (!taken.has(v.id)) add(v, px, pz);
    for (const v of extra) add(v, v.x, v.z);
    for (const m of moving) { m.x = m.h.x; m.z = m.h.z; m.y = m.h.y + m.lift; m.yaw = m.h.yaw; near.push(m); }
    return near;
  };
  // Påkörda fordon glider tills de stannar, och parkeras då där (samma för alla spelare)
  let slideT = 0;
  function slide(now) {
    const dt = Math.min(0.05, (now - slideT) / 1000);
    slideT = now;
    for (let i = moving.length - 1; i >= 0; i--) {
      const m = moving[i], h = m.h, v = Math.hypot(m.vel.x, m.vel.z);
      const nx = h.x + m.vel.x * dt, nz = h.z + m.vel.z * dt, y = terrain.heightAt(nx, nz);
      if (y == null || (game.world && game.world.buildingAt && game.world.buildingAt(nx + m.vel.x / (v || 1) * 1.5, nz + m.vel.z / (v || 1) * 1.5, y + 0.5) != null)) {
        m.vel.x *= -0.25; m.vel.z *= -0.25; m.w *= 0.5;  // mot en vägg: liten studs
      } else { h.x = nx; h.z = nz; h.y = y; }
      h.yaw += m.w * dt;
      const k = Math.max(0, 1 - SLIDE * dt / (v || 1));
      m.vel.x *= k; m.vel.z *= k; m.w *= Math.exp(-2.2 * dt);
      if (v < 0.2 && Math.abs(m.w) < 0.15) {
        moving.splice(i, 1);
        api.despawn(h); api.park(m.kind, h.x, h.z, h.yaw, h.v);
      }
    }
  }
  if (game.setSolids) game.setSolids(solids);

  return {
    api,
    stop() { clearInterval(hello); if (game.setSolids) game.setSolids(null); if (game.setCarSpec) game.setCarSpec(null); for (const p of allPools()) p.dispose(); tiles.clear(); dyn.clear(); },
  };
}
