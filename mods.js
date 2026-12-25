/*
 * mods.js – Moddar på servern.
 *
 * En modd är en mapp i mods/<id>/ med manifest.json och upp till tre delar:
 *   server.js    – körs på servern (avgör träffar, skada och explosioner), får ett api-objekt
 *   tv.js        – körs i spelet (ES-modul), får ett game-objekt
 *   kontroll.js  – körs i mobilens handkontroll (ES-modul), får ett ctl-objekt
 * Admin installerar, slår på och av moddar på /admin. Spelarna hämtar moddarna från servern de spelar på.
 * Se mods/README.md för hur man gör en modd.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const MOD_API = 1;                                // höjs när moddarnas API ändras på ett sätt som inte är bakåtkompatibelt
const ID_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
const REPO = 'nattgud/flyg-och-kor';
const REPO_ZIP = 'https://codeload.github.com/' + REPO + '/zip/refs/heads/main';
// Listan hämtas via GitHubs API: raw.githubusercontent.com cachar filen i minuter, så nya versioner syntes inte
const REPO_INDEX = 'https://api.github.com/repos/' + REPO + '/contents/mods/index.json?ref=main';
const REPO_INDEX_RAW = 'https://raw.githubusercontent.com/' + REPO + '/main/mods/index.json';
const MAX_ZIP = 30 * 1024 * 1024, MAX_UNZIPPED = 60 * 1024 * 1024, MAX_FILES = 3000;
const EARTH_C = 40075016.686;

// ---------------------------------------------------------------------------
// Zip-läsare (stored och deflate, utan zip64) – räcker för moddar och GitHubs zip-filer
// ---------------------------------------------------------------------------
function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('filen är inte en zip-fil');
  const count = buf.readUInt16LE(eocd + 10);
  let o = buf.readUInt32LE(eocd + 16);
  if (count > MAX_FILES) throw new Error('för många filer i zip-filen');
  const files = [];
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(o) !== 0x02014b50) throw new Error('trasig zip-fil');
    const method = buf.readUInt16LE(o + 10);
    const csize = buf.readUInt32LE(o + 20), usize = buf.readUInt32LE(o + 24);
    const nlen = buf.readUInt16LE(o + 28), elen = buf.readUInt16LE(o + 30), clen = buf.readUInt16LE(o + 32);
    const local = buf.readUInt32LE(o + 42);
    const name = buf.toString('utf8', o + 46, o + 46 + nlen).replace(/\\/g, '/');
    o += 46 + nlen + elen + clen;
    if (name.endsWith('/')) continue;
    if (csize === 0xffffffff || usize === 0xffffffff) throw new Error('zip64 stöds inte');
    total += usize;
    if (total > MAX_UNZIPPED) throw new Error('zip-filen är för stor uppackad');
    files.push({
      name,
      data() {
        const lo = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
        const raw = buf.subarray(lo, lo + csize);
        if (method === 0) return Buffer.from(raw);
        if (method === 8) return zlib.inflateRawSync(raw, { maxOutputLength: Math.max(usize, 1) });
        throw new Error('okänd komprimering i ' + name);
      },
    });
  }
  return files;
}

function safeRel(rel) {
  const parts = rel.split('/').filter((s) => s && s !== '.');
  if (!parts.length || parts.some((s) => s === '..' || s.includes(':') || s.startsWith('.'))) return null;
  return parts.join('/');
}

module.exports = function createMods(core) {
  // core: { dir, dataDir, settings, saveSettings, players, rooms, send, sendJson, mime, publicHost, log }
  const MODS_DIR = core.dir;
  const loaded = new Map();       // id -> { manifest, api, handlers, timers, stop }
  const errors = new Map();       // id -> senaste felet (visas för admin)
  const health = new Map();       // entitet -> { hp, max, dead }
  let repoIndex = null, repoIndexT = 0;
  if (!core.settings.mods || typeof core.settings.mods !== 'object') core.settings.mods = {};

  // --- Manifest ---
  function readManifest(id) {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(MODS_DIR, id, 'manifest.json'), 'utf8'));
      return checkManifest(m, id);
    } catch (e) { return { id, namn: id, fel: e.message || 'manifest.json saknas eller är trasig' }; }
  }
  function checkManifest(m, id) {
    if (!m || typeof m !== 'object') throw new Error('manifest.json är inte ett objekt');
    if (!ID_RE.test(m.id || '')) throw new Error('ogiltigt id i manifest.json (små bokstäver, siffror och -)');
    if (id && m.id !== id) throw new Error('mappens namn och id i manifest.json skiljer sig');
    const out = {
      id: m.id, namn: String(m.namn || m.id).slice(0, 60), version: String(m.version || '0').slice(0, 20),
      beskrivning: String(m.beskrivning || '').slice(0, 500), ikon: String(m.ikon || '🧩').slice(0, 4),
      api: m.api | 0 || 1, kraver: Array.isArray(m.kraver) ? m.kraver.filter((x) => ID_RE.test(x)) : [],
      server: m.server ? safeRel(String(m.server)) : null, spel: m.spel ? safeRel(String(m.spel)) : null,
      kontroll: m.kontroll ? safeRel(String(m.kontroll)) : null,
    };
    if (out.api > MOD_API) out.fel = 'Modden kräver en nyare version av spelet (moddapi ' + out.api + ').';
    return out;
  }
  function installed() {
    let ids = [];
    try { ids = fs.readdirSync(MODS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory() && ID_RE.test(d.name)).map((d) => d.name); } catch (e) { /* ingen mapp */ }
    return ids.map(readManifest).filter((m) => m.fel || fs.existsSync(path.join(MODS_DIR, m.id, 'manifest.json')));
  }
  const isOn = (id) => core.settings.mods[id] === true;
  // På-slagna moddar i beroendeordning (de som krävs först)
  function enabledOrdered() {
    const all = new Map(installed().filter((m) => !m.fel && isOn(m.id)).map((m) => [m.id, m]));
    const out = [], seen = new Set();
    const visit = (m) => {
      if (seen.has(m.id)) return;
      seen.add(m.id);
      for (const r of m.kraver) { const d = all.get(r); if (!d) return; visit(d); }
      if (m.kraver.every((r) => all.has(r))) out.push(m);
    };
    for (const m of all.values()) visit(m);
    return out;
  }

  // --- Positioner ---
  function pPos(p) {
    if (!p.state) return null;
    return { X: p.X, Y: p.Y, alt: p.state.readFloatLE(9) };
  }
  function llToPos(lat, lon, alt) {
    const r = lat * Math.PI / 180;
    return { X: (lon + 180) / 360, Y: (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2, alt: alt || 0 };
  }
  function posToLL(q) {
    return { lat: Math.atan(Math.sinh(Math.PI * (1 - 2 * q.Y))) * 180 / Math.PI, lon: q.X * 360 - 180, alt: q.alt };
  }
  function dist(a, b) {
    const M = EARTH_C * Math.cos(Math.atan(Math.sinh(Math.PI * (1 - 2 * a.Y))));
    return Math.hypot((a.X - b.X) * M, (a.Y - b.Y) * M, (a.alt || 0) - (b.alt || 0));
  }
  function playerInfo(p) {
    const q = pPos(p), ll = q ? posToLL(q) : null;
    const st = p.state, rq = st && st.length >= 21 ? { x: st.readInt16LE(13) / 32767, y: st.readInt16LE(15) / 32767, z: st.readInt16LE(17) / 32767, w: st.readInt16LE(19) / 32767 } : null;
    return { id: p.id, name: p.name || '', lat: ll && ll.lat, lon: ll && ll.lon, alt: ll && ll.alt, kind: ['plane', 'car', 'heli'][p.kind] || null, alive: !!p.state, q: rq };
  }
  function near(pos, r) {
    const out = [];
    for (const p of core.players.values()) { const q = pPos(p); if (q && dist(q, pos) <= r) out.push(p); }
    return out;
  }
  function sendPlayer(p, obj) { if (p && p.ws && p.ws.readyState === 1 && p.ws.bufferedAmount < 256 * 1024) core.send(p.ws, obj); }

  // --- Händelser till moddarnas serverdelar ---
  function emit(ev, ...args) {
    for (const [id, L] of loaded) {
      const hs = L.handlers.get(ev);
      if (!hs) continue;
      for (const fn of hs) { try { fn(...args); } catch (e) { modError(id, e); } }
    }
  }
  function modError(id, e) {
    errors.set(id, String(e && e.stack || e).split('\n').slice(0, 3).join(' · ').slice(0, 300));
    core.log('Modd ' + id + ':', e && e.message || e);
  }

  // --- Kärntjänst: hälsa, skada och explosioner (servern avgör alltid) ---
  // Entiteter: "p:<id>" = spelare (skapas automatiskt med 100), annat (t.ex. "fordon:12") skapas av moddar med health.set.
  function hpGet(id) {
    let h = health.get(id);
    if (!h && /^p:\d+$/.test(id) && core.players.has(+id.slice(2))) { h = { hp: 100, max: 100, dead: false }; health.set(id, h); }
    return h || null;
  }
  function hpBroadcast(id, h, pos) {
    const msg = { t: 'hp', id, hp: Math.round(h.hp * 10) / 10, max: h.max };
    const list = pos ? near(pos, 3000) : [...core.players.values()];
    for (const p of list) sendPlayer(p, msg);
    if (/^p:\d+$/.test(id)) { const p = core.players.get(+id.slice(2)); if (p && !list.includes(p)) sendPlayer(p, msg); }
  }
  function entityPos(id, info) {
    if (info && info.pos) return info.pos;
    if (/^p:\d+$/.test(id)) { const p = core.players.get(+id.slice(2)); return p && pPos(p); }
    return null;
  }
  const healthApi = {
    get(id) { const h = hpGet(String(id)); return h ? { hp: h.hp, max: h.max, dead: h.dead } : null; },
    set(id, hp, max, info) {
      id = String(id);
      const h = { hp: +hp || 0, max: +max || +hp || 100, dead: (+hp || 0) <= 0 };
      health.set(id, h);
      hpBroadcast(id, h, entityPos(id, info && info.lat != null ? { pos: llToPos(info.lat, info.lon, info.alt) } : null));
    },
    remove(id) { health.delete(String(id)); },
    damage(id, amount, info) {
      id = String(id);
      const h = hpGet(id);
      if (!h || h.dead || !(amount > 0)) return null;
      h.hp = Math.max(0, h.hp - amount);
      const ev = Object.assign({ id, amount, hp: h.hp, max: h.max }, info || {});
      emit('damage', ev);
      const pos = entityPos(id, info && info.lat != null ? { pos: llToPos(info.lat, info.lon, info.alt) } : null);
      if (h.hp <= 0) { h.dead = true; h.deadT = Date.now(); emit('destroyed', ev); }
      hpBroadcast(id, h, pos);
      return h.hp;
    },
    // Spelaren lever igen (t.ex. efter omstart)
    revive(id, hp) { id = String(id); const h = hpGet(id); if (h) { h.hp = hp || h.max; h.dead = false; hpBroadcast(id, h, entityPos(id)); } },
  };
  // Explosion vid lat/lon/alt med radie r (m) och skada dmg i mitten (avtar linjärt ut till r)
  function explode(e) {
    if (!e || !isFinite(e.lat) || !isFinite(e.lon)) return;
    const r = Math.max(1, Math.min(500, +e.r || 10)), dmg = Math.max(0, +e.dmg || 0);
    const pos = llToPos(e.lat, e.lon, +e.alt || 0);
    const ev = { lat: e.lat, lon: e.lon, alt: pos.alt, r, dmg, by: e.by || null, kind: String(e.kind || '').slice(0, 30) };
    emit('explosion', ev);
    if (dmg > 0) {
      for (const p of near(pos, r)) {
        const d = dist(pPos(p), pos);
        healthApi.damage('p:' + p.id, dmg * (1 - d / r), { by: ev.by, cause: 'explosion', kind: ev.kind });
      }
    }
    // Krater: spelet gör den om explosionen är nära marken (servern vet inte var marken är)
    const cr = { id: nextCrater++, lat: e.lat, lon: e.lon, alt: pos.alt, r: Math.round(Math.max(1.5, Math.min(12, r * 0.45)) * 10) / 10, at: Date.now() };
    if (craters.size >= 500) craters.delete(craters.keys().next().value);
    craters.set(cr.id, cr);
    const msg = Object.assign({ t: 'boom', crater: cr }, ev);
    for (const p of near(pos, 5000)) sendPlayer(p, msg);
  }
  // Kratrarna finns kvar tills ingen spelare är inom CRATER_KEEP m: då återställs marken för alla
  const craters = new Map();       // id -> { id, lat, lon, alt, r, at }
  let nextCrater = 1;
  const CRATER_KEEP = 2000;
  setInterval(() => {
    const now = Date.now(), ps = [];
    for (const p of core.players.values()) { const q = pPos(p); if (q) ps.push(Object.assign({}, q, { alt: 0 })); }
    for (const c of craters.values()) {
      if (now - c.at < 20000) continue;
      const q = llToPos(c.lat, c.lon, 0);
      if (ps.some((p) => dist(p, q) <= CRATER_KEEP)) continue;
      craters.delete(c.id);
      for (const p of core.players.values()) sendPlayer(p, { t: 'uncrater', id: c.id });
    }
  }, 5000).unref();

  // --- Ladda / stoppa en modds serverdel ---
  function makeApi(m, L) {
    const dir = path.join(MODS_DIR, m.id);
    const storeFile = path.join(core.dataDir, 'mods', m.id + '.json');
    const api = {
      id: m.id, manifest: m, dir, apiVersion: MOD_API,
      log: (...a) => core.log('[' + m.id + ']', ...a),
      on(ev, fn) { if (!L.handlers.has(ev)) L.handlers.set(ev, new Set()); L.handlers.get(ev).add(fn); return () => L.handlers.get(ev).delete(fn); },
      // Till moddens del i spelet hos en spelare / spelare inom r meter från en plats eller spelare / alla
      send(player, data) { const p = core.players.get(player && player.id != null ? player.id : player); sendPlayer(p, { t: 'mod', m: m.id, d: data }); },
      sendNear(where, r, data) {
        const pos = where && where.lat != null ? llToPos(where.lat, where.lon, where.alt) : (() => { const p = core.players.get(where && where.id != null ? where.id : where); return p && pPos(p); })();
        if (!pos) return;
        for (const p of near(pos, r)) sendPlayer(p, { t: 'mod', m: m.id, d: data });
      },
      broadcast(data) { for (const p of core.players.values()) sendPlayer(p, { t: 'mod', m: m.id, d: data }); },
      players() { return [...core.players.values()].map(playerInfo); },
      player(id) { const p = core.players.get(id); return p ? playerInfo(p) : null; },
      distance(a, b) { return dist(llToPos(a.lat, a.lon, a.alt), llToPos(b.lat, b.lon, b.alt)); },
      health: healthApi,
      explode,
      setTimeout(fn, ms) { const t = setTimeout(() => { L.timers.delete(t); try { fn(); } catch (e) { modError(m.id, e); } }, ms); L.timers.add(t); return t; },
      setInterval(fn, ms) { const t = setInterval(() => { try { fn(); } catch (e) { modError(m.id, e); } }, Math.max(50, ms)); L.timers.add(t); return t; },
      clearTimer(t) { clearTimeout(t); clearInterval(t); L.timers.delete(t); },
      // Liten lagring per modd (JSON) i data/mods/<id>.json
      load() { try { return JSON.parse(fs.readFileSync(storeFile, 'utf8')); } catch (e) { return null; } },
      save(obj) { fs.mkdirSync(path.dirname(storeFile), { recursive: true }); fs.writeFileSync(storeFile, JSON.stringify(obj)); },
    };
    return api;
  }
  function start(m) {
    if (loaded.has(m.id)) return;
    const L = { manifest: m, handlers: new Map(), timers: new Set(), stop: null };
    loaded.set(m.id, L);
    errors.delete(m.id);
    if (!m.server) return;
    const file = path.join(MODS_DIR, m.id, m.server);
    try {
      for (const k of Object.keys(require.cache)) if (k.startsWith(path.join(MODS_DIR, m.id) + path.sep)) delete require.cache[k];
      const mod = require(file);
      const fn = typeof mod === 'function' ? mod : mod && mod.start;
      const r = fn ? fn(makeApi(m, L)) : null;
      L.stop = r && typeof r.stop === 'function' ? r.stop : (mod && typeof mod.stop === 'function' ? mod.stop : null);
    } catch (e) { modError(m.id, e); }
  }
  function stop(id) {
    const L = loaded.get(id);
    if (!L) return;
    try { if (L.stop) L.stop(); } catch (e) { modError(id, e); }
    for (const t of L.timers) { clearTimeout(t); clearInterval(t); }
    loaded.delete(id);
    for (const k of Object.keys(require.cache)) if (k.startsWith(path.join(MODS_DIR, id) + path.sep)) delete require.cache[k];
  }
  function reloadAll() {
    const want = new Set(enabledOrdered().map((m) => m.id));
    for (const id of [...loaded.keys()]) if (!want.has(id)) stop(id);
    for (const m of enabledOrdered()) start(m);
  }
  // Spelare och handkontroller laddar om moddarna när de ändrats
  function notifyChanged() {
    for (const room of core.rooms.values()) {
      if (room.tv) core.send(room.tv, { t: 'modsChanged' });
      for (const c of room.ctls) core.send(c, { t: 'modsChanged' });
    }
  }

  // --- Meddelanden från spelet till moddens serverdel ---
  function onMessage(p, m) {
    const now = Date.now();
    if (now - (p.modWin || 0) > 1000) { p.modWin = now; p.modN = 0; }
    if (++p.modN > 60) return;                  // högst 60 meddelanden/s per spelare
    if (m.m === 'core') {
      // Spelaren startar om efter att ha förstörts: full hälsa igen (tidigast efter 2,5 s)
      const h = health.get('p:' + p.id);
      if (m.d === 'respawn' && h && h.dead && Date.now() - h.deadT > 2500) healthApi.revive('p:' + p.id);
      return;
    }
    const L = loaded.get(m.m);
    const hs = L && L.handlers.get('message');
    if (!hs) return;
    const info = playerInfo(p);
    for (const fn of hs) { try { fn(info, m.d); } catch (e) { modError(m.m, e); } }
  }
  function onLeave(p) {
    emit('leave', playerInfo(p));
    health.delete('p:' + p.id);
  }
  function onJoin(p) {
    emit('join', playerInfo(p));
    if (craters.size) sendPlayer(p, { t: 'craters', list: [...craters.values()] });
  }

  // --- Spelets filer för påslagna moddar (/mods/<id>/...). Serverdelen skickas aldrig. ---
  function serve(req, res, pathname) {
    const m = pathname.match(/^\/mods\/([a-z0-9-]+)\/(.+)$/);
    if (!m || !isOn(m[1])) return false;
    const man = readManifest(m[1]);
    const rel = safeRel(decodeURIComponent(m[2]));
    // Serverkoden (server.js och allt i mappen server/) skickas aldrig till spelarna
    if (man.fel || !rel || rel === man.server || rel.startsWith('server/')) return false;
    const file = path.join(MODS_DIR, m[1], rel);
    const type = core.mime[path.extname(file).toLowerCase()];
    if (!type) return false;
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(404); return res.end(); }
      // Oförändrad fil (t.ex. figurens modell, 0,8 MB): 304 i stället för att hämta den igen vid varje start
      const tag = 'W/"' + require('crypto').createHash('sha1').update(buf).digest('hex').slice(0, 16) + '"';
      if (req.headers['if-none-match'] === tag) { res.writeHead(304, { ETag: tag, 'Cache-Control': 'no-cache' }); return res.end(); }
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache', ETag: tag });
      res.end(buf);
    });
    return true;
  }
  // Listan som spelet och handkontrollen hämtar
  function clientList() {
    return enabledOrdered().map((m) => ({ id: m.id, namn: m.namn, version: m.version, spel: m.spel, kontroll: m.kontroll }));
  }
  // Ikoner i serverlistan
  function features() { return enabledOrdered().map((m) => ({ id: 'mod:' + m.id, i: m.ikon, n: m.namn })); }

  // --- Installation ---
  async function download(url) {
    let u;
    try { u = new URL(url); } catch (e) { throw new Error('ogiltig länk'); }
    if (u.protocol !== 'https:') throw new Error('länken måste börja med https://');
    // GitHub-repo → zip-fil för huvudgrenen
    const gh = u.hostname === 'github.com' && u.pathname.match(/^\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
    if (gh) u = new URL('https://codeload.github.com/' + gh[1] + '/' + gh[2] + '/zip/HEAD');
    if (!(await core.publicHost(u.hostname))) throw new Error('adressen är inte publik');
    const r = await fetch(u, { signal: AbortSignal.timeout(60000), headers: { 'User-Agent': 'flyg-och-kor-server' } });
    if (!r.ok) throw new Error('kunde inte hämta (HTTP ' + r.status + ')');
    if (+r.headers.get('content-length') > MAX_ZIP) throw new Error('filen är för stor');
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > MAX_ZIP) throw new Error('filen är för stor');
    return buf;
  }
  // Packa upp modden (den med id `want`, annars den enda) ur zip-filen och installera den
  function installZip(buf, want) {
    const files = readZip(buf);
    const mans = files.filter((f) => /(^|\/)manifest\.json$/.test(f.name)).map((f) => {
      try {
        const m = checkManifest(JSON.parse(f.data().toString('utf8')));
        return { m, base: f.name.slice(0, -'manifest.json'.length) };
      } catch (e) { return null; }
    }).filter(Boolean);
    let pick = want ? mans.filter((x) => x.m.id === want) : mans;
    if (!pick.length) throw new Error(want ? 'modden ' + want + ' finns inte i filen' : 'ingen manifest.json hittades');
    if (pick.length > 1) throw new Error('filen innehåller flera moddar (' + pick.map((x) => x.m.id).join(', ') + ') – välj en');
    const { m, base } = pick[0];
    if (m.fel) throw new Error(m.fel);
    const tmp = path.join(MODS_DIR, '.ny-' + m.id + '-' + Date.now());
    fs.mkdirSync(tmp, { recursive: true });
    try {
      for (const f of files) {
        if (!f.name.startsWith(base)) continue;
        const rel = safeRel(f.name.slice(base.length));
        if (!rel) continue;
        const out = path.join(tmp, rel);
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, f.data());
      }
      const was = loaded.has(m.id);
      if (was) stop(m.id);
      const dest = path.join(MODS_DIR, m.id);
      fs.rmSync(dest, { recursive: true, force: true });
      fs.renameSync(tmp, dest);
      if (was) start(readManifest(m.id));
      return m;
    } catch (e) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw e;
    }
  }
  async function available() {
    if (repoIndex && Date.now() - repoIndexT < 2 * 60000) return repoIndex;
    let r = await fetch(REPO_INDEX, { signal: AbortSignal.timeout(10000), headers: { 'User-Agent': 'flyg-och-kor-server', Accept: 'application/vnd.github.raw+json' } }).catch(() => null);
    if (!r || !r.ok) r = await fetch(REPO_INDEX_RAW, { signal: AbortSignal.timeout(10000), headers: { 'User-Agent': 'flyg-och-kor-server' } });   // API:t begränsat: den cachade filen
    if (!r.ok) throw new Error('kunde inte hämta listan (HTTP ' + r.status + ')');
    const j = await r.json();
    repoIndex = (Array.isArray(j.moddar) ? j.moddar : []).filter((x) => x && ID_RE.test(x.id)).map((x) => ({
      id: x.id, namn: String(x.namn || x.id).slice(0, 60), version: String(x.version || '').slice(0, 20),
      beskrivning: String(x.beskrivning || '').slice(0, 500), ikon: String(x.ikon || '🧩').slice(0, 4),
    }));
    repoIndexT = Date.now();
    return repoIndex;
  }

  // --- Admin ---
  function adminState() {
    return installed().map((m) => ({
      id: m.id, namn: m.namn, version: m.version, beskrivning: m.beskrivning || '', ikon: m.ikon || '🧩', kraver: m.kraver || [],
      on: isOn(m.id), fel: m.fel || errors.get(m.id) || '', delar: ['server', 'spel', 'kontroll'].filter((k) => m[k]),
    }));
  }
  function setOn(id, on) {
    const all = installed();
    const m = all.find((x) => x.id === id);
    if (!m) throw new Error('modden finns inte');
    if (on) {
      if (m.fel) throw new Error(m.fel);
      const missing = m.kraver.filter((r) => !all.some((x) => x.id === r && isOn(r) && !x.fel));
      if (missing.length) throw new Error('Slå först på: ' + missing.join(', '));
    } else {
      const users = all.filter((x) => isOn(x.id) && x.kraver.includes(id)).map((x) => x.namn);
      if (users.length) throw new Error('Används av: ' + users.join(', ') + '. Stäng av dem först.');
    }
    core.settings.mods[id] = !!on;
    core.saveSettings();
    reloadAll();
    notifyChanged();
  }
  async function handleAdmin(req, res, p, readJson, readRaw) {
    try {
      if (p === '/api/admin/moddar/tillgangliga') {
        const list = await available();
        const have = new Map(installed().map((m) => [m.id, m.version]));
        return core.sendJson(res, 200, list.map((x) => Object.assign({ installerad: have.get(x.id) || null }, x)));
      }
      if (p === '/api/admin/moddar/ladda-upp') {
        const buf = await readRaw(req, MAX_ZIP);
        if (!buf) return core.sendJson(res, 400, { error: 'filen är för stor eller saknas' });
        const m = installZip(buf, null);
        return core.sendJson(res, 200, { ok: true, id: m.id, moddar: adminState() });
      }
      const b = await readJson(req);
      if (!b) return core.sendJson(res, 400, { error: 'ogiltig data' });
      if (p === '/api/admin/moddar/pa') { setOn(String(b.id), !!b.on); return core.sendJson(res, 200, { moddar: adminState() }); }
      if (p === '/api/admin/moddar/installera') {
        let m;
        if (b.repo) {
          if (!ID_RE.test(b.repo)) throw new Error('ogiltigt id');
          m = installZip(await download(REPO_ZIP), b.repo);
        } else m = installZip(await download(String(b.url || '')), b.id && ID_RE.test(b.id) ? b.id : null);
        repoIndex = null;                                  // listan hämtas på nytt (visa rätt version)
        return core.sendJson(res, 200, { ok: true, id: m.id, moddar: adminState() });
      }
      if (p === '/api/admin/moddar/avinstallera') {
        const id = String(b.id);
        if (!ID_RE.test(id) || !fs.existsSync(path.join(MODS_DIR, id))) throw new Error('modden finns inte');
        if (isOn(id)) setOn(id, false);
        delete core.settings.mods[id];
        core.saveSettings();
        fs.rmSync(path.join(MODS_DIR, id), { recursive: true, force: true });
        return core.sendJson(res, 200, { moddar: adminState() });
      }
      core.sendJson(res, 404, { error: 'okänd åtgärd' });
    } catch (e) {
      core.sendJson(res, 400, { error: e.message || String(e) });
    }
  }

  fs.mkdirSync(MODS_DIR, { recursive: true });
  reloadAll();

  return { serve, clientList, features, onMessage, onJoin, onLeave, adminState, handleAdmin, health: healthApi, explode, MOD_API };
};
