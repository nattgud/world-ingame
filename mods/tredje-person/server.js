// tredje-person – servern: var spelarna går till fots, och skotten (servern avgör träffarna).
//
// Från spelet:  { t: 'p', lat, lon, alt, yaw, s, g }   läge till fots (s = fart, g = vapen framme), ~8/s
//               { t: 'off' }                           tillbaka i ett fordon
//               { t: 'shoot', lat, lon, alt, dx, dy, dz, max }  ett skott (riktning: x öster, y upp, z söder; max = där det tog stopp)
//               { t: 'fall', n }                        fallskada (hoppat ur i fart, fallit) – spelaren skadar bara sig själv
//               { t: 'fire', n, w, lat, lon, alt, vx, vy, vz }   raket (w 'rocket') eller granat ('nade') avfyrad
//               { t: 'boom', n, lat, lon, alt, houses }  den small här; houses: [[id, behövs, lat, lon, alt, andel]]
//               { t: 'hello' }                          ge mig de sprängda husen
// Till spelet:  { t: 'p', id, …, c } (c = fallskärm ute) / { t: 'off', id } / { t: 'shot', id, lat, lon, alt, dx, dy, dz, len, hit }
//               { t: 'fire', id, n, w, … } / { t: 'end', id, n }   andras raketer/granater (bara för att synas)
//               { t: 'ruins', ids } / { t: 'ruin', ids } / { t: 'unruin', id }   sprängda hus ("tx/ty/n")
const RANGE = 1500;          // m: så långt bort syns andra till fots
const SHOT_RANGE = 250;      // m
const DMG_FOOT = 34, DMG_VEHICLE = 8;
const HIT_R = { foot: 0.5, car: 2.2, heli: 4, plane: 6 };
// Fordonens träffytor i modellens mått (framåt = −z, y från fordonets origo): [x0, x1, y0, y1, z0, z1].
// Samma som i tv.js. Rotorer och propellrar har ingen träffyta.
const HB = {
  car: [[-0.86, 0.86, 0, 1.41, -2.14, 2.09]],
  plane: [[-0.72, 0.72, -0.7, 1.0, -3.6, 1.2], [-0.45, 0.45, -0.3, 0.7, 1.2, 6.0], [-5.25, 5.25, -0.55, 0, -0.9, 1.3],
    [-1.95, 1.95, 0.2, 0.45, 4.6, 5.8], [-0.12, 0.12, 0.2, 2.0, 4.3, 6.0], [-1.45, 1.45, -1.6, -0.6, -2.9, 0.45]],
  heli: [[-0.88, 0.88, 0.5, 2.6, -2.85, 1.5], [-0.55, 0.55, 2.2, 2.95, -0.7, 2.0], [-0.36, 0.36, 1.55, 2.35, 1.3, 6.0],
    [-0.12, 0.12, 1.2, 3.2, 5.1, 6.1], [-0.85, 0.85, 1.88, 2.02, 4.95, 5.6], [-0.96, 0.96, 0, 0.9, -2.0, 1.4]],
};
// Vektorn v roterad med kvaternionens invers
function invRotate(q, v) {
  const x = -q.x, y = -q.y, z = -q.z, w = q.w;
  const ix = w * v.x + y * v.z - z * v.y, iy = w * v.y + z * v.x - x * v.z, iz = w * v.z + x * v.y - y * v.x, iw = -x * v.x - y * v.y - z * v.z;
  return { x: ix * w + iw * -x + iy * -z - iz * -y, y: iy * w + iw * -y + iz * -x - ix * -z, z: iz * w + iw * -z + ix * -y - iy * -x };
}
// Strålen från skytten (origo) i riktning dir mot fordonet vars origo ligger i p: avstånd till första träffen
function rayBoxes(boxes, q, p, dir, maxT) {
  const n = Math.hypot(q.x, q.y, q.z, q.w) || 1, qn = { x: q.x / n, y: q.y / n, z: q.z / n, w: q.w / n };
  const o = invRotate(qn, { x: -p.x, y: -p.y, z: -p.z }), d = invRotate(qn, dir);
  const O = [o.x, o.y, o.z], D = [d.x, d.y, d.z];
  let best = null;
  for (const b of boxes) {
    let t0 = 0, t1 = maxT;
    for (let a = 0; a < 3 && t0 <= t1; a++) {
      const lo = b[a * 2], hi = b[a * 2 + 1];
      if (Math.abs(D[a]) < 1e-9) { if (O[a] < lo || O[a] > hi) t0 = Infinity; continue; }
      let ta = (lo - O[a]) / D[a], tb = (hi - O[a]) / D[a];
      if (ta > tb) { const s = ta; ta = tb; tb = s; }
      if (ta > t0) t0 = ta;
      if (tb < t1) t1 = tb;
    }
    if (t0 <= t1 && (best == null || t0 < best)) best = t0;
  }
  return best;
}
// Raket och granat: radie (m), skada i mitten, hur mycket ett hus tar, hastighet (m/s) och livstid (s)
const ARMS = { rocket: { r: 9, dmg: 130, house: 1, v: 75, life: 6.5, every: 1200 }, nade: { r: 7, dmg: 105, house: 0.5, v: 30, life: 3.5, every: 800 } };
const RUIN_R = 2000;         // ett sprängt hus står igen så fort ingen är inom 2 km
const HOUSE_RE = /^-?\d{1,7}\/-?\d{1,7}\/\d{1,7}$/;

module.exports = function (api) {
  const foot = new Map();    // spelar-id -> { lat, lon, alt, yaw, s, g, t }
  const shots = new Map();   // spelar-id -> [tider]
  const launches = new Map(); // "id:n" -> { w, lat, lon, alt, t }
  const lastFire = new Map(); // "id:w" -> tid
  const ruins = new Map();    // hus-id -> { lat, lon, t }
  const houseHits = new Map(); // hus-id -> { got, need, t }

  const M_LAT = 110540;
  const toLocal = (o, p) => ({ x: (p.lon - o.lon) * 111320 * Math.cos(o.lat * Math.PI / 180), y: (p.alt || 0) - (o.alt || 0), z: -(p.lat - o.lat) * M_LAT });
  const fin = (...v) => v.every((n) => typeof n === 'number' && isFinite(n));

  api.on('message', (pl, d) => {
    if (!d || typeof d !== 'object') return;
    if (d.t === 'p' && fin(d.lat, d.lon, d.alt, d.yaw)) {
      const o = { lat: d.lat, lon: d.lon, alt: d.alt, yaw: d.yaw, s: fin(d.s) ? Math.max(0, Math.min(12, d.s)) : 0, g: fin(d.g) ? Math.max(0, Math.min(3, d.g | 0)) : (d.g ? 1 : 0), c: d.c ? 1 : 0, t: Date.now() };
      // Till fots: högst ~2 km från fordonet (annars fusk eller fel)
      const me = api.player(pl.id);
      if (me && me.lat != null && api.distance(me, o) > 2500) return;
      foot.set(pl.id, o);
      api.sendNear(o, RANGE, { t: 'p', id: pl.id, lat: o.lat, lon: o.lon, alt: Math.round(o.alt * 100) / 100, yaw: Math.round(o.yaw * 1000) / 1000, s: Math.round(o.s * 10) / 10, g: o.g, c: o.c });
    } else if (d.t === 'off') {
      const o = foot.get(pl.id);
      foot.delete(pl.id);
      if (o) api.sendNear(o, RANGE + 500, { t: 'off', id: pl.id });
    } else if (d.t === 'fall' && fin(d.n)) {
      const now = Date.now(), o = foot.get(pl.id);
      if (o && now - (o.fallT || 0) < 300) return;
      if (o) o.fallT = now;
      const n = Math.max(1, Math.min(100, Math.round(d.n)));
      api.health.damage('p:' + pl.id, n, { by: 'p:' + pl.id, kind: 'fall' });
    } else if (d.t === 'shoot' && fin(d.lat, d.lon, d.alt, d.dx, d.dy, d.dz)) shoot(pl, d);
    else if (d.t === 'fire' && ARMS[d.w] && fin(d.n, d.lat, d.lon, d.alt, d.vx, d.vy, d.vz)) launch(pl, d);
    else if (d.t === 'boom' && fin(d.n, d.lat, d.lon, d.alt)) boom(pl, d);
    else if (d.t === 'hello') api.send(pl, { t: 'ruins', ids: [...ruins.keys()] });
  });

  // Raket/granat avfyrad: bara till fots, där man står, inte för tätt. De andra får se den flyga.
  function launch(pl, d) {
    const now = Date.now(), A = ARMS[d.w], o = foot.get(pl.id);
    if (!o || now - o.t > 5000 || api.distance(o, d) > 15) return;
    const k = pl.id + ':' + d.w;
    if (now - (lastFire.get(k) || 0) < A.every * 0.8) return;
    lastFire.set(k, now);
    const v = Math.hypot(d.vx, d.vy, d.vz), s = v > A.v * 1.3 ? A.v * 1.3 / v : 1;
    const L = { w: d.w, lat: d.lat, lon: d.lon, alt: d.alt, t: now };
    launches.set(pl.id + ':' + (d.n | 0), L);
    api.sendNear(d, 1500, { t: 'fire', id: pl.id, n: d.n | 0, w: d.w, lat: d.lat, lon: d.lon, alt: d.alt, vx: d.vx * s, vy: d.vy * s, vz: d.vz * s });
  }

  // Den small: rimligt nära avfyrningen och i tid? Då skada (spelare till fots där de går, annars i
  // fordonet), smällen syns för alla och hus i närheten tar skada (sprängs när de fått nog).
  function boom(pl, d) {
    const key = pl.id + ':' + (d.n | 0), L = launches.get(key);
    if (!L) return;
    launches.delete(key);
    const now = Date.now(), A = ARMS[L.w], age = (now - L.t) / 1000;
    if (age > A.life + 2 || api.distance(L, d) > A.v * (age + 0.5) + 30) return;
    const by = 'p:' + pl.id;
    api.explode({ lat: d.lat, lon: d.lon, alt: d.alt, r: A.r, dmg: 0, by, kind: L.w });
    api.sendNear(d, 2000, { t: 'end', id: pl.id, n: d.n | 0 });
    for (const p of api.players()) {
      if (!p.alive) continue;
      const f = foot.get(p.id), at = f && now - f.t < 5000 ? f : p;
      if (at.lat == null) continue;
      const dd = api.distance(at, d);
      if (dd < A.r) api.health.damage('p:' + p.id, A.dmg * (1 - dd / A.r), { by, kind: L.w });
    }
    const fresh = [];
    for (const h of Array.isArray(d.houses) ? d.houses.slice(0, 3) : []) {
      if (!Array.isArray(h) || typeof h[0] !== 'string' || !HOUSE_RE.test(h[0]) || ruins.has(h[0]) || !fin(h[1], h[2], h[3], h[4])) continue;
      const pos = { lat: h[2], lon: h[3], alt: h[4] };
      // Husets mitt kan ligga långt från smällen i långa hus (fabriker, köpcentrum)
      if (api.distance({ lat: pos.lat, lon: pos.lon, alt: 0 }, { lat: d.lat, lon: d.lon, alt: 0 }) > 800) continue;
      const need = Math.max(1, Math.min(4, h[1] | 0)), part = h[5] === 1 ? 1 : 0.5;
      const hh = houseHits.get(h[0]) || { got: 0, need, t: now };
      hh.got += A.house * part; hh.t = now;
      houseHits.set(h[0], hh);
      if (hh.got + 1e-6 < hh.need || ruins.size > 20000) { api.send(pl, { t: 'house', got: hh.got, need: hh.need }); continue; }
      houseHits.delete(h[0]);
      ruins.set(h[0], { lat: pos.lat, lon: pos.lon, t: now });
      fresh.push(h[0]);
      api.explode({ lat: pos.lat, lon: pos.lon, alt: Math.max(d.alt, pos.alt * 0.5), r: Math.min(30, 10 + need * 3), dmg: 0, by, kind: 'hus' });
    }
    if (fresh.length) api.broadcast({ t: 'ruin', ids: fresh });
  }

  function shoot(pl, d) {
    const now = Date.now();
    const list = (shots.get(pl.id) || []).filter((t) => now - t < 1000);
    if (list.length >= 5) return;                                   // högst 5 skott i sekunden
    list.push(now); shots.set(pl.id, list);
    // Skottet måste komma från där spelaren är (till fots eller i fordonet)
    const me = foot.get(pl.id) || api.player(pl.id);
    if (!me || me.lat == null || api.distance(me, d) > 30) return;
    const L = Math.hypot(d.dx, d.dy, d.dz) || 1, dir = { x: d.dx / L, y: d.dy / L, z: d.dz / L };
    // Närmaste träff längs strålen: spelare till fots (en lodrät kapsel) och fordon (en klot)
    // Spelet säger var skottet tog stopp (hus, mark, parkerad bil) – det kan bara korta skottet
    let best = null, bestT = fin(d.max) && d.max > 0 ? Math.min(SHOT_RANGE, d.max) : SHOT_RANGE;
    const test = (id, c, r, h) => {
      const p = toLocal(d, c);
      // Kapsel: närmaste punkt på strålen mot den lodräta sträckan c.y … c.y + h
      const t = Math.max(0, Math.min(SHOT_RANGE, p.x * dir.x + (p.y + h / 2) * dir.y + p.z * dir.z));
      const qx = dir.x * t - p.x, qz = dir.z * t - p.z, qy = dir.y * t - Math.max(p.y, Math.min(p.y + h, dir.y * t));
      if (Math.hypot(qx, qy, qz) < r && t < bestT) { bestT = t; best = id; }
    };
    const onFoot = new Set();
    for (const [id, o] of foot) {
      if (id === pl.id || now - o.t > 5000) continue;
      onFoot.add(id);
      test({ id, foot: true }, o, HIT_R.foot, 1.8);
    }
    for (const o of api.players()) {
      if (o.id === pl.id || !o.alive || o.lat == null || onFoot.has(o.id)) continue;
      // Fordon: lådor som följer fordonets form och lutning; utan rotation ett klot som förr
      if (o.q && HB[o.kind]) {
        const t = rayBoxes(HB[o.kind], o.q, toLocal(d, o), dir, bestT);
        if (t != null && t < bestT) { bestT = t; best = { id: o.id, foot: false }; }
      } else test({ id: o.id, foot: false }, o, HIT_R[o.kind] || 2, 0);
    }
    const len = Math.round(bestT * 10) / 10;
    api.sendNear(d, 1000, { t: 'shot', id: pl.id, lat: d.lat, lon: d.lon, alt: d.alt, dx: dir.x, dy: dir.y, dz: dir.z, len, hit: !!best });
    if (best) api.health.damage('p:' + best.id, best.foot ? DMG_FOOT : DMG_VEHICLE, { by: 'p:' + pl.id, kind: 'skott' });
  }

  api.on('leave', (pl) => {
    const o = foot.get(pl.id);
    foot.delete(pl.id); shots.delete(pl.id);
    for (const w of Object.keys(ARMS)) lastFire.delete(pl.id + ':' + w);
    if (o) api.sendNear(o, RANGE + 500, { t: 'off', id: pl.id });
  });
  // Ny spelare: visa dem som redan går till fots i närheten
  api.on('join', (pl) => {
    for (const [id, o] of foot) if (id !== pl.id) api.send(pl, { t: 'p', id, lat: o.lat, lon: o.lon, alt: o.alt, yaw: o.yaw, s: 0, g: o.g });
  });
  api.setInterval(() => {
    const now = Date.now();
    for (const [id, o] of foot) if (now - o.t > 30000) foot.delete(id);
    for (const [k, L] of launches) if (now - L.t > 15000) launches.delete(k);
    for (const [k, h] of houseHits) if (now - h.t > 10 * 60000) houseHits.delete(k);
    // Sprängda hus står igen så fort ingen är i närheten (fordonet eller figuren till fots)
    const ps = api.players().filter((p) => p.lat != null);
    for (const o of foot.values()) ps.push(o);
    for (const [id, r] of ruins) {
      if (ps.some((p) => api.distance({ lat: p.lat, lon: p.lon, alt: 0 }, { lat: r.lat, lon: r.lon, alt: 0 }) < RUIN_R)) continue;
      ruins.delete(id);
      api.broadcast({ t: 'unruin', id });
    }
  }, 10000);

  return { stop() { foot.clear(); } };
};
