// fordon – servern: vilka parkerade fordon som är tagna, och fordon som spelare har lämnat, samma för alla.
//
// Från spelet:  { t: 'hello' }                                   ge mig läget (svar: 'all')
//               { t: 'take', id, lat, lon }                      någon kör iväg med ett parkerat fordon
//               { t: 'park', lid, kind, v, lat, lon, yaw }       någon lämnade sitt fordon här (lid = spelets eget id)
//               { t: 'wreck', list: [{ id, lat, lon, alt }] }          fordon som sprängts (blir vrak för alla)
// Till spelet:  { t: 'all', taken: [id], parks: [park], wrecks: [id] }
//               { t: 'wreck', ids } / { t: 'unwreck', id }        vrak (tas bort som tagna fordon: när ingen är nära)
//               { t: 'take', id } / { t: 'free', id }            ett parkerat fordon försvinner / står där igen
//               { t: 'park', sid, by, lid, kind, v, lat, lon, yaw } / { t: 'unpark', sid }
// Ett taget fordon står på sin plats igen när ingen spelare är inom BACK_R; ett lämnat fordon
// försvinner när ingen är inom GONE_R.
const BACK_R = 300, GONE_R = 500, MIN_AGE = 10000;
const KINDS = new Set(['car', 'plane', 'jet', 'heli']);

module.exports = function (api) {
  const taken = new Map();   // id -> { lat, lon, t }
  const parks = new Map();   // sid -> { sid, by, lid, kind, v, lat, lon, yaw, at }
  const wrecks = new Map();  // id -> { lat, lon, t }
  const blasts = new Map();  // spelar-id -> [tider] (högst några sprängningar i sekunden)
  let next = 1;
  const fin = (...v) => v.every((n) => typeof n === 'number' && isFinite(n));
  // Avstånd längs marken (höjden spelar ingen roll för parkerade fordon)
  const flat = (a, b) => api.distance({ lat: a.lat, lon: a.lon, alt: 0 }, { lat: b.lat, lon: b.lon, alt: 0 });
  const near = (me, p, r) => me && me.lat != null && flat(me, p) <= r;

  api.on('message', (pl, d) => {
    if (!d || typeof d !== 'object') return;
    const me = api.player(pl.id);
    if (d.t === 'hello') {
      api.send(pl, { t: 'all', taken: [...taken.keys()], parks: [...parks.values()], wrecks: [...wrecks.keys()] });
    } else if (d.t === 'take' && typeof d.id === 'string' && d.id.length < 40) {
      if (parks.has(d.id)) {                             // ett lämnat fordon
        parks.delete(d.id);
        api.broadcast({ t: 'unpark', sid: d.id });
      } else if (fin(d.lat, d.lon) && !taken.has(d.id) && near(me, d, 3000)) {
        taken.set(d.id, { lat: d.lat, lon: d.lon, t: Date.now() });
        api.broadcast({ t: 'take', id: d.id });
      }
    } else if (d.t === 'wreck' && Array.isArray(d.list)) {
      const now = Date.now(), list = (blasts.get(pl.id) || []).filter((t) => now - t < 1000);
      if (list.length >= 4 || wrecks.size > 5000) return;
      list.push(now); blasts.set(pl.id, list);
      const ids = [];
      for (const w of d.list.slice(0, 6)) {
        if (!w || typeof w.id !== 'string' || w.id.length > 40 || !fin(w.lat, w.lon) || wrecks.has(w.id) || !near(me, w, 600)) continue;
        wrecks.set(w.id, { lat: w.lat, lon: w.lon, t: now });
        ids.push(w.id);
        // Bilen brinner upp: en egen smäll (bara syns, skadan kom från vapnet)
        if (ids.length <= 3) api.explode({ lat: w.lat, lon: w.lon, alt: fin(w.alt) ? w.alt + 1 : 0, r: 6, dmg: 0, by: 'p:' + pl.id, kind: 'fordon' });
      }
      if (ids.length) api.broadcast({ t: 'wreck', ids });
    } else if (d.t === 'park' && KINDS.has(d.kind) && fin(d.lat, d.lon, d.yaw) && near(me, d, 3000)) {
      if (parks.size > 2000) return;
      const p = { sid: 's' + next++, by: pl.id, lid: String(d.lid || '').slice(0, 20), kind: d.kind, v: d.v | 0, lat: d.lat, lon: d.lon, yaw: Math.round(d.yaw * 1000) / 1000, at: Date.now() };
      parks.set(p.sid, p);
      api.broadcast({ t: 'park', ...p });
    }
  });

  api.setInterval(() => {
    const now = Date.now(), ps = api.players().filter((p) => p.lat != null);
    const anyNear = (o, r) => ps.some((p) => flat(p, o) <= r);
    for (const [id, o] of taken) if (now - o.t > MIN_AGE && !anyNear(o, BACK_R)) { taken.delete(id); api.broadcast({ t: 'free', id }); }
    for (const [id, o] of wrecks) if (now - o.t > MIN_AGE * 6 && !anyNear(o, BACK_R)) { wrecks.delete(id); api.broadcast({ t: 'unwreck', id }); }
    for (const [sid, o] of parks) if (now - o.at > MIN_AGE && !anyNear(o, GONE_R)) { parks.delete(sid); api.broadcast({ t: 'unpark', sid }); }
  }, 5000);
  api.on('leave', (pl) => blasts.delete(pl.id));
};
