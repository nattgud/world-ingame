// tredje-person – servern: var spelarna går till fots, och skotten (servern avgör träffarna).
//
// Från spelet:  { t: 'p', lat, lon, alt, yaw, s, g }   läge till fots (s = fart, g = vapen framme), ~8/s
//               { t: 'off' }                           tillbaka i ett fordon
//               { t: 'shoot', lat, lon, alt, dx, dy, dz }  ett skott (riktning i världen: x öster, y upp, z söder)
//               { t: 'fall', n }                        fallskada (hoppat ur i fart, fallit) – spelaren skadar bara sig själv
// Till spelet:  { t: 'p', id, … } / { t: 'off', id } / { t: 'shot', id, lat, lon, alt, dx, dy, dz, len, hit }
const RANGE = 1500;          // m: så långt bort syns andra till fots
const SHOT_RANGE = 250;      // m
const DMG_FOOT = 34, DMG_VEHICLE = 8;
const HIT_R = { foot: 0.5, car: 2.2, heli: 4, plane: 6 };

module.exports = function (api) {
  const foot = new Map();    // spelar-id -> { lat, lon, alt, yaw, s, g, t }
  const shots = new Map();   // spelar-id -> [tider]

  const M_LAT = 110540;
  const toLocal = (o, p) => ({ x: (p.lon - o.lon) * 111320 * Math.cos(o.lat * Math.PI / 180), y: (p.alt || 0) - (o.alt || 0), z: -(p.lat - o.lat) * M_LAT });
  const fin = (...v) => v.every((n) => typeof n === 'number' && isFinite(n));

  api.on('message', (pl, d) => {
    if (!d || typeof d !== 'object') return;
    if (d.t === 'p' && fin(d.lat, d.lon, d.alt, d.yaw)) {
      const o = { lat: d.lat, lon: d.lon, alt: d.alt, yaw: d.yaw, s: fin(d.s) ? Math.max(0, Math.min(12, d.s)) : 0, g: !!d.g, t: Date.now() };
      // Till fots: högst ~2 km från fordonet (annars fusk eller fel)
      const me = api.player(pl.id);
      if (me && me.lat != null && api.distance(me, o) > 2500) return;
      foot.set(pl.id, o);
      api.sendNear(o, RANGE, { t: 'p', id: pl.id, lat: o.lat, lon: o.lon, alt: Math.round(o.alt * 100) / 100, yaw: Math.round(o.yaw * 1000) / 1000, s: Math.round(o.s * 10) / 10, g: o.g });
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
  });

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
    let best = null, bestT = SHOT_RANGE;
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
      test({ id: o.id, foot: false }, o, HIT_R[o.kind] || 2, 0);
    }
    const len = Math.round(bestT * 10) / 10;
    api.sendNear(d, 1000, { t: 'shot', id: pl.id, lat: d.lat, lon: d.lon, alt: d.alt, dx: dir.x, dy: dir.y, dz: dir.z, len, hit: !!best });
    if (best) api.health.damage('p:' + best.id, best.foot ? DMG_FOOT : DMG_VEHICLE, { by: 'p:' + pl.id, kind: 'skott' });
  }

  api.on('leave', (pl) => {
    const o = foot.get(pl.id);
    foot.delete(pl.id); shots.delete(pl.id);
    if (o) api.sendNear(o, RANGE + 500, { t: 'off', id: pl.id });
  });
  // Ny spelare: visa dem som redan går till fots i närheten
  api.on('join', (pl) => {
    for (const [id, o] of foot) if (id !== pl.id) api.send(pl, { t: 'p', id, lat: o.lat, lon: o.lon, alt: o.alt, yaw: o.yaw, s: 0, g: o.g });
  });
  api.setInterval(() => { const now = Date.now(); for (const [id, o] of foot) if (now - o.t > 30000) foot.delete(id); }, 10000);

  return { stop() { foot.clear(); } };
};
