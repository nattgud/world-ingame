/*
 * live.js – Riktiga flygplan och fartyg i realtid.
 *
 * - Flygplan: /api/flyg (adsb.fi via vår server) var 5:e sekund. Mellan uppdateringarna flyttas
 *   planen med sin fart, kurs och stig-/sjunkhastighet, och när en ny position kommer tonas
 *   skillnaden bort under ett par sekunder (inga ryck).
 * - Fartyg: /api/fartyg (AISStream via vår server) var 15:e sekund, på samma sätt.
 * - Modell efter typ: ADS-B-kategori (A1 lätt … A5 tungt, A7 helikopter) och AIS-fartygstyp,
 *   skalad till fartygets verkliga längd och bredd.
 * - Långt bort: planen ritas större (upp till 3×) och som en prick, så att man ser dem på himlen.
 *   Bortom kamerans far-plan flyttas de in längs siktlinjen och skalas ned lika mycket (ser likadant ut).
 *   På natten blinkar antikollisionsljusen.
 * - Nära: en skylt med anropssignal och flygplanstyp / fartygets namn.
 */
import * as THREE from '../../lib/three/three.module.js';
import { geo, lonToX, latToY } from './geo.js';
import { makePlane, makeHeli, makeAirliner, makeShip, SHIP_SIZE, makeTrainCar, TRAIN_CAR, TRAIN_LOOKS, trainLook } from './models.js';

const AIR_MS = 5000, SHIP_MS = 15000, TRAIN_MS = 5000;
const TRAIN_NUDGE = 0.15;    // tågets fart ändras högst så mycket (andel) för att komma ikapp rapporten
const TRAIN_ACC = 0.7, TRAIN_BRAKE = 1.0;   // m/s²: så fort ett synligt tåg får öka och sänka farten
const TRAIN_ACC_T = 40;     // s: så länge efter en rapport fortsätter tåget öka/minska farten
const TRAIN_RANGE = 4000, LABEL_TRAIN = 1500;   // tåg ritas inom 4 km, skylt inom 1,5 km
const RAIL_SNAP = 60;           // tåget dras till närmaste spår inom så här många meter
const AIR_RANGE = 20000;      // plan längre bort än så ritas inte alls (m)
const SHIP_RANGE = 25000;
const LABEL_AIR = 6000, LABEL_SHIP = 2500;
const _v = new THREE.Vector3();

// Krocklådor (collide.js): [halvbredd, halvlängd, mitt i z, underkant, överkant], fören/fronten åt −z
const TRAIN_BOX = [[1.6, TRAIN_CAR / 2, 0, 0.2, 4.85]];
const NOOP = () => {};
function shipBoxes(o) {
  const [L0, W0] = SHIP_SIZE[o.kind], sl = o.len / L0, sy = Math.pow(sl, 0.85), h = o.len / 2, w = o.wid / 2;
  const big = L0 > 60, f = (big ? 6 : L0 * 0.12) * sy;           // fribord
  const B = [[w, h * 0.85, h * 0.15, -2, f], [w * 0.55, h * 0.15, -h * 0.85, -2, f]];     // skrov och för
  if (o.kind === 'cargo') B.push([w * 0.9, h * 0.6, -h * 0.03, f, f + 4 * sy]);          // containrar
  if (o.kind === 'cargo' || o.kind === 'tanker') B.push([w * 0.9, 6 * sl, h * 0.73, f, f + 14 * sy]);
  else if (o.kind === 'ferry') B.push([w * 0.94, h * 0.72, h * 0.05, f, f + 8 * sy], [w * 0.8, h * 0.4, -h * 0.05, f + 8 * sy, f + 14 * sy]);
  else if (o.kind === 'fishing' || o.kind === 'tug') B.push([w * 0.7, h * 0.22, o.kind === 'tug' ? -h * 0.1 : -h * 0.4, f, f + L0 * 0.16 * sy]);
  else B.push([w * 0.7, h * 0.3, -h * 0.05, f, f + L0 * 0.12 * sy]);
  return B;
}

function labelTexture(text) {
  const cv = document.createElement('canvas'), g = cv.getContext('2d');
  const F = 26;
  g.font = '600 ' + F + 'px system-ui, sans-serif';
  const W = Math.ceil(g.measureText(text).width + 24), H = F + 16;
  cv.width = W; cv.height = H;
  g.font = '600 ' + F + 'px system-ui, sans-serif';
  g.fillStyle = 'rgba(15,20,30,0.72)';
  g.beginPath();
  if (g.roundRect) g.roundRect(0, 0, W, H, 10); else g.rect(0, 0, W, H);
  g.fill();
  g.fillStyle = '#fff';
  g.textBaseline = 'middle';
  g.fillText(text, 12, H / 2 + 1);
  const tex = new THREE.CanvasTexture(cv);
  tex.generateMipmaps = false; tex.minFilter = THREE.LinearFilter;
  return { tex, aspect: W / H };
}

// ADS-B-kategori (+ fart) → modell och skala
function airKind(cat, gs, type) {
  if (cat === 'A7' || /^(EC|AS|R4|R44|R22|H|B06|B407|A109|A139|S76|AW)/.test(type) && cat !== 'A3') return ['heli', 1];
  if (cat === 'A5') return ['jet', 1.75];
  if (cat === 'A4') return ['jet', 1.25];
  if (cat === 'A3') return ['jet', 1];
  if (cat === 'A2') return gs > 120 ? ['jet', 0.7] : ['jet', 0.6];
  if (cat === 'A1' || cat === 'B1' || cat === 'B4' || cat === 'A6') return ['ga', 1];
  if (/^C/.test(cat)) return null;                          // fordon på flygplatsen, hinder m.m.
  if (/^(TWR|GND|SERV|FOLL|EMER|UAV|BALL|GLID)$/.test(type)) return null;   // tornets/markfordonens sändare m.m.
  return gs > 110 ? ['jet', 1] : ['ga', 1];
}

// AIS-fartygstyp (+ längd) → modell
function shipKind(type, len) {
  if (type === 30) return 'fishing';
  if (type === 36) return 'sail';
  if (type === 37) return 'boat';
  if (type === 31 || type === 32 || (type >= 50 && type <= 59)) return 'tug';
  if ((type >= 40 && type <= 49) || (type >= 60 && type <= 69)) return 'ferry';
  if (type >= 70 && type <= 79) return 'cargo';
  if (type >= 80 && type <= 89) return 'tanker';
  if (len > 80) return 'cargo';
  if (len > 25) return 'tug';
  return 'boat';
}

export class LiveTraffic {
  constructor(scene, terrain) {
    this.scene = scene;
    this.terrain = terrain;
    this.rangeMul = 1;          // den automatiska kvaliteten: kortare räckvidd vid lagg
    this.group = new THREE.Group();
    scene.add(this.group);
    this.air = new Map();       // hex -> plan
    this.ships = new Map();     // mmsi -> fartyg
    this.trains = new Map();    // tågnyckel -> tåg
    this.lastTrain = -1e9; this.trainBusy = false;
    this.railIdx = new WeakMap();
    this.lastAir = -1e9; this.lastShip = -1e9;
    this.airBusy = false; this.shipBusy = false;
    this.enabled = true;
    // Modeller (delas av alla plan/fartyg av samma sort)
    this.protos = { jet: makeAirliner(), ga: makePlane(), heli: makeHeli() };
    for (const k of Object.keys(SHIP_SIZE)) this.protos['ship_' + k] = makeShip(k);
    this.trainProtos = {};                             // färg -> [front, mellanvagn] (görs när de behövs)
    this.mats = [];
    for (const p of Object.values(this.protos)) p.traverse((o) => { if (o.material && !this.mats.includes(o.material)) this.mats.push(o.material); });
    for (const m of this.mats) m.fog = true;
    // Prickar (plan långt bort, ljus på natten)
    this.maxDots = 400;
    const dg = new THREE.BufferGeometry();
    this.dotPos = new Float32Array(this.maxDots * 3);
    this.dotCol = new Float32Array(this.maxDots * 3);
    dg.setAttribute('position', new THREE.BufferAttribute(this.dotPos, 3));
    dg.setAttribute('color', new THREE.BufferAttribute(this.dotCol, 3));
    this.dots = new THREE.Points(dg, new THREE.PointsMaterial({ size: 3, sizeAttenuation: false, vertexColors: true, fog: false, depthWrite: false, transparent: true }));
    this.dots.frustumCulled = false;
    this.dots.renderOrder = 4;
    scene.add(this.dots);
    this.labels = [];
    this.night = 0;
    this.clockOff = 0;
  }

  setTint(c) {
    for (const m of this.mats) m.color.copy(c).lerp(new THREE.Color(1, 1, 1), 0.15);
  }

  setEnabled(on) {
    this.enabled = on;
    this.group.visible = this.dots.visible = on;
    for (const l of this.labels) l.sprite.visible = false;
  }

  // Hämtning ----------------------------------------------------------------
  fetchAir(p) {
    this.airBusy = true;
    const ll = geo.toLatLon(p.x, p.z);
    fetch('api/flyg?lat=' + ll.lat.toFixed(2) + '&lon=' + ll.lon.toFixed(2))
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => { if (j) this.applyAir(j); })
      .catch(() => {})
      .finally(() => { this.airBusy = false; });
  }

  fetchShips(p) {
    this.shipBusy = true;
    const ll = geo.toLatLon(p.x, p.z);
    fetch('api/fartyg?lat=' + ll.lat.toFixed(2) + '&lon=' + ll.lon.toFixed(2))
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => { if (j) this.applyShips(j); })
      .catch(() => {})
      .finally(() => { this.shipBusy = false; });
  }

  fetchTrains(p) {
    this.trainBusy = true;
    const req = this.trainReq = (this.trainReq || 0) + 1;      // trainGen: senaste besvarade hämtningen
    const ll = geo.toLatLon(p.x, p.z);
    fetch('api/tag?lat=' + ll.lat.toFixed(2) + '&lon=' + ll.lon.toFixed(2))
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => { if (j && j.trains) { this.applyTrains(j); this.trainsFetched = true; this.trainGen = req; } })
      .catch(() => {})
      .finally(() => { this.trainBusy = false; });
  }

  // Tåg -----------------------------------------------------------------------
  // Trafikverket rapporterar läge, fart och riktning ungefär var 10–15:e sekund. Mellan rapporterna åker
  // tåget längs spåret (järnvägarna i vägdatan) med den rapporterade farten, och med samma acceleration
  // som mellan de två senaste rapporterna (bromsar tåget fortsätter det bromsa lika mycket, tills det
  // står still). Spelet hittar inte på någon egen gas: skiljer sig tåget från där rapporten säger att det
  // är, rättas det med farten: lite (högst TRAIN_NUDGE) vid små fel, mer vid stora, alltid inom ett tågs
// acceleration och broms. Ligger tåget före väntar det, har det vänt bromsar det in och byter riktning.
// Ett synligt tåg flyttas aldrig direkt, bara ett som inte syns.
  // Rapporternas tider skakar flera sekunder (lägena därför ±300 m) och ibland kommer en falsk fart
  // (0 mitt i 190 km/h): en enstaka fart som tåget inte kan ha hunnit få hoppas över.
  // Läget sparas i mercator (X, Y) så att det tål att världens origo flyttas.
  applyTrains(j) {
    const now = Date.now(), lag = Math.max(0, now - (j.now || now)), seen = new Set(), cam = this.camPos;
    for (const [key, lat, lon, v0, brg, age, num, kind] of j.trains) {
      if (age > 8 * 60000) continue;
      const v = Math.max(0, v0);                       // står still ibland som −0,3
      seen.add(key);
      const r = brg * Math.PI / 180, bx = Math.sin(r), bz = -Math.cos(r);
      const rt = now - lag - age;                     // när rapporten gjordes (vår klocka)
      let o = this.trains.get(key);
      const isNew = !o;
      if (!o) {
        let h = 0; for (const c of String(key)) h = (h * 31 + c.charCodeAt(0)) | 0;
        o = { X: 0, Y: 0, dir: { x: bx, z: bz }, v, rv: v, rt, a: 0, err: 0, cars: 3 + (Math.abs(h) % 4), group: null, shown: false, len: TRAIN_CAR, y: null, fresh: true };
        this.trains.set(key, o);
      }
      // Namnet (operatören) kan komma först i en senare rapport: tåget får då rätt färger
      if (kind && kind !== o.kind) {
        o.kind = kind;
        if (o.group && o.look !== trainLook(kind)) { this.group.remove(o.group); o.group = null; o.shown = false; }
      }
      if (!isNew && Math.abs(rt - o.rt) > 1000) {
        // Ny rapport: accelerationen sedan förra (rimliga gränser för ett tåg)
        const dts = (rt - o.rt) / 1000;
        if (dts > 0 && !o.odd && Math.abs(v - this.trainSpeed(o, rt)) > 4 + 1.5 * dts) { o.odd = true; o.seen = now; continue; }
        o.odd = false;
        o.a = dts > 0 && dts < 180 ? Math.max(-1.2, Math.min(0.8, (v - o.rv) / dts)) : 0;
        o.rv = v; o.rt = rt;
      } else if (!o.fresh) { o.seen = now; continue; }  // samma rapport som förut (utom efter dold flik)
      o.label = 'Tåg ' + (num || key.split('/')[0]) + (kind ? ' · ' + kind : '');
      // Var tåget är nu enligt rapporten: från rapportens läge framåt längs spåret
      const M = geo.M, px = (lonToX(lon) - geo.X0) * M, pz = (latToY(lat) - geo.Y0) * M;
      const near = !cam || Math.hypot(px - cam.x, pz - cam.z) < TRAIN_RANGE * this.rangeMul + 3000;
      const E = this.walkRail(px, pz, bx, bz, this.trainDist(o, now), near);
      const hx = (o.X - geo.X0) * M, hz = (o.Y - geo.Y0) * M;
      const turned = v > 0.5 && o.dir.x * bx + o.dir.z * bz < 0;         // vänt (ändstation)
      if (o.fresh || !o.shown) {
        o.X = E.x / M + geo.X0; o.Y = E.z / M + geo.Y0; o.dir = { x: E.dx, z: E.dz }; o.err = 0; o.fresh = false;
        o.vm = o.v = this.trainSpeed(o, now); o.rev = false;
      } else {
        o.err = (E.x - hx) * o.dir.x + (E.z - hz) * o.dir.z;            // + = tåget borde vara längre fram
        o.rev = turned;                                                   // bromsa in och byt riktning
      }
      o.seen = now;
    }
    for (const [k, o] of this.trains) if (!seen.has(k) && now - o.seen > 60000) { if (o.group) this.group.remove(o.group); this.trains.delete(k); }
  }

  // Tågets fart (m/s) vid tiden t (ms): rapportens fart + accelerationen, högst TRAIN_ACC_T s framåt
  trainSpeed(o, t) {
    const tau = Math.min(TRAIN_ACC_T, Math.max(0, (t - o.rt) / 1000));
    return Math.max(0, Math.min(70, o.rv + 15, o.rv + o.a * tau));
  }

  // Sträckan (m) tåget åkt sedan rapporten fram till tiden t
  trainDist(o, t) {
    const T = Math.max(0, (t - o.rt) / 1000);
    let d = 0;
    for (let s = 0; s < T; s += 0.5) { const h = Math.min(0.5, T - s); d += this.trainSpeed(o, o.rt + (s + h / 2) * 1000) * h; }
    return d;
  }

  // Gå dist m längs spåret från (x, z) åt (dx, dz). Utan spår (eller långt bort: rail = false) rakt fram.
  walkRail(x, z, dx, dz, dist, rail) {
    const s0 = rail && this.railNear(x, z, RAIL_SNAP);
    if (s0) { x = s0.x; z = s0.z; const sg = s0.tx * dx + s0.tz * dz < 0 ? -1 : 1; dx = s0.tx * sg; dz = s0.tz * sg; }
    while (dist > 0.01) {
      const st = rail ? Math.min(20, dist) : dist;
      x += dx * st; z += dz * st; dist -= st;
      const r = rail && this.railNear(x, z, RAIL_SNAP);
      if (r) { x = r.x; z = r.z; const sg = r.tx * dx + r.tz * dz < 0 ? -1 : 1; dx = r.tx * sg; dz = r.tz * sg; }
    }
    return { x, z, dx, dz };
  }

  // Spårbitar i z14-vägrutan som rutnät (16 × 16 celler): [ax, az, bx, bz] i rutans enheter
  railCells(rd) {
    let G = this.railIdx.get(rd);
    if (G) return G;
    G = Array.from({ length: 256 }, () => []);
    for (const l of rd) {
      if ((l[0] & 15) !== 8) continue;
      for (let i = 1; i + 3 < l.length; i += 2) {
        const ax = l[i], az = l[i + 1], bx = l[i + 2], bz = l[i + 3];
        const c = (v) => Math.max(0, Math.min(15, Math.floor(v / 256)));
        for (let cz = c(Math.min(az, bz)); cz <= c(Math.max(az, bz)); cz++) for (let cx = c(Math.min(ax, bx)); cx <= c(Math.max(ax, bx)); cx++) G[cz * 16 + cx].push(ax, az, bx, bz);
      }
    }
    this.railIdx.set(rd, G);
    return G;
  }

  // Närmaste spår inom R m från världspunkten (x, z): { x, z, tx, tz } (tangent, enhetsvektor) eller null
  railNear(x, z, R) {
    const T = this.terrain, sc = geo.tileSize(14) / 4096;
    const a = geo.worldToTile(14, x - R, z - R), b = geo.worldToTile(14, x + R, z + R);
    let best = null, bd = R * R;
    for (let ty = a.ty; ty <= b.ty; ty++) for (let tx = a.tx; tx <= b.tx; tx++) {
      const rd = T.roadData && T.roadData.get(tx + '/' + ty);
      if (!rd) continue;
      const G = this.railCells(rd), o = geo.tileOrigin(14, tx, ty);
      const px = (x - o.x) / sc, pz = (z - o.z) / sc, r = R / sc;
      const c = (v) => Math.max(0, Math.min(15, Math.floor(v / 256)));
      for (let cz = c(pz - r); cz <= c(pz + r); cz++) for (let cx = c(px - r); cx <= c(px + r); cx++) {
        const S = G[cz * 16 + cx];
        for (let i = 0; i < S.length; i += 4) {
          const ax = S[i], az = S[i + 1], ex = S[i + 2] - ax, ez = S[i + 3] - az, el = ex * ex + ez * ez;
          if (!el) continue;
          const t = Math.max(0, Math.min(1, ((px - ax) * ex + (pz - az) * ez) / el));
          const qx = (ax + ex * t) * sc + o.x, qz = (az + ez * t) * sc + o.z;
          const d = (qx - x) * (qx - x) + (qz - z) * (qz - z);
          if (d < bd) { bd = d; const L = Math.sqrt(el); best = { x: qx, z: qz, tx: ex / L, tz: ez / L }; }
        }
      }
    }
    // Spåren i tunnlarna (tunnels.js) – där marken också har ett spår lika nära gäller det
    const u = T.tunnels && T.tunnels.railNear(x, z, R);
    if (u && (!best || u.d + 1 < Math.sqrt(bd))) best = u;
    return best;
  }

  updateTrains(cam, dt, cand) {
    this.camPos = cam;
    const now = Date.now();
    for (const o of this.trains.values()) {
      const M = geo.M;
      // Framåt längs spåret i modellens fart; skillnaden mot rapporten tas in med högst TRAIN_NUDGE av farten
      let hx = (o.X - geo.X0) * M, hz = (o.Y - geo.Y0) * M;
      const s = this.railNear(hx, hz, RAIL_SNAP);
      if (s) { const sg = s.tx * o.dir.x + s.tz * o.dir.z < 0 ? -1 : 1; o.dir = { x: s.tx * sg, z: s.tz * sg }; }
      // Modellens fart (rapporten + accelerationen), utjämnad så att en ny rapport inte ger ryck
      const tv = this.trainSpeed(o, now);
      if (o.vm == null) o.vm = tv;
      if (o.v == null) o.v = o.vm;
      o.vm += Math.max(-1.5 * dt, Math.min(1.2 * dt, tv - o.vm));
      // Felrättning: önskad fart = modellens + en del av felet. Små fel (rapporterna skakar ±300 m) högst
      // TRAIN_NUDGE av farten, stora fel upp till 40 % + 5 m/s. Ligger tåget före saktar det in, eller står
      // och väntar (backar aldrig). Har modellen stannat men tåget är bakom rullar det in som mot en perrong.
      const e = o.err || 0;
      let want;
      if (o.rev) want = 0;                                           // vänt: bromsa till stopp först
      else if (o.vm > 0.5) {
        const cap = Math.max(TRAIN_NUDGE * o.vm, Math.min(0.4 * o.vm + 5, Math.abs(e) / 100));
        want = Math.max(0, Math.min(70, o.vm + Math.max(-cap, Math.min(cap, e / 30))));
      } else want = e > 3 ? Math.min(25, Math.sqrt(2 * 0.6 * e)) : 0;
      o.v += Math.max(-TRAIN_BRAKE * dt, Math.min(TRAIN_ACC * dt, want - o.v));
      if (o.rev && o.v < 0.05) {                                    // stillastående: byt riktning
        o.v = 0; o.rev = false; o.dir = { x: -o.dir.x, z: -o.dir.z }; o.err = -e;
      } else o.err = e - (o.v - o.vm) * dt;
      hx += o.dir.x * o.v * dt; hz += o.dir.z * o.v * dt;
      // Dra tåget till spåret, men i sidled högst ~6 m/s (inga hopp mellan spår bredvid varandra)
      const s2 = this.railNear(hx, hz, RAIL_SNAP);
      if (s2) {
        const ox = s2.x - hx, oz = s2.z - hz, d = Math.hypot(ox, oz), lim = 0.05 + 6 * dt;
        if (d <= lim) { hx = s2.x; hz = s2.z; } else { hx += ox * lim / d; hz += oz * lim / d; }
      }
      o.X = hx / M + geo.X0; o.Y = hz / M + geo.Y0;
      const hd = Math.hypot(hx - cam.x, hz - cam.z);
      // Inget spår i närheten: tåget går i tunnel (tunnlar finns inte i spårdatan) eller spåren har inte laddats
      if (hd > TRAIN_RANGE * this.rangeMul || !s2) { if (o.group) o.group.visible = false; o.shown = false; continue; }
      if (!o.group) {
        o.group = new THREE.Group();
        const lk = o.look = trainLook(o.kind);
        const pr = this.trainProtos[lk] || (this.trainProtos[lk] = [makeTrainCar(true, TRAIN_LOOKS[lk]), makeTrainCar(false, TRAIN_LOOKS[lk])]);
        for (let i = 0; i < o.cars; i++) {
          const m = (i === 0 || i === o.cars - 1 ? pr[0] : pr[1]).clone();
          m.rotation.order = 'YXZ';
          o.group.add(m);
        }
        this.group.add(o.group);
      }
      o.group.visible = true; o.shown = true;
      // Vagnarna bakåt längs spåret: varje vagns bakre ände hittas på spåret ett vagnslängd bakom den främre
      let fx = hx, fz = hz, dx = o.dir.x, dz = o.dir.z;
      let fy = this.trainY(fx, fz, o.y, s2.tun);
      for (let i = 0; i < o.cars; i++) {
        let bx = fx - dx * TRAIN_CAR, bz = fz - dz * TRAIN_CAR;
        const sb = this.railNear(bx, bz, 15);
        if (sb) { bx = sb.x; bz = sb.z; }
        const L = Math.hypot(fx - bx, fz - bz) || 1;
        dx = (fx - bx) / L; dz = (fz - bz) / L;
        bx = fx - dx * TRAIN_CAR; bz = fz - dz * TRAIN_CAR;
        const by = this.trainY(bx, bz, fy, sb ? sb.tun : null);
        const m = o.group.children[i];
        // Vagnen bortom spårets ände: inne i en tunnel (tunnlarna finns inte i spårdatan) – syns inte
        m.visible = !!this.railNear((fx + bx) / 2, (fz + bz) / 2, 8);
        m.position.set((fx + bx) / 2, (fy + by) / 2, (fz + bz) / 2);
        // Modellens front är åt −z; sista vagnen (hytt) vänd bakåt
        const yaw = Math.atan2(-dx, -dz) + (i === o.cars - 1 && i > 0 ? Math.PI : 0);
        m.rotation.set((i === o.cars - 1 && i > 0 ? -1 : 1) * Math.atan2(fy - by, TRAIN_CAR), yaw, 0);
        if (i === 0) o.y = fy;
        fx = bx; fz = bz; fy = by;
      }
      o.mesh = o.group.children[0];
      if (hd < LABEL_TRAIN) cand.push([hd, o, 0]);
    }
  }

  // Rälsens höjd: marken, eller en bro om en ligger nära förra höjden
  trainY(x, z, prev, tun) {
    if (tun != null) return tun;                                    // golvet i en tunnel
    const T = this.terrain;
    const g = T.heightAt(x, z);
    if (g == null) return prev != null ? prev : 0;
    const b = T.surfaceAt ? T.surfaceAt(x, z, (prev != null ? prev : g) + 3) : g;
    return b != null ? b : g;
  }

  // Ett objekt (plan/fartyg) får nytt läge: position (absolut mercator), hastighet och tidpunkt.
  // Skillnaden mot där det ritas just nu sparas som "fel" som tonas bort.
  retarget(o, lat, lon, y, vx, vz, vy, t0, now) {
    const had = o.mesh && o.shown;
    if (had) _v.copy(o.disp);
    o.X = lonToX(lon); o.Y = latToY(lat); o.y0 = y; o.vx = vx; o.vz = vz; o.vy = vy; o.t0 = t0;
    if (had) {
      this.predict(o, now);
      o.err.set(_v.x - o.pred.x, _v.y - o.pred.y, _v.z - o.pred.z);
      if (o.err.lengthSq() > 2000 * 2000) o.err.set(0, 0, 0);   // för stort hopp: flytta direkt
    }
  }

  predict(o, now) {
    const dt = Math.min(120, (now - o.t0) / 1000);
    o.pred.set((o.X - geo.X0) * geo.M + o.vx * dt, o.y0 + o.vy * dt, (o.Y - geo.Y0) * geo.M + o.vz * dt);
  }

  applyAir(j) {
    const now = Date.now();
    // Dataålder: servern säger när datan var färsk (dess klocka); "now" här är vår klocka
    const lag = Math.max(0, (j.server || now) - (j.now || now));
    const seen = new Set();
    for (const a of j.ac) {
      const [hex, lat, lon, alt, gs, trk, vr, age, type, cat, flight] = a;
      const kind = airKind(cat, gs, type);
      if (!kind) continue;
      seen.add(hex);
      let o = this.air.get(hex);
      if (!o) {
        o = { kind: kind[0], scale: kind[1], disp: new THREE.Vector3(), pred: new THREE.Vector3(), err: new THREE.Vector3(), mesh: null, shown: false, trk, bank: 0 };
        this.air.set(hex, o);
      }
      // Svängning: kursändring sedan förra uppdateringen → bankvinkel
      if (o.tUpd) {
        let d = trk - o.trk; d = ((d + 540) % 360) - 180;
        const w = d * Math.PI / 180 / Math.max(1, (now - o.tUpd) / 1000);
        o.bankT = Math.max(-0.5, Math.min(0.5, Math.atan(gs * w / 9.81)));
      }
      o.trk = trk; o.gs = gs; o.tUpd = now;
      o.ground = alt < 0;
      o.label = (flight || hex.toUpperCase()) + (type ? ' · ' + type : '');
      const r = trk * Math.PI / 180;
      this.retarget(o, lat, lon, o.ground ? 0 : alt, Math.sin(r) * gs, -Math.cos(r) * gs, o.ground ? 0 : vr, now - lag - age, now);
      o.seen = now;
    }
    for (const [k, o] of this.air) if (!seen.has(k) && now - o.seen > 30000) this.drop(this.air, k, o);
  }

  applyShips(j) {
    const now = Date.now();
    const lag = Math.max(0, now - (j.now || now));
    const seen = new Set();
    for (const s of j.ships) {
      const [mmsi, lat, lon, sog, cog, hdg, age, type, len, wid, name] = s;
      if (age > 30 * 60000) continue;
      seen.add(mmsi);
      const kind = shipKind(type, len);
      let o = this.ships.get(mmsi);
      if (o && o.kind !== kind) { this.drop(this.ships, mmsi, o); o = null; }
      if (!o) {
        o = { kind, disp: new THREE.Vector3(), pred: new THREE.Vector3(), err: new THREE.Vector3(), mesh: null, shown: false, hdg: cog };
        this.ships.set(mmsi, o);
      }
      const [L0, W0] = SHIP_SIZE[kind];
      o.len = len > 2 ? len : L0; o.wid = wid > 0.5 ? wid : W0 * o.len / L0;
      o.label = name || '';
      const moving = sog > 0.4;
      if (hdg >= 0) o.hdg = hdg; else if (moving) o.hdg = cog;
      const r = cog * Math.PI / 180, v = moving ? sog : 0;
      // AIS-positioner kan vara minuter gamla: räkna högst 3 min framåt (sedan står fartyget kvar)
      this.retarget(o, lat, lon, 0, Math.sin(r) * v, -Math.cos(r) * v, 0, now - lag - age, now);
      o.maxDt = 180;
      o.seen = now;
    }
    for (const [k, o] of this.ships) if (!seen.has(k) && now - o.seen > 60000) this.drop(this.ships, k, o);
  }

  // Kopia av en modell (delar geometri och material). Propellern/rotorerna pekas om till kopians egna delar.
  cloneProto(name) {
    const src = this.protos[name], m = src.clone();
    m.userData = {};
    for (const [k, part] of Object.entries(src.userData)) {
      const i = src.children.indexOf(part);
      if (i >= 0) m.userData[k] = m.children[i];
    }
    return m;
  }

  drop(map, k, o) {
    if (o.mesh) this.group.remove(o.mesh);
    map.delete(k);
  }

  // Varje bildruta ------------------------------------------------------------
  // Lägena för kartorna (det som redan hämtats – inga extra anrop): [x, z, typ 0 flyg/1 fartyg/2 tåg, kurs rad]
  mapItems() {
    const out = [];
    if (!this.enabled) return out;
    for (const o of this.air.values()) if (o.disp && !o.ground) out.push([o.disp.x, o.disp.z, 0, (o.trk || 0) * Math.PI / 180]);
    for (const o of this.ships.values()) if (o.disp) out.push([o.disp.x, o.disp.z, 1, (o.hdg || 0) * Math.PI / 180]);
    for (const o of this.trains.values()) if (o.X != null && o.dir) out.push([(o.X - geo.X0) * geo.M, (o.Y - geo.Y0) * geo.M, 2, Math.atan2(o.dir.x, -o.dir.z)]);
    return out;
  }

  // Det man kan krocka med nära (x, z): vagnarna och fartygen där de ritas just nu (se collide.js)
  solids(x, z) {
    const out = this.solidList || (this.solidList = []);
    out.length = 0;
    if (!this.enabled) return out;
    const M = geo.M;
    for (const [k, o] of this.trains) {
      if (!o.shown || !o.group) continue;
      if (Math.hypot((o.X - geo.X0) * M - x, (o.Y - geo.Y0) * M - z) > o.cars * TRAIN_CAR + 30) continue;
      for (const m of o.group.children) {
        if (!m.visible || Math.hypot(m.position.x - x, m.position.z - z) > 30) continue;
        const s = m.userData.sol || (m.userData.sol = { id: 'tag:' + k, kind: 'train', name: 'ett tåg', boxes: TRAIN_BOX, r: 30, h: 8, fixed: true, solid: NOOP, vel: { x: 0, y: 0, z: 0 } });
        s.x = m.position.x; s.y = m.position.y; s.z = m.position.z; s.yaw = m.rotation.y;
        s.vel.x = o.dir.x * o.v; s.vel.z = o.dir.z * o.v;
        out.push(s);
      }
    }
    for (const [k, o] of this.ships) {
      if (!o.shown || !o.mesh || !o.mesh.visible) continue;
      const r = Math.hypot(o.len, o.wid) / 2 + 10;
      if (Math.abs(o.disp.x - x) > r || Math.abs(o.disp.z - z) > r) continue;
      let s = o.sol;
      if (!s || s.len !== o.len || s.wid !== o.wid) {
        s = o.sol = { id: 'fartyg:' + k, kind: 'ship', name: o.len > 25 ? 'ett fartyg' : 'en båt', len: o.len, wid: o.wid, boxes: shipBoxes(o), r, h: 60,
          mass: Math.max(3000, 60 * o.len * o.wid * o.wid), solid: NOOP, vel: { x: 0, y: 0, z: 0 } };
      }
      s.x = o.disp.x; s.y = o.disp.y; s.z = o.disp.z; s.yaw = o.mesh.rotation.y;
      const go = Date.now() < o.t0 + (o.maxDt || 180) * 1000 ? 1 : 0;      // gammalt läge: fartyget ritas stilla
      s.vel.x = o.vx * go; s.vel.z = o.vz * go;
      out.push(s);
    }
    return out;
  }

  update(p, camera, now, dt, night, active) {
    if (!this.enabled) return;
    const t = Date.now();
    // Fliken var dold (eller spelet stod still): tågen har inte rört sig under tiden. Låt nästa rapport
    // från servern bestämma var de är, direkt, i stället för att låta dem köra ikapp.
    if (this.lastUpd && t - this.lastUpd > 1500) {
      for (const o of this.trains.values()) o.fresh = true;
      this.lastTrain = -1e9;
    }
    this.lastUpd = t;
    if (active) {
      if (!this.airBusy && t - this.lastAir > AIR_MS) { this.lastAir = t; this.fetchAir(p); }
      if (!this.shipBusy && t - this.lastShip > SHIP_MS) { this.lastShip = t; this.fetchShips(p); }
      if (!this.trainBusy && t - this.lastTrain > TRAIN_MS) { this.lastTrain = t; this.fetchTrains(p); }
    }
    const cam = camera.position;
    const lim = camera.far * 0.55;
    const fade = Math.exp(-dt / 1.2);
    let nd = 0;
    const blink = (t % 1200) < 90, strobe = (t % 1500) > 1380;
    const cand = [];

    // Flygplan
    // Långt utanför räckvidden: hoppa över i en sekund (hundratals plan och fartyg runt en storstad)
    for (const o of this.air.values()) {
      if (o.farUntil > t) continue;
      this.predict(o, t);
      o.err.multiplyScalar(fade);
      o.disp.copy(o.pred).add(o.err);
      const dx = o.disp.x - cam.x, dz = o.disp.z - cam.z;
      const hd = Math.hypot(dx, dz);
      if (hd > AIR_RANGE * this.rangeMul) { if (o.mesh) o.mesh.visible = false; o.shown = false; if (hd > AIR_RANGE + 2000) { o.farUntil = t + 1000; o.err.set(0, 0, 0); } continue; }
      if (!o.mesh) {
        o.mesh = this.cloneProto(o.kind);
        o.mesh.rotation.order = 'YXZ';
        this.group.add(o.mesh);
      }
      // På marken: följ terrängen
      if (o.ground || o.disp.y < 50) {
        const g = this.terrain.heightAt(o.disp.x, o.disp.z);
        if (g != null) {
          const gear = o.kind === 'jet' ? 3.6 * o.scale : o.kind === 'ga' ? 1.6 : 0;
          if (o.ground || o.disp.y < g + gear) o.disp.y = g + gear;
        }
      }
      o.shown = true;
      const d = Math.hypot(hd, o.disp.y - cam.y);
      // Långt bort större (upp till 3×) så att planet syns; bortom far-planet: in längs siktlinjen
      const ex = Math.min(3, Math.max(1, d / 1500));
      const k = d > lim ? lim / d : 1;
      o.mesh.visible = true;
      o.mesh.position.set(cam.x + (o.disp.x - cam.x) * k, cam.y + (o.disp.y - cam.y) * k, cam.z + (o.disp.z - cam.z) * k);
      o.mesh.scale.setScalar(o.scale * ex * k);
      o.bank = (o.bank || 0) + ((o.bankT || 0) - (o.bank || 0)) * Math.min(1, dt * 1.5);
      o.mesh.rotation.set(o.ground ? 0 : Math.atan2(o.vy, Math.max(30, o.gs || 0)), -o.trk * Math.PI / 180, o.ground ? 0 : -o.bank);
      if (o.mesh.userData.prop) o.mesh.userData.prop.rotation.z += dt * 40;
      if (o.mesh.userData.rotor) { o.mesh.userData.rotor.rotation.y += dt * 28; o.mesh.userData.tail.rotation.x += dt * 48; }
      // Prick: långt bort, och på natten antikollisionsljus
      if (nd < this.maxDots && (d > 2500 || night > 0.5) && !o.ground) {
        const i = nd * 3;
        this.dotPos[i] = o.mesh.position.x; this.dotPos[i + 1] = o.mesh.position.y; this.dotPos[i + 2] = o.mesh.position.z;
        if (night > 0.5) {
          const c = strobe ? [1, 1, 1] : blink ? [1, 0.15, 0.1] : [0.55, 0.12, 0.1];
          this.dotCol[i] = c[0]; this.dotCol[i + 1] = c[1]; this.dotCol[i + 2] = c[2];
        } else { this.dotCol[i] = 0.3; this.dotCol[i + 1] = 0.32; this.dotCol[i + 2] = 0.36; }
        nd++;
      }
      if (d < LABEL_AIR) cand.push([d, o, 1]);
    }

    // Fartyg
    for (const o of this.ships.values()) {
      if (o.farUntil > t) continue;
      this.predict(o, Math.min(t, o.t0 + (o.maxDt || 180) * 1000));
      o.err.multiplyScalar(fade);
      o.disp.copy(o.pred).add(o.err);
      const dx = o.disp.x - cam.x, dz = o.disp.z - cam.z;
      const hd = Math.hypot(dx, dz);
      if (hd > SHIP_RANGE * this.rangeMul) { if (o.mesh) o.mesh.visible = false; o.shown = false; if (hd > SHIP_RANGE + 1000) { o.farUntil = t + 1000; o.err.set(0, 0, 0); } continue; }
      const g = this.terrain.heightAt(o.disp.x, o.disp.z);
      if (g == null) { if (o.mesh) o.mesh.visible = false; continue; }
      if (!o.mesh) {
        o.mesh = this.cloneProto('ship_' + o.kind);
        this.group.add(o.mesh);
      }
      o.shown = true;
      o.mesh.visible = true;
      // Vattenytan: höjdmodellen är platt över vatten (havet ~0 m, sjöarna sin egen nivå)
      o.disp.y = Math.max(-1, g) - 0.2;
      const [L0, W0] = SHIP_SIZE[o.kind];
      const sl = o.len / L0;
      o.mesh.position.copy(o.disp);
      o.mesh.scale.set(o.wid / W0, Math.pow(sl, 0.85), sl);
      o.mesh.rotation.y = -o.hdg * Math.PI / 180;
      if (night > 0.5 && nd < this.maxDots && hd > 300) {
        const i = nd * 3;
        this.dotPos[i] = o.disp.x; this.dotPos[i + 1] = o.disp.y + Math.min(30, o.len * 0.2) + 2; this.dotPos[i + 2] = o.disp.z;
        this.dotCol[i] = 1; this.dotCol[i + 1] = 0.95; this.dotCol[i + 2] = 0.8;
        nd++;
      }
      if (hd < LABEL_SHIP && o.label) cand.push([hd, o, 0]);
    }
    this.updateTrains(cam, Math.min(dt, 0.5), cand);
    this.dots.geometry.setDrawRange(0, nd);
    this.dots.geometry.attributes.position.needsUpdate = true;
    this.dots.geometry.attributes.color.needsUpdate = true;

    // Skyltar: de 10 närmaste
    cand.sort((a, b) => a[0] - b[0]);
    for (let i = 0; i < 10; i++) {
      let L = this.labels[i];
      const c = cand[i];
      if (!c) { if (L) L.sprite.visible = false; continue; }
      if (!L) {
        const sp = new THREE.Sprite(new THREE.SpriteMaterial({ depthTest: false, depthWrite: false, transparent: true, fog: false, sizeAttenuation: false }));
        sp.center.set(0.5, 0);
        sp.renderOrder = 10;
        this.scene.add(sp);
        L = this.labels[i] = { sprite: sp, text: '' };
      }
      const o = c[1];
      if (L.text !== o.label) {
        if (L.sprite.material.map) L.sprite.material.map.dispose();
        const { tex, aspect } = labelTexture(o.label);
        L.sprite.material.map = tex; L.sprite.material.needsUpdate = true;
        L.text = o.label; L.aspect = aspect;
      }
      L.sprite.visible = true;
      const lift = c[2] ? 6 * o.mesh.scale.x : Math.min(40, o.len * 0.3) + 4;
      L.sprite.position.set(o.mesh.position.x, o.mesh.position.y + lift, o.mesh.position.z);
      const s = 0.035;
      L.sprite.scale.set(s * L.aspect, s, 1);
      L.sprite.material.opacity = Math.min(1, ((c[2] ? LABEL_AIR : LABEL_SHIP) - c[0]) / 800);
    }
  }

}
