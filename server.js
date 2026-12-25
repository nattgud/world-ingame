/*
 * server.js – Server för flyg- och körspelet.
 *
 * Gör fyra saker:
 *  1. Serverar statiska sidor: /tv (spelet), /kontroll (mobilen) och bibliotek (three, leaflet).
 *  2. WebSocket-relä (/ws): parar ihop en TV och en mobil via en 4-siffrig rumskod
 *     och skickar styrdata från mobil till TV (och status tillbaka).
 *  3. Proxy + diskcache för kartdata: höjddata (AWS Terrain Tiles), flygbilder (EOX Sentinel-2
 *     cloudless), byggnader (OpenStreetMap via Overpass) och adresser (Nominatim).
 *  4. QR-kod som SVG för ihopparning.
 *
 * HTTPS sköts av nginx framför servern (se README). Lokalt kan servern köras på http://localhost.
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { WebSocketServer, WebSocket: WsClient } = require('ws');
const QRCode = require('qrcode');

// Inställningar och nycklar kan ligga i filen .env bredvid server.js (se README), en per rad: NAMN=värde.
// Det som redan finns i miljön vinner.
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
} catch (e) { /* ingen .env */ }

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '127.0.0.1';
const CACHE_DIR = process.env.CACHE_DIR || path.join(__dirname, 'cache');
// Diskcachen delas av alla spelare. En fil som inte använts på CACHE_TTL_MIN minuter raderas
// (standard 12 h), och blir cachen större än CACHE_MAX_GB raderas de filer som använts längst sedan.
const CACHE_TTL_MS = (parseFloat(process.env.CACHE_TTL_MIN) || 720) * 60 * 1000;
const CACHE_MAX_BYTES = (parseFloat(process.env.CACHE_MAX_GB) || 5) * 1024 ** 3;
// Identifiering mot OpenStreetMap-tjänsterna (Nominatim/Overpass kräver en beskrivande User-Agent).
// Sätt gärna egen kontaktuppgift via miljövariabel, t.ex. "vehicle-game/1.0 (din@epost.se)".
const USER_AGENT = process.env.OSM_USER_AGENT || 'vehicle-tv-game/1.0 (self-hosted hobby project)';

// ---------------------------------------------------------------------------
// Alla anrop till externa tjänster går via upFetch: högst N samtidiga anrop per värd (resten väntar i
// kö), och svarar en värd 429 (för många anrop) eller 503 pausas den – så länge som Retry-After säger,
// annars 30 s och dubbelt så länge för varje ny vägran i rad (högst 10 min). Under pausen kastas ett fel
// direkt, så att kedjorna (Lantmäteriet → Bing → Esri m.fl.) går vidare till nästa källa och
// förladdningen hoppar över rutan i stället för att fortsätta trycka på.
// ---------------------------------------------------------------------------
const HOST_LIMITS = [
  [/(^|.)tile.openstreetmap.org$/, 2],        // OSM:s tile-policy: få samtidiga anslutningar
  [/(^|.)nominatim.openstreetmap.org$/, 1],
  [/overpass/, 1],
  [/(^|.)lantmateriet.se$/, 4],
  [/(^|.)virtualearth.net$/, 6],
  [/(^|.)arcgisonline.com$/, 4],
  [/(^|.)openfreemap.org$/, 6],
  [/(^|.)mapterhorn.com$/, 6],
];
const hosts = new Map();           // värd (grupp) -> { active, queue, limit, pauseUntil, strikes, refused }
function hostState(url) {
  let h = new URL(url).hostname;
  if (/virtualearth.net$/.test(h)) h = 'virtualearth.net';         // ecn.t0–t3: samma tjänst
  let st = hosts.get(h);
  if (!st) {
    const lim = HOST_LIMITS.find(([re]) => re.test(h));
    st = { active: 0, queue: [], limit: lim ? lim[1] : 8, pauseUntil: 0, strikes: 0, refused: 0 };
    hosts.set(h, st);
  }
  return st;
}
async function upFetch(url, opts) {
  const st = hostState(url);
  if (Date.now() < st.pauseUntil) { st.refused++; throw new Error('pausad (för många anrop)'); }
  if (st.active >= st.limit) {
    if (st.queue.length > 200) throw new Error('kön är full');
    await new Promise((r) => st.queue.push(r));       // platsen lämnas över direkt (active räknas inte ned)
  } else st.active++;
  try {
    st.calls = (st.calls || 0) + 1;
    let r;
    try { r = await fetch(url, opts); } catch (e) { apiNote(url, false, e.name === 'TimeoutError' ? 'svarar inte (timeout)' : 'nås inte (' + (e.cause && e.cause.code || e.message) + ')'); throw e; }
    apiNote(url, r.ok || r.status === 404 || r.status === 204, r.status === 429 ? 'gränsen nådd (HTTP 429)' : r.status === 401 || r.status === 403 ? 'nekad, kontrollera nyckeln (HTTP ' + r.status + ')' : 'HTTP ' + r.status);
    if (r.status === 429 || r.status === 503) {
      const ra = parseFloat(r.headers.get('retry-after'));
      st.strikes++;
      const ms = isFinite(ra) && ra > 0 ? ra * 1000 : 30000 * 2 ** Math.min(5, st.strikes - 1);
      st.pauseUntil = Date.now() + Math.min(600000, ms);
      console.warn('Pausar', new URL(url).hostname, Math.round(Math.min(600000, ms) / 1000), 's efter HTTP', r.status);
    } else if (r.ok) st.strikes = 0;
    return r;
  } finally {
    const next = st.queue.shift();
    if (next) next(); else st.active--;
  }
}

// ---------------------------------------------------------------------------
// API-status: senaste lyckade och misslyckade anrop per extern tjänst (visas i menyn under "Status")
// ---------------------------------------------------------------------------
const API_NAMES = [
  [/^s3\.amazonaws\.com$/, 'Höjd (AWS Terrain Tiles)'],
  [/mapterhorn\.com$/, 'Höjd (Mapterhorn)'],
  [/lantmateriet\.se$/, 'Flygbilder Sverige (Lantmäteriet)'],
  [/virtualearth\.net$/, 'Flygbilder (Bing)'],
  [/arcgisonline\.com$/, 'Flygbilder (Esri)'],
  [/eox\.at$/, 'Satellit 10 m (EOX)'],
  [/^tile\.openstreetmap\.org$/, 'Karta (OpenStreetMap)'],
  [/openfreemap\.org$/, 'Byggnader och vägar (OpenFreeMap)'],
  [/overturemaps\.org$/, 'Byggnader (Overture)'],
  [/overpass|maps\.mail\.ru/, 'Overpass (OSM-data, reserv)'],
  [/^nominatim\./, 'Adresser och sök (Nominatim)'],
  [/open-meteo\.com$/, 'Väder (Open-Meteo)'],
  [/met\.no$/, 'Väder (MET Norway)'],
  [/adsb\.fi$/, 'Flygplan (adsb.fi)'],
  [/adsb\.lol$/, 'Flygplan (adsb.lol)'],
  [/trafikverket\.se$/, 'Tåg (Trafikverket)'],
  [/aisstream\.io$/, 'Fartyg (AISStream)'],
  [/dataforgood-fb-data/, 'Träd (Meta trädhöjd)'],
];
const apiStat = new Map();         // namn -> { ok, err, lastOk, lastErr, msg, host }
for (const [, n] of API_NAMES) apiStat.set(n, { ok: 0, err: 0, lastOk: 0, lastErr: 0, msg: '', hosts: new Set() });
function apiNote(url, ok, msg) {
  let h;
  try { h = new URL(url).hostname; } catch (e) { h = String(url); }
  const hit = API_NAMES.find(([re]) => re.test(h));
  const name = hit ? hit[1] : h;
  let st = apiStat.get(name);
  if (!st) apiStat.set(name, st = { ok: 0, err: 0, lastOk: 0, lastErr: 0, msg: '', hosts: new Set() });
  st.hosts.add(h);
  if (ok) { st.ok++; st.lastOk = Date.now(); } else { st.err++; st.lastErr = Date.now(); st.msg = String(msg || 'fel').slice(0, 160); }
}
function handleApiStatus(res) {
  const now = Date.now(), list = [];
  for (const [name, st] of apiStat) {
    let state = st.lastErr > st.lastOk ? 'fel' : st.lastOk ? 'ok' : 'oanvänd';
    let note = state === 'fel' ? st.msg : '';
    const paused = [...st.hosts].some((h) => { const hs = hosts.get(/virtualearth.net$/.test(h) ? 'virtualearth.net' : h); return hs && hs.pauseUntil > now; });
    if (paused) { state = 'pausad'; note = 'för många anrop, väntar' + (st.msg ? ' · ' + st.msg : ''); }
    if (name === 'Fartyg (AISStream)' && !AIS_KEY) { state = 'av'; note = 'ingen nyckel (AISSTREAM_KEY)'; }
    if (name === 'Tåg (Trafikverket)' && !TRV_KEY) { state = 'av'; note = 'ingen nyckel (TRAFIKVERKET_KEY)'; }
    const count = name === 'Fartyg (AISStream)' ? [...ships.values()].filter((s) => s.lat != null).length : name === 'Tåg (Trafikverket)' ? trains.size : undefined;
    list.push({ name, state, note, count, ok: st.ok, err: st.err,
      lastOk: st.lastOk ? Math.round((now - st.lastOk) / 1000) : null,
      lastErr: st.lastErr ? Math.round((now - st.lastErr) / 1000) : null, lastMsg: st.msg });
  }
  sendJson(res, 200, { uptime: Math.round(process.uptime()), apis: list });
}

const PUBLIC = path.join(__dirname, 'public');
const NM = path.join(__dirname, 'node_modules');

// ---------------------------------------------------------------------------
// Statiska filer
// ---------------------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.ico': 'image/x-icon',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

// URL-prefix -> mapp på disk. Endast dessa mappar exponeras.
const STATIC_ROOTS = [
  ['/lib/three/', path.join(NM, 'three', 'build')],
  ['/lib/three-addons/', path.join(NM, 'three', 'examples', 'jsm')],
  ['/lib/leaflet/', path.join(NM, 'leaflet', 'dist')],
  ['/', PUBLIC],
];

// Fina adresser för sidorna
const PAGES = {
  // Startsidan är mobilkontrollen. Därifrån castas TV-sidan till Chromecasten.
  '/': 'kontroll.html',
  // Utan avslutande snedstreck: sidorna använder relativa sökvägar (fungerar även under /vehicle/)
  '/tv': 'tv.html',
  '/admin': 'admin.html',
};

// Versionsstämpel för spelets egna JS-filer. Cloudflare framför sajten cachar .js i flera timmar,
// så sidorna och modulerna länkar till "fil.js?v=VERSION". Ny version vid varje omstart (= deploy).
const VERSION = Date.now().toString(36);

// Lägg på ?v= på egna skript (HTML) och på relativa modulimporter (JS). three.js och leaflet lämnas orörda.
function addVersion(text, ext) {
  if (ext === '.html') return text.replace(/(src="js\/[^"?]+\.js)"/g, '$1?v=' + VERSION + '"');
  return text.replace(/(from\s+'\.\/[^'?]+\.js)'/g, "$1?v=" + VERSION + "'");
}

function sendFile(res, file, cacheSeconds) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return notFound(res);
    const ext = path.extname(file).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': cacheSeconds ? 'public, max-age=' + cacheSeconds : 'no-cache',
      // Oförändrad fil: webbläsaren får 304 och slipper hämta den igen
      ETag: 'W/"' + st.size.toString(36) + '-' + Math.floor(st.mtimeMs).toString(36) + (ext === '.html' || ext === '.js' ? '-' + VERSION : '') + '"',
    };
    if (res.req && res.req.headers['if-none-match'] === headers.ETag) { res.writeHead(304, { ETag: headers.ETag, 'Cache-Control': headers['Cache-Control'] }); return res.end(); }
    if ((ext === '.html' || ext === '.js') && file.startsWith(PUBLIC + path.sep)) {
      return fs.readFile(file, 'utf8', (err2, text) => {
        if (err2) return notFound(res);
        const body = Buffer.from(addVersion(text, ext), 'utf8');
        headers['Content-Length'] = body.length;
        res.writeHead(200, headers);
        res.end(body);
      });
    }
    headers['Content-Length'] = st.size;
    res.writeHead(200, headers);
    fs.createReadStream(file).pipe(res);
  });
}

function notFound(res) {
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Hittades inte');
}

function sendJson(res, status, obj, cacheSeconds) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': cacheSeconds ? 'public, max-age=' + cacheSeconds : 'no-store',
  });
  res.end(body);
}

function serveStatic(req, res, pathname, search) {
  if (PAGES[pathname]) return sendFile(res, path.join(PUBLIC, PAGES[pathname]), 0);
  if (pathname === '/tv/') {
    res.writeHead(301, { Location: '../tv' + search });
    return res.end();
  }
  // Gamla adressen till kontrollen → startsidan
  if (pathname === '/kontroll' || pathname === '/kontroll/') {
    res.writeHead(301, { Location: (pathname.endsWith('/') ? '../' : './') + search });
    return res.end();
  }
  // Hälsokontroll för deploy-skriptet
  if (pathname === '/api/status') return handleApiStatus(res);
  if (pathname === '/health') return sendJson(res, 200, { ok: true, game: 'flyg-och-kor', name: serverName(), features: activeFeatures(), rooms: rooms.size, players: players.size, prefetchQueue: [...prefetch.players.values()].reduce((n, st) => n + st.jobs.length, 0), prefetched: prefetch.done, bgFetched: prefetch.bgDone, prefetchPlayers: [...prefetch.players.values()].map((st) => ({ level: st.level, reach: Math.round(Math.min(BG_MAX_REACH, st.view * 1.5 ** st.level)), fetched: st.fetched, queued: st.jobs.length })), cacheMB: Math.round(cacheBytes / 1048576), meta: metaStats, hosts: Object.fromEntries([...hosts].map(([h, st]) => [h, { active: st.active, queued: st.queue.length, paused: Math.max(0, Math.round((st.pauseUntil - Date.now()) / 1000)), refused: st.refused, calls: st.calls || 0 }])) });
  for (const [prefix, dir] of STATIC_ROOTS) {
    if (!pathname.startsWith(prefix)) continue;
    const rel = decodeURIComponent(pathname.slice(prefix.length));
    const file = path.normalize(path.join(dir, rel));
    // Skydd mot "../" – filen måste ligga inuti mappen
    if (!file.startsWith(dir + path.sep)) return notFound(res);
    return sendFile(res, file, prefix.startsWith('/lib/') ? 86400 : 0);
  }
  notFound(res);
}

// ---------------------------------------------------------------------------
// Tile-proxy med diskcache
// ---------------------------------------------------------------------------
const TILE_SOURCES = {
  // Höjddata, Terrarium-PNG: höjd = (R*256 + G + B/256) - 32768
  terrain: {
    ext: 'png', maxZ: 15,
    url: (z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`,
  },
  // Höjddata från Mapterhorn (öppen, ingen nyckel): samma Terrarium-kodning men 512 × 512 px WebP och
  // nationella höjdmodeller där de finns – i Sverige Lantmäteriets Markhöjdmodell 1 m (CC0), annars
  // ~30 m (Copernicus). Mycket noggrannare än AWS-tilesen ovan (EU-DEM ~25 m, utjämnad). TV:n faller
  // tillbaka på 'terrain' om en ruta saknas här.
  dem: {
    ext: 'webp', maxZ: 15,
    url: (z, x, y) => `https://tiles.mapterhorn.com/${z}/${x}/${y}.webp`,
  },
  // Flygbilder: Sentinel-2 cloudless 2020 av EOX (CC BY-NC-SA 4.0, endast icke-kommersiellt).
  // Obs: EOX WMTS använder ordningen {z}/{y}/{x}.
  // Högupplösta flygbilder, i tur och ordning:
  //  1. Lantmäteriets ortofoto (0,16–0,25 m/pixel, bara Sverige) via visningstjänsten bakom Min karta
  //  2. Bing Maps Aerial (~0,4 m/pixel på z18) i resten av världen
  //  3. Esri World Imagery där Bing saknar bild
  // Ingen nyckel krävs, men villkoren är respektive leverantörs (se README) – för privat bruk.
  // Egen cachemapp (hires4) så att äldre tiles från andra källor inte blandas in.
  hires: {
    ext: 'jpg', maxZ: 19, dir: 'hires4',
    fetch: fetchAerial,
  },
  // Minikartan: OpenStreetMaps standardkarta (© OpenStreetMap-bidragsgivare). Hämtas via servern med
  // User-Agent och cachas, enligt OSM:s regler för tile-användning.
  map: {
    ext: 'png', maxZ: 18,
    url: (z, x, y) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png`,
  },
  // Vanlig karta som mark ("standardläge"): Lantmäteriets topografiska webbkarta i Sverige,
  // OpenStreetMap i resten av världen.
  street: {
    ext: 'png', maxZ: 18, dir: 'street1',
    fetch: fetchStreet,
  },
  sat: {
    ext: 'jpg', maxZ: 14,
    url: (z, x, y) => `https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2020_3857/default/g/${z}/${y}/${x}.jpg`,
  },
};

const inflight = new Map();      // pågående hämtningar (så samma tile inte hämtas två gånger)
const failed = new Map();        // misslyckade hämtningar -> tidpunkt (kort negativ cache i minnet)

async function fetchToCache(url, file, headers) {
  const r = await upFetch(url, { headers: Object.assign({ 'User-Agent': USER_AGENT }, headers || {}), signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return saveBuffer(file, Buffer.from(await r.arrayBuffer()));
}

// Bing använder "quadkeys" i stället för z/x/y
function quadKey(z, x, y) {
  let q = '';
  for (let i = z; i > 0; i--) {
    const m = 1 << (i - 1);
    q += ((x & m) ? 1 : 0) + ((y & m) ? 2 : 0);
  }
  return q;
}

// Lantmäteriets ortofoto som WMS: begär exakt tilens utsträckning i Web Mercator (EPSG:3857).
// I WMS ritas lagren i ordning, sista överst: därför 0,16 m sist så att den skarpaste bilden vinner.
// Utanför Sverige kommer en nästan tom bild (under 1 kB) – då returneras null.
const LM_WMS = 'https://minkarta.lantmateriet.se/map/ortofoto/';
async function fetchLantmateriet(z, x, y) {
  const C = 20037508.342789244, s = 2 * C / (1 << z);
  const minx = -C + x * s, maxy = C - y * s;
  const bbox = [minx, maxy - s, minx + s, maxy].map((v) => v.toFixed(2)).join(',');
  const url = LM_WMS + '?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=Ortofoto_0.5,Ortofoto_0.4,Ortofoto_0.25,Ortofoto_0.16&STYLES=' +
    '&CRS=EPSG:3857&BBOX=' + bbox + '&WIDTH=256&HEIGHT=256&FORMAT=image/jpeg';
  const r = await upFetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(10000) });
  if (!r.ok || !String(r.headers.get('content-type')).startsWith('image/')) return null;
  const buf = Buffer.from(await r.arrayBuffer());
  return buf.length < 1000 ? null : buf;
}

// Karta: Lantmäteriets topowebbkarta (WMS) i Sverige, annars OpenStreetMap
async function fetchStreet(z, x, y, file) {
  if (inSweden(z, x, y)) {
    try {
      const C = 20037508.342789244, s = 2 * C / (1 << z);
      const minx = -C + x * s, maxy = C - y * s;
      const bbox = [minx, maxy - s, minx + s, maxy].map((v) => v.toFixed(2)).join(',');
      const url = 'https://minkarta.lantmateriet.se/map/topowebb/?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=topowebbkartan&STYLES=' +
        '&CRS=EPSG:3857&BBOX=' + bbox + '&WIDTH=256&HEIGHT=256&FORMAT=image/png';
      const r = await upFetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(10000) });
      if (r.ok && String(r.headers.get('content-type')).startsWith('image/')) {
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length > 1500) return saveBuffer(file, buf);
      }
    } catch (e) { /* prova OSM */ }
  }
  return fetchToCache(`https://tile.openstreetmap.org/${z}/${x}/${y}.png`, file);
}

// Ungefärlig ruta runt Sverige (lat/lon) – bara där lönar det sig att fråga Lantmäteriet
function inSweden(z, x, y) {
  const lon = tile2lon(x + 0.5, z), lat = tile2lat(y + 0.5, z);
  return lat > 55.2 && lat < 69.2 && lon > 10.8 && lon < 24.3;
}

// Flygbild: Lantmäteriet → Bing → Esri
async function fetchAerial(z, x, y, file) {
  if (inSweden(z, x, y)) {
    try {
      const lm = await fetchLantmateriet(z, x, y);
      if (lm) return saveBuffer(file, lm);
    } catch (e) { /* prova Bing */ }
  }
  const bing = `https://ecn.t${(x + y) & 3}.tiles.virtualearth.net/tiles/a${quadKey(z, x, y)}.jpeg?g=1`;
  try {
    const r = await upFetch(bing, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(10000) });
    if (r.ok && r.headers.get('x-ve-tile-info') !== 'no-tile') return saveBuffer(file, Buffer.from(await r.arrayBuffer()));
  } catch (e) { /* prova Esri */ }
  return fetchToCache(`https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`, file);
}

// Metatiles: Lantmäteriets WMS ritar valfri ruta i valfri storlek, så en hel textur (2^m × 2^m bildtiles,
// upp till 8 × 8 = 2048 px) hämtas med ETT anrop i stället för upp till 64. Först en liten provbild
// (32 × 32 PNG med genomskinlighet) som visar om hela rutan täcks av ortofotot – vid riksgränsen och
// ute till havs kan en del saknas, och då svarar vi 404 så att TV:n hämtar tile för tile som förut
// (där Bing/Esri fyller i det som fattas). Svar 404 även när de flesta småbilderna redan finns i cachen.
const META_MAX = 3;
let PNGlib = null;
try { PNGlib = require('pngjs').PNG; } catch (e) { /* utan pngjs: inga metatiles */ }
function lmBbox(z, x, y) {
  const C = 20037508.342789244, s = 2 * C / (1 << z);
  const minx = -C + x * s, maxy = C - y * s;
  return [minx, maxy - s, minx + s, maxy].map((v) => v.toFixed(2)).join(',');
}
const LM_LAYERS = 'LAYERS=Ortofoto_0.5,Ortofoto_0.4,Ortofoto_0.25,Ortofoto_0.16&STYLES=&CRS=EPSG:3857';
function metaInSweden(z, x, y) {
  return inSweden(z + 8, x << 8, y << 8) && inSweden(z + 8, ((x + 1) << 8) - 1, ((y + 1) << 8) - 1);
}
// Täcks hela rutan av ortofotot? En provbild (256 × 256 PNG med genomskinlighet) för rutan tre nivåer
// upp svarar för 8 × 8 metatiles på en gång: varje metatile är då ett 32 × 32-block i provbilden.
// Provbilderna sparas i minnet en stund, så grannrutorna inte kostar några nya anrop.
const covCache = new Map();
async function lmCovered(z, x, y) {
  const sh = Math.min(3, z), zp = z - sh, k = 1 << sh, bw = 256 / k;
  const key = zp + '/' + (x >> sh) + '/' + (y >> sh);
  let p = covCache.get(key);
  if (!p) {
    p = (async () => {
      const url = LM_WMS + '?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&' + LM_LAYERS + '&BBOX=' + lmBbox(zp, x >> sh, y >> sh) +
        '&WIDTH=256&HEIGHT=256&FORMAT=image/png&TRANSPARENT=TRUE';
      const r = await upFetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(15000) });
      if (!r.ok || !String(r.headers.get('content-type')).includes('png')) throw new Error('prov HTTP ' + r.status);
      return PNGlib.sync.read(Buffer.from(await r.arrayBuffer())).data;
    })();
    p.catch(() => covCache.delete(key));
    covCache.set(key, p);
    if (covCache.size > 400) covCache.delete(covCache.keys().next().value);
  }
  const d = await p, ox = (x & (k - 1)) * bw, oy = (y & (k - 1)) * bw;
  for (let j = 0; j < bw; j++) for (let i = 0; i < bw; i++) if (d[((oy + j) * 256 + ox + i) * 4 + 3] < 250) return false;
  return true;
}
async function fetchMeta(m, z, x, y, file) {
  if (!(await lmCovered(z, x, y))) { await saveBuffer(file + '.none', Buffer.alloc(0)); return null; }
  const n = 256 << m;
  const url = LM_WMS + '?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&' + LM_LAYERS + '&BBOX=' + lmBbox(z, x, y) +
    '&WIDTH=' + n + '&HEIGHT=' + n + '&FORMAT=image/jpeg';
  const r = await upFetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(30000) });
  if (!r.ok || !String(r.headers.get('content-type')).startsWith('image/')) throw new Error('HTTP ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length < 1000 << (2 * m)) { await saveBuffer(file + '.none', Buffer.alloc(0)); return null; }
  return saveBuffer(file, buf);
}
const metaStats = { served: 0, fetched: 0, none: 0, cachedTiles: 0 };
// Finns metatilen (eller ett beslut om att den inte ska finnas)? Returnerar buffer, null (= 404) eller ett löfte.
async function metaLookup(m, z, x, y) {
  const n = 1 << z;
  if (!PNGlib || m < 1 || m > META_MAX || z < 0 || z > 19 - m || x < 0 || y < 0 || x >= n || y >= n) return { none: true };
  if (!metaInSweden(z, x, y)) return { none: true };
  const file = path.join(CACHE_DIR, 'hiresm1', String(m), String(z), String(x), y + '.jpg');
  try { const st = await fs.promises.stat(file); touch(file); return { file, size: st.size }; } catch (e) { /* saknas */ }
  try { await fs.promises.access(file + '.none'); return { none: true }; } catch (e) { /* inget beslut */ }
  // De flesta småbilderna finns redan (hämtade före metatiles): använd dem i stället för ett nytt anrop
  const k = 1 << m, iz = z + m;
  let have = 0;
  for (let j = 0; j < k; j++) for (let i = 0; i < k; i++) {
    try { await fs.promises.access(path.join(CACHE_DIR, 'hires4', String(iz), String(x * k + i), (y * k + j) + '.jpg')); have++; } catch (e) { /* saknas */ }
    if (have * 2 >= k * k) { metaStats.cachedTiles++; return { none: true }; }
  }
  return { file, missing: true };
}
function ensureMetaFetch(m, z, x, y, file) {
  let p = inflight.get(file);
  if (!p) {
    p = fetchMeta(m, z, x, y, file).then((b) => { if (b) metaStats.fetched++; else metaStats.none++; return b; })
      .finally(() => inflight.delete(file));
    inflight.set(file, p);
  }
  return p;
}
async function handleMeta(res, m, z, x, y) {
  const L = await metaLookup(m, z, x, y);
  if (L.none) return notFound(res);
  if (!L.missing) {
    metaStats.served++;
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': L.size, 'Cache-Control': 'public, max-age=2592000' });
    return fs.createReadStream(L.file).pipe(res);
  }
  const f = failed.get(L.file);
  if (f && Date.now() - f < 30 * 1000) return notFound(res);
  lastFgMiss = Date.now();
  try {
    const buf = await ensureMetaFetch(m, z, x, y, L.file);
    if (!buf) return notFound(res);
    metaStats.served++;
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': buf.length, 'Cache-Control': 'public, max-age=2592000' });
    res.end(buf);
  } catch (e) {
    failed.set(L.file, Date.now());
    console.warn('Metatile misslyckades', m, z, x, y, e.message);
    notFound(res);
  }
}
async function ensureMeta(m, z, x, y) {
  const L = await metaLookup(m, z, x, y);
  if (L.none || !L.missing) return false;
  const f = failed.get(L.file);
  if (f && Date.now() - f < 5 * 60 * 1000) return false;
  try { return !!(await ensureMetaFetch(m, z, x, y, L.file)); } catch (e) { failed.set(L.file, Date.now()); return false; }
}

async function saveBuffer(file, buf) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.' + Math.random().toString(36).slice(2) + '.tmp';
  await fs.promises.writeFile(tmp, buf);
  await fs.promises.rename(tmp, file);
  return buf;
}

async function handleTile(req, res, kind, z, x, y) {
  const src = TILE_SOURCES[kind];
  const n = 1 << z;
  if (!src || z < 0 || z > src.maxZ || x < 0 || y < 0 || x >= n || y >= n) return notFound(res);

  const file = path.join(CACHE_DIR, src.dir || kind, String(z), String(x), y + '.' + src.ext);
  const type = MIME['.' + src.ext];
  try {
    const st = await fs.promises.stat(file);
    touch(file);
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Cache-Control': 'public, max-age=2592000' });
    return fs.createReadStream(file).pipe(res);
  } catch (e) { /* inte i cache – hämta */ }

  const key = file;
  const f = failed.get(key);
  if (f && Date.now() - f < 30 * 1000) return notFound(res);   // kort: klienten försöker igen efter några sekunder
  lastFgMiss = Date.now();

  let p = inflight.get(key);
  if (!p) {
    p = (src.fetch ? src.fetch(z, x, y, file) : fetchToCache(src.url(z, x, y), file)).finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  try {
    const buf = await p;
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'public, max-age=2592000' });
    res.end(buf);
  } catch (e) {
    failed.set(key, Date.now());
    console.warn('Tile misslyckades', kind, z, x, y, e.message);
    notFound(res);
  }
}

// ---------------------------------------------------------------------------
// OpenStreetMap-tjänster (en förfrågan i taget, med paus – enligt användarvillkoren)
// ---------------------------------------------------------------------------
function makeQueue(minIntervalMs, maxWaiting = Infinity) {
  let last = 0, waiting = 0;
  let chain = Promise.resolve();
  return function run(fn) {
    // Står för många redan i kön blir det inget anrop alls (hellre ett fel än minuter av väntan)
    if (waiting >= maxWaiting) return Promise.reject(new Error('upptagen, försök igen senare'));
    waiting++;
    const p = chain.then(async () => {
      waiting--;
      const wait = last + minIntervalMs - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      try { return await fn(); } finally { last = Date.now(); }
    });
    chain = p.catch(() => {});
    return p;
  };
}
const nominatimQueue = makeQueue(1100, 10);  // Nominatim: max 1 anrop per sekund, högst 10 i kö
const overpassQueue = makeQueue(1000);

// Byggnader för en tile på zoomnivå 14 (~1,4 km vid Skåne). Sparas komprimerat som JSON.
// Format: { b: [[höjd, x1, y1, x2, y2, ...], ...] } där x/y är 0..4096 inom tilen.
const BUILDING_Z = 14;
const OVERPASS_URLS = (process.env.OVERPASS_URLS || [
  'https://overpass-api.de/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
].join(',')).split(',').map((u) => u.trim()).filter(Boolean);
async function handleBuildings(res, x, y) {
  const n = 1 << BUILDING_Z;
  if (x < 0 || y < 0 || x >= n || y >= n) return notFound(res);
  const file = path.join(CACHE_DIR, 'buildings10', String(BUILDING_Z), String(x), y + '.json');
  try {
    const data = await fs.promises.readFile(file);
    touch(file);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=604800' });
    return res.end(data);
  } catch (e) { /* inte i cache */ }

  const key = file;
  const f = failed.get(key);
  if (f && Date.now() - f < 5 * 60 * 1000) return sendJson(res, 503, { error: 'tillfälligt fel' });

  let p = inflight.get(key);
  if (!p) {
    // OpenFreeMap (snabb CDN, ~0,1 s) i första hand, Overpass (ofta 10–40 s) om det inte går
    p = fetchBuildingsOFM(x, y, file)
      .catch((e) => { console.warn('OpenFreeMap misslyckades, provar Overpass', x, y, e.message); return overpassQueue(() => fetchBuildings(x, y, file)); })
      .finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  try {
    const buf = await p;
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=604800' });
    res.end(buf);
  } catch (e) {
    failed.set(key, Date.now());
    console.warn('Byggnader misslyckades', x, y, e.message);
    sendJson(res, 503, { error: 'kunde inte hämta byggnader' });
  }
}

function tile2lon(x, z) { return x / (1 << z) * 360 - 180; }
function tile2lat(y, z) {
  const k = Math.PI - 2 * Math.PI * y / (1 << z);
  return 180 / Math.PI * Math.atan(0.5 * (Math.exp(k) - Math.exp(-k)));
}
function lon2tx(lon, z) { return (lon + 180) / 360 * (1 << z); }
function lat2ty(lat, z) {
  const r = lat * Math.PI / 180;
  return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * (1 << z);
}

// Byggnadens höjd i meter: 1) taggen height, 2) building:levels (+ roof:levels),
// 3) uppskattning efter byggnadstyp när OSM saknar höjduppgift.
const TYPE_HEIGHT = {
  house: 7, detached: 7, semidetached_house: 7, terrace: 8, bungalow: 5, cabin: 4, farm: 7,
  apartments: 13, residential: 10, dormitory: 12, hotel: 15, commercial: 10, office: 14, retail: 7,
  supermarket: 7, industrial: 9, warehouse: 9, factory: 10, church: 18, chapel: 9, cathedral: 30,
  school: 10, hospital: 16, university: 14, public: 10, civic: 10, train_station: 10,
  garage: 3, garages: 3, carport: 3, shed: 3, hut: 3, barn: 8, farm_auxiliary: 6, greenhouse: 4,
  roof: 4, service: 4, kiosk: 3, stadium: 18, sports_hall: 10,
};
// Typer där storleken säger mer än typen (villa eller flerfamiljshus, garage eller lada …)
const GUESS_BY_AREA = new Set(['yes', 'house', 'detached', 'semidetached_house', 'residential']);
function buildingHeight(t, area, seed) {
  const num = (v) => { const f = parseFloat(String(v || '').replace(',', '.')); return f > 0 ? f : 0; };
  let h = num(t.height) || num(t['building:height']);
  if (h) return h;
  const lv = num(t['building:levels']);
  if (lv) return lv * 3 + num(t['roof:levels']) * 2 + 1;
  if (!t.building || GUESS_BY_AREA.has(t.building)) return guessHeight(area, seed);
  return TYPE_HEIGHT[t.building] || 6;
}

// Höjd (väggarnas höjd i meter; taket läggs till av klienten) när OSM saknar höjduppgift –
// gissad från grundytan. I Sverige saknar de flesta hus höjd, och då blev allt 6 m (två våningar).
//   < 25 m²: förråd/friggebod · < 60 m²: garage, stuga, attefallshus
//   < 220 m²: villa – oftast en våning, ibland 1½–2 (slumpat men samma varje gång)
//   < 700 m²: radhuslänga, flerbostadshus, gård, skola · större: industri, handel, kvarter
function guessHeight(area, seed) {
  if (!(area > 0)) return 6;
  if (area < 25) return 2.6;
  if (area < 60) return 3;
  if (area < 220) {
    const r = Math.abs(Math.sin(seed * 12.9898) * 43758.5453) % 1;
    return r < 0.7 ? 3.3 : r < 0.9 ? 4.8 : 6;
  }
  if (area < 700) return 7;
  return 9;
}

// Grundyta i m² för en ring i tilekoordinater (0..4096) på zoomnivå BUILDING_Z
function ringArea(pts, ty) {
  const lat = tile2lat(ty + 0.5, BUILDING_Z) * Math.PI / 180;
  const m = 40075016.7 * Math.cos(lat) / (1 << BUILDING_Z) / 4096;     // meter per tileenhet
  let a = 0;
  const n = pts.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) a += pts[j * 2] * pts[i * 2 + 1] - pts[i * 2] * pts[j * 2 + 1];
  return Math.abs(a) / 2 * m * m;
}

// Vilka byggnader som får vara kvar: inte små hus (< SMALL_ON_ROAD m²) som en bilväg går rakt igenom
// eller vars mitt ligger på vägbanan. Gång/cykel, infarter (garage), järnväg och broar räknas inte.
const SMALL_ON_ROAD = 120;
function dropOnRoads(bs, roads, ty) {
  const lat = tile2lat(ty + 0.5, BUILDING_Z) * Math.PI / 180;
  const upm = 4096 / (40075016.7 * Math.cos(lat) / (1 << BUILDING_Z));      // tileenheter per meter
  const segs = [];
  for (const l of roads) {
    const c = l[0] & 15;
    if (c > 6 || (l[0] & 0x200)) continue;
    const hw = ROAD_W_M[c] / 2 * upm;
    for (let i = 1; i + 3 < l.length; i += 2) segs.push([l[i], l[i + 1], l[i + 2], l[i + 3], hw]);
  }
  const cross = (ax, ay, bx, by, cx, cy, dx, dy) => {
    const d = (bx - ax) * (dy - cy) - (by - ay) * (dx - cx);
    if (!d) return false;
    const u = ((cx - ax) * (dy - cy) - (cy - ay) * (dx - cx)) / d, v = ((cx - ax) * (by - ay) - (cy - ay) * (bx - ax)) / d;
    return u > 0 && u < 1 && v > 0 && v < 1;
  };
  return bs.map((b) => {
    const pts = b.slice(1), n = pts.length / 2;
    if (n < 3 || ringArea(pts, ty) >= SMALL_ON_ROAD) return true;
    let cx = 0, cy = 0, x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < n; i++) {
      const px = pts[i * 2], py = pts[i * 2 + 1];
      cx += px; cy += py; x0 = Math.min(x0, px); x1 = Math.max(x1, px); y0 = Math.min(y0, py); y1 = Math.max(y1, py);
    }
    cx /= n; cy /= n;
    for (const s of segs) {
      const pad = s[4] + 2;
      if (Math.max(s[0], s[2]) < x0 - pad || Math.min(s[0], s[2]) > x1 + pad || Math.max(s[1], s[3]) < y0 - pad || Math.min(s[1], s[3]) > y1 + pad) continue;
      // Husets mitt på vägbanan?
      const ex = s[2] - s[0], ey = s[3] - s[1], L2 = ex * ex + ey * ey || 1;
      const u = Math.max(0, Math.min(1, ((cx - s[0]) * ex + (cy - s[1]) * ey) / L2));
      if (Math.hypot(s[0] + ex * u - cx, s[1] + ey * u - cy) < s[4]) return false;
      // Minst två hörn inne på vägbanan (huset ligger delvis på vägen)?
      let inside = 0;
      for (let i = 0; i < n; i++) {
        const px = pts[i * 2], py = pts[i * 2 + 1];
        const w = Math.max(0, Math.min(1, ((px - s[0]) * ex + (py - s[1]) * ey) / L2));
        if (Math.hypot(s[0] + ex * w - px, s[1] + ey * w - py) < s[4] * 0.9 && ++inside >= 2) return false;
      }
      // Vägens mittlinje rakt genom huset (korsar två av väggarna)?
      let hits = 0;
      for (let i = 0, j = n - 1; i < n; j = i++) if (cross(s[0], s[1], s[2], s[3], pts[j * 2], pts[j * 2 + 1], pts[i * 2], pts[i * 2 + 1])) hits++;
      if (hits >= 2) return false;
    }
    return true;
  });
}

async function fetchBuildings(x, y, file) {
  const s = tile2lat(y + 1, BUILDING_Z), nLat = tile2lat(y, BUILDING_Z);
  const w = tile2lon(x, BUILDING_Z), e = tile2lon(x + 1, BUILDING_Z);
  const q = `[out:json][timeout:25];way["building"](${s},${w},${nLat},${e});out geom qt;`;
  // Prova Overpass-servrarna i tur och ordning (de publika servrarna är ibland överbelastade)
  let json = null, lastErr = null;
  for (const endpoint of OVERPASS_URLS) {
    try {
      const r = await upFetch(endpoint, {
        method: 'POST',
        headers: { 'User-Agent': USER_AGENT, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'data=' + encodeURIComponent(q),
        signal: AbortSignal.timeout(20000),
      });
      if (!r.ok) throw new Error('HTTP ' + r.status + ' från ' + endpoint);
      json = await r.json();
      break;
    } catch (e) { lastErr = e; }
  }
  if (!json) throw lastErr || new Error('Overpass svarade inte');
  const out = [];
  for (const el of json.elements || []) {
    if (!el.geometry || el.geometry.length < 4) continue;
    const t = el.tags || {};
    const ring = [];
    // Sista punkten upprepar den första – hoppa över den
    for (let i = 0; i < el.geometry.length - 1; i++) {
      const g = el.geometry[i];
      ring.push(Math.round((lon2tx(g.lon, BUILDING_Z) - x) * 4096));
      ring.push(Math.round((lat2ty(g.lat, BUILDING_Z) - y) * 4096));
    }
    const h = Math.min(buildingHeight(t, ringArea(ring, y), ring[0] * 7 + ring[1]), 300);
    out.push([Math.round(h * 10) / 10].concat(ring));
  }
  const buf = Buffer.from(JSON.stringify({ b: out }));
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.writeFile(file, buf);
  return buf;
}

// ---------------------------------------------------------------------------
// Byggnader från OpenFreeMap: färdiga vektortiles (OpenMapTiles-schemat, data från OpenStreetMap)
// med byggnadshöjder (render_height). Gratis, ingen nyckel. Tilens koordinater är redan 0..4096,
// precis som vårt eget format. Adressen till aktuell version läses från TileJSON och förnyas dagligen.
// ---------------------------------------------------------------------------
let ofmTiles = null, ofmTilesAt = 0;
async function ofmTileUrl(z, x, y) {
  if (!ofmTiles || Date.now() - ofmTilesAt > 24 * 3600 * 1000) {
    const r = await upFetch('https://tiles.openfreemap.org/planet', { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error('TileJSON HTTP ' + r.status);
    ofmTiles = (await r.json()).tiles[0];
    ofmTilesAt = Date.now();
  }
  return ofmTiles.replace('{z}', z).replace('{x}', x).replace('{y}', y);
}

// En z14-ruta från OpenFreeMap används till byggnader, vägar och skog. TV:n frågar efter alla tre för
// samma ruta inom några sekunder, så rutan hålls i minnet en stund och hämtas bara en gång.
const ofmMem = new Map();          // "x/y" -> { p: Promise<Buffer>, t }
const OFM_MEM_MS = 10 * 60 * 1000, OFM_MEM_MAX = 200;
function ofmTile(x, y) {
  const k = x + '/' + y, now = Date.now();
  const e = ofmMem.get(k);
  if (e && now - e.t < OFM_MEM_MS) { ofmMem.delete(k); ofmMem.set(k, e); return e.p; }      // LRU
  const p = (async () => {
    const r = await upFetch(await ofmTileUrl(BUILDING_Z, x, y), { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return Buffer.from(await r.arrayBuffer());
  })();
  p.catch(() => { if (ofmMem.get(k) && ofmMem.get(k).p === p) ofmMem.delete(k); });
  ofmMem.set(k, { p, t: now });
  while (ofmMem.size > OFM_MEM_MAX) ofmMem.delete(ofmMem.keys().next().value);
  return p;
}

// Innergårdar: varje hål fogas in i husets kontur med ett snitt där de är närmast varandra, så att huset
// fortfarande är en enda polygon (väggar, tak och krockar hos TV:n fungerar som vanligt). b = [höjd, x, y, …]
function cutYards(b, holes) {
  for (const q of holes.sort((p, r) => r.length - p.length).slice(0, 12)) {
    let bd = Infinity, bi = 1, bj = 0;
    for (let i = 1; i < b.length; i += 2) for (let j = 0; j < q.length; j += 2) {
      const d = (b[i] - q[j]) ** 2 + (b[i + 1] - q[j + 1]) ** 2;
      if (d < bd) { bd = d; bi = i; bj = j; }
    }
    b.splice(bi + 2, 0, ...q.slice(bj), ...q.slice(0, bj), q[bj], q[bj + 1], b[bi], b[bi + 1]);
  }
}
async function fetchBuildingsOFM(x, y, file) {
  const buf = await ofmTile(x, y);
  const layer = decodeMvt(buf, 'building');
  const out = [], real = new Set(), info = new Map(), yards = new Map();     // real = verklig höjd (inte gissad), info = färger/takform
  if (layer) {
    const sc = 4096 / layer.extent;
    for (const f of layer.features) {
      if (f.type !== 3 || f.props.hide_3d) continue;          // bara polygoner; hide_3d = ritas via sina delar
      // render_height = 5 är schemats standardvärde när OSM saknar höjd → gissa från grundytan
      const rh = +f.props.render_height || 5;
      let outer = null;
      for (const ring of f.rings) {
        if (ring.pts.length < 6) continue;
        if (ring.area <= 0) {                                    // hål: innergården i huset före (skärs in sist)
          const q = ring.pts.map((v) => Math.round(v * sc));
          if (outer && ringArea(q, y) >= 40) { const L = yards.get(outer); if (L) L.push(q); else yards.set(outer, [q]); }
          continue;
        }
        outer = null;
        // Byggnader nära kanten finns i flera tiles (buffert) – behåll den bara i tilen där mitten ligger
        let cx = 0, cy = 0; const n = ring.pts.length / 2;
        for (let i = 0; i < n; i++) { cx += ring.pts[i * 2]; cy += ring.pts[i * 2 + 1]; }
        cx = cx / n * sc; cy = cy / n * sc;
        if (cx < 0 || cy < 0 || cx >= 4096 || cy >= 4096) continue;
        const pp = ring.pts.map((v) => v * sc);
        const h = Math.min(rh === 5 ? guessHeight(ringArea(pp, y), Math.round(cx) * 7 + Math.round(cy)) : rh, 300);
        const pts = [Math.round(h * 10) / 10];
        for (let i = 0; i < ring.pts.length; i++) pts.push(Math.round(ring.pts[i] * sc));
        if (rh !== 5) real.add(pts);
        const col = cssHex(f.props.colour);
        if (col) info.set(pts, ['', col]);
        out.push(pts); outer = pts;
      }
    }
  }
  // Hus som saknas i OSM: Overtures maskinritade byggnader (Microsoft m.fl., från flygbilder) där inget
  // OSM-hus står. Går Overture inte att nå blir det bara OSM, och rutan sparas inte (nytt försök senare).
  // Overture har också byggnadstypen (kyrka, villa, garage …) för många OSM-hus: t = [[index, typ], …]
  let ov = null;
  try { ov = await overtureTile(x, y); } catch (e) { console.warn('Overture misslyckades', x, y, e.message); }
  const types = [];
  if (ov) {
    for (const [i, e] of matchOverture(out, ov.typed)) {
      if (e.cls) types.push([i, e.cls]);
      if (e.h > 0 && !real.has(out[i])) { out[i][0] = Math.round(Math.min(e.h, 300) * 10) / 10; real.add(out[i]); }
      if (e.x) { const o = info.get(out[i]); info.set(out[i], o ? [e.x[0], e.x[1] || o[1], e.x[2], e.x[3]] : e.x); }
    }
    for (const b of mergeML(out, ov.ml, y, real)) out.push(b);
  }
  // Små byggnader mitt på vägar finns inte i verkligheten (felritade, eller bilar/skuggor som Overtures
  // maskin tog för hus): ta bort dem. Typindexen räknas om.
  let roads = null;
  try { roads = await parseRoadsOFM(x, y); } catch (e) { /* inga vägar: behåll allt */ }
  if (roads) {
    const keep = dropOnRoads(out, roads, y), idx = new Map();
    const kept = [];
    out.forEach((b, i) => { if (keep[i]) { idx.set(i, kept.length); kept.push(b); } });
    out.length = 0; out.push(...kept);
    const t2 = types.filter((t) => idx.has(t[0])).map((t) => [idx.get(t[0]), t[1]]);
    types.length = 0; types.push(...t2);
  }
  // Verksamheter i husen (OSM-punkter: skola, sjukhus, kyrka, mack …): p = [[index, klass], …]
  const pois = poiInBuildings(out, decodeMvt(buf, 'poi'));
  // u = ett tecken per hus: markanvändningen där det står (versal, eller _ i stället för -, = husets höjd är verklig, inte gissad).
  // x = [[index, takform, fasadfärg, takfärg, fasadmaterial], …] för de hus som har sådana uppgifter.
  const u = landuseOf(out, decodeMvt(buf, 'landuse')).map((c, i) => (real.has(out[i]) ? (c === '-' ? '_' : c.toUpperCase()) : c)).join('');
  const xs = [];
  out.forEach((b, i) => { const e = info.get(b); if (e) xs.push([i, ...e]); });
  for (const b of out) if (yards.has(b)) cutYards(b, yards.get(b));
  const body = Buffer.from(JSON.stringify(Object.assign({ b: out, u }, types.length ? { t: types } : {}, pois.length ? { p: pois } : {}, xs.length ? { x: xs } : {})));
  return ov ? saveBuffer(file, body) : body;
}

// ---------------------------------------------------------------------------
// Overture Maps: byggnader som PMTiles (en fil med alla kartrutor, läses bitvis med Range-anrop).
// Ingen nyckel eller konto. Senaste utgåvan slås upp i Overtures STAC-katalog (en gång per dygn).
// ---------------------------------------------------------------------------
const OVT = { url: null, t: 0, head: {}, dirs: new Map() };
async function overtureUrl() {
  if (OVT.url && Date.now() - OVT.t < 24 * 3600 * 1000) return OVT.url;
  try {
    const r = await upFetch('https://stac.overturemaps.org/catalog.json', { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(10000) });
    const j = await r.json();
    const rel = (j.links || []).map((l) => (String(l.href).match(/\/(\d{4}-\d{2}-\d{2}\.\d+)\//) || [])[1]).filter(Boolean).sort().pop();
    if (!rel) throw new Error('ingen utgåva');
    const url = 'https://tiles.overturemaps.org/' + rel + '/buildings.pmtiles';
    if (url !== OVT.url) { OVT.head = {}; OVT.dirs.clear(); }
    OVT.url = url; OVT.t = Date.now();
  } catch (e) {
    if (!OVT.url) throw e;
    OVT.t = Date.now() - 23 * 3600 * 1000;        // behåll den gamla, försök igen om en timme
  }
  return OVT.url;
}
async function pmRange(url, off, len) {
  const r = await upFetch(url, { headers: { 'User-Agent': USER_AGENT, Range: `bytes=${off}-${off + len - 1}` }, signal: AbortSignal.timeout(15000) });
  if (r.status !== 206 && r.status !== 200) throw new Error('HTTP ' + r.status);
  return Buffer.from(await r.arrayBuffer());
}
function pmDir(buf) {
  let p = 0;
  const vi = () => { let r = 0, s = 1, b; do { b = buf[p++]; r += (b & 0x7f) * s; s *= 128; } while (b & 0x80); return r; };
  const n = vi(), e = [];
  let last = 0;
  for (let i = 0; i < n; i++) { last += vi(); e.push({ id: last, rl: 0, len: 0, off: 0 }); }
  for (const x of e) x.rl = vi();
  for (const x of e) x.len = vi();
  for (let i = 0; i < n; i++) { const v = vi(); e[i].off = v === 0 && i > 0 ? e[i - 1].off + e[i - 1].len : v - 1; }
  return e;
}
function pmTileId(z, x, y) {
  let acc = 0;
  for (let t = 0; t < z; t++) acc += 4 ** t;
  let d = 0, tx = x, ty = y;
  for (let s = (1 << z) / 2; s >= 1; s /= 2) {
    const rx = (tx & s) > 0 ? 1 : 0, ry = (ty & s) > 0 ? 1 : 0;
    d += s * s * ((3 * rx) ^ ry);
    if (ry === 0) { if (rx === 1) { tx = s - 1 - tx; ty = s - 1 - ty; } const t = tx; tx = ty; ty = t; }
  }
  return acc + d;
}
const pmUnzip = (b, c) => (c === 2 ? zlib.gunzipSync(b) : b);
async function pmTile(z, x, y, theme = 'buildings') {
  const url = (await overtureUrl()).replace('buildings.pmtiles', theme + '.pmtiles');
  if (!OVT.head[theme]) {
    const h = await pmRange(url, 0, 127);
    const u = (o) => Number(h.readBigUInt64LE(o));
    OVT.head[theme] = { rootOff: u(8), rootLen: u(16), leafOff: u(40), dataOff: u(56), ic: h[97], tc: h[98], maxz: h[101] };
  }
  const H = OVT.head[theme], id = pmTileId(z, x, y);
  const dir = async (off, len) => {
    const k = theme + off + '/' + len;
    let d = OVT.dirs.get(k);
    if (!d) {
      d = pmRange(url, off, len).then((b) => pmDir(pmUnzip(b, H.ic)));
      d.catch(() => OVT.dirs.delete(k));
      OVT.dirs.set(k, d);
      while (OVT.dirs.size > 64) OVT.dirs.delete(OVT.dirs.keys().next().value);
    } else { OVT.dirs.delete(k); OVT.dirs.set(k, d); }
    return d;
  };
  let d = await dir(H.rootOff, H.rootLen);
  for (let depth = 0; depth < 4; depth++) {
    let lo = 0, hi = d.length - 1, f = null;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (d[m].id <= id) { f = d[m]; lo = m + 1; } else hi = m - 1; }
    if (!f) return null;
    if (f.rl === 0) { d = await dir(H.leafOff + f.off, f.len); continue; }
    return id < f.id + f.rl ? pmUnzip(await pmRange(url, H.dataOff + f.off, f.len), H.tc) : null;
  }
  return null;
}
// Overtures byggnader i z14-rutan: ml = maskinritade (inte från OSM), typed = de som har en typ (class),
// båda som [{ pts (0..4096), cx, cy, h, cls }]
async function overtureTile(x, y) {
  const res = { ml: [], typed: [] };
  const buf = await pmTile(BUILDING_Z, x, y);
  if (!buf) return res;
  const layer = decodeMvt(buf, 'building');
  if (!layer) return res;
  const sc = 4096 / layer.extent;
  for (const f of layer.features) {
    if (f.type !== 3) continue;
    const src = String(f.props['@geometry_source'] || '') + String(f.props.sources || f.props['@sources'] || '');
    const osm = !src || /"planet"|openstreetmap/i.test(src);
    const P = f.props, cls = typeof P.class === 'string' ? P.class : SUBTYPE[P.subtype] || null;
    const fl = +P.num_floors || 0, h = +P.height || (fl > 0 ? fl * 3 + 0.8 : 0);
    const x = [SHAPE[P.roof_shape] || '', cssHex(P.facade_color), cssHex(P.roof_color), /^(brick|wood|metal|glass|concrete|plaster|stone)$/.test(P.facade_material) ? P.facade_material : ''];
    const inf = x.some(Boolean) ? x : null;
    if (osm && !cls && !h && !inf) continue;        // OSM-hus utan uppgifter: har vi redan
    for (const ring of f.rings) {
      if (ring.area <= 0 || ring.pts.length < 6) continue;
      let cx = 0, cy = 0; const n = ring.pts.length / 2;
      for (let i = 0; i < n; i++) { cx += ring.pts[i * 2]; cy += ring.pts[i * 2 + 1]; }
      cx = cx / n * sc; cy = cy / n * sc;
      if (cx < 0 || cy < 0 || cx >= 4096 || cy >= 4096) continue;
      const e = { pts: ring.pts.map((v) => Math.round(v * sc)), cx, cy, h, cls, x: inf };
      res.typed.push(e);
      if (!osm) res.ml.push(e);
    }
  }
  return res;
}
// POI-klasser (OpenMapTiles) som markeras på huset de står i. Andra (parkering, papperskorg, grind …) hoppas över.
const POI_KEEP = new Set(['hospital', 'school', 'college', 'place_of_worship', 'police', 'fire_station', 'town_hall', 'library',
  'museum', 'fuel', 'grocery', 'shop', 'restaurant', 'fast_food', 'cafe', 'bar', 'beer', 'lodging', 'pharmacy', 'railway', 'bank',
  'cinema', 'theatre', 'sports_centre', 'stadium', 'swimming_pool', 'post', 'clothing_store', 'hairdresser', 'car', 'bakery', 'ice_rink', 'ferry_terminal']);
// Viktigare klasser vinner när ett hus har flera punkter (köpcentrum med många butiker)
const POI_RANK = ['hospital', 'police', 'fire_station', 'railway', 'school', 'college', 'place_of_worship', 'town_hall', 'library', 'museum',
  'fuel', 'grocery', 'pharmacy', 'lodging', 'cinema', 'theatre', 'stadium', 'sports_centre', 'swimming_pool', 'ice_rink', 'ferry_terminal', 'bank', 'post'];
const poiRank = (c) => { const i = POI_RANK.indexOf(c); return i < 0 ? 99 : i; };
function poiInBuildings(bs, layer) {
  if (!layer || !bs.length) return [];
  const sc = 4096 / layer.extent, CELL = 256, grid = new Map();
  bs.forEach((b, i) => {
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    for (let k = 1; k < b.length; k += 2) { x0 = Math.min(x0, b[k]); x1 = Math.max(x1, b[k]); y0 = Math.min(y0, b[k + 1]); y1 = Math.max(y1, b[k + 1]); }
    for (let gx = Math.floor(x0 / CELL); gx <= Math.floor(x1 / CELL); gx++) for (let gy = Math.floor(y0 / CELL); gy <= Math.floor(y1 / CELL); gy++) {
      const key = gx * 100 + gy; if (!grid.has(key)) grid.set(key, []); grid.get(key).push(i);
    }
  });
  const best = new Map();
  for (const f of layer.features) {
    const c = f.props.class;
    if (f.type !== 1 || !POI_KEEP.has(c) || !f.rings[0]) continue;
    const px = f.rings[0].pts[0] * sc, py = f.rings[0].pts[1] * sc;
    for (const i of grid.get(Math.floor(px / CELL) * 100 + Math.floor(py / CELL)) || []) {
      if (!inRing(bs[i], px, py, 1)) continue;
      const cur = best.get(i);
      if (!cur || poiRank(c) < poiRank(cur[0])) best.set(i, [c, String(f.props.name || '').slice(0, 40)]);
      break;
    }
  }
  return [...best].map(([i, v]) => v[1] ? [i, v[0], v[1]] : [i, v[0]]);
}
// Företag och verksamheter med läge och namn (för dörrar och skyltar): OSM:s punkter plus Overture Places.
// { p: [[x, y, klass, namn, o], …] } i z14-rutans 0..4096; o = 1 för OSM (exakt läge), 0 för Overture (ofta bara adressen).
const POI_MORE = { office: 'office', dentist: 'clinic', doctors: 'clinic', clinic: 'clinic', veterinary: 'clinic', art_gallery: 'shop', alcohol_shop: 'shop',
  laundry: 'shop', music: 'shop', ice_cream: 'cafe', gym: 'office', jewelry: 'shop', butcher: 'grocery' };
// Overtures kategorier som har skylt mot gatan (konsulter, brevlådeföretag och liknande tas inte med)
const PLACE_CLASS = [
  [/fast_food/, 'fast_food'], [/restaurant|eatery|diner/, 'restaurant'], [/cafe|coffee|tea_room/, 'cafe'], [/bakery/, 'bakery'],
  [/^(bar|pub|dance_club|night_club|brewery|lounge)/, 'bar'], [/^(hotel|lodging|hostel|motel|inn)/, 'lodging'],
  [/pharmacy/, 'pharmacy'], [/^bank/, 'bank'], [/grocery|supermarket|food_and_beverage_store|convenience/, 'grocery'],
  [/fashion|apparel|shoe/, 'clothing_store'], [/beauty_service|hair|barber/, 'hairdresser'], [/movie_theater/, 'cinema'],
  [/auto_dealer|automotive_service|tire/, 'car'], [/_store$|^shopping$|^store$|art_gallery|_shop$/, 'shop'],
  [/dental|_clinic$|outpatient|optometr|eye_care|veterinar|animal_hosp/, 'clinic'], [/^gym$|fitness|real_estate|travel_service|wellness_service|printing/, 'office'],
];
const plain = (s) => String(s).toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N} ]/gu, '').replace(/\b(ab|hb|ltd|inc|gmbh|llc)\b/g, '').replace(/\s+/g, '');
async function handlePlaces(res, x, y) {
  const n = 1 << BUILDING_Z;
  if (x < 0 || y < 0 || x >= n || y >= n) return notFound(res);
  const file = path.join(CACHE_DIR, 'places1', String(BUILDING_Z), String(x), y + '.json');
  try { const b = await fs.promises.readFile(file); touch(file); return sendJson(res, 200, JSON.parse(b), 604800); } catch (e) { /* saknas */ }
  let p = inflight.get(file);
  if (!p) { p = fetchPlaces(x, y, file).finally(() => inflight.delete(file)); inflight.set(file, p); }
  try { sendJson(res, 200, await p, 3600); } catch (e) { sendJson(res, 503, { error: 'kunde inte hämta företag' }); }
}
async function fetchPlaces(x, y, file) {
  const out = [], upm = 4096 / (40075016.7 * Math.cos(tile2lat(y + 0.5, BUILDING_Z) * Math.PI / 180) / (1 << BUILDING_Z)), seen = [];
  const add = (px, py, c, name, o) => {
    name = String(name || '').trim().slice(0, 40);
    if (px < 0 || py < 0 || px >= 4096 || py >= 4096) return;
    // Samma företag en gång till i närheten (OSM och Overture, eller två register)
    const k = plain(name);
    if (k) {
      // Samma början inom 90 m, eller det ena namnet i det andra inom 40 m (MQ / MQ Marqet, Casablanca / Restaurang Casablanca)
      for (const [qx, qy, q] of seen) {
        const d = Math.hypot(qx - px, qy - py) / upm;
        if (d < 90 && q.slice(0, 9) === k.slice(0, 9)) return;
        if (d < 40 && (q.startsWith(k) || k.startsWith(q) || (Math.min(q.length, k.length) > 4 && (q.includes(k) || k.includes(q))))) return;
      }
      seen.push([px, py, k]);
    }
    out.push([Math.round(px), Math.round(py), c, name, o]);
  };
  const osm = decodeMvt(await ofmTile(x, y), 'poi');
  if (osm) for (const f of osm.features) {
    const c = POI_KEEP.has(f.props.class) ? f.props.class : POI_MORE[f.props.class], sc = 4096 / osm.extent;
    if (f.type === 1 && c && f.rings[0] && f.props.name) add(f.rings[0].pts[0] * sc, f.rings[0].pts[1] * sc, c, f.props.name, 1);
  }
  let ok = true;
  try {
    const buf = await pmTile(BUILDING_Z, x, y, 'places'), layer = buf && decodeMvt(buf, 'place'), sc = layer ? 4096 / layer.extent : 1;
    if (layer) for (const f of layer.features.filter((q) => +q.props.confidence >= 0.6).sort((a, b) => b.props.confidence - a.props.confidence)) {
      const P = f.props;
      if (f.type !== 1 || !f.rings[0] || /closed/.test(P.operating_status || '')) continue;
      let name = P['@name'];
      if (!name) try { name = JSON.parse(P.names).primary; } catch (e) { /* utan namn */ }
      const k = String(P.basic_category || ''), c = PLACE_CLASS.find((q) => q[0].test(k));
      if (name && c) add(f.rings[0].pts[0] * sc, f.rings[0].pts[1] * sc, c[1], name, 0);
    }
  } catch (e) { ok = false; console.warn('Overture Places misslyckades', x, y, e.message); }
  const body = { p: out };
  if (ok) await saveBuffer(file, Buffer.from(JSON.stringify(body)));
  return body;
}
// Uppgifter till våra OSM-hus: det närmaste Overture-huset vars yta innehåller vårt hus mitt (eller tvärtom)
const SUBTYPE = { residential: 'residential', commercial: 'commercial', industrial: 'industrial', outbuilding: 'outbuilding', education: 'school',
  medical: 'hospital', religious: 'religious', civic: 'civic', agricultural: 'agricultural', service: 'service', transportation: 'transportation', entertainment: 'public' };
const SHAPE = { gabled: 'g', saltbox: 'g', gambrel: 'g', mansard: 'h', hipped: 'h', half_hipped: 'h', pyramidal: 'h', flat: 'f', skillion: 'f' };
const CSS = { red: '#a8392c', white: '#efeee9', black: '#26272a', grey: '#8d8f91', gray: '#8d8f91', brown: '#6d4c37', yellow: '#dcc37a', green: '#6f8468', blue: '#6d8299', beige: '#d9cdb0', orange: '#c57a45', pink: '#d9a9a0', silver: '#b9bcbf', maroon: '#6b2b26', lightgrey: '#c4c5c6', lightgray: '#c4c5c6', darkgrey: '#5c5e60', darkgray: '#5c5e60', cream: '#eee5cc' };
function cssHex(v) {
  v = String(v || '').trim().toLowerCase();
  return /^#[0-9a-f]{6}$/.test(v) ? v : /^#[0-9a-f]{3}$/.test(v) ? '#' + v[1] + v[1] + v[2] + v[2] + v[3] + v[3] : CSS[v] || '';
}
function matchOverture(osm, typed) {
  const out = [], CELL = 200, grid = new Map(), key = (x, y) => Math.floor(x / CELL) * 100 + Math.floor(y / CELL);
  for (const t of typed) { const k = key(t.cx, t.cy); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(t); }
  for (let i = 0; i < osm.length; i++) {
    const b = osm[i], n = (b.length - 1) / 2;
    let cx = 0, cy = 0;
    for (let k = 1; k < b.length; k += 2) { cx += b[k]; cy += b[k + 1]; }
    cx /= n; cy /= n;
    let best = null, bd = 200 * 200;
    for (let gx = -1; gx <= 1; gx++) for (let gy = -1; gy <= 1; gy++) for (const t of grid.get(key(cx + gx * CELL, cy + gy * CELL)) || []) {
      const d = (t.cx - cx) ** 2 + (t.cy - cy) ** 2;
      if (d < bd && (inRing(t.pts, cx, cy) || inRing(b, t.cx, t.cy, 1))) { bd = d; best = t; }
    }
    if (best) out.push([i, best]);
  }
  return out;
}
// Markanvändningen under varje hus: s skola, h sjukhus, i industri, t handel, c kontor/kommersiellt, r bostäder, m militär, - okänt
const LANDUSE = [['s', /^(school|kindergarten|college|university)$/], ['h', /^hospital$/], ['i', /^(industrial|railway|quarry|garages)$/], ['t', /^retail$/], ['c', /^commercial$/], ['m', /^military$/], ['r', /^(residential|suburb|neighbourhood)$/]];
function landuseOf(bs, layer) {
  const sc = layer ? 4096 / layer.extent : 1, P = [];
  for (const f of layer ? layer.features : []) {
    const k = LANDUSE.findIndex((l) => l[1].test(f.props.class || ''));
    if (f.type !== 3 || k < 0) continue;
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    for (const g of f.rings) for (let i = 0; i < g.pts.length; i += 2) { x0 = Math.min(x0, g.pts[i]); x1 = Math.max(x1, g.pts[i]); y0 = Math.min(y0, g.pts[i + 1]); y1 = Math.max(y1, g.pts[i + 1]); }
    P.push({ k, f, x0, y0, x1, y1 });
  }
  P.sort((a, b) => a.k - b.k);
  return bs.map((b) => {
    const n = (b.length - 1) / 2;
    let x = 0, y = 0;
    for (let i = 1; i < b.length; i += 2) { x += b[i]; y += b[i + 1]; }
    x /= n * sc; y /= n * sc;
    for (const p of P) {
      if (x < p.x0 || x > p.x1 || y < p.y0 || y > p.y1) continue;
      let c = false;
      for (const g of p.f.rings) if (inRing(g.pts, x, y)) c = !c;
      if (c) return LANDUSE[p.k][0];
    }
    return '-';
  });
}
function inRing(pts, px, py, o = 0) {
  let c = false;
  for (let i = o, j = pts.length - 2; i < pts.length; j = i, i += 2) {
    const xi = pts[i], yi = pts[i + 1], xj = pts[j], yj = pts[j + 1];
    if ((yi > py) !== (yj > py) && px < (xj - xi) * (py - yi) / (yj - yi) + xi) c = !c;
  }
  return c;
}
// Maskinritade hus som inte krockar med något OSM-hus (OSM-data från OpenFreeMap kan vara nyare än
// Overtures, så ett hus kan finnas i båda). Format som OSM-husen: [höjd, x0, y0, …].
function mergeML(osm, ml, ty, real) {
  const CELL = 128, grid = new Map(), key = (i, j) => i * 65536 + j;
  for (const b of osm) {
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    for (let i = 1; i < b.length; i += 2) { x0 = Math.min(x0, b[i]); x1 = Math.max(x1, b[i]); y0 = Math.min(y0, b[i + 1]); y1 = Math.max(y1, b[i + 1]); }
    const e = { b, x0, y0, x1, y1 };
    for (let i = Math.floor(x0 / CELL); i <= Math.floor(x1 / CELL); i++) for (let j = Math.floor(y0 / CELL); j <= Math.floor(y1 / CELL); j++) {
      const k = key(i, j); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(e);
    }
  }
  const out = [];
  for (const m of ml) {
    let mx0 = 1e9, my0 = 1e9, mx1 = -1e9, my1 = -1e9;
    for (let i = 0; i < m.pts.length; i += 2) { mx0 = Math.min(mx0, m.pts[i]); mx1 = Math.max(mx1, m.pts[i]); my0 = Math.min(my0, m.pts[i + 1]); my1 = Math.max(my1, m.pts[i + 1]); }
    let hit = false;
    const seen = new Set();
    for (let i = Math.floor(mx0 / CELL); i <= Math.floor(mx1 / CELL) && !hit; i++) for (let j = Math.floor(my0 / CELL); j <= Math.floor(my1 / CELL) && !hit; j++) {
      for (const e of grid.get(key(i, j)) || []) {
        if (seen.has(e)) continue; seen.add(e);
        if (e.x1 < mx0 || e.x0 > mx1 || e.y1 < my0 || e.y0 > my1) continue;
        // Krock: maskinhusets mitt i OSM-huset, eller något OSM-hörn/OSM-mitt inne i maskinhuset
        if (inRing(e.b, m.cx, m.cy, 1)) { hit = true; break; }
        let ox = 0, oy = 0; const n = (e.b.length - 1) / 2;
        for (let k = 1; k < e.b.length; k += 2) { ox += e.b[k]; oy += e.b[k + 1]; if (!hit && inRing(m.pts, e.b[k], e.b[k + 1])) hit = true; }
        if (hit || inRing(m.pts, ox / n, oy / n)) { hit = true; break; }
      }
    }
    if (hit) continue;
    const h = m.h > 0 ? Math.min(m.h, 300) : guessHeight(ringArea(m.pts, ty), Math.round(m.cx) * 7 + Math.round(m.cy));
    const b = [Math.round(h * 10) / 10, ...m.pts];
    if (m.h > 0) real.add(b);
    out.push(b);
  }
  return out;
}

// Vägar från OpenFreeMap (lagret transportation, z14): ritas ovanpå flygbilderna i TV:n så att
// vägarna syns tydligt. Format: { r: [[kod, x0, y0, x1, y1, …], …] } i tile-koordinater 0..4096
// (med lite buffert utanför kanten). kod = klass | filer << 4 | enkelriktad << 8 | bro << 9 | layer << 10 (broar).
// Klass: 0 motorväg … 6 skogsbilväg, 7 gång/cykel, 8 järnväg, 9 infart. Filer 0 = okänt (TV:n väljer).
// Filantalet finns inte i OpenFreeMap: det hämtas från OpenStreetMap via Overpass (taggen lanes) för en
// större ruta (z12 = 16 vägtiles) och kopplas till närmaste väg med samma riktning.
const ROAD_CLASS = { motorway: 0, trunk: 1, primary: 2, secondary: 3, tertiary: 4, minor: 5, service: 5, track: 6, path: 7, rail: 8 };
async function fetchRoadsOFM(x, y) {
  const own = await parseRoadsOFM(x, y), out = await joinBridges(own, x, y);
  // Tunnlarna (t i svaret): hela från mynning till mynning, även genom flera rutor
  if (own.tun && own.tun.length) {
    const L = await joinBridges(own.tun, x, y, async (a, b) => (await parseRoadsOFM(a, b)).tun || [], 14);
    out.tun = [];
    for (const l of L) out.tun.push({ l, a: await tunnelEnd(l, x, y, 1), b: await tunnelEnd(l, x, y, l.length - 2) });
  }
  out.pass = own.pass;
  return out;
}

// Tunnelns ände vid index e i linjen l: 0 = den fortsätter i en annan tunnel (ingen mynning), annars vägen
// de närmaste 25 metrarna utanför mynningen, från den och utåt ([] = ingen väg hittad)
const tunKind = (l) => { const c = l[0] & 15; return c === 8 ? 2 : c === 7 || c === 9 ? 1 : 0; };
function lineDist(l, px, py) {
  let best = Infinity;
  for (let i = 1; i + 3 < l.length; i += 2) {
    const dx = l[i + 2] - l[i], dy = l[i + 3] - l[i + 1], q = dx * dx + dy * dy, t = q ? Math.max(0, Math.min(1, ((px - l[i]) * dx + (py - l[i + 1]) * dy) / q)) : 0;
    best = Math.min(best, Math.hypot(l[i] + dx * t - px, l[i + 1] + dy * t - py));
  }
  return best;
}
async function tunnelEnd(l, x, y, e) {
  const ox = Math.floor(l[e] / 4096), oy = Math.floor(l[e + 1] / 4096), upm = 4096 / (40075016.686 * Math.cos(tile2lat(y + 0.5, BUILDING_Z) * Math.PI / 180) / (1 << BUILDING_Z));
  let R;
  try { R = await parseRoadsOFM(x + ox, y + oy); } catch (err) { return []; }
  const L = [l[0]];                                              // tunneln i den rutans koordinater
  for (let i = 1; i < l.length; i += 2) L.push(l[i] - ox * 4096, l[i + 1] - oy * 4096);
  let px = L[e], py = L[e + 1];
  const kind = tunKind(l), q = e === 1 ? 3 : e - 2;
  for (const t of R.tun || []) {
    if (tunKind(t) !== kind || lineDist(t, px, py) > 3 * upm) continue;
    // Samma tunnel (hela biten ligger på vår linje)? Annars möter den en annan
    let off = 0;
    for (let i = 1; i < t.length; i += 2) if (t[i] >= 0 && t[i] <= 4096 && t[i + 1] >= 0 && t[i + 1] <= 4096) off = Math.max(off, lineDist(L, t[i], t[i + 1]));
    if (off > 3 * upm) return 0;
  }
  let ux = px - L[q], uy = py - L[q + 1], left = 25 * upm;
  const out = [], used = new Set();
  for (let step = 0; step < 4 && left > 0.5; step++) {
    let best = null, bs = 0.3;
    const un = Math.hypot(ux, uy) || 1;
    for (const r of R) {
      if (used.has(r) || tunKind(r) !== kind && !(kind < 2 && tunKind(r) < 2)) continue;
      const n = r.length;
      for (const rev of [0, 1]) {
        const i = rev ? n - 2 : 1, j = rev ? n - 4 : 3;
        if (Math.hypot(r[i] - px, r[i + 1] - py) > 2.5 * upm) continue;
        const vx = r[j] - r[i], vy = r[j + 1] - r[i + 1], c = (vx * ux + vy * uy) / un / (Math.hypot(vx, vy) || 1) + (tunKind(r) === kind ? 0.2 : 0);
        if (c > bs) { bs = c; best = [r, rev]; }
      }
    }
    if (!best) break;
    const [r, rev] = best, n = (r.length - 1) >> 1;
    used.add(r);
    for (let k = 1; k < n && left > 0.5; k++) {
      const i = 1 + (rev ? n - 1 - k : k) * 2, dx = r[i] - px, dy = r[i + 1] - py, d = Math.hypot(dx, dy);
      if (d < 0.5) continue;
      const f = Math.min(1, left / d);
      px += dx * f; py += dy * f; left -= d * f; ux = dx; uy = dy;
      out.push(Math.round((px + ox * 4096) * 10) / 10, Math.round((py + oy * 4096) * 10) / 10);
    }
  }
  return out;
}

async function parseRoadsOFM(x, y) {
  const buf = await ofmTile(x, y);
  const layer = decodeMvt(buf, 'transportation');
  const out = [], tun = [];
  if (layer) {
    const sc = 4096 / layer.extent;
    for (const f of layer.features) {
      if (f.type !== 2) continue;
      const pr = f.props;
      let c = ROAD_CLASS[pr.class];
      if (c === undefined) continue;
      if (pr.class === 'service' && (pr.service === 'parking_aisle' || pr.service === 'driveway')) c = 9;   // smala infarter
      if (pr.class === 'rail' && pr.subclass && pr.subclass !== 'rail') continue;
      const ow = pr.oneway === 1 || pr.oneway === -1 || pr.oneway === '1' || pr.oneway === '-1' ? 1 : 0;
      const br = pr.brunnel === 'bridge' ? 1 : 0;   // bro: TV:n lägger inte vägens höjd i marken under
      for (const line of f.rings) {
        if (line.pts.length < 4) continue;
        // layer (OSM): vilken bro som går överst där broar korsar varandra (0–7, bara för broar)
        const ly = br ? Math.max(0, Math.min(7, Math.round(+pr.layer || 0))) : 0;
        // (tunnlar: hur djupt ner, 1 = strax under marken)
        const deep = pr.brunnel === 'tunnel' ? Math.max(1, Math.min(7, Math.round(-pr.layer || 1))) : 0;
        const pts = [c | ow << 8 | br << 9 | (ly || deep) << 10];
        for (let i = 0; i < line.pts.length; i++) pts.push(Math.round(line.pts[i] * sc));
        if (pr.brunnel === 'tunnel') tun.push(pts); else out.push(pts);
      }
    }
  }
  return bridgeBeside(bridgeOverTunnels(out, tun, y), y);
}

// OSM kartlägger ofta en planskild korsning från andra hållet: vägen under är en kort "tunnel" och vägen
// över är vanlig väg. Höjddatan saknar broar, så utan bro skulle vägen över gå ned i svackan. Korta
// tunnlar (< 120 m) behålls som vanlig väg, och vägen över delas upp så att biten över tunneln blir bro.
const ROAD_W_M = [12, 10, 8, 7.5, 7, 5, 4, 2.5, 5, 3];
function bridgeOverTunnels(out, tun, y) {
  if (!tun.length) return out;
  const upm = 4096 / (40075016.686 * Math.cos(tile2lat(y + 0.5, BUILDING_Z) * Math.PI / 180) / (1 << BUILDING_Z));   // enheter per meter
  const len = (l) => { let s = 0; for (let i = 1; i + 3 < l.length; i += 2) s += Math.hypot(l[i + 2] - l[i], l[i + 3] - l[i + 1]); return s; };
  // Bitar som hänger ihop (OSM delar en tunnel där namn, filer m.m. byts) räknas som en tunnel
  const outside = (t) => [1, t.length - 2].some((i) => t[i] < 0 || t[i] > 4096 || t[i + 1] < 0 || t[i + 1] > 4096);
  const comp = tun.map((t, i) => i), root = (i) => { while (comp[i] !== i) i = comp[i]; return i; };
  tun.forEach((t, i) => tun.forEach((u, j) => {
    if (i !== j && tunKind(t) === tunKind(u) && [1, t.length - 2].some((e) => lineDist(u, t[e], t[e + 1]) < 2.5 * upm)) comp[root(i)] = root(j);
  }));
  const total = new Map(), cut = new Set();
  tun.forEach((t, i) => { const r = root(i); total.set(r, (total.get(r) || 0) + len(t)); if (outside(t)) cut.add(r); });
  const isPass = (i) => total.get(root(i)) < 50 * upm && !cut.has(root(i));
  const isShort = (i) => total.get(root(i)) < 120 * upm && !cut.has(root(i));
  const short = tun.filter((t, i) => isShort(i));
  const crossed = new Set();
  // Korta som går under en annan väg eller ett spår är vägportar: vägen ligger kvar i marken och den över blir bro.
  // Under 50 m är det en passage (genom ett hus): också vanlig väg, och huset får en öppning.
  // Resten blir rör. Långa gångtunnlar (stationsgångar) ritas inte.
  // Bron-biten i koden är satt så att joinBridges fogar ihop dem.
  const real = () => {
    const hit = new Set();
    tun.forEach((t, i) => { if (crossed.has(t) || isPass(i)) hit.add(root(i)); });
    const keep = tun.filter((t, i) => isShort(i) && hit.has(root(i)));
    return [keep, tun.filter((t, i) => !(isShort(i) && hit.has(root(i))) && (tunKind(t) !== 1 || isShort(i))).map((t) => [t[0] | 0x200, ...t.slice(1)])];
  };
  if (!short.length) { out.pass = []; out.tun = real()[1]; return out; }
  const res = [];
  for (const u of out) {
    const c = u[0] & 15;
    if ((u[0] & 0x200) || c === 7 || c === 9) { res.push(u); continue; }
    // Korsningar med korta tunnlar: [början, slut] längs linjen (enheter)
    const spans = [];
    let s0 = 0;
    for (let i = 1; i + 3 < u.length; i += 2) {
      const ax = u[i], ay = u[i + 1], bx = u[i + 2], by = u[i + 3], sl = Math.hypot(bx - ax, by - ay);
      for (const t of short) {
        for (let j = 1; j + 3 < t.length; j += 2) {
          const cx = t[j], cy = t[j + 1], dx = t[j + 2], dy = t[j + 3];
          const den = (bx - ax) * (dy - cy) - (by - ay) * (dx - cx);
          if (!den) continue;
          const p = ((cx - ax) * (dy - cy) - (cy - ay) * (dx - cx)) / den, q = ((cx - ax) * (by - ay) - (cy - ay) * (bx - ax)) / den;
          if (p < 0 || p > 1 || q < 0 || q > 1) continue;
          // Inte där vägen bara fortsätter i tunneln (korsningen i tunnelns ände)
          const ix = ax + p * (bx - ax), iy = ay + p * (by - ay), n = t.length;
          if (Math.hypot(ix - t[1], iy - t[2]) < 3 * upm || Math.hypot(ix - t[n - 2], iy - t[n - 1]) < 3 * upm) continue;
          const h = (ROAD_W_M[t[0] & 15] / 2 + 6) * upm;
          spans.push([s0 + p * sl - h, s0 + p * sl + h]); crossed.add(t);
        }
      }
      s0 += sl;
    }
    if (!spans.length) { res.push(u); continue; }
    spans.sort((a, b) => a[0] - b[0]);
    const m = [spans[0]];
    for (const sp of spans.slice(1)) { const last = m[m.length - 1]; if (sp[0] <= last[1]) last[1] = Math.max(last[1], sp[1]); else m.push(sp); }
    // Dela linjen vid spannens ändar
    let from = 0;
    for (const [a, b] of m) {
      if (a > from) { const p = cutLine(u, from, a); if (p) res.push(p); }
      const br = cutLine(u, Math.max(0, a), Math.min(s0, b));
      if (br) { br[0] |= 0x200; res.push(br); }
      from = Math.min(s0, b);
    }
    if (from < s0) { const p = cutLine(u, from, s0); if (p) res.push(p); }
  }
  const [keep, tubes] = real();
  for (const t of keep) res.push(t);
  res.tun = tubes;
  res.pass = keep;
  return res;
}

// Flerspårig järnväg: ofta är bara det ena spåret kartlagt som bro. Ett spår tätt bredvid (< 9 m) längs hela
// bron går över samma hinder och blir också bro – annars dyker det ner i vägporten.
function bridgeBeside(out, y) {
  const rail = (l) => (l[0] & 15) === 8, brs = out.filter((l) => rail(l) && (l[0] & 0x200));
  if (!brs.length) return out;
  const upm = 4096 / (40075016.686 * Math.cos(tile2lat(y + 0.5, BUILDING_Z) * Math.PI / 180) / (1 << BUILDING_Z));
  // Närmaste punkten på linjen: [avstånd, längd längs linjen]
  const near = (l, px, py) => {
    let best = [Infinity, 0], s = 0;
    for (let i = 1; i + 3 < l.length; i += 2) {
      const dx = l[i + 2] - l[i], dy = l[i + 3] - l[i + 1], sl = Math.hypot(dx, dy);
      if (!sl) continue;
      const t = Math.max(0, Math.min(1, ((px - l[i]) * dx + (py - l[i + 1]) * dy) / (sl * sl)));
      const d = Math.hypot(l[i] + dx * t - px, l[i + 1] + dy * t - py);
      if (d < best[0]) best = [d, s + t * sl];
      s += sl;
    }
    return best;
  };
  for (const b of brs) {
    const n = b.length, L = Math.hypot(b[n - 2] - b[1], b[n - 1] - b[2]);
    if (L < 3 * upm) continue;
    for (let k = out.length - 1; k >= 0; k--) {
      const u = out[k];
      if (!rail(u) || (u[0] & 0x200)) continue;
      const p = near(u, b[1], b[2]), q = near(u, b[n - 2], b[n - 1]), s0 = Math.min(p[1], q[1]), s1 = Math.max(p[1], q[1]);
      if (p[0] > 9 * upm || q[0] > 9 * upm || s1 - s0 < 0.7 * L || s1 - s0 > 1.4 * L) continue;
      const mid = cutLine(u, s0, s1);
      if (!mid) continue;
      mid[0] |= b[0] & 0x1e00;                    // bro och samma layer
      out.splice(k, 1, ...[cutLine(u, 0, s0), mid, cutLine(u, s1, Infinity)].filter(Boolean));
    }
  }
  return out;
}

// Delen av linjen l (kod, x0, y0, …) mellan längderna a och b (enheter), eller null om den är för kort
function cutLine(l, a, b) {
  if (b - a < 0.5) return null;
  const out = [l[0]];
  let s = 0;
  for (let i = 1; i + 3 < l.length; i += 2) {
    const ax = l[i], ay = l[i + 1], bx = l[i + 2], by = l[i + 3], sl = Math.hypot(bx - ax, by - ay);
    const e = s + sl;
    if (e >= a && s <= b && sl > 0) {
      const t0 = Math.max(0, (a - s) / sl), t1 = Math.min(1, (b - s) / sl);
      if (out.length === 1) out.push(Math.round(ax + (bx - ax) * t0), Math.round(ay + (by - ay) * t0));
      out.push(Math.round(ax + (bx - ax) * t1), Math.round(ay + (by - ay) * t1));
    }
    s = e;
  }
  return out.length >= 5 ? out : null;
}

// Vägar med filantal (OSM-taggen lanes) för en z12-ruta från Overpass. Sparas som
// { w: [[filer, enkelriktad, hastighet/10, belysning, x0, y0, …]] } i z12-tilekoordinater 0..16384.
// Belysning (OSM lit): 0 okänt, 1 ja, 2 nej. Hastighet 0 = okänd.
const LANE_Z = 12, LANE_U = 16384;
const laneJobs = new Map();
function laneTile(lx, ly) {
  const file = path.join(CACHE_DIR, 'lanes4', String(LANE_Z), String(lx), ly + '.json');
  let p = laneJobs.get(file);
  if (p) return p;
  p = fs.promises.readFile(file).then((b) => { touch(file); return JSON.parse(b); }, async () => {
    const f = failed.get(file);
    if (f && Date.now() - f < 10 * 60 * 1000) throw new Error('Overpass misslyckades nyss');
    try {
      const data = await overpassQueue(() => fetchLanes(lx, ly));
      await saveBuffer(file, Buffer.from(JSON.stringify(data)));
      return data;
    } catch (e) {
      failed.set(file, Date.now());
      // Förra formatet (utan trafikljus) duger så länge
      return fs.promises.readFile(file.replace('lanes4', 'lanes3')).then((b) => JSON.parse(b), () => { throw e; });
    }
  }).finally(() => setTimeout(() => laneJobs.delete(file), 1000));
  laneJobs.set(file, p);
  return p;
}
// maxspeed → km/h / 10 (0 = okänd). Sveriges zoner (SE:urban osv.) enligt standardgränserna.
function speedCode(v) {
  if (!v) return 0;
  const z = { 'SE:urban': 50, 'SE:rural': 70, 'SE:motorway': 110, 'SE:trunk': 90, 'SE:living_street': 7 }[v];
  const k = z || parseInt(v, 10);
  return k >= 5 && k <= 150 ? Math.max(1, Math.min(15, Math.round(k / 10))) : 0;
}
async function overpassAsk(q) {
  // overpass-api.de ber att automatiska anrop inte görs mot den publika servern – den hoppas över här
  let json = null, lastErr = null;
  for (const endpoint of OVERPASS_URLS.filter((u) => !u.includes('overpass-api.de'))) {
    try {
      const r = await upFetch(endpoint, {
        method: 'POST',
        headers: { 'User-Agent': USER_AGENT, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'data=' + encodeURIComponent(q),
        signal: AbortSignal.timeout(60000),
      });
      if (!r.ok) throw new Error('HTTP ' + r.status + ' från ' + endpoint);
      json = await r.json();
      break;
    } catch (e) { lastErr = e; }
  }
  if (!json) throw lastErr || new Error('Overpass svarade inte');
  return json;
}
async function fetchLanes(lx, ly) {
  const m = 0.002;      // lite marginal så att vägar vid kanten också kommer med
  const s = tile2lat(ly + 1, LANE_Z) - m, n = tile2lat(ly, LANE_Z) + m;
  const w = tile2lon(lx, LANE_Z) - m, e = tile2lon(lx + 1, LANE_Z) + m;
  // Vägar med filantal, hastighetsgräns eller uppgift om gatubelysning (samma anrop för alla tre)
  const bb = `(${s},${w},${n},${e})`;
  const q = `[out:json][timeout:50];(way["highway"]["lanes"]${bb};way["highway"]["maxspeed"]${bb};way["highway"]["lit"]${bb};node["entrance"]${bb};node["highway"="traffic_signals"]${bb};node["railway"="level_crossing"]${bb};);out tags geom qt;`;
  const json = await overpassAsk(q);
  const out = [], ent = [], sig = [];
  for (const el of json.elements || []) {
    const t = el.tags || {};
    if (el.type === 'node') {
      // Ingång: 1 = huvudingång, 2 = annan (trapphus m.m.); nöd- och serviceingångar hoppas över
      const pt = () => [Math.round((lon2tx(el.lon, LANE_Z) - lx) * LANE_U), Math.round((lat2ty(el.lat, LANE_Z) - ly) * LANE_U)];
      // Trafikljus (1), järnvägsövergång med bommar (2), med bara ljus (3), helt utan (4), okänt (5)
      if (t.highway === 'traffic_signals') { sig.push([...pt(), 1]); continue; }
      if (t.railway === 'level_crossing') {
        const b = t['crossing:barrier'], l = t['crossing:light'];
        sig.push([...pt(), b && b !== 'no' ? 2 : l === 'yes' ? 3 : b === 'no' || l === 'no' || t.crossing === 'uncontrolled' ? 4 : 5]);
        continue;
      }
      const e = t.entrance;
      if (!e || e === 'emergency' || e === 'service' || e === 'no') continue;
      ent.push([Math.round((lon2tx(el.lon, LANE_Z) - lx) * LANE_U), Math.round((lat2ty(el.lat, LANE_Z) - ly) * LANE_U), e === 'main' ? 1 : 2]);
      continue;
    }
    const lanes = Math.min(8, parseInt(t.lanes, 10) || 0);
    const spd = speedCode(t.maxspeed), lit = /^(yes|24\/7|automatic|limited|interval)$/.test(t.lit || '') ? 1 : t.lit === 'no' ? 2 : 0;
    if ((!lanes && !spd && !lit) || !el.geometry || el.geometry.length < 2) continue;
    const ow = t.oneway === 'yes' || t.oneway === '1' || t.oneway === '-1' || t.junction === 'roundabout'
      || (t.oneway !== 'no' && /^motorway/.test(t.highway)) ? 1 : 0;
    const pts = [lanes, ow, spd, lit];
    for (const g of el.geometry) {
      pts.push(Math.round((lon2tx(g.lon, LANE_Z) - lx) * LANE_U));
      pts.push(Math.round((lat2ty(g.lat, LANE_Z) - ly) * LANE_U));
    }
    out.push(pts);
  }
  return { w: out, e: ent, s: sig };
}

// Järnvägsstationer under marken i en z12-ruta: { p: perronger [[x, y, …]], e: uppgångar [[x, y, namn]],
// s: stationer [[x, y, namn]] } i samma koordinater som filantalen. TV:n bygger hallar och trappor (stations.js).
const stationJobs = new Map();
function stationTile(lx, ly) {
  const file = path.join(CACHE_DIR, 'stations1', String(LANE_Z), String(lx), ly + '.json');
  let p = stationJobs.get(file);
  if (p) return p;
  p = fs.promises.readFile(file).then((b) => { touch(file); return JSON.parse(b); }, async () => {
    const f = failed.get(file);
    if (f && Date.now() - f < 5 * 60 * 1000) throw new Error('Overpass misslyckades nyss');
    try {
      const data = await overpassQueue(() => fetchStations(lx, ly));
      await saveBuffer(file, Buffer.from(JSON.stringify(data)));
      return data;
    } catch (e) { failed.set(file, Date.now()); throw e; }
  }).finally(() => setTimeout(() => stationJobs.delete(file), 1000));
  stationJobs.set(file, p);
  return p;
}
async function fetchStations(lx, ly) {
  const m = 0.004, bb = `(${tile2lat(ly + 1, LANE_Z) - m},${tile2lon(lx, LANE_Z) - m},${tile2lat(ly, LANE_Z) + m},${tile2lon(lx + 1, LANE_Z) + m})`;
  const json = await overpassAsk(`[out:json][timeout:50];(way["railway"="platform"]${bb};relation["railway"="platform"]${bb};node["railway"~"^(station|halt)$"]${bb};node["railway"~"^(train_station_entrance|subway_entrance)$"]${bb};);out tags geom qt;`);
  const X = (lon) => Math.round((lon2tx(lon, LANE_Z) - lx) * LANE_U), Y = (lat) => Math.round((lat2ty(lat, LANE_Z) - ly) * LANE_U);
  const out = { p: [], e: [], s: [] };
  for (const el of json.elements || []) {
    const t = el.tags || {}, lvl = Math.min(parseFloat(t.layer) || 0, parseFloat(t.level) || 0);
    if (el.type === 'node') {
      const q = [X(el.lon), Y(el.lat), String(t.name || '').slice(0, 40)];
      if (/entrance/.test(t.railway)) { if (lvl >= 0) out.e.push(q); } else if (q[2] && t.station !== 'subway' && t.station !== 'light_rail') out.s.push(q);
      continue;
    }
    if (lvl >= 0 && t.location !== 'underground' && (!t.tunnel || t.tunnel === 'no')) continue;
    for (const g of el.type === 'way' ? [el.geometry] : (el.members || []).filter((q) => q.role !== 'inner').map((q) => q.geometry)) {
      const l = (g || []).filter(Boolean).flatMap((q) => [X(q.lon), Y(q.lat)]);
      if (l.length >= 4) out.p.push(l);
    }
  }
  return out;
}
async function handleStations(res, x, y) {
  const n = 1 << LANE_Z;
  if (x < 0 || y < 0 || x >= n || y >= n) return notFound(res);
  try { sendJson(res, 200, await stationTile(x, y), 604800); } catch (e) { sendJson(res, 503, { error: 'kunde inte hämta stationer' }); }
}

// Sätt filantal på OpenFreeMap-vägarna: varje delsträcka får filantalet från närmaste OSM-väg
// (inom ~7 m, ungefär samma riktning). Linjer delas där filantalet ändras.
function applyLanes(roads, lanes, x, y) {
  const lx = x >> 2, ly = y >> 2;
  const k = LANE_U / 4 / 4096;                                  // z14-enheter -> z12-enheter
  const ox = (x - lx * 4) * 4096 * k, oy = (y - ly * 4) * 4096 * k;
  const mpu = 40075016.7 * Math.cos(tile2lat(y + 0.5, BUILDING_Z) * Math.PI / 180) / (1 << LANE_Z) / LANE_U;   // meter per z12-enhet
  const maxD = 7 / mpu, CELL = 512;
  const grid = new Map();
  for (const wy of lanes.w) {
    for (let i = 4; i + 3 < wy.length; i += 2) {
      const ax = wy[i], ay = wy[i + 1], bx = wy[i + 2], by = wy[i + 3];
      const x0 = Math.floor((Math.min(ax, bx) - maxD) / CELL), x1 = Math.floor((Math.max(ax, bx) + maxD) / CELL);
      const y0 = Math.floor((Math.min(ay, by) - maxD) / CELL), y1 = Math.floor((Math.max(ay, by) + maxD) / CELL);
      if ((x1 - x0 + 1) * (y1 - y0 + 1) > 400) continue;
      const seg = [ax, ay, bx, by, wy[0], wy[1], wy[2], wy[3]];
      for (let gy = y0; gy <= y1; gy++) for (let gx = x0; gx <= x1; gx++) {
        const key = gx + ',' + gy;
        let a = grid.get(key);
        if (!a) grid.set(key, a = []);
        a.push(seg);
      }
    }
  }
  const lookup = (px, py, dx, dy) => {
    const a = grid.get(Math.floor(px / CELL) + ',' + Math.floor(py / CELL));
    if (!a) return null;
    const dl = Math.hypot(dx, dy) || 1;
    let best = null, bd = maxD * maxD;
    for (const s of a) {
      const sx = s[2] - s[0], sy = s[3] - s[1], sl2 = sx * sx + sy * sy || 1;
      if (Math.abs(sx * dx + sy * dy) / (Math.sqrt(sl2) * dl) < 0.8) continue;     // annan riktning
      const t = Math.max(0, Math.min(1, ((px - s[0]) * sx + (py - s[1]) * sy) / sl2));
      const ex = s[0] + sx * t - px, ey = s[1] + sy * t - py, d2 = ex * ex + ey * ey;
      if (d2 < bd) { bd = d2; best = s; }
    }
    return best;
  };
  const out = [];
  for (const l of roads) {
    const c = l[0] & 15;
    if (c > 5) { out.push(l); continue; }
    let cur = null, code = -1;
    for (let i = 1; i + 3 < l.length; i += 2) {
      const ax = ox + l[i] * k, ay = oy + l[i + 1] * k, bx = ox + l[i + 2] * k, by = oy + l[i + 3] * k;
      const s = lookup((ax + bx) / 2, (ay + by) / 2, bx - ax, by - ay);
      // Kod: … | belysning << 13 | hastighet/10 << 15 (se fetchLanes)
      const cd = s ? (c | s[4] << 4 | (s[5] | (l[0] >> 8 & 1)) << 8 | (l[0] & 0x1e00) | s[7] << 13 | s[6] << 15) : l[0];
      if (cd !== code) {
        if (cur) out.push(cur);
        cur = [cd, l[i], l[i + 1]];
        code = cd;
      }
      cur.push(l[i + 2], l[i + 3]);
    }
    if (cur) out.push(cur);
  }
  return out;
}

/*
 * Broar som korsar rutans kant är avklippta (vektorrutor klipps vid kanten + en liten marginal).
 * TV:n behöver hela bron – däckets höjd räknas från landfästena i båda ändar. Bitarna från
 * grannrutorna (åt de håll där en bro är avklippt, högst två varv) klipps exakt vid sina egna
 * kanter och fogas ihop med våra där ändpunkterna möts. Koordinaterna kan då hamna utanför 0..4096.
 */
async function joinBridges(roads, x, y, get = parseRoadsOFM, reach = 2) {
  const OUT = (v) => v < 0 || v > 4096;
  const cutDirs = (l) => {
    const dirs = [];
    for (const i of [1, l.length - 2]) {
      const px = l[i], py = l[i + 1];
      if (OUT(px) || OUT(py)) dirs.push([px < 0 ? -1 : px > 4096 ? 1 : 0, py < 0 ? -1 : py > 4096 ? 1 : 0]);
    }
    return dirs;
  };
  const mine = roads.filter((l) => (l[0] & 0x200) && cutDirs(l).length);
  if (!mine.length) return roads;
  // Bitar per ruta, exakt klippta vid rutans kant, i våra koordinater
  const pieces = [];
  const have = new Set();
  const addTile = (dx, dy, lines) => {
    have.add(dx + ',' + dy);
    for (const l of lines) {
      if (!(l[0] & 0x200)) continue;
      for (const pc of clipLine(l, 0, 0, 4096, 4096)) {
        const q = [l[0]];
        for (let i = 0; i < pc.length; i += 2) q.push(pc[i] + dx * 4096, pc[i + 1] + dy * 4096);
        pieces.push(q);
      }
    }
  };
  addTile(0, 0, roads);
  let want = [];
  for (const l of mine) for (const d of cutDirs(l)) want.push(d);
  for (let round = 0; round < reach && want.length; round++) {
    const next = [];
    for (const [dx, dy] of want) {
      if (have.has(dx + ',' + dy) || Math.abs(dx) > reach || Math.abs(dy) > reach) continue;
      have.add(dx + ',' + dy);
      try {
        const nl = await get(x + dx, y + dy);
        addTile(dx, dy, nl);
        for (const l of nl) if (l[0] & 0x200) for (const d of cutDirs(l)) next.push([dx + d[0], dy + d[1]]);
      } catch (e) { /* grannen gick inte att hämta: bron blir avklippt */ }
    }
    want = next;
  }
  // Foga ihop bitar vars ändar möts (samma klass)
  const near = (ax, ay, bx, by) => Math.abs(ax - bx) < 1.5 && Math.abs(ay - by) < 1.5;
  // Bara där exakt två ändar möts: vid en förgrening (en ramp som lämnar bron) skulle valet av gren annars
  // bero på i vilken ordning bitarna kom – och bli olika i grannrutorna, så att samma bro fick olika form
  // och höjd i olika rutor (broar som gick in i varandra). Grenarna blir egna broar (TV:n fäster dem).
  const deg = (px, py, cls) => {
    let k = 0;
    for (const p of pieces) {
      if ((p[0] & 15) !== cls) continue;
      if (near(px, py, p[1], p[2])) k++;
      if (near(px, py, p[p.length - 2], p[p.length - 1])) k++;
    }
    return k;
  };
  const used = new Uint8Array(pieces.length);
  const chains = [];
  for (let i = 0; i < pieces.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    let c = pieces[i].slice();
    let grew = true;
    while (grew) {
      grew = false;
      for (let j = 0; j < pieces.length; j++) {
        if (used[j] || (pieces[j][0] & 15) !== (c[0] & 15)) continue;
        const p = pieces[j], n = p.length;
        const cx0 = c[1], cy0 = c[2], cx1 = c[c.length - 2], cy1 = c[c.length - 1], cls = c[0] & 15;
        const ok1 = deg(cx1, cy1, cls) === 2, ok0 = deg(cx0, cy0, cls) === 2;
        const rev = (a) => { const o = [a[0]]; for (let k = a.length - 2; k >= 1; k -= 2) o.push(a[k], a[k + 1]); return o; };
        let add = null, front = false;
        if (ok1 && near(cx1, cy1, p[1], p[2])) add = p;
        else if (ok1 && near(cx1, cy1, p[n - 2], p[n - 1])) add = rev(p);
        else if (ok0 && near(cx0, cy0, p[n - 2], p[n - 1])) { add = p; front = true; }
        else if (ok0 && near(cx0, cy0, p[1], p[2])) { add = rev(p); front = true; }
        if (!add) continue;
        // Inte tvärt tillbaka (två spår som möts i en växel är inte en slinga)
        const na = add.length, ux = front ? add[na - 2] - add[na - 4] : cx1 - c[c.length - 4], uy = front ? add[na - 1] - add[na - 3] : cy1 - c[c.length - 3];
        const vx = front ? c[3] - cx0 : add[3] - add[1], vy = front ? c[4] - cy0 : add[4] - add[2];
        if (ux * vx + uy * vy < 0) continue;
        used[j] = 1; grew = true;
        c = front ? [c[0], ...add.slice(1, add.length - 2), ...c.slice(1)] : [...c, ...add.slice(3)];
      }
    }
    chains.push(c);
  }
  // Behåll kedjor som berör vår ruta (med marginal); byt ut våra avklippta broar mot dem
  const touches = (c) => { for (let i = 1; i < c.length; i += 2) if (c[i] > -80 && c[i] < 4176 && c[i + 1] > -80 && c[i + 1] < 4176) return true; return false; };
  const keep = roads.filter((l) => !(l[0] & 0x200));
  for (const c of chains) if (touches(c) && c.length >= 5) keep.push(c.map((v, i) => (i ? Math.round(v) : v)));
  return keep;
}

// Klipp en linje [kod, x0, y0, …] mot rektangeln: lista av bitar [x0, y0, x1, y1, …]
function clipLine(l, x0, y0, x1, y1) {
  const out = [];
  let cur = null;
  for (let i = 1; i + 3 < l.length; i += 2) {
    let ax = l[i], ay = l[i + 1], bx = l[i + 2], by = l[i + 3];
    let t0 = 0, t1 = 1;
    const dx = bx - ax, dy = by - ay;
    let ok = true;
    for (const [p, q] of [[-dx, ax - x0], [dx, x1 - ax], [-dy, ay - y0], [dy, y1 - ay]]) {
      if (p === 0) { if (q < 0) { ok = false; break; } continue; }
      const r = q / p;
      if (p < 0) { if (r > t1) { ok = false; break; } if (r > t0) t0 = r; }
      else { if (r < t0) { ok = false; break; } if (r < t1) t1 = r; }
    }
    if (!ok) { if (cur) { out.push(cur); cur = null; } continue; }
    const sx = ax + dx * t0, sy = ay + dy * t0, ex = ax + dx * t1, ey = ay + dy * t1;
    if (!cur || t0 > 0) { if (cur) out.push(cur); cur = [sx, sy]; }
    cur.push(ex, ey);
    if (t1 < 1) { out.push(cur); cur = null; }
  }
  if (cur) out.push(cur);
  return out.filter((c) => c.length >= 4);
}

// Vattenytor från OpenFreeMap (lagret water = OSM:s hav, sjöar, åar, dammar), z14. Format: en lista per
// yta med dess ringar [[x0, y0, x1, y1, …], …] i 0..4096 (hål ingår; udda–jämn-regeln per yta).
async function parseWaterOFM(x, y) {
  const layer = decodeMvt(await ofmTile(x, y), 'water');
  const out = [];
  if (!layer) return out;
  const sc = 4096 / layer.extent;
  for (const f of layer.features) {
    const pr = f.props;
    if (f.type !== 3 || pr.class === 'swimming_pool' || pr.brunnel === 'tunnel' || pr.intermittent === 1) continue;
    const rings = [];
    for (const ring of f.rings) if (ring.pts.length >= 6) rings.push(ring.pts.map((v) => Math.round(v * sc)));
    if (rings.length) out.push(rings);
  }
  return out;
}

async function fetchRoads(x, y, file) {
  const ofm = fetchRoadsOFM(x, y);
  // Filantalet: vänta högst 3 s (Overpass kan vara långsam). Hinns det inte skickas vägarna utan –
  // hämtningen fortsätter ändå och finns i cachen till nästa gång.
  let timer;
  const lanes = await Promise.race([
    laneTile(x >> 2, y >> 2).catch((e) => { console.warn('Filantal misslyckades', x >> 2, y >> 2, e.message); return null; }),
    new Promise((r) => { timer = setTimeout(() => r(null), 3000); }),
  ]);
  clearTimeout(timer);
  let roads = await ofm;
  const tubes = roads.tun, pass = roads.pass;
  if (lanes) roads = applyLanes(roads, lanes, x, y);
  // Breda vägar först, så att smalare ritas ovanpå (korsningar ser då rätt ut)
  roads.sort((a, b) => (a[0] & 15) - (b[0] & 15));
  // w: vattenytor (hav, sjöar, åar) ur samma ruta – TV:n använder dem i stället för att gissa vatten ur höjden
  let water = null;
  try { water = await parseWaterOFM(x, y); } catch (e) { /* då gissar TV:n som förut */ }
  const body = { r: roads };
  if (water) body.w = water;
  if (tubes && tubes.length) body.t = tubes;
  if (pass && pass.length) body.g = pass;      // vägportar: husen ovanför får en öppning
  if (!lanes) body.p = 1;   // p: filantal saknas än
  const buf = Buffer.from(JSON.stringify(body));
  if (lanes) await saveBuffer(file, buf);
  return { buf, partial: !lanes };
}

// Ingångar (OSM entrance) för en z12-ruta: { e: [[x, y, typ]] } i z12-tilekoordinater 0..16384.
// Kommer från samma Overpass-anrop som filantalen (ingen extra trafik).
async function handleEntrances(res, x, y) {
  const n = 1 << LANE_Z;
  if (x < 0 || y < 0 || x >= n || y >= n) return notFound(res);
  try {
    const d = await laneTile(x, y);
    sendJson(res, 200, { e: d.e || [] }, 604800);
  } catch (e) { sendJson(res, 503, { error: 'kunde inte hämta ingångar' }); }
}
// Trafikljus och järnvägsövergångar (OSM) för en z12-ruta: { s: [[x, y, typ]] }, typ enligt fetchLanes.
async function handleSignals(res, x, y) {
  const n = 1 << LANE_Z;
  if (x < 0 || y < 0 || x >= n || y >= n) return notFound(res);
  try {
    const d = await laneTile(x, y);
    if (!d.s) throw new Error('gammalt format');
    sendJson(res, 200, { s: d.s }, 604800);
  } catch (e) { sendJson(res, 503, { error: 'kunde inte hämta trafikljus' }); }
}
async function handleRoads(res, x, y) {
  const n = 1 << BUILDING_Z;
  if (x < 0 || y < 0 || x >= n || y >= n) return notFound(res);
  const file = path.join(CACHE_DIR, 'roads11', String(BUILDING_Z), String(x), y + '.json');
  try {
    const data = await fs.promises.readFile(file);
    touch(file);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=604800' });
    return res.end(data);
  } catch (e) { /* inte i cache */ }
  const f = failed.get(file);
  if (f && Date.now() - f < 5 * 60 * 1000) return sendJson(res, 503, { error: 'tillfälligt fel' });
  let p = inflight.get(file);
  if (!p) {
    p = fetchRoads(x, y, file).finally(() => inflight.delete(file));
    inflight.set(file, p);
  }
  try {
    const { buf, partial } = await p;
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': partial ? 'no-store' : 'public, max-age=604800' });
    res.end(buf);
  } catch (e) {
    failed.set(file, Date.now());
    console.warn('Vägar misslyckades', x, y, e.message);
    sendJson(res, 503, { error: 'kunde inte hämta vägar' });
  }
}

// Skogsytor från OpenFreeMap (lagret landcover, klass wood = OSM landuse=forest / natural=wood), z14.
// Trädhöjdskartan missar en del skog (ung skog, moln i flygbilderna, äldre bilder), så TV:n fyller
// skogsytorna med träd där kartan saknar dem. Format: { w: [[x0, y0, x1, y1, …], …] } i 0..4096 –
// alla ringar (även hål) i samma lista; TV:n använder udda–jämn-regeln.
async function fetchWood(x, y, file) {
  const buf = await ofmTile(x, y);
  const layer = decodeMvt(buf, 'landcover');
  const out = [];
  if (layer) {
    const sc = 4096 / layer.extent;
    for (const f of layer.features) {
      if (f.type !== 3 || f.props.class !== 'wood') continue;
      for (const ring of f.rings) {
        if (ring.pts.length < 6) continue;
        out.push(ring.pts.map((v) => Math.round(v * sc)));
      }
    }
  }
  return saveBuffer(file, Buffer.from(JSON.stringify({ w: out })));
}

// Platser där fordon står (för moddar, t.ex. fordon): OpenFreeMap z14. Format, i tile-koordinater 0..4096:
// { a: [[typ, x0, y0, x1, y1, …]] ytor: typ 0 = plattan på en flygplats (apron), 1 = helikopterplatta,
//   h: [[x, y]] helikopterplattor som punkter, p: [[x, y]] parkeringar (punkt), s: [[x0, y0, …]] gångar på
//   parkeringar (parking_aisle) }
async function fetchSpots(x, y, file) {
  const buf = await ofmTile(x, y);
  const out = { a: [], h: [], p: [], s: [] };
  const each = (name, fn) => { const L = decodeMvt(buf, name); if (L) { const sc = 4096 / L.extent; for (const f of L.features) fn(f, sc); } };
  const pts = (r, sc) => r.pts.map((v) => Math.round(v * sc));
  each('aeroway', (f, sc) => {
    const c = f.props.class, heli = c === 'helipad' || c === 'heliport';
    if (f.type === 3 && (c === 'apron' || heli)) { for (const r of f.rings) if (r.area > 0 || f.rings.length === 1) out.a.push([heli ? 1 : 0, ...pts(r, sc)]); }
    else if (f.type === 1 && heli) for (const r of f.rings) out.h.push(pts(r, sc).slice(0, 2));
  });
  each('poi', (f, sc) => { if (f.type === 1 && (f.props.class === 'parking' || f.props.subclass === 'parking')) for (const r of f.rings) out.p.push(pts(r, sc).slice(0, 2)); });
  each('transportation', (f, sc) => { if (f.type === 2 && f.props.service === 'parking_aisle') for (const r of f.rings) out.s.push(pts(r, sc)); });
  return saveBuffer(file, Buffer.from(JSON.stringify(out)));
}

// En z14-tile som JSON, cachad på disk (skog, platser)
async function handleTileJson(res, x, y, dir, fetcher, what) {
  const n = 1 << BUILDING_Z;
  if (x < 0 || y < 0 || x >= n || y >= n) return notFound(res);
  const file = path.join(CACHE_DIR, dir, String(BUILDING_Z), String(x), y + '.json');
  try {
    const data = await fs.promises.readFile(file);
    touch(file);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=604800' });
    return res.end(data);
  } catch (e) { /* inte i cache */ }
  const f = failed.get(file);
  if (f && Date.now() - f < 5 * 60 * 1000) return sendJson(res, 503, { error: 'tillfälligt fel' });
  let p = inflight.get(file);
  if (!p) { p = fetcher(x, y, file).finally(() => inflight.delete(file)); inflight.set(file, p); }
  try {
    const buf = await p;
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=604800' });
    res.end(buf);
  } catch (e) {
    failed.set(file, Date.now());
    console.warn(what + ' misslyckades', x, y, e.message);
    sendJson(res, 503, { error: 'kunde inte hämta ' + what.toLowerCase() });
  }
}

async function handleWood(res, x, y) {
  const n = 1 << BUILDING_Z;
  if (x < 0 || y < 0 || x >= n || y >= n) return notFound(res);
  const file = path.join(CACHE_DIR, 'wood1', String(BUILDING_Z), String(x), y + '.json');
  try {
    const data = await fs.promises.readFile(file);
    touch(file);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=604800' });
    return res.end(data);
  } catch (e) { /* inte i cache */ }
  const f = failed.get(file);
  if (f && Date.now() - f < 5 * 60 * 1000) return sendJson(res, 503, { error: 'tillfälligt fel' });
  let p = inflight.get(file);
  if (!p) {
    p = fetchWood(x, y, file).finally(() => inflight.delete(file));
    inflight.set(file, p);
  }
  try {
    const buf = await p;
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=604800' });
    res.end(buf);
  } catch (e) {
    failed.set(file, Date.now());
    console.warn('Skog misslyckades', x, y, e.message);
    sendJson(res, 503, { error: 'kunde inte hämta skog' });
  }
}

// Ljus på långt håll (natt): punkter utströdda i bebyggelse, från OpenFreeMap z10 (en tile ~22 km).
// Bebyggelseytor (bostäder, centrum, handel, industri) fylls med ett jitterrutnät; orter som saknar
// ytor (byar, småorter) får en liten klunga runt ortspunkten. Inga riktiga byggnader behövs – TV:n
// ritar bara en lysande prick per punkt. Format: { p: [x0, y0, x1, y1, …] } i tile-koordinater 0..4096.
const LIGHT_Z = 10;
const LIGHT_SPACING = { residential: 55, commercial: 40, retail: 40, industrial: 80, hospital: 45, school: 70 };   // meter
async function fetchLights(x, y, file) {
  const r = await upFetch(await ofmTileUrl(LIGHT_Z, x, y), { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  const mPerU = 40075016.7 * Math.cos(tile2lat(y + 0.5, LIGHT_Z) * Math.PI / 180) / (1 << LIGHT_Z) / 4096;
  let seed = (x * 73856093) ^ (y * 19349663);
  const rnd = () => { seed = (seed * 1664525 + 1013904223) | 0; return ((seed >>> 0) % 100000) / 100000; };
  const out = [];
  const land = decodeMvt(buf, 'landuse');
  if (land) {
    const sc = 4096 / land.extent;
    for (const f of land.features) {
      if (f.type !== 3) continue;
      const sp = LIGHT_SPACING[f.props.class];
      if (!sp) continue;
      const step = sp / mPerU / sc;                                   // i lagrets enheter
      const rings = f.rings.filter((g) => g.pts.length >= 6);
      if (!rings.length) continue;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const g of rings) for (let i = 0; i < g.pts.length; i += 2) {
        const px = g.pts[i], py = g.pts[i + 1];
        if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py;
      }
      x0 = Math.max(x0, 0); y0 = Math.max(y0, 0); x1 = Math.min(x1, land.extent); y1 = Math.min(y1, land.extent);
      if ((x1 - x0) / step * (y1 - y0) / step > 400000) continue;
      // Udda–jämn-regeln över alla ringar (hål blir rätt), en rad i taget
      for (let gy = y0 + step / 2; gy < y1; gy += step) {
        const xs = [];
        for (const g of rings) {
          const q = g.pts, n = q.length / 2;
          for (let i = 0, j = n - 1; i < n; j = i++) {
            const ay = q[j * 2 + 1], by = q[i * 2 + 1];
            if ((ay > gy) !== (by > gy)) xs.push(q[j * 2] + (gy - ay) / (by - ay) * (q[i * 2] - q[j * 2]));
          }
        }
        xs.sort((a, b) => a - b);
        for (let k = 0; k + 1 < xs.length; k += 2) {
          for (let gx = Math.ceil((xs[k] - x0) / step) * step + x0; gx < xs[k + 1]; gx += step) {
            if (rnd() < 0.25) continue;                                 // glesare och ojämnare
            out.push(Math.round((gx + (rnd() - 0.5) * step) * sc), Math.round((gy + (rnd() - 0.5) * step) * sc));
          }
        }
      }
    }
  }
  // Byar och småorter: en klunga runt ortspunkten (tätorter har redan ytor ovan)
  const place = decodeMvt(buf, 'place');
  const CLUSTER = { village: [40, 350], hamlet: [10, 150], suburb: [30, 400], neighbourhood: [15, 200] };
  if (place) {
    const sc = 4096 / place.extent;
    for (const f of place.features) {
      const c = CLUSTER[f.props.class];
      if (!c || !f.rings.length || f.rings[0].pts.length < 2) continue;
      const px = f.rings[0].pts[0] * sc, py = f.rings[0].pts[1] * sc, rad = c[1] / mPerU;
      for (let i = 0; i < c[0]; i++) {
        const a = rnd() * Math.PI * 2, d = Math.sqrt(rnd()) * rad;
        out.push(Math.round(px + Math.cos(a) * d), Math.round(py + Math.sin(a) * d));
      }
    }
  }
  const res = [];
  for (let i = 0; i < out.length; i += 2) if (out[i] >= 0 && out[i] < 4096 && out[i + 1] >= 0 && out[i + 1] < 4096) res.push(out[i], out[i + 1]);
  return saveBuffer(file, Buffer.from(JSON.stringify({ p: res })));
}

async function handleLights(res, x, y) {
  const n = 1 << LIGHT_Z;
  if (x < 0 || y < 0 || x >= n || y >= n) return notFound(res);
  const file = path.join(CACHE_DIR, 'lights1', String(LIGHT_Z), String(x), y + '.json');
  try {
    const data = await fs.promises.readFile(file);
    touch(file);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=604800' });
    return res.end(data);
  } catch (e) { /* inte i cache */ }
  const f = failed.get(file);
  if (f && Date.now() - f < 5 * 60 * 1000) return sendJson(res, 503, { error: 'tillfälligt fel' });
  let p = inflight.get(file);
  if (!p) {
    p = fetchLights(x, y, file).finally(() => inflight.delete(file));
    inflight.set(file, p);
  }
  try {
    const buf = await p;
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=604800' });
    res.end(buf);
  } catch (e) {
    failed.set(file, Date.now());
    console.warn('Ljus misslyckades', x, y, e.message);
    sendJson(res, 503, { error: 'kunde inte hämta ljus' });
  }
}

// Minimal avkodare för Mapbox Vector Tiles (protobuf). Läser bara ett lager:
// features med typ, egenskaper och polygonringar (med signerad area: > 0 = yttre ring).
function decodeMvt(buf, wantLayer) {
  let pos = 0;
  const varint = () => {
    let r = 0, s = 0, b;
    do { b = buf[pos++]; r += (b & 0x7f) * Math.pow(2, s); s += 7; } while (b & 0x80);
    return r;
  };
  const skip = (wt) => {
    if (wt === 0) varint();
    else if (wt === 1) pos += 8;
    else if (wt === 2) { const l = varint(); pos += l; }
    else if (wt === 5) pos += 4;
    else throw new Error('okänd wiretype ' + wt);
  };
  const packed = (end) => { const a = []; while (pos < end) a.push(varint()); return a; };
  const zz = (n) => (n % 2 ? -(n + 1) / 2 : n / 2);

  while (pos < buf.length) {
    const tag = varint(), field = Math.floor(tag / 8), wt = tag & 7;
    if (field !== 3 || wt !== 2) { skip(wt); continue; }
    const lend = varint() + pos;
    let name = '', extent = 4096;
    const keys = [], values = [], rawFeatures = [];
    while (pos < lend) {
      const t = varint(), f = Math.floor(t / 8), w = t & 7;
      if (f === 1 && w === 2) { const l = varint(); name = buf.toString('utf8', pos, pos + l); pos += l; }
      else if (f === 2 && w === 2) { const l = varint(); rawFeatures.push([pos, pos + l]); pos += l; }
      else if (f === 3 && w === 2) { const l = varint(); keys.push(buf.toString('utf8', pos, pos + l)); pos += l; }
      else if (f === 4 && w === 2) {
        const vend = varint() + pos; let v = null;
        while (pos < vend) {
          const vt = varint(), vf = Math.floor(vt / 8), vw = vt & 7;
          if (vf === 1) { const l = varint(); v = buf.toString('utf8', pos, pos + l); pos += l; }
          else if (vf === 2) { v = buf.readFloatLE(pos); pos += 4; }
          else if (vf === 3) { v = buf.readDoubleLE(pos); pos += 8; }
          else if (vf === 4 || vf === 5) v = varint();
          else if (vf === 6) v = zz(varint());
          else if (vf === 7) v = !!varint();
          else skip(vw);
        }
        values.push(v);
      }
      else if (f === 5 && w === 0) extent = varint();
      else skip(w);
    }
    if (name !== wantLayer) { pos = lend; continue; }

    const features = [];
    for (const [fs0, fe] of rawFeatures) {
      pos = fs0;
      let type = 0, tags = [], geom = [];
      while (pos < fe) {
        const t = varint(), f = Math.floor(t / 8), w = t & 7;
        if (f === 2 && w === 2) { const l = varint(); tags = packed(pos + l); }
        else if (f === 3 && w === 0) type = varint();
        else if (f === 4 && w === 2) { const l = varint(); geom = packed(pos + l); }
        else skip(w);
      }
      const props = {};
      for (let i = 0; i + 1 < tags.length; i += 2) props[keys[tags[i]]] = values[tags[i + 1]];
      // Geometri: MoveTo(1) / LineTo(2) / ClosePath(7), koordinater som zigzag-deltan
      const rings = [];
      let x = 0, y = 0, cur = null, i = 0;
      while (i < geom.length) {
        const cmd = geom[i] & 7, cnt = geom[i] >> 3; i++;
        if (cmd === 1 || cmd === 2) {
          for (let k = 0; k < cnt; k++) {
            x += zz(geom[i++]); y += zz(geom[i++]);
            if (cmd === 1) { cur = { pts: [], area: 0 }; rings.push(cur); }
            cur.pts.push(x, y);
          }
        } else if (cmd === 7 && cur) {
          const p = cur.pts, n = p.length / 2;
          let a = 0;
          for (let j = 0; j < n; j++) { const k = (j + 1) % n; a += p[j * 2] * p[k * 2 + 1] - p[k * 2] * p[j * 2 + 1]; }
          cur.area = a / 2;
        }
      }
      features.push({ type, props, rings });
    }
    pos = lend;
    return { extent, features };
  }
  return null;
}

// Adress (omvänd geokodning) – cachas i minnet per ~100 m
const addrCache = new Map();
async function handleAddress(res, lat, lon, zoom) {
  if (!isFinite(lat) || !isFinite(lon)) return sendJson(res, 400, { error: 'lat/lon saknas' });
  zoom = Math.max(3, Math.min(18, zoom || 17));
  const key = lat.toFixed(3) + ',' + lon.toFixed(3) + ',' + zoom;
  if (addrCache.has(key)) return sendJson(res, 200, addrCache.get(key), 3600);
  try {
    const result = await nominatimQueue(async () => {
      if (addrCache.has(key)) return addrCache.get(key);
      const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat.toFixed(5)}&lon=${lon.toFixed(5)}&zoom=${zoom}&accept-language=sv`;
      const r = await upFetch(url, { headers: { 'User-Agent': USER_AGENT } });
      if (!r.ok) throw new Error('Nominatim HTTP ' + r.status);
      const j = await r.json();
      const a = j.address || {};
      const street = [a.road || a.pedestrian || a.path, a.house_number].filter(Boolean).join(' ');
      const place = a.village || a.town || a.city || a.hamlet || a.suburb || a.municipality || '';
      const text = [street, place].filter(Boolean).join(', ') || (j.display_name || '').split(',').slice(0, 2).join(',');
      const obj = { text: text };
      if (addrCache.size > 5000) addrCache.clear();
      addrCache.set(key, obj);
      return obj;
    });
    sendJson(res, 200, result, 3600);
  } catch (e) {
    sendJson(res, 503, { error: e.message });
  }
}

// Platssökning för startplatsen (Nominatim search). Samma sökning igen tas från minnet.
const searchCache = new Map();
async function handleSearch(res, q) {
  q = String(q || '').trim().slice(0, 100);
  if (!q) return sendJson(res, 400, { error: 'sökord saknas' });
  const key = q.toLowerCase();
  if (searchCache.has(key)) return sendJson(res, 200, searchCache.get(key), 3600);
  try {
    const list = await nominatimQueue(async () => {
      const url = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&accept-language=sv&q=' + encodeURIComponent(q);
      const r = await upFetch(url, { headers: { 'User-Agent': USER_AGENT } });
      if (!r.ok) throw new Error('Nominatim HTTP ' + r.status);
      const j = await r.json();
      return j.map((p) => ({ name: p.display_name, lat: +p.lat, lon: +p.lon }));
    });
    if (searchCache.size > 2000) searchCache.clear();
    searchCache.set(key, list);
    sendJson(res, 200, list, 3600);
  } catch (e) {
    sendJson(res, 503, { error: e.message });
  }
}

// Väder (molnen): MET Norway Locationforecast – fritt, utan nyckel, kräver bara User-Agent.
// Molnighet i låg/medel/hög höjd och vind för timmen närmast nu. Cachas 30 min per ~10 km.
const weatherCache = new Map();
// Tidszon för platsen (Open-Meteo, gratis utan nyckel), en gång per halv grad; sparas tills omstart
const tzCache = new Map();
function tzFor(lat, lon) {
  const k = (Math.round(lat * 2) / 2) + ',' + (Math.round(lon * 2) / 2);
  let p = tzCache.get(k);
  if (!p) {
    p = upFetch('https://api.open-meteo.com/v1/forecast?latitude=' + lat.toFixed(2) + '&longitude=' + lon.toFixed(2) + '&timezone=auto&forecast_days=1',
      { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(8000) })
      .then((r) => (r.ok ? r.json() : null)).then((j) => (j && j.timezone && j.timezone !== 'GMT' ? j.timezone : null))
      .catch(() => null);
    p.then((v) => { if (!v) tzCache.delete(k); });
    tzCache.set(k, p);
    if (tzCache.size > 5000) tzCache.delete(tzCache.keys().next().value);
  }
  return p;
}

async function handleWeather(res, lat, lon) {
  if (!isFinite(lat) || !isFinite(lon)) return sendJson(res, 400, { error: 'lat/lon saknas' });
  const key = lat.toFixed(1) + ',' + lon.toFixed(1);
  const c = weatherCache.get(key);
  if (c && Date.now() - c.t < 30 * 60000) return sendJson(res, 200, Object.assign({ tz: await tzFor(lat, lon) }, c.v), 600);
  try {
    if (!c || !c.p) {
      const entry = c || {};
      entry.p = (async () => {
        const url = `https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=${(+lat.toFixed(1)).toFixed(2)}&lon=${(+lon.toFixed(1)).toFixed(2)}`;
        const r = await upFetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(10000) });
        if (!r.ok) throw new Error('met.no HTTP ' + r.status);
        const j = await r.json();
        const ts = (j.properties && j.properties.timeseries) || [];
        let best = null, bd = Infinity;
        for (const e of ts) { const d = Math.abs(Date.parse(e.time) - Date.now()); if (d < bd) { bd = d; best = e; } }
        const d = best && best.data && best.data.instant && best.data.instant.details;
        if (!d) throw new Error('met.no: ingen prognos');
        const f = (v) => (isFinite(v) ? Math.round(v) / 100 : 0);
        return { low: f(d.cloud_area_fraction_low), mid: f(d.cloud_area_fraction_medium), high: f(d.cloud_area_fraction_high),
          total: f(d.cloud_area_fraction), fog: f(d.fog_area_fraction),
          // Regn (mm kommande timme): 0..1, 1,5 mm/h = fullt regnväder
          rain: Math.min(1, ((best.data.next_1_hours && best.data.next_1_hours.details && best.data.next_1_hours.details.precipitation_amount) || 0) / 1.5), windDir: d.wind_from_direction || 0, wind: d.wind_speed || 0,
          // Molnbas (m ö.h.): cumulusbasen ligger ~125 m per grad mellan temperatur och daggpunkt över marken
          base: isFinite(d.air_temperature) && isFinite(d.dew_point_temperature)
            ? Math.round(((j.geometry && j.geometry.coordinates && j.geometry.coordinates[2]) || 0) + Math.max(250, Math.min(2500, 125 * (d.air_temperature - d.dew_point_temperature))))
            : null };
      })();
      weatherCache.set(key, entry);
    }
    const entry = weatherCache.get(key);
    let v;
    try { v = await entry.p; } finally { entry.p = null; }
    entry.v = v; entry.t = Date.now();
    if (weatherCache.size > 3000) weatherCache.clear();
    sendJson(res, 200, Object.assign({ tz: await tzFor(lat, lon) }, v), 600);
  } catch (e) {
    if (c && c.v) return sendJson(res, 200, c.v, 300);   // gammalt väder hellre än inget
    sendJson(res, 503, { error: e.message });
  }
}

// ---------------------------------------------------------------------------
// Flygplan i realtid: adsb.fi (öppen data, 1 anrop/s per IP, ingen nyckel) med adsb.lol som reserv.
// Spelarna frågar vår server; servern hämtar ett helt område (radie 250 nm kring en rutnätspunkt)
// högst var 5:e sekund och delar svaret med alla spelare i området. Anropen till adsb.fi går i kö
// med minst 1,2 s mellanrum, och adsb.lol (500 anrop/dygn) används högst en gång i minuten.
// Svar: { now, ac: [[hex, lat, lon, höjd m (-1 = på marken), fart m/s, kurs°, stig m/s, ålder ms, typ, kategori, anrop]] }
// ---------------------------------------------------------------------------
const AIR_TTL = 5000;
const airCache = new Map();      // områdesnyckel -> { t, v, p }
let airQueue = Promise.resolve(), airLast = 0, airLolLast = 0;
function airThrottle(fn) {
  const run = airQueue.then(async () => {
    const wait = airLast + 1200 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    airLast = Date.now();
    return fn();
  });
  airQueue = run.catch(() => {});
  return run;
}
function parseAircraft(j) {
  const now = j.now || Date.now();
  const out = [];
  for (const a of j.ac || j.aircraft || []) {
    if (typeof a.lat !== 'number' || typeof a.lon !== 'number') continue;
    const sp = a.seen_pos != null ? a.seen_pos : (a.seen || 0);
    if (sp > 60) continue;
    const ground = a.alt_baro === 'ground';
    const ft = typeof a.alt_geom === 'number' ? a.alt_geom : typeof a.alt_baro === 'number' ? a.alt_baro : null;
    if (!ground && ft == null) continue;
    const r1 = (v, k) => Math.round(v * k) / k;
    out.push([a.hex, r1(a.lat, 1e5), r1(a.lon, 1e5), ground ? -1 : Math.round(ft * 0.3048),
      r1((a.gs || 0) * 0.514444, 10), r1(a.track != null ? a.track : (a.true_heading || 0), 10),
      r1(((a.geom_rate != null ? a.geom_rate : a.baro_rate) || 0) * 0.00508, 10), Math.round(sp * 1000),
      a.t || '', a.category || '', (a.flight || '').trim()]);
  }
  return { now, ac: out };
}
async function fetchAir(lat, lon) {
  try {
    return await airThrottle(async () => {
      const r = await upFetch(`https://opendata.adsb.fi/api/v3/lat/${lat}/lon/${lon}/dist/250`, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error('adsb.fi HTTP ' + r.status);
      return parseAircraft(await r.json());
    });
  } catch (e) {
    if (Date.now() - airLolLast < 60000) throw e;
    airLolLast = Date.now();
    const r = await upFetch(`https://api.adsb.lol/v2/point/${lat}/${lon}/250`, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error('adsb.lol HTTP ' + r.status);
    return parseAircraft(await r.json());
  }
}
async function handleAir(res, lat, lon) {
  if (!isFinite(lat) || !isFinite(lon)) return sendJson(res, 400, { error: 'lat/lon saknas' });
  if (!feature('flygplan')) return sendJson(res, 200, { server: Date.now(), now: Date.now() / 1000, ac: [], off: true });
  // Rutnät 3° × 5°: varje spelare är minst ~230 km från kanten av sitt områdes 250 nm-cirkel
  const cl = Math.max(-84, Math.min(84, Math.round(lat / 3) * 3)), cn = ((Math.round(lon / 5) * 5 + 540) % 360) - 180;
  const key = cl + ',' + cn;
  let c = airCache.get(key);
  if (!c) { c = { t: 0, v: null, p: null }; airCache.set(key, c); }
  if (Date.now() - c.t > AIR_TTL && !c.p) {
    c.p = fetchAir(cl, cn).then((v) => { c.v = v; c.t = Date.now(); }).catch(() => { c.t = Date.now() - AIR_TTL + 15000; }).finally(() => { c.p = null; });
  }
  if (!c.v && c.p) await c.p;
  if (!c.v) return sendJson(res, 503, { error: 'ingen flygdata just nu' });
  sendJson(res, 200, { server: Date.now(), now: c.v.now, ac: c.v.ac });
}

// ---------------------------------------------------------------------------
// Fartyg i realtid: AISStream.io (WebSocket, nyckel i miljövariabeln AISSTREAM_KEY – aldrig i koden).
// Servern är ansluten bara när någon spelare frågat efter fartyg de senaste minuterna, och prenumererar
// bara på rutor kring de platserna. Fartygen sparas i minnet (position, kurs, fart, typ, storlek).
// Svar: { now, ships: [[mmsi, lat, lon, fart m/s, kurs°, stävriktning° (-1 = okänd), ålder ms, typ, längd, bredd, namn]] }
// ---------------------------------------------------------------------------
const AIS_KEY = process.env.AISSTREAM_KEY || '';
const ships = new Map();          // mmsi -> fartyg
const aisAreas = new Map();       // rutnyckel -> senast efterfrågad (ms)
let aisWs = null, aisBoxesKey = '', aisRetryAt = 0, aisFails = 0;
function aisBoxes() {
  const now = Date.now(), boxes = [];
  for (const [k, t] of aisAreas) {
    if (now - t > 5 * 60000) { aisAreas.delete(k); continue; }
    const [la, lo] = k.split(',').map(Number);
    boxes.push([[la - 0.5, lo - 0.75], [la + 1, lo + 1.5]]);   // rutan (0,5° × 0,75°) plus marginal runt
  }
  return boxes.slice(0, 50);
}
function aisSubscribe() {
  const boxes = aisBoxes();
  const key = JSON.stringify(boxes);
  if (!aisWs || aisWs.readyState !== 1 || key === aisBoxesKey) return;
  aisBoxesKey = key;
  aisWs.send(JSON.stringify({ APIKey: AIS_KEY, BoundingBoxes: boxes,
    FilterMessageTypes: ['PositionReport', 'StandardClassBPositionReport', 'ExtendedClassBPositionReport', 'ShipStaticData', 'StaticDataReport'] }));
}
function aisConnect() {
  if (!AIS_KEY || aisWs || Date.now() < aisRetryAt || !aisAreas.size) return;
  const ws = new WsClient('wss://stream.aisstream.io/v0/stream', { headers: { 'User-Agent': USER_AGENT } });
  aisWs = ws; aisBoxesKey = '';
  ws.on('open', () => { aisFails = 0; aisSubscribe(); });
  let aisGot = false;
  ws.on('message', (buf) => {
    try {
      const m = JSON.parse(buf.toString());
      if (m.error) return apiNote('wss://stream.aisstream.io', false, String(m.error));
      if (!aisGot) { aisGot = true; apiNote('wss://stream.aisstream.io', true); }
      aisMessage(m);
    } catch (e) { /* trasigt meddelande */ }
  });
  const done = () => {
    if (aisWs !== ws) return;
    aisWs = null;
    aisFails++;
    aisRetryAt = Date.now() + Math.min(300000, 5000 * 2 ** Math.min(6, aisFails - 1));
  };
  ws.on('close', (code) => { if (aisWs === ws && code !== 1000) apiNote('wss://stream.aisstream.io', false, 'anslutningen stängdes (kod ' + code + ')'); done(); });
  ws.on('error', (e) => { apiNote('wss://stream.aisstream.io', false, 'nås inte (' + (e.code || e.message) + ')'); done(); try { ws.terminate(); } catch (e) { /* redan stängd */ } });
}
function aisMessage(m) {
  const md = m.MetaData || {}, msg = m.Message || {};
  const mmsi = md.MMSI;
  if (!mmsi) return;
  let s = ships.get(mmsi);
  if (!s) { s = { name: '', type: 0, len: 0, wid: 0, created: Date.now() }; ships.set(mmsi, s); }
  if (md.ShipName && md.ShipName.trim()) s.name = md.ShipName.trim();
  const pos = msg.PositionReport || msg.StandardClassBPositionReport || msg.ExtendedClassBPositionReport;
  if (pos) {
    if (!pos.Valid && pos.Valid !== undefined) return;
    const lat = pos.Latitude, lon = pos.Longitude;
    if (typeof lat !== 'number' || Math.abs(lat) > 90 || Math.abs(lon) > 180) return;
    s.lat = lat; s.lon = lon;
    s.sog = pos.Sog >= 102.3 ? 0 : (pos.Sog || 0) * 0.514444;
    s.cog = pos.Cog >= 360 ? 0 : (pos.Cog || 0);
    s.hdg = pos.TrueHeading >= 360 ? -1 : (pos.TrueHeading != null ? pos.TrueHeading : -1);
    s.t = Date.now();
    if (pos.NavigationalStatus === 1 || pos.NavigationalStatus === 5) s.sog = Math.min(s.sog, 0.3);   // ankrad/förtöjd
    const ext = msg.ExtendedClassBPositionReport;
    if (ext) { if (ext.Type) s.type = ext.Type; if (ext.Dimension) dims(s, ext.Dimension); }
  }
  const st = msg.ShipStaticData;
  if (st) { if (st.Type) s.type = st.Type; if (st.Dimension) dims(s, st.Dimension); if (st.Name && st.Name.trim()) s.name = st.Name.trim(); }
  const sd = msg.StaticDataReport;
  if (sd) {
    if (sd.ReportA && sd.ReportA.Valid !== false && sd.ReportA.Name) s.name = sd.ReportA.Name.trim() || s.name;
    if (sd.ReportB && sd.ReportB.Valid !== false) { if (sd.ReportB.ShipType) s.type = sd.ReportB.ShipType; if (sd.ReportB.Dimension) dims(s, sd.ReportB.Dimension); }
  }
}
function dims(s, d) {
  const L = (d.A || 0) + (d.B || 0), W = (d.C || 0) + (d.D || 0);
  if (L > 1 && L < 500) s.len = L;
  if (W > 0.5 && W < 80) s.wid = W;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, s] of ships) if (now - (s.t || s.created) > 20 * 60000) ships.delete(k);
  aisBoxes();
  if (aisWs && !aisAreas.size) { const w = aisWs; aisWs = null; try { w.close(); } catch (e) { /* stängd */ } }
  else { aisConnect(); aisSubscribe(); }
}, 10000).unref();
function handleShips(res, lat, lon) {
  if (!isFinite(lat) || !isFinite(lon)) return sendJson(res, 400, { error: 'lat/lon saknas' });
  if (!AIS_KEY || !feature('fartyg')) return sendJson(res, 200, { now: Date.now(), ships: [], off: true });
  const k = (Math.floor(lat * 2) / 2) + ',' + (Math.floor(lon / 0.75) * 0.75);
  const isNew = !aisAreas.has(k);
  aisAreas.set(k, Date.now());
  if (isNew) { aisConnect(); aisSubscribe(); }
  const now = Date.now(), out = [];
  const dLat = 0.4, dLon = 0.4 / Math.max(0.2, Math.cos(lat * Math.PI / 180));   // ~45 km
  for (const [mmsi, s] of ships) {
    if (s.lat == null || Math.abs(s.lat - lat) > dLat || Math.abs(s.lon - lon) > dLon) continue;
    out.push([mmsi, Math.round(s.lat * 1e5) / 1e5, Math.round(s.lon * 1e5) / 1e5, Math.round(s.sog * 10) / 10, Math.round(s.cog), s.hdg,
      now - s.t, s.type, s.len, s.wid, s.name]);
  }
  sendJson(res, 200, { now, ships: out });
}

// ---------------------------------------------------------------------------
// Tåg: Trafikverkets öppna API (TrainPosition, gratis nyckel i .env: TRAFIKVERKET_KEY). Alla Sveriges
// tåg i en fråga; sedan bara ändringarna (changeid) var 5:e sekund – bara medan någon spelare frågat
// efter tåg de senaste 5 minuterna.
// ---------------------------------------------------------------------------
const TRV_KEY = process.env.TRAFIKVERKET_KEY || '';
const trains = new Map();          // tågnyckel -> { lat, lon, v (m/s), brg, t (ms), num }
let trvChange = '0', trvAsked = 0, trvBusy = false, trvErrAt = 0, trvLast = 0;
const xmlEsc = (v) => String(v).replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
async function trvPoll() {
  if (!TRV_KEY || trvBusy || Date.now() - trvAsked > 5 * 60000 || Date.now() < trvErrAt) return;
  trvBusy = true;
  try {
    const body = '<REQUEST><LOGIN authenticationkey="' + xmlEsc(TRV_KEY) + '"/>' +
      '<QUERY objecttype="TrainPosition" namespace="j&#228;rnv&#228;g.trafikinfo" schemaversion="1.1" changeid="' + xmlEsc(trvChange) + '">' +
      '<FILTER><GT name="TimeStamp" value="$dateadd(-0.00:10:00)"/></FILTER></QUERY></REQUEST>';
    const r = await upFetch('https://api.trafikinfo.trafikverket.se/v2/data.json', {
      method: 'POST', headers: { 'Content-Type': 'text/xml', 'User-Agent': USER_AGENT }, body, signal: AbortSignal.timeout(20000) });
    const j = await r.json();
    const R = j && j.RESPONSE && j.RESPONSE.RESULT && j.RESPONSE.RESULT[0];
    if (!R || R.ERROR) throw new Error('Trafikverket: ' + (R && R.ERROR ? R.ERROR.MESSAGE : 'HTTP ' + r.status));
    if (R.INFO && R.INFO.LASTCHANGEID) trvChange = String(R.INFO.LASTCHANGEID);
    for (const e of R.TrainPosition || []) {
      const tr = e.Train || {};
      const key = (tr.OperationalTrainNumber || tr.AdvertisedTrainNumber || '?') + '/' + String(tr.OperationalTrainDepartureDate || '').slice(0, 10);
      if (e.Deleted || (e.Status && e.Status.Active === false)) { trains.delete(key); continue; }
      const m = /POINT\s*\(\s*([-\d.]+)\s+([-\d.]+)\s*\)/.exec((e.Position && e.Position.WGS84) || '');
      if (!m) continue;
      const t = Date.parse(e.TimeStamp) || Date.now();
      const old = trains.get(key);
      if (old && old.t > t) continue;
      trains.set(key, { lat: +m[2], lon: +m[1], v: (+e.Speed || 0) / 3.6, brg: +e.Bearing || 0, t, num: tr.AdvertisedTrainNumber || tr.OperationalTrainNumber || '' });
    }
    trvLast = Date.now();
  } catch (e) {
    console.warn('Tåg:', e.message);
    apiNote('https://api.trafikinfo.trafikverket.se', false, e.message.replace(/^Trafikverket: /, ''));
    trvErrAt = Date.now() + 30000;
  } finally { trvBusy = false; }
}
// Tågtyp (t.ex. "SJ Snabbtåg", "Pendeltåg") och operatör finns inte i TrainPosition utan i tidtabellen
// (TrainAnnouncement). Slås upp en gång per tåg och dag, bara för tåg nära någon spelare, upp till 50 i
// en fråga. Godståg saknas oftast i tidtabellen och får ingen typ.
const trainInfo = new Map();       // tågnummer -> { p (typ), op (operatör), t } eller { miss, t }
const trainInfoWant = new Set();
let trvInfoBusy = false;
async function trvInfoPoll() {
  if (!TRV_KEY || trvInfoBusy || !trainInfoWant.size || Date.now() < trvErrAt) return;
  trvInfoBusy = true;
  const nums = [...trainInfoWant].slice(0, 50);
  for (const n of nums) trainInfoWant.delete(n);
  try {
    const body = '<REQUEST><LOGIN authenticationkey="' + xmlEsc(TRV_KEY) + '"/>' +
      '<QUERY objecttype="TrainAnnouncement" namespace="" schemaversion="1.9" limit="5000"><FILTER><AND>' +
      '<IN name="AdvertisedTrainIdent" value="' + xmlEsc(nums.join(',')) + '"/>' +
      '<EQ name="ActivityType" value="Avgang"/>' +
      '<GT name="AdvertisedTimeAtLocation" value="$dateadd(-0.12:00:00)"/><LT name="AdvertisedTimeAtLocation" value="$dateadd(0.12:00:00)"/>' +
      '</AND></FILTER><INCLUDE>AdvertisedTrainIdent</INCLUDE><INCLUDE>ProductInformation</INCLUDE><INCLUDE>Operator</INCLUDE></QUERY></REQUEST>';
    const r = await upFetch('https://api.trafikinfo.trafikverket.se/v2/data.json', {
      method: 'POST', headers: { 'Content-Type': 'text/xml', 'User-Agent': USER_AGENT }, body, signal: AbortSignal.timeout(20000) });
    const j = await r.json();
    const R = j && j.RESPONSE && j.RESPONSE.RESULT && j.RESPONSE.RESULT[0];
    if (!R || R.ERROR) throw new Error('Trafikverket (tidtabell): ' + (R && R.ERROR ? R.ERROR.MESSAGE : 'HTTP ' + r.status));
    const now = Date.now();
    for (const a of R.TrainAnnouncement || []) {
      const n = String(a.AdvertisedTrainIdent || ''), pi = a.ProductInformation && a.ProductInformation[0];
      const p = pi ? String(pi.Description || pi.Code || pi).slice(0, 40) : '';
      if (n && !trainInfo.has(n) && (p || a.Operator)) trainInfo.set(n, { p, op: String(a.Operator || '').slice(0, 30), t: now });
    }
    for (const n of nums) if (!trainInfo.has(n)) trainInfo.set(n, { miss: true, t: now });
  } catch (e) {
    console.warn('Tåg:', e.message);
    for (const n of nums) trainInfo.set(n, { miss: true, t: Date.now() - 23 * 3600000 });   // nytt försök om en timme
  } finally { trvInfoBusy = false; }
}
setInterval(() => {
  trvPoll();
  trvInfoPoll();
  for (const [n, i] of trainInfo) if (Date.now() - i.t > 24 * 3600000) trainInfo.delete(n);
  const now = Date.now();
  for (const [k, t] of trains) if (now - t.t > 10 * 60000) trains.delete(k);
}, 5000);
function handleTrains(res, lat, lon) {
  if (!isFinite(lat) || !isFinite(lon)) return sendJson(res, 400, { error: 'lat/lon saknas' });
  if (!TRV_KEY || !feature('tag')) return sendJson(res, 200, { now: Date.now(), trains: [], off: true });
  const first = Date.now() - trvAsked > 5 * 60000;
  trvAsked = Date.now();
  if (first) trvPoll();
  const now = Date.now(), out = [];
  const dLat = 0.25, dLon = 0.25 / Math.max(0.2, Math.cos(lat * Math.PI / 180));   // ~28 km
  for (const [k, t] of trains) {
    if (Math.abs(t.lat - lat) > dLat || Math.abs(t.lon - lon) > dLon) continue;
    const inf = t.num && trainInfo.get(String(t.num));
    if (t.num && !inf) trainInfoWant.add(String(t.num));
    out.push([k, Math.round(t.lat * 1e6) / 1e6, Math.round(t.lon * 1e6) / 1e6, Math.round(t.v * 10) / 10, t.brg, now - t.t, t.num, inf && !inf.miss ? inf.p || inf.op : '']);
  }
  sendJson(res, 200, { now, trains: out });
}

// ---------------------------------------------------------------------------
// Träd: Meta & World Resources Institute "Global Canopy Height" (1 m trädhöjd för hela världen,
// CC BY 4.0, fritt på AWS utan nyckel). Varje fil täcker en z9-tile (65536 × 65536 pixlar á 1,2 m,
// EPSG:3857) och är lagrad rad för rad. Därför läses ett helt band på 1024 rader (= en rad z15-tiles,
// ~10 MB) i taget, trädtopparna letas fram och sparas för alla 64 tiles i bandet på en gång.
// Format per z15-tile (binärt): per träd 5 byte: x (uint16, 0..65535 i tilen), y (uint16), höjd (uint8, m).
// ---------------------------------------------------------------------------
const TREE_Z = 15;
const CHM_BASE = 'https://dataforgood-fb-data.s3.amazonaws.com/forests/v1/alsgedi_global_v6_float/chm/';
const MIN_TREE_H = 4;              // lägre än så räknas som buskar
const treeBandQueue = makeQueue(0); // ett band i taget (ett band tar ~70 MB minne under arbetet)

// Själva beräkningen (avkodning + topp-sökning, ~5 s CPU) görs i tree-worker.js i en egen tråd,
// annars stannar huvudtråden – och därmed WebSocket-reläet för styrningen – medan den pågår.
let treeWorker = null, treeJobId = 0;
const treeJobs = new Map();        // id -> { resolve, reject }
function getTreeWorker() {
  if (treeWorker) return treeWorker;
  const { Worker } = require('worker_threads');
  const w = new Worker(path.join(__dirname, 'tree-worker.js'));
  w.unref();
  w.on('message', (m) => {
    const j = treeJobs.get(m.id);
    if (!j) return;
    treeJobs.delete(m.id);
    if (m.error) j.reject(new Error(m.error)); else j.resolve(m);
  });
  const fail = (e) => {
    if (treeWorker === w) treeWorker = null;
    for (const j of treeJobs.values()) j.reject(e instanceof Error ? e : new Error('trädtråden avslutades'));
    treeJobs.clear();
  };
  w.on('error', fail);
  w.on('exit', fail);
  treeWorker = w;
  return w;
}
function runTreeJob(url, row) {
  return new Promise((resolve, reject) => {
    const id = ++treeJobId;
    treeJobs.set(id, { resolve, reject });
    getTreeWorker().postMessage({ id, url, row, minH: MIN_TREE_H });
  });
}

function treeFile(x, y) { return path.join(CACHE_DIR, 'trees', String(TREE_Z), String(x), y + '.bin'); }

async function buildTreeBand(x, y) {
  const qx = x >> 6, qy = y >> 6, row = y & 63;
  if (fs.existsSync(treeFile(x, y))) return;      // en annan förfrågan hann göra bandet
  let r;
  try { r = await runTreeJob(CHM_BASE + quadKey(9, qx, qy) + '.tif', row); apiNote(CHM_BASE, true); } catch (e) {
    if (!/404|not found/i.test(e.message)) apiNote(CHM_BASE, false, e.message);
    throw e;
  }
  if (r.bufs) console.log('Träd: band', qx, y, 'klart på', r.ms, 'ms');
  for (let i = 0; i < 64; i++) {
    await saveBuffer(treeFile(qx * 64 + i, y), r.bufs ? Buffer.from(r.bufs[i]) : Buffer.alloc(0));
  }
}

// Se till att träden för z15-tilen (x, y) finns i cachen; returnerar sökvägen
async function ensureTreeTile(x, y) {
  const file = treeFile(x, y);
  try { await fs.promises.access(file); touch(file); return file; } catch (e) { /* saknas */ }
  const key = 'trees/' + (x >> 6) + '/' + y;
  const f = failed.get(key);
  if (f && Date.now() - f < 5 * 60 * 1000) throw new Error('nyligen misslyckad');
  let p = inflight.get(key);
  if (!p) {
    p = treeBandQueue(() => buildTreeBand(x, y)).finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  try { await p; } catch (e) { failed.set(key, Date.now()); console.warn('Träd misslyckades', x, y, e.message); throw e; }
  return file;
}

async function handleTrees(res, x, y) {
  const n = 1 << TREE_Z;
  if (x < 0 || y < 0 || x >= n || y >= n) return notFound(res);
  try {
    const file = await ensureTreeTile(x, y);
    const data = await fs.promises.readFile(file);
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': data.length, 'Cache-Control': 'public, max-age=86400' });
    res.end(data);
  } catch (e) {
    sendJson(res, 503, { error: 'kunde inte hämta träd' });
  }
}

// ---------------------------------------------------------------------------
// Förladdning: TV:n talar om var fordonet är (och snart kommer att vara). Servern hämtar då
// flygbilder, höjddata och byggnader runt den punkten till diskcachen i förväg, närmast först,
// så att inget behöver hämtas från källan när spelaren väl kommer dit.
// ---------------------------------------------------------------------------
const PREFETCH_PARALLEL = 4;
// Kö per spelare (id från TV:n). Varje förfrågan ersätter spelarens egen kö; köerna betas av i tur och ordning.
const prefetch = { players: new Map(), running: 0, done: 0, bgDone: 0, rr: 0 };
let lastFgMiss = 0;              // senaste gången en spelare väntade på en tile som inte fanns i cachen

// Samma hämtning som handleTile, men utan svar: bara se till att filen finns i cachen
async function ensureTile(kind, z, x, y) {
  const src = TILE_SOURCES[kind];
  const file = path.join(CACHE_DIR, src.dir || kind, String(z), String(x), y + '.' + src.ext);
  try { await fs.promises.access(file); touch(file); return false; } catch (e) { /* saknas */ }
  const f = failed.get(file);
  if (f && Date.now() - f < 5 * 60 * 1000) return false;
  let p = inflight.get(file);
  if (!p) {
    p = (src.fetch ? src.fetch(z, x, y, file) : fetchToCache(src.url(z, x, y), file)).finally(() => inflight.delete(file));
    inflight.set(file, p);
  }
  try { await p; return true; } catch (e) { failed.set(file, Date.now()); return false; }
}
async function ensureLights(x, y) {
  const file = path.join(CACHE_DIR, 'lights1', String(LIGHT_Z), String(x), y + '.json');
  try { await fs.promises.access(file); touch(file); return false; } catch (e) { /* saknas */ }
  const f = failed.get(file);
  if (f && Date.now() - f < 5 * 60 * 1000) return false;
  let p = inflight.get(file);
  if (!p) {
    p = fetchLights(x, y, file).finally(() => inflight.delete(file));
    inflight.set(file, p);
  }
  try { await p; return true; } catch (e) { failed.set(file, Date.now()); return false; }
}
async function ensureBuildings(x, y) {
  const file = path.join(CACHE_DIR, 'buildings10', String(BUILDING_Z), String(x), y + '.json');
  try { await fs.promises.access(file); touch(file); return false; } catch (e) { /* saknas */ }
  const f = failed.get(file);
  if (f && Date.now() - f < 5 * 60 * 1000) return false;
  let p = inflight.get(file);
  if (!p) {
    p = fetchBuildingsOFM(x, y, file).finally(() => inflight.delete(file));
    inflight.set(file, p);
  }
  try { await p; return true; } catch (e) { failed.set(file, Date.now()); return false; }
}

// Alla tiles på nivå z vars mitt ligger inom r meter från (lat, lon), med avstånd
function tilesAround(lat, lon, z, r) {
  const mPerTile = 40075016.7 * Math.cos(lat * Math.PI / 180) / (1 << z);
  const cx = lon2tx(lon, z), cy = lat2ty(lat, z), k = r / mPerTile;
  const out = [];
  for (let x = Math.floor(cx - k); x <= Math.floor(cx + k); x++) {
    for (let y = Math.floor(cy - k); y <= Math.floor(cy + k); y++) {
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy) * mPerTile;
      if (d <= r + mPerTile * 0.71) out.push({ x, y, d });
    }
  }
  return out;
}

// Jobb för en punkt: nära marken samma nivåer som TV:n använder (chunk z15: ring 0 → z19, ring 1 → z17
// osv.), längre bort en grövre nivå för varje fördubbling av avståndet (en z-tile visas ut till ungefär
// 5 tile-bredder): höjddata på nivå z och flygbild på z+1. mid förstorar ringarna z15–z17.
function prefetchPlan(lat, lon, r, fine, view, mid, bg) {
  const jobs = [];
  const add = (kind, z, radius, weight) => {
    for (const t of tilesAround(lat, lon, z, radius)) jobs.push({ kind, z, x: t.x, y: t.y, p: t.d * weight, bg });
  };
  if (fine && !bg) add('hires', 19, r, 1);
  add('hires', 17, r * 2.5 * mid, 0.8);
  add('hires', 16, r * 4 * mid, 0.8);
  add('hires', 15, r * 6 * mid, 0.8);
  const m15 = 40075016.7 * Math.cos(lat * Math.PI / 180) / (1 << 15);
  for (let z = 15; z >= 7; z--) {
    const size = m15 * (1 << (15 - z)), reach = Math.min(view, size * 5);
    // Bakgrund: de grova nivåerna först (få tiles, stor yta), sedan detaljerna
    const w = bg ? 0.05 : 1;
    add('dem', z, reach, 0.3 * w);
    if (z < 15) add('hires', z + 1, reach, 1.5 * w);
    if (size * 5 >= view) break;
  }
  if (!bg) {
    for (const t of tilesAround(lat, lon, BUILDING_Z, r + 600)) jobs.push({ kind: 'b', x: t.x, y: t.y, p: t.d * 0.3 });
    for (const t of tilesAround(lat, lon, TREE_Z, r)) jobs.push({ kind: 't', x: t.x, y: t.y, p: t.d * 0.3 });
  } else {
    for (const t of tilesAround(lat, lon, LIGHT_Z, Math.min(view, 60000))) jobs.push({ kind: 'l', x: t.x, y: t.y, p: t.d * 0.05, bg });
  }
  // I Sverige: flygbilderna som metatiles, precis de som TV:n ber om (rutor på z15 med 2^nivå bildtiles,
  // grövre rutor z med bilder på z+1). Så blir 64 småbilder ett enda anrop.
  if (PNGlib) {
    for (const j of jobs) {
      if (j.kind !== 'hires' || j.z === 15) continue;
      const lvl = j.z > 15 ? j.z - 15 : 1, m = Math.min(lvl, META_MAX), mz = j.z - m;
      const mx = j.x >> m, my = j.y >> m;
      if (!metaInSweden(mz, mx, my)) continue;
      Object.assign(j, { kind: 'meta', m, z: mz, x: mx, y: my });
    }
  }
  // Samma tile kan komma från flera nivåplaner: behåll bara förekomsten med högst prioritet
  jobs.sort((a, b) => a.p - b.p);
  const seen = new Set();
  return jobs.filter((j) => {
    const k = j.kind + (j.m || '') + '/' + j.z + '/' + j.x + '/' + j.y;
    if (seen.has(k)) return false;
    seen.add(k); return true;
  });
}

function distM(lat1, lon1, lat2, lon2) {
  const k = 111320;
  return Math.hypot((lat2 - lat1) * k, (lon2 - lon1) * k * Math.cos(lat1 * Math.PI / 180));
}

function handlePrefetch(res, id, lat, lon, r, fine, view) {
  if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 85) return sendJson(res, 400, { error: 'lat/lon' });
  r = Math.max(200, Math.min(1500, isFinite(r) ? r : 1000));
  view = Math.max(2000, Math.min(40000, isFinite(view) ? view : 10000));
  let st = prefetch.players.get(id);
  if (!st) {
    if (prefetch.players.size >= 50) return sendJson(res, 503, { error: 'för många' });
    st = { lat, lon, ax: lat, ay: lon, level: 0, fetched: 0, jobs: [] };
    prefetch.players.set(id, st);
  }
  // Flyttat sig långt från där bakgrundsladdningen började: börja om närmare (det som redan hämtats
  // ligger kvar i cachen och hoppas över snabbt)
  const moved = distM(st.ax, st.ay, lat, lon);
  if (moved > 2000) {
    st.level = Math.max(0, Math.floor(st.level / 2) - Math.floor(moved / 20000));
    st.fetched = 0; st.ax = lat; st.ay = lon;
  }
  Object.assign(st, { lat, lon, r, fine, view, t: Date.now() });
  st.jobs = prefetchPlan(lat, lon, r, fine, view, 1, false);  // ny position ersätter den gamla kön
  kickPrefetch();
  sendJson(res, 200, { queued: st.jobs.length, level: st.level });
}

// ---------------------------------------------------------------------------
// Bakgrundsladdning: när ingen kö har något kvar och ingen spelare väntar på en tile hämtas en ring till
// runt varje spelare, längre bort för varje steg (sikten × 1,5^steg, upp till 80 km), med de nivåer TV:n
// skulle visa där (extremläget högt upp), och ringarna med detaljbilder 20 % större per steg (högst dubbelt). Tiles som redan finns hoppas över. Spärrar mot onödig laddning:
//  - högst BG_BUDGET nya hämtningar per spelare innan den flyttat sig minst 2 km
//  - spelare som inte hört av sig på 2 minuter släpps
//  - pausas så fort en spelare väntar på en tile, och när cachen närmar sig storleksgränsen
// ---------------------------------------------------------------------------
const BG_MAX_REACH = 80000, BG_BUDGET = 3000, BG_IDLE_MS = 1500, BG_PAUSE_MS = 250;
function bgStep() {
  const now = Date.now();
  for (const [id, st] of prefetch.players) if (now - st.t > 120000) prefetch.players.delete(id);
  if (prefetch.running || now - lastFgMiss < BG_IDLE_MS || inflight.size) return;
  if (cacheBytes > CACHE_MAX_BYTES * 0.85) return;
  for (const st of prefetch.players.values()) if (st.jobs.length) return;
  // Den spelare som har kortast räckvidd först
  let best = null;
  for (const st of prefetch.players.values()) {
    if (st.fetched >= BG_BUDGET || st.view * 1.5 ** st.level >= BG_MAX_REACH) continue;
    if (!best || st.level < best.level) best = st;
  }
  if (!best) return;
  best.level++;
  const f = 1.5 ** best.level;
  best.jobs = prefetchPlan(best.lat, best.lon, best.r, false, Math.min(BG_MAX_REACH, best.view * f), Math.min(2, 1 + 0.2 * best.level), true);
  kickPrefetch();
}
setInterval(bgStep, 1000).unref();

function kickPrefetch() {
  for (let i = prefetch.running; i < PREFETCH_PARALLEL; i++) pumpPrefetch();
}

// Nästa jobb: spelarnas köer i tur och ordning
function nextJob() {
  const list = [...prefetch.players.values()].filter((st) => st.jobs.length);
  if (!list.length) return null;
  const st = list[prefetch.rr++ % list.length];
  return [st, st.jobs.shift()];
}

async function pumpPrefetch() {
  prefetch.running++;
  try {
    let n;
    while ((n = nextJob())) {
      const [st, j] = n;
      // Bakgrundsjobb väntar medan en spelare väntar på en tile
      if (j.bg && Date.now() - lastFgMiss < BG_IDLE_MS) {
        st.jobs.unshift(j);
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      if (j.bg && st.fetched >= BG_BUDGET) { st.jobs = st.jobs.filter((q) => !q.bg); continue; }
      try {
        const fetched = j.kind === 'b' ? await ensureBuildings(j.x, j.y)
          : j.kind === 'l' ? await ensureLights(j.x, j.y)
          : j.kind === 't' ? (ensureTreeTile(j.x, j.y).catch(() => {}), false)   // egen kö, vänta inte
          : j.kind === 'meta' ? await ensureMeta(j.m, j.z, j.x, j.y)
          : await ensureTile(j.kind, j.z, j.x, j.y);
        if (fetched) {
          prefetch.done++;
          if (j.bg) {
            prefetch.bgDone++; st.fetched++;
            await new Promise((r) => setTimeout(r, BG_PAUSE_MS));   // snällt mot källorna
          }
          cacheBytes += 20000;                     // ungefär, tills nästa rensning räknar om
        }
      } catch (e) { /* nästa */ }
    }
  } finally { prefetch.running--; }
}

// ---------------------------------------------------------------------------
// Rensning av diskcachen: varje användning förnyar filens tid (touch). Var 10:e minut raderas filer
// som inte använts på CACHE_TTL_MIN minuter, och är resten större än CACHE_MAX_GB raderas de filer
// som använts längst sedan tills cachen är nere på 90 % av gränsen. Tomma mappar tas också bort.
// ---------------------------------------------------------------------------
function touch(file) {
  const t = new Date();
  fs.promises.utimes(file, t, t).catch(() => {});
}
let sweeping = false;
async function sweepCache() {
  if (sweeping) return;
  sweeping = true;
  const limit = Date.now() - CACHE_TTL_MS;
  let removed = 0, lru = 0, total = 0;
  const kept = [];                                   // [mtime, storlek, fil] för storleksgränsen
  const walk = async (dir) => {
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (e) { return false; }
    let left = entries.length;
    for (const e of entries) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (await walk(f)) { try { await fs.promises.rmdir(f); left--; } catch (err) { /* inte tom */ } }
      } else {
        try {
          const st = await fs.promises.stat(f);
          if (st.mtimeMs < limit) { await fs.promises.unlink(f); left--; removed++; }
          else { kept.push([st.mtimeMs, st.size, f]); total += st.size; }
        } catch (err) { /* borttagen redan */ }
      }
    }
    return left === 0;
  };
  try {
    await walk(CACHE_DIR);
    if (total > CACHE_MAX_BYTES) {
      kept.sort((p, q) => p[0] - q[0]);
      for (const [, size, f] of kept) {
        if (total <= CACHE_MAX_BYTES * 0.9) break;
        if (inflight.has(f)) continue;
        try { await fs.promises.unlink(f); total -= size; lru++; } catch (err) { /* borttagen redan */ }
      }
    }
  } finally { sweeping = false; }
  cacheBytes = total;
  if (removed) console.log('Cache: raderade', removed, 'filer som inte använts på', CACHE_TTL_MS / 3600000, 'h');
  if (lru) console.log('Cache: raderade', lru, 'äldsta filer (storleksgräns', (CACHE_MAX_BYTES / 1024 ** 3).toFixed(1), 'GB)');
}
let cacheBytes = 0;
setInterval(sweepCache, 10 * 60 * 1000).unref();
setTimeout(sweepCache, 10 * 1000).unref();

// ---------------------------------------------------------------------------
// HTTP-routing
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Serverinställningar och admin (/admin). Sparas i data/settings.json. Adminsidan kräver ADMIN_KEY i .env.
// ---------------------------------------------------------------------------
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const ADMIN_KEY = process.env.ADMIN_KEY || '';
// Funktioner som går att slå av och på: id, namn, ikon i serverlistan, standard
const FEATURES = [
  ['flerspelare', 'Andra spelare syns', '👥', true],
  ['rost', 'Röstchatt', '🎤', true],
  ['chatt', 'Pratbubblor', '💬', true],
  ['flygplan', 'Riktiga flygplan', '✈️', true],
  ['fartyg', 'Riktiga fartyg', '🚢', true],
  ['tag', 'Riktiga tåg', '🚆', true],
];
const settings = { name: '', listed: true, features: {}, blocked: [], mods: {} };
const MODS_DIR = process.env.MODS_DIR || path.join(__dirname, 'mods');
let mods = null;                   // moddar (mods.js), startas när servern startar
try { Object.assign(settings, JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))); } catch (e) { /* ingen fil än */ }
function feature(id) {
  const f = FEATURES.find((x) => x[0] === id);
  return typeof settings.features[id] === 'boolean' ? settings.features[id] : !!(f && f[3]);
}
function featureNote(id) {
  if (id === 'fartyg' && !AIS_KEY) return 'ingen nyckel (AISSTREAM_KEY)';
  if (id === 'tag' && !TRV_KEY) return 'ingen nyckel (TRAFIKVERKET_KEY)';
  return '';
}
// Det som faktiskt är igång (visas i serverlistan)
function activeFeatures() {
  return FEATURES.filter((f) => feature(f[0]) && !featureNote(f[0])).map((f) => ({ id: f[0], i: f[2], n: f[1] })).concat(mods ? mods.features() : []);
}
function serverName() { return settings.name || SERVER_NAME; }
function saveSettings() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = SETTINGS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2));
  fs.renameSync(tmp, SETTINGS_FILE);
}
// Klientens adress. Bakom en proxy (nginx/Docker) är den sista X-Forwarded-For-posten den som proxyn såg.
function clientIp(req) {
  const ra = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const xff = req.headers['x-forwarded-for'];
  if (xff && /^(127\.|::1$|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(ra)) {
    const parts = String(xff).split(',').map((v) => v.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return ra;
}
const kickedUntil = new Map();     // ip -> tid då spelaren får komma tillbaka efter en kick
function denied(ip) {
  if (settings.blocked.some((b) => b.ip === ip)) return 'Du är blockerad på den här servern.';
  if ((kickedUntil.get(ip) || 0) > Date.now()) return 'Du har kickats från servern. Försök igen om en stund.';
  return '';
}
const adminFails = new Map();      // ip -> { n, t }
function adminOk(req, res) {
  if (!ADMIN_KEY) { sendJson(res, 503, { error: 'Adminsidan är avstängd. Lägg till ADMIN_KEY i .env och starta om servern.' }); return false; }
  const ip = clientIp(req), now = Date.now();
  let f = adminFails.get(ip);
  if (f && now - f.t > 600000) { adminFails.delete(ip); f = null; }
  if (f && f.n >= 10) { sendJson(res, 429, { error: 'För många felaktiga försök. Vänta 10 minuter.' }); return false; }
  const a = crypto.createHash('sha256').update(String(req.headers['x-admin-key'] || '')).digest();
  const b = crypto.createHash('sha256').update(ADMIN_KEY).digest();
  if (!crypto.timingSafeEqual(a, b)) {
    if (!f) adminFails.set(ip, f = { n: 0, t: now });
    f.n++;
    sendJson(res, 401, { error: 'Fel nyckel.' });
    return false;
  }
  adminFails.delete(ip);
  return true;
}
function readJson(req, max = 20000) {
  return new Promise((resolve) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > max) { req.destroy(); resolve(null); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { resolve(null); } });
    req.on('error', () => resolve(null));
  });
}
// Rå data (zip-uppladdning)
function readRaw(req, max) {
  return new Promise((resolve) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > max) { req.destroy(); resolve(null); } else chunks.push(c); });
    req.on('end', () => resolve(size ? Buffer.concat(chunks) : null));
    req.on('error', () => resolve(null));
  });
}
const KIND_NAMES = ['flygplan', 'bil', 'helikopter'];
function adminState() {
  const now = Date.now();
  return {
    name: settings.name, envName: SERVER_NAME, listed: settings.listed, publicUrl: PUBLIC_URL, mainServer: MAIN_SERVER,
    features: FEATURES.map((f) => ({ id: f[0], name: f[1], icon: f[2], on: feature(f[0]), note: featureNote(f[0]) })),
    players: [...players.values()].map((p) => ({
      id: p.id, name: p.name, ip: p.ws.ip || '', vehicle: p.state ? KIND_NAMES[p.kind] || '?' : 'startar',
      lat: p.state ? +(Math.atan(Math.sinh(Math.PI * (1 - 2 * p.Y))) * 180 / Math.PI).toFixed(4) : null,
      lon: p.state ? +(p.X * 360 - 180).toFixed(4) : null,
      min: Math.round((now - (p.since || now)) / 60000),
    })),
    blocked: settings.blocked,
    moddar: mods ? mods.adminState() : [],
  };
}
function kickPlayer(p, msg) {
  const room = p.ws.room && rooms.get(p.ws.room);
  if (room) for (const c of room.ctls) { try { c.close(4003, msg); } catch (e) { /* stängd */ } }
  try { p.ws.close(4003, msg); } catch (e) { /* stängd */ }
}
async function handleAdmin(req, res, p) {
  if (!adminOk(req, res)) return;
  if (p === '/api/admin' && req.method === 'GET') return sendJson(res, 200, adminState());
  if (p.startsWith('/api/admin/moddar/')) return mods.handleAdmin(req, res, p, readJson, readRaw);
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST krävs' });
  const b = await readJson(req);
  if (!b) return sendJson(res, 400, { error: 'ogiltig data' });
  if (p === '/api/admin/installningar') {
    if (typeof b.name === 'string') settings.name = b.name.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40);
    if (typeof b.listed === 'boolean') { const was = settings.listed; settings.listed = b.listed; if (b.listed && !was) announce(); }
    if (b.features && typeof b.features === 'object') {
      for (const f of FEATURES) if (typeof b.features[f[0]] === 'boolean') settings.features[f[0]] = b.features[f[0]];
    }
    saveSettings();
    return sendJson(res, 200, adminState());
  }
  if (p === '/api/admin/kicka') {
    const pl = players.get(b.id | 0);
    if (!pl) return sendJson(res, 404, { error: 'spelaren finns inte längre' });
    const ip = pl.ws.ip || '';
    if (b.block) {
      if (ip && !settings.blocked.some((x) => x.ip === ip)) settings.blocked.push({ ip, name: pl.name || '', t: new Date().toISOString() });
      saveSettings();
      kickPlayer(pl, 'Du är blockerad på den här servern.');
    } else {
      if (ip) kickedUntil.set(ip, Date.now() + 2 * 60000);
      kickPlayer(pl, 'Du har kickats från servern. Försök igen om en stund.');
    }
    return sendJson(res, 200, adminState());
  }
  if (p === '/api/admin/omstart') {
    // Startar om bara spelserverns program: processen avslutas och Docker (restart: unless-stopped) startar
    // den igen, så att ändrade moddar och inställningar läses in. Spelarna återansluter av sig själva.
    sendJson(res, 200, { ok: true });
    console.log('Omstart begärd från adminsidan');
    setTimeout(() => {
      for (const pl of players.values()) { try { pl.ws.close(1012, 'Servern startas om'); } catch (e) { /* stängd */ } }
      setTimeout(() => process.exit(0), 300);
    }, 200);
    return;
  }
  if (p === '/api/admin/avblockera') {
    settings.blocked = settings.blocked.filter((x) => x.ip !== b.ip);
    saveSettings();
    return sendJson(res, 200, adminState());
  }
  sendJson(res, 404, { error: 'okänd åtgärd' });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  let m;
  if (p === '/api/admin' || p.startsWith('/api/admin/')) return handleAdmin(req, res, p);
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }

  if ((m = p.match(/^\/tiles\/(terrain|dem|sat|hires|map|street)\/(\d+)\/(\d+)\/(\d+)\.(png|jpg|webp)$/))) {
    return handleTile(req, res, m[1], +m[2], +m[3], +m[4]);
  }
  if ((m = p.match(/^\/tiles\/hiresm\/(\d)\/(\d+)\/(\d+)\/(\d+)\.jpg$/))) return handleMeta(res, +m[1], +m[2], +m[3], +m[4]);
  if ((m = p.match(/^\/api\/trad\/(\d+)\/(\d+)\.bin$/))) return handleTrees(res, +m[1], +m[2]);
  if ((m = p.match(/^\/api\/vagar\/(\d+)\/(\d+)\.json$/))) return handleRoads(res, +m[1], +m[2]);
  if ((m = p.match(/^\/api\/trafikljus\/(\d+)\/(\d+)\.json$/))) return handleSignals(res, +m[1], +m[2]);
  if ((m = p.match(/^\/api\/foretag\/(\d+)\/(\d+)\.json$/))) return handlePlaces(res, +m[1], +m[2]);
  if ((m = p.match(/^\/api\/stationer\/(\d+)\/(\d+)\.json$/))) return handleStations(res, +m[1], +m[2]);
  if ((m = p.match(/^\/api\/ingangar\/(\d+)\/(\d+)\.json$/))) return handleEntrances(res, +m[1], +m[2]);
  if ((m = p.match(/^\/api\/ljus\/(\d+)\/(\d+)\.json$/))) return handleLights(res, +m[1], +m[2]);
  if ((m = p.match(/^\/api\/skog\/(\d+)\/(\d+)\.json$/))) return handleWood(res, +m[1], +m[2]);
  if ((m = p.match(/^\/api\/platser\/(\d+)\/(\d+)\.json$/))) return handleTileJson(res, +m[1], +m[2], 'spots1', fetchSpots, 'Platser');
  if ((m = p.match(/^\/api\/byggnader\/(\d+)\/(\d+)\.json$/))) {
    return handleBuildings(res, +m[1], +m[2]);
  }
  if (p === '/api/adress') {
    return handleAddress(res, parseFloat(u.searchParams.get('lat')), parseFloat(u.searchParams.get('lon')), parseInt(u.searchParams.get('zoom'), 10));
  }
  if (p === '/api/sok') return handleSearch(res, u.searchParams.get('q'));
  if (p === '/api/flyg') return handleAir(res, parseFloat(u.searchParams.get('lat')), parseFloat(u.searchParams.get('lon')));
  if (p === '/api/fartyg') return handleShips(res, parseFloat(u.searchParams.get('lat')), parseFloat(u.searchParams.get('lon')));
  if (p === '/api/tag') return handleTrains(res, parseFloat(u.searchParams.get('lat')), parseFloat(u.searchParams.get('lon')));
  if (p === '/api/moddar') return sendJson(res, 200, { api: mods.MOD_API, moddar: mods.clientList() });
  if (p.startsWith('/mods/') && mods.serve(req, res, p)) return;
  if (p === '/api/servrar') return handleServerList(res, u.searchParams.has('lokal'));
  if (p === '/api/servrar/anmal') return handleAnnounce(req, res, u.searchParams);
  if (p === '/api/vader') return handleWeather(res, parseFloat(u.searchParams.get('lat')), parseFloat(u.searchParams.get('lon')));
  if (p === '/api/forladda') {
    const q = u.searchParams;
    const id = String(q.get('id') || req.headers['x-forwarded-for'] || req.socket.remoteAddress).slice(0, 64);
    return handlePrefetch(res, id, parseFloat(q.get('lat')), parseFloat(q.get('lon')), parseFloat(q.get('r')), q.get('fin') !== '0', parseFloat(q.get('sikt')));
  }
  if (p === '/qr.svg') {
    const text = String(u.searchParams.get('text') || '').slice(0, 300);
    try {
      const svg = await QRCode.toString(text, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=3600' });
      return res.end(svg);
    } catch (e) { return notFound(res); }
  }
  serveStatic(req, res, p, u.search);
});

// ---------------------------------------------------------------------------
// WebSocket: rum med en TV och en (eller flera) mobiler
// ---------------------------------------------------------------------------
// rooms: kod -> { tv: ws|null, ctls: Set<ws>, emptySince: tid }
const rooms = new Map();

function newCode() {
  for (let i = 0; i < 1000; i++) {
    const c = String(Math.floor(1000 + Math.random() * 9000));
    if (!rooms.has(c)) return c;
  }
  throw new Error('Inga lediga rumskoder');
}

function send(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj));
}

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024 });

// ---------------------------------------------------------------------------
// Multiplayer: varje TV (spelinstans) är en spelare. Läget skickas binärt (28 byte, ~12 ggr/s i
// rörelse, 1 gång/s stilla). Servern sorterar spelarna i ett rutnät (z13-tiles, ~2,5 km) och skickar
// 20 ggr/s till varje spelare de spelare i närliggande rutor som uppdaterats sedan sist – alla i ett
// paket. Namn och fordonstyp skickas som JSON bara när de ändras/blir synliga.
//
// Paket från TV:n (typ 1): [1][typ][X u32][Y u32][höjd f32][kvaternion 4×i16][fart 3×i16 dm/s]
//   X/Y = Web Mercator 0..1 × 2^32 (≈1 cm). Typ: 0 flyg, 1 bil, 2 helikopter, +128 = dold (krasch).
// Paket till TV:n (typ 2): [2][antal u16] + antal × [id u16][27 byte = paketet utan typbyte]
// ---------------------------------------------------------------------------
const MP_Z = 13, MP_LEN = 28;
const players = new Map();       // id -> spelare
const mpGrid = new Map();        // "cx/cy" -> Set(spelare)
let nextPid = 1;
function mpCellKey(cx, cy) { return cx + '/' + cy; }
function mpJoin(ws) {
  let id = nextPid;
  while (players.has(id)) id = id % 65000 + 1;
  nextPid = id % 65000 + 1;
  const p = { id, ws, since: Date.now(), name: '', nameVer: 0, kind: 0, state: null, ver: 0, X: 0, Y: 0, cell: null, seen: new Map(), metaSeen: new Map(), lastT: 0 };
  players.set(id, p);
  ws.player = p;
  send(ws, { t: 'mpId', id });
  return p;
}
function mpState(p, buf) {
  if (buf.length !== MP_LEN || buf[0] !== 1) return;
  const now = Date.now();
  if (now - p.lastT < 40) return;              // högst 25 paket/s
  p.lastT = now;
  if (p.ext) {
    // Servern har flyttat spelaren medan spelet låg i bakgrunden. Spelet skickar sitt gamla läge tills
    // det fått det nya (mpSelf): godta paket först när de är nära serverns läge (eller efter 3 s).
    const X = buf.readUInt32LE(2) / 4294967296, Y = buf.readUInt32LE(6) / 4294967296;
    const M = 40075016.7 * Math.cos(Math.atan(Math.sinh(Math.PI * (1 - 2 * p.Y))));
    const d = Math.hypot((X - p.X) * M, (Y - p.Y) * M, buf.readFloatLE(10) - p.state.readFloatLE(9));
    if (!p.resumeT) p.resumeT = now;
    if (d > 8 && now - p.resumeT < 3000) {
      if (now - (p.selfT || 0) > 500) {
        p.selfT = now;
        send(p.ws, { t: 'mpSelf', X: p.X, Y: p.Y, alt: p.state.readFloatLE(9), v: [p.state.readInt16LE(21) / 10, p.state.readInt16LE(23) / 10, p.state.readInt16LE(25) / 10] });
      }
      return;
    }
    p.ext = 0; p.resumeT = 0;
  }
  p.rxT = now;
  p.state = Buffer.from(buf.subarray(1));
  p.ver++;
  p.kind = buf[1] & 0x7f;
  p.X = buf.readUInt32LE(2) / 4294967296;
  p.Y = buf.readUInt32LE(6) / 4294967296;
  mpCell(p);
}
// Rätt ruta i rutnätet efter att spelaren flyttat sig
function mpCell(p) {
  const n = 1 << MP_Z, key = mpCellKey(Math.floor(p.X * n), Math.floor(p.Y * n));
  if (key !== p.cell) {
    if (p.cell) { const c = mpGrid.get(p.cell); if (c) { c.delete(p); if (!c.size) mpGrid.delete(p.cell); } }
    let c = mpGrid.get(key);
    if (!c) { c = new Set(); mpGrid.set(key, c); }
    c.add(p);
    p.cell = key;
  }
}
// Spelaren rör sig vidare på servern när spelet slutat skicka (fliken i bakgrunden, mobilen låst): samma
// riktning, utan gas, som om ingen styr. Bilen rullar ut (rullmotstånd, motorbroms och luftmotstånd som
// i car.js), helikoptern saktar in och svävar (som i heli.js med släppt spak), flygplanet flyger rakt fram
// i samma höjd och tappar fart av luftmotståndet. Andra spelare ser rörelsen, och när spelet vaknar igen
// får det sitt nya läge och sin fart (mpSelf).
const mpDecel = (kind, s) => kind === 1 ? 0.6 + 0.42 * s * s / 1350 : 0.8;   // m/s² (bil, flygplan)
setInterval(() => {
  const now = Date.now();
  for (const p of players.values()) {
    if (!p.state || (p.state[0] & 128) || now - (p.rxT || now) < 2000) continue;   // 2 s: ett hack i en långsam TV räknas inte som borta
    if (!p.ext) {
      // Ett fordon som står still skickar bara 1 gång/s – först efter 2,5 s tyst räknas det som borta
      const st0 = p.state, moving = Math.hypot(st0.readInt16LE(21), st0.readInt16LE(23), st0.readInt16LE(25)) > 3;
      if (!moving && now - p.rxT < 2500) continue;
      p.ext = now; p.extT = p.rxT;
    }
    const dt = Math.min(5, (now - p.extT) / 1000);
    p.extT = now;
    const st = p.state, kind = st[0] & 127;
    let vx = st.readInt16LE(21) / 10, vy = st.readInt16LE(23) / 10, vz = st.readInt16LE(25) / 10;
    const s = Math.hypot(vx, vz);
    if (s < 0.05 && Math.abs(vy) < 0.05) {
      if (now - (p.keepT || 0) > 1000) { p.keepT = now; p.ver++; }     // stilla: "lever" för de andra
      continue;
    }
    const s2 = kind === 2 ? (s * Math.exp(-dt / 1.5) < 0.3 ? 0 : s * Math.exp(-dt / 1.5)) : Math.max(0, s - mpDecel(kind, s) * dt);
    const k = s > 0 ? s2 / s : 0;
    const vy2 = kind === 1 ? 0 : Math.abs(vy) < 0.2 ? 0 : vy * Math.exp(-dt / (kind === 2 ? 0.4 : 1.5));
    const M = 40075016.7 * Math.cos(Math.atan(Math.sinh(Math.PI * (1 - 2 * p.Y))));
    p.X += vx * (1 + k) / 2 * dt / M;
    p.Y += vz * (1 + k) / 2 * dt / M;
    const alt = Math.max(-500, st.readFloatLE(9) + (vy + vy2) / 2 * dt);
    vx *= k; vz *= k;
    const cl = (v) => Math.max(-32767, Math.min(32767, Math.round(v * 10)));
    st.writeUInt32LE(Math.max(0, Math.min(4294967295, Math.round(p.X * 4294967296))), 1);
    st.writeUInt32LE(Math.max(0, Math.min(4294967295, Math.round(p.Y * 4294967296))), 5);
    st.writeFloatLE(alt, 9);
    st.writeInt16LE(cl(vx), 21); st.writeInt16LE(cl(vy2), 23); st.writeInt16LE(cl(vz), 25);
    p.ver++;
    mpCell(p);
  }
}, 100);
function mpLeave(p) {
  mods.onLeave(p);
  players.delete(p.id);
  if (p.cell) { const c = mpGrid.get(p.cell); if (c) { c.delete(p); if (!c.size) mpGrid.delete(p.cell); } }
  for (const q of players.values()) {
    if (q.seen.has(p.id)) { q.seen.delete(p.id); q.metaSeen.delete(p.id); send(q.ws, { t: 'mpLeave', id: p.id }); }
  }
}
// Spelare inom r meter (3D) från p – för röst och pratbubblor
function mpNear(p, r) {
  const n = 1 << MP_Z, cx = Math.floor(p.X * n), cy = Math.floor(p.Y * n), out = [];
  const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * p.Y)));
  const M = 40075016.7 * Math.cos(lat), alt = p.state.readFloatLE(9);
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const c = mpGrid.get(mpCellKey(cx + dx, cy + dy));
      if (!c) continue;
      for (const q of c) {
        if (q === p || !q.state || !q.ws || q.ws.readyState !== 1) continue;
        const d = Math.hypot((q.X - p.X) * M, (q.Y - p.Y) * M, q.state.readFloatLE(9) - alt);
        if (d <= r) out.push(q);
      }
    }
  }
  return out;
}
// Röst från mobilen (typ 3) → TV:ar inom ~110 m (typ 4, med talarens id)
function mpVoice(room, data) {
  if (data.length < 10 || data.length > 1400 || data[0] !== 3 || !feature('rost')) return;
  const p = room.tv && room.tv.player;
  if (!p || !p.state) return;
  const now = Date.now();
  if (now - (p.voiceWin || 0) > 1000) { p.voiceWin = now; p.voiceN = 0; }
  if (++p.voiceN > 40) return;              // högst 40 paket/s
  const near = mpNear(p, 115);
  if (!near.length) return;
  const b = Buffer.allocUnsafe(data.length + 2);
  b[0] = 4; b.writeUInt16LE(p.id, 1); data.copy(b, 3, 1);
  for (const q of near) if (q.ws.bufferedAmount < 256 * 1024) q.ws.send(b);
}
let mpCountT = 0, mpAllT = 0;
setInterval(() => {
  const n = 1 << MP_Z, now = Date.now();
  const sendCount = now - mpCountT > 5000;
  if (sendCount) mpCountT = now;
  let online = 0;
  for (const p of players.values()) if (p.state) online++;
  // Alla spelares ungefärliga läge (≈4 m) var 2:a sekund, så att stora kartan kan visa även de som är
  // långt borta: [id, X·1e7, Y·1e7, typ (+128 = dold), namn, höjd m]. Högst 300 st.
  let all = null;
  const mpOn = feature('flerspelare');
  if (mpOn && now - mpAllT > 2000 && online > 1) {
    mpAllT = now;
    all = [];
    for (const q of players.values()) {
      if (!q.state) continue;
      all.push([q.id, Math.round(q.X * 1e7), Math.round(q.Y * 1e7), q.state[0], q.name || '', Math.round(q.state.readFloatLE(9))]);
      if (all.length >= 300) break;
    }
  }
  for (const p of players.values()) {
    if (!p.ws || p.ws.readyState !== 1) continue;
    if (sendCount) send(p.ws, { t: 'mpCount', n: online });
    if (all && p.state && p.ws.bufferedAmount < 64 * 1024) send(p.ws, { t: 'mpAll', l: all.filter((e) => e[0] !== p.id) });
    if (!p.state || !mpOn) continue;
    const cx = Math.floor(p.X * n), cy = Math.floor(p.Y * n);
    const out = [];
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const c = mpGrid.get(mpCellKey(cx + dx, cy + dy));
        if (!c) continue;
        for (const q of c) {
          if (q === p || !q.state || p.seen.get(q.id) === q.ver) continue;
          if (p.metaSeen.get(q.id) !== q.nameVer) {
            p.metaSeen.set(q.id, q.nameVer);
            send(p.ws, { t: 'mpMeta', id: q.id, name: q.name });
          }
          p.seen.set(q.id, q.ver);
          out.push(q);
          if (out.length >= 60) break;
        }
      }
    }
    if (!out.length) continue;
    // Skickas inte om mottagaren inte hinner ta emot (mycket data i kö): hoppa över denna gång
    if (p.ws.bufferedAmount > 64 * 1024) { for (const q of out) p.seen.delete(q.id); continue; }
    const b = Buffer.allocUnsafe(3 + out.length * (MP_LEN + 1));
    b[0] = 2; b.writeUInt16LE(out.length, 1);
    let o = 3;
    for (const q of out) { b.writeUInt16LE(q.id, o); q.state.copy(b, o + 2); o += MP_LEN + 1; }
    p.ws.send(b);
  }
}, 50);

wss.on('connection', (ws, req) => {
  const u = new URL(req.url, 'http://x');
  const role = u.searchParams.get('role');
  // Koder: 4 siffror (skapas av TV:n, skrivs in på mobilen) eller 6 siffror (skapas av mobilen vid castning)
  let code = (u.searchParams.get('room') || '').replace(/\D/g, '').slice(0, 6);
  if (code.length !== 4 && code.length !== 6) code = '';
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.ip = clientIp(req);
  const no = denied(ws.ip);
  if (no) return ws.close(4003, no);

  if (role === 'tv') {
    // TV:n får behålla sin gamla kod vid återanslutning om den är ledig
    let room = code ? rooms.get(code) : null;
    if (!room && code) {
      room = { tv: null, ctls: new Set(), emptySince: 0 };
      rooms.set(code, room);
    }
    if (room && room.tv && room.tv !== ws && room.tv.readyState === 1) {
      // Rummet har redan en TV. Oftast är den gamla död utan att det märkts (Chromecasten laddade om
      // sidan, stängdes av eller tappade nätet) – den nya TV:n tar över rummet och den gamla kopplas bort.
      const old = room.tv;
      room.tv = null;
      try { old.close(4001, 'ersatt'); } catch (e) { /* ignorera */ }
      setTimeout(() => { try { old.terminate(); } catch (e) { /* ignorera */ } }, 2000);
    }
    if (!room) {
      code = newCode();
      room = { tv: null, ctls: new Set(), emptySince: 0 };
      rooms.set(code, room);
    }
    room.tv = ws;
    ws.room = code;
    ws.role = 'tv';
    send(ws, { t: 'room', code: code, ctls: room.ctls.size });
    for (const c of room.ctls) send(c, { t: 'tv', on: true });

    const player = mpJoin(ws);
    mods.onJoin(player);
    ws.on('message', (data, isBinary) => {
      if (isBinary) return data[0] === 3 ? mpVoice(room, data) : mpState(player, data);
      const s = data.toString();
      if (s.startsWith('{"t":"mpSay"')) {
        // Pratbubbla (tal till text) → spelare inom 150 m
        try {
          const m = JSON.parse(s);
          const text = String(m.text || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 140);
          if (text && player.state && feature('chatt') && Date.now() - (player.sayT || 0) > 700) {
            player.sayT = Date.now();
            const out = JSON.stringify({ t: 'mpSay', id: player.id, text });
            for (const q of mpNear(player, 150)) q.ws.send(out);
          }
        } catch (e) { /* ignorera */ }
        return;
      }
      if (s.startsWith('{"t":"mod",')) {
        // Till en modds serverdel
        try { const m = JSON.parse(s); if (typeof m.m === 'string') mods.onMessage(player, m); } catch (e) { /* ignorera */ }
        return;
      }
      if (s.startsWith('{"t":"mp"')) {
        // Spelarens namn (valfritt, högst 20 tecken)
        try {
          const m = JSON.parse(s);
          const name = String(m.name || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 20);
          if (name !== player.name) { player.name = name; player.nameVer++; }
        } catch (e) { /* ignorera */ }
        return;
      }
      // TV -> alla mobiler i rummet
      for (const c of room.ctls) send(c, s);
    });
    ws.on('close', () => {
      mpLeave(player);
      if (room.tv !== ws) return;           // en ny TV har redan tagit över rummet
      room.tv = null;
      for (const c of room.ctls) send(c, { t: 'tv', on: false });
    });
    return;
  }

  if (role === 'ctl') {
    let room = rooms.get(code);
    // Mobilen som castar till TV:n skapar rummet själv (create=1) innan TV:n hunnit starta
    if (!room && code.length === 6 && u.searchParams.get('create') === '1') {
      room = { tv: null, ctls: new Set(), emptySince: 0 };
      rooms.set(code, room);
    }
    if (!room) {
      send(ws, { t: 'err', msg: 'Rummet ' + (code || '?') + ' finns inte. Kontrollera koden på TV:n.' });
      return ws.close(4004, 'okänt rum');
    }
    room.ctls.add(ws);
    ws.room = code;
    ws.role = 'ctl';
    send(ws, { t: 'joined', code: code, tv: !!(room.tv && room.tv.readyState === 1) });
    send(room.tv, { t: 'ctl', n: room.ctls.size });

    ws.on('message', (data, isBinary) => {
      if (isBinary) return mpVoice(room, data);
      // Mobil -> TV. Skickas vidare direkt utan tolkning för minsta fördröjning.
      if (room.tv && room.tv.readyState === 1) room.tv.send(data.toString());
    });
    ws.on('close', () => {
      room.ctls.delete(ws);
      send(room.tv, { t: 'ctl', n: room.ctls.size });
    });
    return;
  }
  ws.close(4000, 'okänd roll');
});

// Håll anslutningar vid liv och städa bort döda anslutningar och tomma rum
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch (e) { /* ignorera */ }
  }
  const now = Date.now();
  for (const [code, room] of rooms) {
    const empty = !room.tv && room.ctls.size === 0;
    if (!empty) { room.emptySince = 0; continue; }
    if (!room.emptySince) room.emptySince = now;
    else if (now - room.emptySince > 30 * 60 * 1000) rooms.delete(code);
  }
}, 15000);

// ---------------------------------------------------------------------------
// Serverlista. Huvudservern (MAIN_SERVER) håller listan. Andra servrar med en publik adress (PUBLIC_URL)
// anmäler sig dit var 5:e minut; huvudservern listar dem bara om den själv når adressens /health.
// Spelets meny hämtar api/servrar från sin egen server, som frågar huvudservern.
// ---------------------------------------------------------------------------
const MAIN_SERVER = (process.env.MAIN_SERVER ?? 'https://anderssondavid.se/vehicle').replace(/\/+$/, '');
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const SERVER_NAME = (process.env.SERVER_NAME || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40);
const listed = new Map();          // adress -> { url, name, players, seen }
const announcedBy = new Map();     // ip -> senaste anmälan (ms)
let listCache = null;

function handleServerList(res, local) {
  const now = Date.now();
  for (const [k, e] of listed) if (now - e.seen > 15 * 60000) listed.delete(k);
  const servers = [...listed.values()].sort((a, b) => b.players - a.players).map(({ url, name, players, features }) => ({ url, name, players, features }));
  if (local || !MAIN_SERVER) return sendJson(res, 200, { players: players.size, name: serverName(), features: activeFeatures(), servers });
  // Fråga huvudservern (högst var 30:e sekund)
  if (listCache && now - listCache.t < 30000) return sendJson(res, 200, listCache.j);
  fetch(MAIN_SERVER + '/api/servrar?lokal', { signal: AbortSignal.timeout(5000) })
    .then((r) => r.json())
    .then((j) => {
      listCache = { t: now, j: { main: { url: MAIN_SERVER, players: j.players || 0, features: Array.isArray(j.features) ? j.features : [] }, servers: (j.servers || []).filter((e) => e.url !== MAIN_SERVER) } };
      sendJson(res, 200, listCache.j);
    })
    .catch(() => sendJson(res, 200, { main: { url: MAIN_SERVER, players: null }, servers: [], error: 'Huvudservern svarar inte' }));
}

// Adressen får inte peka på ett internt nät (servern ska inte gå att använda för att nå sådant)
async function publicHost(hostname) {
  try {
    const { address } = await require('dns').promises.lookup(hostname);
    return !/^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|::1$|f[cd]|fe80)/i.test(address);
  } catch (e) { return false; }
}

async function handleAnnounce(req, res, q) {
  const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress;
  if (Date.now() - (announcedBy.get(ip) || 0) < 60000) return sendJson(res, 429, { error: 'för ofta' });
  announcedBy.set(ip, Date.now());
  let url;
  try { url = new URL(q.get('url') || ''); } catch (e) { return sendJson(res, 400, { error: 'ogiltig adress' }); }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.href.length > 200) return sendJson(res, 400, { error: 'ogiltig adress' });
  if (!(await publicHost(url.hostname))) return sendJson(res, 400, { error: 'adressen är inte publik' });
  const base = url.href.replace(/\/+$/, '');
  try {
    const r = await fetch(base + '/health', { signal: AbortSignal.timeout(5000), redirect: 'error' });
    const j = await r.json();
    if (!j.ok || j.game !== 'flyg-och-kor') throw new Error();
    if (!listed.has(base) && listed.size >= 500) return sendJson(res, 503, { error: 'listan är full' });
    const name = String(q.get('namn') || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40) || url.hostname;
    const features = (Array.isArray(j.features) ? j.features : []).slice(0, 20).map((f) => ({ id: String(f && f.id || '').slice(0, 30), i: String(f && f.i || '').slice(0, 4), n: String(f && f.n || '').slice(0, 40) }));
    listed.set(base, { url: base, name, players: Math.max(0, Math.min(999, j.players | 0)), features, seen: Date.now() });
    sendJson(res, 200, { ok: true });
  } catch (e) {
    sendJson(res, 400, { error: 'nådde inte ' + base + '/health' });
  }
}

function announce() {
  if (!PUBLIC_URL || !MAIN_SERVER || PUBLIC_URL === MAIN_SERVER || !settings.listed) return;
  fetch(MAIN_SERVER + '/api/servrar/anmal?url=' + encodeURIComponent(PUBLIC_URL) + '&namn=' + encodeURIComponent(serverName()), { signal: AbortSignal.timeout(15000) })
    .then((r) => r.json())
    .then((j) => { if (!j.ok) console.warn('Serverlistan:', j.error || 'nej'); })
    .catch(() => console.warn('Serverlistan: huvudservern svarar inte'));
}
setTimeout(announce, 10000);
setInterval(announce, 5 * 60000);

mods = require('./mods.js')({
  dir: MODS_DIR, dataDir: DATA_DIR, settings, saveSettings, players, rooms, send, sendJson, mime: MIME, publicHost,
  log: (...a) => console.log(...a),
});

server.listen(PORT, HOST, () => {
  console.log(`Servern lyssnar på http://${HOST}:${PORT}  (TV: /tv, mobil: /kontroll)`);
});
