/*
 * roadmesh.js – Vägar och broar som egen geometri ovanpå marken (inte inritade i flygbilden).
 *
 * Vägar: platta band som följer chunkens egna trianglar (samma höjd som marken under, lite upplyfta),
 * filmarkeringar som tunna streck nära fordonet. Gång-/cykelvägar och järnvägar ritas inte.
 * Broar (OSM bridge=yes): däck med räcken och pelare. Däckets höjd går rakt mellan landfästena –
 * höjdmodellen är marken under bron, så den kan inte användas på själva bron.
 *
 * Vägkod: klass | filer << 4 | enkelriktad << 8 | bro << 9. Koordinater per z14-ruta 0..4096
 * (broar kan sticka ut utanför rutan – servern fogar ihop dem med grannrutornas bitar).
 */
import * as THREE from '../../lib/three/three.module.js';

export const ROAD_W = [14, 11, 9, 7.5, 6.5, 5, 3.2, 1.6, 2.2, 3];   // m, klass 0–9 (motorväg … infart)
const LANE_W = [3.6, 3.5, 3.25, 3.25, 3.0, 2.9];
const SHOULDER = [3.0, 2.2, 1.2, 1.0, 0.7, 0.4];
export function roadLanes(code) {
  const c = code & 15, n = (code >> 4) & 15, ow = (code >> 8) & 1;
  if (c > 4 && !n) return 0;                       // mindre vägar utan uppgift: gammal bredd, inga filer
  return n || (ow && c >= 3 ? 1 : 2);   // motorväg, motortrafikled, riksväg: två filer per körbana
}
export function roadWidth(code) {
  const c = code & 15, n = c <= 5 ? roadLanes(code) : 0;
  return n ? n * LANE_W[c] + SHOULDER[c] : ROAD_W[c];
}
// Bredd på en bro (järnvägsbro och gångbro är bredare än själva spåret/stigen)
function deckWidth(code) {
  const c = code & 15;
  return c === 8 ? 5.5 : c === 7 ? 3.2 : roadWidth(code) + 2;   // vägbanan + kantbalk och räcke (1 m per sida)
}

const ASPHALT = [0.3, 0.3, 0.32], GRAVEL = [0.55, 0.49, 0.38], MARK = [0.92, 0.91, 0.86];
const CONCRETE = [0.66, 0.65, 0.62], BALLAST = [0.4, 0.37, 0.34], DECK_PATH = [0.6, 0.58, 0.55];
const roadColor = (c) => (c === 6 ? GRAVEL : ASPHALT);
export const drawsRoad = (c) => c <= 6 || c === 9;   // inte gångvägar (7) eller järnväg (8)

const DECK_SHADE = [0.95, 0.95, 0.95];   // flygbild på brodäcket: ungefär som plan mark
const LIFT = 0.12;           // m över marken (plus polygon offset i materialet)
const MARK_LIFT = 0.16;
const DECK_T = 1.1;          // däckets tjocklek
const RAIL_H = 0.9;          // räckets höjd
const PILLAR_EVERY = 28;     // m mellan pelarna

class Buf {
  constructor() { this.p = []; this.c = []; this.i = []; this.u = []; this.n = 0; }
  v(x, y, z, c) { this.p.push(x, y, z); this.c.push(c[0], c[1], c[2]); return this.n++; }
  geom() {
    if (!this.i.length) return null;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.p, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.c, 3));
    if (this.u.length) g.setAttribute('uv', new THREE.Float32BufferAttribute(this.u, 2));
    g.setIndex(this.n > 65535 ? new THREE.Uint32BufferAttribute(this.i, 1) : new THREE.Uint16BufferAttribute(this.i, 1));
    g.computeBoundingSphere();
    return g;
  }
}

// Linje i chunkens koordinater (meter), uppdelad i bitar på högst "step" meter. Returnerar [x, z, s] per punkt (s = båglängd).
function densify(line, step) {
  const { l, ox, oz, sc } = line, out = [];
  let s = 0;
  for (let i = 1; i + 3 < l.length; i += 2) {
    const ax = ox + l[i] * sc, az = oz + l[i + 1] * sc, bx = ox + l[i + 2] * sc, bz = oz + l[i + 3] * sc;
    const len = Math.hypot(bx - ax, bz - az), n = Math.max(1, Math.ceil(len / step));
    for (let k = 0; k < n; k++) { out.push(ax + (bx - ax) * k / n, az + (bz - az) * k / n, s + len * k / n); }
    s += len;
  }
  out.push(ox + l[l.length - 2] * sc, oz + l[l.length - 1] * sc, s);
  return out;
}

// Normal (åt vänster) per punkt med geringsfaktor, så att bandet behåller bredden i kurvor
function normals(pts) {
  const P = pts.length / 3, nrm = new Float32Array(P * 3);
  const segN = (k) => {
    const dx = pts[(k + 1) * 3] - pts[k * 3], dz = pts[(k + 1) * 3 + 1] - pts[k * 3 + 1], l = Math.hypot(dx, dz) || 1;
    return [-dz / l, dx / l];
  };
  for (let k = 0; k < P; k++) {
    const a = segN(Math.max(0, k - 1)), b = segN(Math.min(P - 2, k));
    let nx = a[0] + b[0], nz = a[1] + b[1];
    const l = Math.hypot(nx, nz);
    if (l < 1e-6) { nx = b[0]; nz = b[1]; } else { nx /= l; nz /= l; }
    const m = 1 / Math.max(0.5, nx * b[0] + nz * b[1]);
    nrm[k * 3] = nx; nrm[k * 3 + 1] = nz; nrm[k * 3 + 2] = m;
  }
  return nrm;
}

const inside = (x, z, size) => x >= 0 && x < size && z >= 0 && z < size;

// Band längs linjen: lateral offset "off", halv bredd "hw". Bara bitar vars mittpunkt ligger i chunken
// (grannchunken ritar resten – inga överlapp i skarven).
function ribbon(B, pts, nrm, off, hw, color, hFn, size) {
  const P = pts.length / 3;
  const qin = (k) => inside((pts[k * 3] + pts[k * 3 + 3]) / 2, (pts[k * 3 + 1] + pts[k * 3 + 4]) / 2, size);
  let prev = -1;
  for (let k = 0; k < P; k++) {
    const before = k > 0 && qin(k - 1);
    if (!before && !(k + 1 < P && qin(k))) { prev = -1; continue; }
    const nx = nrm[k * 3], nz = nrm[k * 3 + 1], m = nrm[k * 3 + 2];
    const cx = pts[k * 3] + nx * off * m, cz = pts[k * 3 + 1] + nz * off * m;
    const lx = cx + nx * hw * m, lz = cz + nz * hw * m, rx = cx - nx * hw * m, rz = cz - nz * hw * m;
    const a = B.v(lx, hFn(lx, lz), lz, color);
    B.v(rx, hFn(rx, rz), rz, color);
    if (before && prev >= 0) B.i.push(prev, prev + 1, a, prev + 1, a + 1, a);
    prev = a;
  }
}

// Platt skuggad fyrhörning (för broarna)
const SUN = new THREE.Vector3(0.35, 0.85, 0.4).normalize();
const _a = new THREE.Vector3(), _b = new THREE.Vector3(), _n = new THREE.Vector3();
function quad(B, a, b, c, d, color, out) {
  _n.crossVectors(_a.set(b[0] - a[0], b[1] - a[1], b[2] - a[2]), _b.set(d[0] - a[0], d[1] - a[1], d[2] - a[2]));
  if (_n.lengthSq() < 1e-10) return;
  _n.normalize();
  if (out && _n.x * out[0] + _n.y * out[1] + _n.z * out[2] < 0) _n.negate();
  const s = 0.45 + 0.45 * Math.max(0, _n.dot(SUN)) + 0.1 * (0.5 + 0.5 * _n.y);
  const col = [color[0] * s, color[1] * s, color[2] * s];
  const i0 = B.v(a[0], a[1], a[2], col), i1 = B.v(b[0], b[1], b[2], col), i2 = B.v(c[0], c[1], c[2], col), i3 = B.v(d[0], d[1], d[2], col);
  B.i.push(i0, i1, i2, i0, i2, i3);
}

// Låda mellan två mittpunkter (för räcken och pelare): w = bredd, y0/y1 = undre/övre höjd i varje ände
function slab(B, ax, az, bx, bz, nx, nz, w, ay0, ay1, by0, by1, color, caps) {
  const hx = nx * w / 2, hz = nz * w / 2;
  const L0 = [ax + hx, ay0, az + hz], L1 = [ax + hx, ay1, az + hz], R0 = [ax - hx, ay0, az - hz], R1 = [ax - hx, ay1, az - hz];
  const M0 = [bx + hx, by0, bz + hz], M1 = [bx + hx, by1, bz + hz], S0 = [bx - hx, by0, bz - hz], S1 = [bx - hx, by1, bz - hz];
  quad(B, L1, M1, S1, R1, color, [0, 1, 0]);                 // ovansida
  quad(B, L0, M0, M1, L1, color, [nx, 0, nz]);               // vänster sida
  quad(B, R0, R1, S1, S0, color, [-nx, 0, -nz]);             // höger sida
  if (caps) {
    quad(B, L0, L1, R1, R0, color, [-(bx - ax), 0, -(bz - az)]);
    quad(B, M0, S0, S1, M1, color, [bx - ax, 0, bz - az]);
  }
}

/*
 * Bygger geometrin för en chunk.
 * lines: [{ l, ox, oz, sc }] – vägar i chunkens koordinater: x = ox + l[i] * sc
 * size: chunkens bredd (m), hAt(x, z): markhöjd på chunkens trianglar, deck(line) → [hA, hB] | null
 * opt: { roads, marks, bridges, step, onRoad(x, z, r) → true om någon väg ligger inom r m (inga pelare där),
 *        uv(x, z) → [u, v] i markens flygbild: brodäckens ovansida får då flygbilden (egen geometri, deck) }
 * Returnerar { road, mark, bridge, deck } (BufferGeometry eller null)
 */
export function buildRoadGeometry(lines, size, hAt, deck, opt) {
  const S = opt.buf || {};      // samma buffertar över flera anrop (geometrin görs när opt.last är satt)
  const R = S.R || (S.R = new Buf()), M = S.M || (S.M = new Buf()), BR = S.BR || (S.BR = new Buf()), DT = opt.uv ? S.DT || (S.DT = new Buf()) : null;
  const roadH = (x, z) => hAt(x, z) + LIFT, markH = (x, z) => hAt(x, z) + MARK_LIFT;
  const mg = 30;
  for (const line of lines) {
    if (line.group) { if (opt.bridges) addGroup(BR, DT, opt.uv, line.group, line.ox, line.oz, size, line.ts, hAt, opt.onRoad, opt.isWater, opt.groundAt || hAt, line.ja, line.jb); continue; }
    const { l, ox, oz, sc } = line, code = l[0], c = code & 15, bridge = (code & 0x200) !== 0;
    if (!bridge && (!opt.roads || !drawsRoad(c))) continue;
    if (bridge && !opt.bridges) continue;
    // Ligger linjen alls i närheten av chunken?
    let near = false;
    for (let i = 1; i < l.length; i += 2) {
      const x = ox + l[i] * sc, z = oz + l[i + 1] * sc;
      if (x > -mg && x < size + mg && z > -mg && z < size + mg) { near = true; break; }
    }
    if (!near && !bridge) continue;
    if (!bridge) {
      const pts = densify(line, opt.step), nrm = normals(pts);
      const w = roadWidth(code);
      ribbon(R, pts, nrm, 0, w / 2, roadColor(c), roadH, size);
      if (opt.marks && c <= 4) addMarks(M, pts, nrm, code, markH, size);
      continue;
    }
    // Bro: däck rakt mellan landfästena
    if (!near) {
      // Långa broar: kolla alla punkter efter uppdelning nedan (bara om bron korsar chunken)
      let cross = false;
      for (let i = 1; i + 3 < l.length; i += 2) {
        const ax = ox + l[i] * sc, az = oz + l[i + 1] * sc, bx = ox + l[i + 2] * sc, bz = oz + l[i + 3] * sc;
        if (Math.max(ax, bx) > -mg && Math.min(ax, bx) < size + mg && Math.max(az, bz) > -mg && Math.min(az, bz) < size + mg) { cross = true; break; }
      }
      if (!cross) continue;
    }
    const ends = deck(line);
    if (!ends) continue;
    addBridge(BR, densify(line, 4), code, ends, hAt, size, opt.onRoad, DT, opt.uv, opt.deckBelow);
  }
  if (opt.buf && !opt.last) return {};
  return { road: R.geom(), mark: M.geom(), bridge: BR.geom(), deck: DT ? DT.geom() : null };
}

// Filmarkeringar: streckade fillinjer (3 m streck, 6 m mellanrum), heldragna kantlinjer på motorväg/motortrafikled
function addMarks(M, pts, nrm, code, hFn, size) {
  const c = code & 15, n = roadLanes(code), ow = (code >> 8) & 1, lw = LANE_W[c];
  const P = pts.length / 3, total = pts[P * 3 - 1];
  const hw = 0.075;
  if (ow || n >= 2) {
    for (let k = 1; k < n; k++) {
      const off = (k - n / 2) * lw;
      for (let s = 1.5; s + 3 <= total; s += 9) ribbonPart(M, pts, nrm, off, hw, hFn, size, s, s + 3);
    }
  }
  if (c <= 1) {
    const e = n * lw / 2 + 0.3;
    ribbon(M, pts, nrm, e, hw, MARK, hFn, size);
    ribbon(M, pts, nrm, -e, hw, MARK, hFn, size);
  }
}

// Kort streck mellan båglängderna s0 och s1 (interpolerat längs linjen)
function ribbonPart(M, pts, nrm, off, hw, hFn, size, s0, s1) {
  const P = pts.length / 3;
  const at = (s) => {
    let k = 0;
    while (k + 2 < P && pts[(k + 1) * 3 + 2] < s) k++;
    const sa = pts[k * 3 + 2], sb = pts[(k + 1) * 3 + 2], t = sb > sa ? (s - sa) / (sb - sa) : 0;
    const x = pts[k * 3] + (pts[(k + 1) * 3] - pts[k * 3]) * t, z = pts[k * 3 + 1] + (pts[(k + 1) * 3 + 1] - pts[k * 3 + 1]) * t;
    return [x, z, nrm[k * 3], nrm[k * 3 + 1]];
  };
  const a = at(s0), b = at(s1);
  const mx = (a[0] + b[0]) / 2, mz = (a[1] + b[1]) / 2;
  if (!inside(mx, mz, size)) return;
  const pt = (p, side) => {
    const x = p[0] + p[2] * (off + side * hw), z = p[1] + p[3] * (off + side * hw);
    return M.v(x, hFn(x, z), z, MARK);
  };
  const a0 = pt(a, 1), a1 = pt(a, -1), b0 = pt(b, 1), b1 = pt(b, -1);
  M.i.push(a0, a1, b0, a1, b1, b0);
}

// Brodäck med räcken och pelare. ends = [höjd vid början, höjd vid slutet]
function addBridge(B, pts, code, ends, hAt, size, onRoad, DT, uvAt, deckBelow) {
  const c = code & 15, P = pts.length / 3, total = pts[P * 3 - 1] || 1;
  const w = deckWidth(code), hw = w / 2;
  const top = c === 8 ? BALLAST : c === 7 ? DECK_PATH : roadColor(c);
  const nrm = normals(pts);
  const bumps = ends.bumps || null;
  // Samma höjd som fysiken (bridgeDeckAt): rak linje mellan ändarna (marken där) och lyft vid korsningar
  const dk = (s) => straightDeck(ends[0], ends[1], ends.ramp, total, s, bumps);
  let nextPillar = PILLAR_EVERY / 2;
  for (let k = 0; k + 1 < P; k++) {
    const ax = pts[k * 3], az = pts[k * 3 + 1], sa = pts[k * 3 + 2], bx = pts[k * 3 + 3], bz = pts[k * 3 + 4], sb = pts[k * 3 + 5];
    if (!inside((ax + bx) / 2, (az + bz) / 2, size)) continue;
    const na = [nrm[k * 3] * nrm[k * 3 + 2], nrm[k * 3 + 1] * nrm[k * 3 + 2]], nb = [nrm[k * 3 + 3] * nrm[k * 3 + 5], nrm[k * 3 + 4] * nrm[k * 3 + 5]];
    const ha = dk(sa), hb = dk(sb);
    const AL = [ax + na[0] * hw, ha, az + na[1] * hw], AR = [ax - na[0] * hw, ha, az - na[1] * hw];
    const BL = [bx + nb[0] * hw, hb, bz + nb[1] * hw], BR = [bx - nb[0] * hw, hb, bz - nb[1] * hw];
    const lo = (p) => [p[0], p[1] - DECK_T, p[2]];
    if (ends.grouped) { pillars(sa, sb, ax, az, bx, bz, na); continue; }   // däck och räcken: addGroup
    // Körbana: med flygbilden på (samma bild som marken under) om den finns, annars enfärgad
    if (DT) {
      const vs = [AL, BL, BR, AR].map((p) => { const uv = uvAt(p[0], p[2]); DT.u.push(uv[0], uv[1]); return DT.v(p[0], p[1], p[2], DECK_SHADE); });
      DT.i.push(vs[0], vs[2], vs[1], vs[0], vs[3], vs[2]);
    } else quad(B, AL, BL, BR, AR, top, [0, 1, 0]);
    quad(B, lo(AL), lo(BL), BL, AL, CONCRETE, [na[0], 0, na[1]]);                // sidor
    quad(B, lo(AR), AR, BR, lo(BR), CONCRETE, [-na[0], 0, -na[1]]);
    quad(B, lo(AL), lo(AR), lo(BR), lo(BL), CONCRETE, [0, -1, 0]);               // undersida
    // Räcken längs kanterna
    const cut = ends.cut, sm = Math.floor((sa + sb) / 2 / RAIL_STEP);
    for (const side of [1, -1]) {
      if (cut && cut[side > 0 ? 0 : 1][sm]) continue;     // räcket skulle stå på en annan bros körbana
      const o = hw - 0.15;
      const pax = ax + na[0] * o * side, paz = az + na[1] * o * side, pbx = bx + nb[0] * o * side, pbz = bz + nb[1] * o * side;
      const dx = pbx - pax, dz = pbz - paz, dl = Math.hypot(dx, dz) || 1;
      if (!railHere(pax, paz, na[0] * side, na[1] * side, ha, hAt, onRoad) || !railHere(pbx, pbz, nb[0] * side, nb[1] * side, hb, hAt, onRoad) ||
        !railHere((pax + pbx) / 2, (paz + pbz) / 2, na[0] * side, na[1] * side, (ha + hb) / 2, hAt, onRoad)) continue;
      slab(B, pax, paz, pbx, pbz, -dz / dl, dx / dl, 0.3, ha, ha + RAIL_H, hb, hb + RAIL_H, CONCRETE, false);
    }
    pillars(sa, sb, ax, az, bx, bz, na);
  }
  // Pelare där bron går högt över marken
  function pillars(sa, sb, ax, az, bx, bz, na) {
    while (nextPillar <= sb) {
      if (nextPillar >= sa) {
        const t = (nextPillar - sa) / ((sb - sa) || 1), px = ax + (bx - ax) * t, pz = az + (bz - az) * t;
        const hd = dk(nextPillar) - DECK_T, g = hAt(px, pz);
        const pw = Math.min(w * 0.7, 6);
        // Aldrig en pelare på en väg (eller järnväg, gångväg): hellre ingen pelare där
        // Inte heller på ett annat brodäck under (en lägre viadukt: vägen där är också en bro)
        let free = true;
        for (const f of [0, 0.5, -0.5]) {
          const qx = px + na[0] * pw * f, qz = pz + na[1] * pw * f;
          if ((onRoad && onRoad(qx, qz, 1.2)) || (deckBelow && deckBelow(qx, qz, hd))) { free = false; break; }
        }
        if (hd - g > 2.5 && nextPillar > 6 && total - nextPillar > 6 && !overCrossing(bumps, nextPillar) && free) {
          const dx = bx - ax, dz = bz - az, dl = Math.hypot(dx, dz) || 1, ux = dx / dl * 0.6, uz = dz / dl * 0.6;
          slab(B, px - ux, pz - uz, px + ux, pz + uz, na[0], na[1], pw, g - 1, hd, g - 1, hd, CONCRETE, true);
        }
      }
      nextPillar += PILLAR_EVERY;
    }
  }
}

// Däckhöjd för en bro vid en punkt (för fysiken). b: { x, z (Float32Array), s, len, hA, hB, hw }
// Bortom brons ändar finns inget däck (där gäller marken).
// Hur långt in från däckets kant (m) den senaste träffen i bridgeDeckAt låg
export let deckEdge = 0;
export function bridgeDeckAt(b, x, z) {
  if (x < b.minx || x > b.maxx || z < b.minz || z > b.maxz) return null;
  const last = b.x.length - 2;
  let best = null, bd = b.hw * b.hw;
  for (let k = 0; k <= last; k++) {
    const ax = b.x[k], az = b.z[k], ex = b.x[k + 1] - ax, ez = b.z[k + 1] - az, el = ex * ex + ez * ez || 1;
    let t = ((x - ax) * ex + (z - az) * ez) / el;
    if ((t < 0 && k === 0) || (t > 1 && k === last)) continue;      // förbi änden
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const dx = ax + ex * t - x, dz = az + ez * t - z, d2 = dx * dx + dz * dz;
    if (d2 <= bd) { bd = d2; best = b.s[k] + (b.s[k + 1] - b.s[k]) * t; }
  }
  if (best == null) return null;
  const s = best, len = b.len || 1;
  deckEdge = b.hw - Math.sqrt(bd);
  return straightDeck(b.hA, b.hB, b, len, s, b.bumps) - LIFT;   // som marken: utan ritningens lyft (ingen kant vid ändarna)
}
// Däckets höjd s m in på bron: en rak linje mellan ändarna. Ändarna ligger en bit in i marken (bridgeExtCalc)
// och får markens höjd där (R.gA/R.gB, samma mark som vägen och fysiken), så det blir varken glipa eller knyck.
// Lyft bara där bron korsar något (bumps).
export function straightDeck(hA, hB, R, len, s, bumps) {
  const a = R && R.gA != null ? R.gA : hA, b = R && R.gB != null ? R.gB : hB;
  return a + (b - a) * s / (len || 1) + LIFT + deckBump(bumps, s);
}

export function bridgeHalfWidth(code) { return deckWidth(code) / 2; }

// Broar som börjar på andra broar (ändarna får den brons höjd) och korsningar. Däcken lyfts eller sänks aldrig
// (broarna är raka); vid korsningar och vägar under läggs bara markörer (a = 0) så att inga pelare hamnar där.
// list: [{ x, z, s (punkter och båglängd, m), len, hA, hB, code }], groundAt(x, z): marken (samma koordinater).
const CROSS_END = 20;
// Rutnät (C m) över broarnas omslutande rutor (utvidgade m. pad(i)): near(x0, x1, z0, z1, f) anropar f(j) en gång
// per bro vars ruta ligger i samma celler – i stället för att gå igenom alla broar (tusentals i en storstad)
function boxGrid(box, pad, C = 64) {
  const G = new Map(), stamp = new Int32Array(box.length);
  let st = 0;
  for (let j = 0; j < box.length; j++) {
    const b = box[j], m = pad(j);
    for (let cz = Math.floor((b[2] - m) / C); cz <= Math.floor((b[3] + m) / C); cz++)
      for (let cx = Math.floor((b[0] - m) / C); cx <= Math.floor((b[1] + m) / C); cx++) {
        const k = cx + ',' + cz, a = G.get(k);
        if (a) a.push(j); else G.set(k, [j]);
      }
  }
  return (x0, x1, z0, z1, f) => {
    st++;
    for (let cz = Math.floor(z0 / C); cz <= Math.floor(z1 / C); cz++)
      for (let cx = Math.floor(x0 / C); cx <= Math.floor(x1 / C); cx++) {
        const a = G.get(cx + ',' + cz);
        if (a) for (const j of a) if (stamp[j] !== st) { stamp[j] = st; f(j); }
      }
  };
}

// Generatorer: yield mellan broarna, så att en storstads hundratals broar kan räknas i små bitar
export function* crossBridges(list, groundAt) {
  const box = list.map((b) => {
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (let i = 0; i < b.x.length; i++) { x0 = Math.min(x0, b.x[i]); x1 = Math.max(x1, b.x[i]); z0 = Math.min(z0, b.z[i]); z1 = Math.max(z1, b.z[i]); }
    return [x0, x1, z0, z1];
  });
  // Broar som börjar eller slutar på en annan bro (en ramp som lämnar en viadukt, nästa bit av samma
  // viadukt): änden får den andra brons däckhöjd i stället för markens under (annars börjar rampen nere
  // vid marken och går rakt genom viadukten). Samma layer krävs, och rampen ska gå längs bron (inte
  // tvärs under den) eller fortsätta där den andra bron slutar. Några varv: kedjor av broar.
  // Bara segment inom m (= halva bredden + 2) räknas: längre bort förkastas svaret ändå
  const proj = (C, x, z) => {
    const last = C.x.length - 2, sb = segBoxes(C, bridgeHalfWidth(C.code) + 2);
    let best = null;
    for (let k = 0; k <= last; k++) {
      if (x < sb[k * 4] || x > sb[k * 4 + 1] || z < sb[k * 4 + 2] || z > sb[k * 4 + 3]) continue;
      const ax = C.x[k], az = C.z[k], ex = C.x[k + 1] - ax, ez = C.z[k + 1] - az, el = ex * ex + ez * ez || 1;
      let t = ((x - ax) * ex + (z - az) * ez) / el;
      if ((t < -0.02 && k === 0) || (t > 1.02 && k === last)) continue;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const d = Math.hypot(ax + ex * t - x, az + ez * t - z);
      if (!best || d < best.d) best = { d, s: C.s[k] + (C.s[k + 1] - C.s[k]) * t, ux: ex / Math.sqrt(el), uz: ez / Math.sqrt(el) };
    }
    return best;
  };
  const near = boxGrid(box, (j) => bridgeHalfWidth(list[j].code) + 2);
  for (let pass = 0; pass < 3; pass++) {
    for (let i = 0; i < list.length; i++) {
      yield;
      const B = list[i], n = B.x.length;
      for (const end of [0, 1]) {
        const p = end ? n - 1 : 0, q = end ? n - 2 : 1;
        const x = B.x[p], z = B.z[p], dl = Math.hypot(B.x[p] - B.x[q], B.z[p] - B.z[q]) || 1;
        const dx = (B.x[p] - B.x[q]) / dl, dz = (B.z[p] - B.z[q]) / dl;
        let h = null;
        const cand = [];
        near(x, x, z, z, (j) => { if (j !== i) cand.push(j); });
        cand.sort((a, b) => a - b);                 // samma ordning som förr
        for (const j of cand) {
          const C = list[j], bc = box[j], m = bridgeHalfWidth(C.code) + 2;
          if (x < bc[0] - m || x > bc[1] + m || z < bc[2] - m || z > bc[3] + m) continue;
          const r = proj(C, x, z);
          if (!r || r.d > m) continue;
          // Annan layer: bara om det är samma väg (rutorna har ibland samma bro med olika layer och
          // olika längd). Den kortare följer då den längre, om den ligger på den en bra bit in.
          if (((B.code >> 10) & 7) !== ((C.code >> 10) & 7)) {
            if ((B.code & 15) !== (C.code & 15) || C.len <= B.len + 1) continue;
            const si = Math.min(20, B.len / 2);
            let k = end ? n - 1 : 0;
            if (end) while (k > 0 && B.len - B.s[k - 1] < si) k--; else while (k < n - 1 && B.s[k + 1] < si) k++;
            const k2 = end ? Math.max(0, k - 1) : Math.min(n - 1, k + 1);
            const f = Math.min(1, Math.abs((end ? B.len - si : si) - B.s[k]) / (Math.abs(B.s[k2] - B.s[k]) || 1));
            const r2 = proj(C, B.x[k] + (B.x[k2] - B.x[k]) * f, B.z[k] + (B.z[k2] - B.z[k]) * f);
            if (!r2 || r2.d > Math.min(m, 3)) continue;
          }
          const atEnd = r.s < 4 || C.len - r.s < 4;
          if (!atEnd && Math.abs(dx * r.uz - dz * r.ux) > 0.6) continue;     // tvärs under: inte en ramp
          // Vid den andra brons ände: den ska fortsätta åt samma håll (inte en gångbro som slutar bredvid)
          if (atEnd) {
            const cs = r.s < 4 ? 1 : -1;
            if ((dx * r.ux + dz * r.uz) * cs < 0.7 && Math.abs(dx * r.uz - dz * r.ux) > 0.6) continue;
            if ((dx * r.ux + dz * r.uz) * cs < -0.3) continue;
          }
          const hc = C.hA + (C.hB - C.hA) * r.s / (C.len || 1);
          if (h == null || hc > h) h = hc;
        }
        if (h == null) continue;
        // Inte under marken (den andra bron ligger då själv fel i höjddatan)
        const gnd = groundAt ? groundAt(x, z) : null;
        if (gnd != null && h < gnd - 1) continue;
        // Inte om bron då blir mycket brantare (då är det nog inte samma väg som fortsätter)
        const other = end ? B.hA : B.hB, cur = end ? B.hB : B.hA, L = B.len || 1;
        if (Math.abs(h - other) / L > 0.1 && Math.abs(h - other) > Math.abs(cur - other)) continue;
        if (end) { B.hB = h; B.attB = true; } else { B.hA = h; B.attA = true; }
      }
    }
  }
  // Vägar under bron (b.under från terrain.bridgeExt)
  for (const B of list) {
    if (!B.under) continue;
    for (const u of B.under) {
      // Däcket lyfts aldrig (broarna är raka): vägen under sänks i stället (terrain.levelUnder)
      (B.bumps || (B.bumps = [])).push({ s: u.s, a: 0, plat: u.plat, w0: 6, w1: 6 });   // ingen pelare mitt i vägen
    }
  }
  const pairs = [];
  const near0 = boxGrid(box, () => 0);
  for (let i = 0; i < list.length; i++) { const b = box[i]; near0(b[0], b[1], b[2], b[3], (j) => { if (j > i) pairs.push(i, j); }); }
  for (let pi = 0; pi < pairs.length; pi += 2) {
    if ((pi & 31) === 0) yield;
    const i = pairs[pi], j = pairs[pi + 1];
    const A = list[i], B = list[j], ba = box[i], bb = box[j];
    if (ba[1] < bb[0] || bb[1] < ba[0] || ba[3] < bb[2] || bb[3] < ba[2]) continue;
    const la = (A.code >> 10) & 7, lb = (B.code >> 10) & 7;
    if (la === lb) continue;                                       // samma nivå: korsning på bron
    const sa0 = segBoxes(A, bridgeHalfWidth(A.code) + 2), sb0 = segBoxes(B, bridgeHalfWidth(B.code) + 2);
    for (let p = 0; p + 1 < A.x.length; p++) for (let q = 0; q + 1 < B.x.length; q++) {
      if (sa0[p * 4 + 1] < sb0[q * 4] || sb0[q * 4 + 1] < sa0[p * 4] || sa0[p * 4 + 3] < sb0[q * 4 + 2] || sb0[q * 4 + 3] < sa0[p * 4 + 2]) continue;
      const ax = A.x[p], az = A.z[p], ex = A.x[p + 1] - ax, ez = A.z[p + 1] - az;
      const bx = B.x[q], bz = B.z[q], fx = B.x[q + 1] - bx, fz = B.z[q + 1] - bz;
      const den = ex * fz - ez * fx;
      if (!den) continue;
      const u = ((bx - ax) * fz - (bz - az) * fx) / den, v = ((bx - ax) * ez - (bz - az) * ex) / den;
      if (u < 0 || u > 1 || v < 0 || v > 1) continue;
      const sa = A.s[p] + (A.s[p + 1] - A.s[p]) * u, sb = B.s[q] + (B.s[q + 1] - B.s[q]) * v;
      // Nära en ände grenar broarna av från varandra eller går ihop (ingen korsning)
      if (sa < CROSS_END || A.len - sa < CROSS_END || sb < CROSS_END || B.len - sb < CROSS_END) continue;
      const sin = Math.abs(den) / (Math.hypot(ex, ez) * Math.hypot(fx, fz) || 1);
      if (sin < 0.25) continue;                                   // nästan parallella: inte en korsning
      const aTop = la > lb;
      const T = aTop ? A : B, U = aTop ? B : A;
      const up = { s: aTop ? sa : sb, a: 0, plat: Math.min(40, bridgeHalfWidth(U.code) / sin + 3), w0: 6, w1: 6 };
      const dn = { s: aTop ? sb : sa, a: 0, plat: Math.min(40, bridgeHalfWidth(T.code) / sin + 3), w0: 6, w1: 6 };
      (T.bumps || (T.bumps = [])).push(up);         // även utan lyft: inga pelare ned genom den undre bron
      (U.bumps || (U.bumps = [])).push(dn);
      if ((T.code & 15) === 7) (T.over || (T.over = [])).push({ s: up.s, U, us: dn.s, plat: bridgeHalfWidth(U.code) / sin + 1 });
    }
  }
  // Broarna är alltid raka: ingen lyft eller sänkning vid korsningar (markörerna ovan: inga pelare)
  // – utom gångbroarna, som går upp över vägar och spår
  footLift(list, box);
}

// Rör linjen (n punkter, px/pz) vid änden (x, z) av en annan linje med riktningen ut (ux, uz)? Ger { i } (0 eller
// n − 1: ände mot ände) eller { s } (båglängd: mitt på). Samma bro en gång till (samma håll) räknas inte.
export function footTouch(n, px, pz, x, z, ux, uz) {
  for (const i of [0, n - 1]) {
    if (Math.hypot(px(i) - x, pz(i) - z) > 1.5) continue;
    const j = i ? n - 2 : 1, dx = px(i) - px(j), dz = pz(i) - pz(j), L = Math.hypot(dx, dz) || 1;
    if ((dx * ux + dz * uz) / L < 0.9) return { i };
    return null;
  }
  let s = 0;
  for (let i = 0; i + 1 < n; i++) {
    const ex = px(i + 1) - px(i), ez = pz(i + 1) - pz(i), L = Math.hypot(ex, ez) || 1;
    const t = Math.max(0, Math.min(1, ((x - px(i)) * ex + (z - pz(i)) * ez) / (L * L)));
    if (Math.hypot(px(i) + ex * t - x, pz(i) + ez * t - z) < 1.5 && Math.abs(ex * ux + ez * uz) / L < 0.9) return { s: s + t * L };
    s += L;
  }
  return null;
}

// Gångbroar: däcket går plant och högt över vägar, spår och andra broar, med trappor (lutning FOOT_SLOPE) ner till
// marken i de fria ändarna. Sitter flera gångbroar ihop (ramp, trappa, nästa bit) får skarvarna samma höjd i alla.
const FOOT_SLOPE = 0.5;
function footLift(list, box) {
  const feet = [];
  list.forEach((b, i) => { if ((b.code & 15) === 7) feet.push({ b, i, req: [], n: [null, null], on: false }); });
  const line = (b, s) => b.hA + (b.hB - b.hA) * s / (b.len || 1);
  let any = false;
  for (const f of feet) {
    for (const u of f.b.under || []) f.req.push({ s: u.s, h: u.h, plat: u.plat });
    for (const u of f.b.over || []) f.req.push({ s: u.s, h: line(u.U, u.us) + ((u.U.code & 15) === 8 ? 6.8 : (u.U.code & 15) === 7 ? 3 : 5.6), plat: u.plat });
    f.b.over = null;
    f.req = f.req.filter((r) => r.h > line(f.b, r.s) + 0.3);
    any = any || f.req.length > 0;
  }
  if (!any) return;
  // Skarvarna
  const nodes = [];
  for (const f of feet) for (const e of [0, 1]) {
    const b = f.b, m = b.x.length - 1, p = e ? m : 0, q = e ? m - 1 : 1, x = b.x[p], z = b.z[p], L = Math.hypot(x - b.x[q], z - b.z[q]) || 1;
    let nd = f.n[e];
    if (!nd) { nd = f.n[e] = { h: e ? b.hB : b.hA, ends: [[f, e]], mid: null, lock: false }; nodes.push(nd); }
    for (const g of feet) {
      const c = g.b, bb = box[g.i];
      if (g === f || x < bb[0] - 2 || x > bb[1] + 2 || z < bb[2] - 2 || z > bb[3] + 2) continue;
      const t = footTouch(c.x.length, (i) => c.x[i], (i) => c.z[i], x, z, (x - b.x[q]) / L, (z - b.z[q]) / L);
      if (!t) continue;
      if (t.s != null) { if (!nd.mid) nd.mid = { g, s: t.s }; continue; }
      const k = t.i ? 1 : 0, o = g.n[k];
      if (o === nd) continue;
      if (o) { for (const w of o.ends) { w[0].n[w[1]] = nd; nd.ends.push(w); } nd.mid = nd.mid || o.mid; nodes.splice(nodes.indexOf(o), 1); }
      else { g.n[k] = nd; nd.ends.push([g, k]); }
    }
  }
  // Allt som sitter ihop med en bro som måste upp
  const mark = feet.filter((f) => f.req.length);
  for (const f of mark) f.on = true;
  const add = (g) => { if (!g.on) { g.on = true; mark.push(g); } };
  for (let i = 0; i < mark.length; i++) {
    for (const nd of mark[i].n) { for (const [g] of nd.ends) add(g); if (nd.mid) add(nd.mid.g); }
    for (const nd of nodes) if (nd.mid && nd.mid.g === mark[i]) for (const [g] of nd.ends) add(g);
  }
  for (const nd of nodes) nd.free = nd.ends.length < 2 && !nd.mid;
  for (const f of mark) for (const r of f.req) for (const nd of f.n) if (!nd.free && !nd.mid) { nd.h = nd.lock ? Math.max(nd.h, r.h) : r.h; nd.lock = true; }
  const bump = (f) => {
    const b = f.b, hA = f.n[0].h, hB = f.n[1].h, at = (s) => hA + (hB - hA) * s / (b.len || 1), out = [];
    let c = null;
    for (const r of f.req.sort((p, q) => p.s - q.s)) {
      const a = r.h - at(r.s);
      if (a <= 0.05) continue;
      if (c && r.s - c.s1 < 80) { c.s1 = Math.max(c.s1, r.s + r.plat); c.a = Math.max(c.a, a); } else out.push(c = { s0: r.s - r.plat, s1: r.s + r.plat, a });
    }
    return out.map((q) => {
      const s0 = Math.max(0, q.s0), s1 = Math.min(b.len, q.s1), W = Math.PI * q.a / (2 * FOOT_SLOPE);
      return { s: (s0 + s1) / 2, a: q.a, plat: (s1 - s0) / 2, w0: Math.max(1, Math.min(W, s0)), w1: Math.max(1, Math.min(W, b.len - s1)), foot: true };
    });
  };
  // Skarvar utan egen korsning: jämn lutning mellan grannarna
  for (let it = 0; it < 40; it++) for (const nd of nodes) {
    if (nd.free || nd.lock || !nd.ends[0][0].on) continue;
    if (nd.mid) { const g = nd.mid.g; nd.h = g.n[0].h + (g.n[1].h - g.n[0].h) * nd.mid.s / (g.b.len || 1) + deckBump(bump(g), nd.mid.s); continue; }
    let sum = 0, w = 0;
    for (const [g, e] of nd.ends) { const k = 1 / Math.max(1, g.b.len); sum += g.n[1 - e].h * k; w += k; }
    nd.h = sum / w;
  }
  for (const f of mark) {
    const b = f.b;
    b.hA = f.n[0].h; b.hB = f.n[1].h; b.fixed = true;
    b.bumps = (b.bumps || []).concat(bump(f));
  }
}

// Räcken där broar möts: där en bros räcke skulle stå på en annan bros körbana (en ramp som lämnar en
// viadukt, två broar som går ihop) ritas det inte, så att räckena inte går tvärs över vägen.
// own: broarna som ska få b.cut = [vänster, höger] (Uint8Array per RAIL_STEP m), all: alla broar runt om.
const RAIL_STEP = 2;
export function* railCuts(own, all) {
  const box = (b) => {
    if (b._box) return b._box;
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (let i = 0; i < b.x.length; i++) { x0 = Math.min(x0, b.x[i]); x1 = Math.max(x1, b.x[i]); z0 = Math.min(z0, b.z[i]); z1 = Math.max(z1, b.z[i]); }
    return (b._box = [x0, x1, z0, z1]);
  };
  const deck = (b, s) => b.hA + (b.hB - b.hA) * s / (b.len || 1) + deckBump(b.bumps, s);
  const grid = boxGrid(all.map(box), () => 0);
  for (const B of own) {
    yield;
    const bb = box(B), hw = bridgeHalfWidth(B.code), mg = hw + 20, idx = [];
    grid(bb[0] - mg, bb[1] + mg, bb[2] - mg, bb[3] + mg, (j) => idx.push(j));
    idx.sort((a, b) => a - b);
    const near = [];
    for (const j of idx) {
      const C = all[j];
      if (C === B) continue;
      const c = box(C);
      if (!(c[1] < bb[0] - mg || c[0] > bb[1] + mg || c[3] < bb[2] - mg || c[2] > bb[3] + mg)) near.push(C);
    }
    if (!near.length) { B.cut = null; continue; }
    const N = Math.floor(B.len / RAIL_STEP) + 1, cut = [new Uint8Array(N), new Uint8Array(N)];
    let any = false, k = 0;
    for (let i = 0; i < N; i++) {
      const s = (i + 0.5) * RAIL_STEP;
      while (k < B.x.length - 2 && B.s[k + 1] < s) k++;
      const ex = B.x[k + 1] - B.x[k], ez = B.z[k + 1] - B.z[k], el = Math.hypot(ex, ez) || 1;
      const f = Math.min(1, (s - B.s[k]) / ((B.s[k + 1] - B.s[k]) || 1));
      const cx = B.x[k] + ex * f, cz = B.z[k] + ez * f, nx = -ez / el, nz = ex / el, h = deck(B, s);
      for (let side = 0; side < 2; side++) {
        const o = (hw - 0.15) * (side ? -1 : 1), px = cx + nx * o, pz = cz + nz * o;
        for (const C of near) {
          const c = box(C), hc = bridgeHalfWidth(C.code);
          if (px < c[0] - hc || px > c[1] + hc || pz < c[2] - hc || pz > c[3] + hc) continue;
          // Närmaste punkt på C (inte förbi dess ändar); segment längre bort än hc kan inte ge ett snitt (samma rutor som deckField)
          let bd = Infinity, bs = 0;
          const last = C.x.length - 2, sb = segBoxes(C, hc + 2);
          for (let q = 0; q <= last; q++) {
            if (px < sb[q * 4] || px > sb[q * 4 + 1] || pz < sb[q * 4 + 2] || pz > sb[q * 4 + 3]) continue;
            const ax = C.x[q], az = C.z[q], fx = C.x[q + 1] - ax, fz = C.z[q + 1] - az, fl = fx * fx + fz * fz || 1;
            let t = ((px - ax) * fx + (pz - az) * fz) / fl;
            if ((t < 0 && q === 0) || (t > 1 && q === last)) continue;
            t = t < 0 ? 0 : t > 1 ? 1 : t;
            const d = Math.hypot(ax + fx * t - px, az + fz * t - pz);
            if (d < bd) { bd = d; bs = C.s[q] + (C.s[q + 1] - C.s[q]) * t; }
          }
          if (bd < hc - 0.3 && Math.abs(deck(C, bs) - h) < 2.5) { cut[side][i] = 1; any = true; break; }
        }
      }
    }
    B.cut = any ? cut : null;
  }
}

// Lyft och sänkning vid båglängden s: [största lyft, största sänkning (≤ 0)]
function bumpParts(bumps, s) {
  let up = 0, dn = 0;
  if (!bumps) return [up, dn];
  for (const b of bumps) {
    const d = Math.abs(s - b.s) - b.plat;
    let f = 1;
    if (d > 0) { const W = s < b.s ? b.w0 : b.w1; f = d >= W ? 0 : 0.5 + 0.5 * Math.cos(Math.PI * d / W); }
    const v = b.a * f;
    if (v > up) up = v; else if (v < dn) dn = v;
  }
  return [up, dn];
}
// Höjdändringen (m) vid båglängden s från crossBridges
export function deckBump(bumps, s) {
  if (!bumps) return 0;
  const p = bumpParts(bumps, s);
  return p[0] + p[1];
}
// Ingen pelare rakt ned genom den undre bron
function overCrossing(bumps, s) {
  if (!bumps) return false;
  for (const b of bumps) if (!b.foot && Math.abs(s - b.s) < b.plat + 3) return true;
  return false;
}

/*
 * Broar som hänger ihop (en ramp som lämnar en viadukt, en gångbana bredvid körbanan, flera OSM-vägar på
 * samma bro) ritas som EN bro: ett gemensamt däck (unionen av däcken, där smala glipor och spetsiga
 * vinklar mellan dem fylls igen), med räcke och kant bara längs den yttre konturen. Däcken läggs i ett
 * rutnät som ett avståndsfält (> 0 = däck); konturen tas ut med "marching triangles".
 * list: broarna i en vägruta ({ x, z, s, len, hA, hB, code, bumps }, m från rutans hörn). Grupperna
 * sätts som b.group (samma objekt för alla i gruppen). Grupper där däck i olika höjd ligger ovanpå
 * varandra görs inte (de ritas var för sig som förut).
 */
const GROUP_CLOSE = 6;       // m: glipor upp till detta mellan däcken (t.ex. två körbanor) slås ihop och fylls
const GROUP_DH = 1.2;        // m: största höjdskillnad där däck möts / glipor fylls
const GROUP_CELLS = 60000;
const groupCache = new Map();   // signatur → grupp (samma broar i samma höjd: räknas inte om)

const deckH = (b, s) => {
  return straightDeck(b.hA, b.hB, b.ramp, b.len, s, b.bumps);
};

// Avstånd in i däcket (m, > 0 = på däcket, raka ändar) och båglängden där
// Segmentens omslutande rutor (x0, x1, z0, z1 per segment) utökade med m, sparas på bron
function segBoxes(b, m) {
  if (b._sb && b._sbx === b.x && b._sbm === m) return b._sb;
  const n = b.x.length - 1, sb = new Float64Array(n * 4);
  for (let k = 0; k < n; k++) {
    sb[k * 4] = Math.min(b.x[k], b.x[k + 1]) - m; sb[k * 4 + 1] = Math.max(b.x[k], b.x[k + 1]) + m;
    sb[k * 4 + 2] = Math.min(b.z[k], b.z[k + 1]) - m; sb[k * 4 + 3] = Math.max(b.z[k], b.z[k + 1]) + m;
  }
  b._sb = sb; b._sbx = b.x; b._sbm = m;
  return sb;
}

// Segment längre bort än hw + 2 m hoppas över (deras f < −1; alla som frågar bryr sig bara om f > −1)
function deckField(b, x, z, out) {
  const last = b.x.length - 2, hw = b.hw, sb = segBoxes(b, hw + 2);
  let best = -Infinity, bs = 0;
  for (let k = 0; k <= last; k++) {
    if (x < sb[k * 4] || x > sb[k * 4 + 1] || z < sb[k * 4 + 2] || z > sb[k * 4 + 3]) continue;
    const ax = b.x[k], az = b.z[k], ex = b.x[k + 1] - ax, ez = b.z[k + 1] - az, L = Math.hypot(ex, ez);
    if (L < 1e-6) continue;
    const ux = ex / L, uz = ez / L, px = x - ax, pz = z - az;
    const t = px * ux + pz * uz, perp = Math.abs(px * uz - pz * ux);
    let f, tc;
    if (t < 0 && k === 0) { f = Math.min(hw - perp, t); tc = 0; }
    else if (t > L && k === last) { f = Math.min(hw - perp, L - t); tc = L; }
    else { tc = t < 0 ? 0 : t > L ? L : t; f = hw - Math.hypot(px - ux * tc, pz - uz * tc); }
    if (f > best) { best = f; bs = b.s[k] + (b.s[k + 1] - b.s[k]) * tc / L; }
  }
  out.f = best; out.s = bs;
  return out;
}

// Kvadrerat avstånd (i rutor) till närmaste ruta där set[i] är sant (Felzenszwalb & Huttenlocher)
function edt(set, W, H) {
  const INF = 1e12, D = new Float64Array(W * H), n = Math.max(W, H);
  const f = new Float64Array(n), d = new Float64Array(n), v = new Int32Array(n), zz = new Float64Array(n + 1);
  const pass = (len) => {
    let k = 0; v[0] = 0; zz[0] = -INF; zz[1] = INF;
    for (let q = 1; q < len; q++) {
      let s;
      while (true) {
        const p = v[k];
        s = ((f[q] + q * q) - (f[p] + p * p)) / (2 * q - 2 * p);
        if (s <= zz[k] && k > 0) k--; else break;
      }
      if (s <= zz[k]) { v[0] = q; zz[0] = -INF; zz[1] = INF; k = 0; continue; }
      k++; v[k] = q; zz[k] = s; zz[k + 1] = INF;
    }
    k = 0;
    for (let q = 0; q < len; q++) { while (zz[k + 1] < q) k++; const p = v[k]; d[q] = (q - p) * (q - p) + f[p]; }
  };
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) f[y] = set[y * W + x] ? 0 : INF;
    pass(H);
    for (let y = 0; y < H; y++) D[y * W + x] = d[y];
  }
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) f[x] = D[y * W + x];
    pass(W);
    for (let x = 0; x < W; x++) D[y * W + x] = d[x];
  }
  return D;
}

export function bridgeGroups(list) {
  for (const b of list) { b.group = null; b.hw = bridgeHalfWidth(b.code); }
  const n = list.length;
  if (n < 2) return;
  const box = list.map((b) => {
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (let i = 0; i < b.x.length; i++) { x0 = Math.min(x0, b.x[i]); x1 = Math.max(x1, b.x[i]); z0 = Math.min(z0, b.z[i]); z1 = Math.max(z1, b.z[i]); }
    return [x0 - b.hw, x1 + b.hw, z0 - b.hw, z1 + b.hw];
  });
  // Vilka däck rör vid eller ligger intill varandra (glipa upp till GROUP_CLOSE, t.ex. två körbanor) i samma
  // höjd (prov längs kanterna och mitten var 2:a m)
  const par = list.map((_, i) => i), root = (i) => (par[i] === i ? i : (par[i] = root(par[i])));
  const tmp = {};
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    const A = list[i], C = list[j], a = box[i], c = box[j];
    if (a[1] < c[0] - 1 || c[1] < a[0] - 1 || a[3] < c[2] - 1 || c[3] < a[2] - 1) continue;
    let touch = false, k = 0;                 // (segmentet följer med framåt – s ökar)
    for (let s = 0; s <= A.len && !touch; s += 2) {
      while (k < A.x.length - 2 && A.s[k + 1] < s) k++;
      const ex = A.x[k + 1] - A.x[k], ez = A.z[k + 1] - A.z[k], el = Math.hypot(ex, ez) || 1;
      const f = Math.min(1, (s - A.s[k]) / ((A.s[k + 1] - A.s[k]) || 1));
      const cx = A.x[k] + ex * f, cz = A.z[k] + ez * f, nx = -ez / el, nz = ex / el;
      for (const o of [0, A.hw, -A.hw, A.hw + GROUP_CLOSE, -A.hw - GROUP_CLOSE]) {
        const px = cx + nx * o, pz = cz + nz * o;
        if (px < c[0] - 0.5 || px > c[1] + 0.5 || pz < c[2] - 0.5 || pz > c[3] + 0.5) continue;
        deckField(C, px, pz, tmp);
        if (tmp.f > -0.5 && Math.abs(deckH(C, tmp.s) - deckH(A, s)) < GROUP_DH) { touch = true; break; }
      }
    }
    if (touch) par[root(i)] = root(j);
  }
  const groups = new Map();
  for (let i = 0; i < n; i++) { const r = root(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(i); }
  for (const idx of groups.values()) {
    if (idx.length < 2) continue;
    const mem = idx.map((i) => list[i]);
    const sig = mem.map((b) => [b.code, b.x[0].toFixed(1), b.z[0].toFixed(1), b.len.toFixed(1), b.hA.toFixed(2), b.hB.toFixed(2),
      b.bumps ? b.bumps.map((k) => k.s.toFixed(1) + ':' + k.a.toFixed(2)).join(';') : ''].join(',')).sort().join('|');
    let G = groupCache.get(sig);
    if (G === undefined) {
      G = buildGroup(mem, idx.map((i) => box[i]));
      groupCache.set(sig, G);
      if (groupCache.size > 300) groupCache.delete(groupCache.keys().next().value);
    }
    if (G) for (const i of idx) list[i].group = G;
  }
}

function buildGroup(mem, boxes) {
  const mg = GROUP_CLOSE + 2;
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const b of boxes) { x0 = Math.min(x0, b[0]); x1 = Math.max(x1, b[1]); z0 = Math.min(z0, b[2]); z1 = Math.max(z1, b[3]); }
  x0 -= mg; z0 -= mg; x1 += mg; z1 += mg;
  const cs = Math.max(0.6, Math.sqrt((x1 - x0) * (z1 - z0) / GROUP_CELLS));
  const W = Math.ceil((x1 - x0) / cs) + 1, H = Math.ceil((z1 - z0) / cs) + 1, N = W * H;
  const F = new Float32Array(N).fill(-1e3), Hh = new Float32Array(N), M = new Int8Array(N).fill(-1);
  const F2 = new Float32Array(N).fill(-1e3), H2 = new Float32Array(N);
  const tmp = {};
  // Per segment: bara rutorna nära segmentet (raka ändar på brons första och sista segment)
  for (let m = 0; m < mem.length; m++) {
    const b = mem[m], hw = b.hw, last = b.x.length - 2;
    for (let k = 0; k <= last; k++) {
      const ax = b.x[k], az = b.z[k], ex = b.x[k + 1] - ax, ez = b.z[k + 1] - az, L = Math.hypot(ex, ez);
      if (L < 1e-6) continue;
      const ux = ex / L, uz = ez / L, r = hw + mg;
      const i0 = Math.max(0, Math.floor((Math.min(ax, ax + ex) - r - x0) / cs)), i1 = Math.min(W - 1, Math.ceil((Math.max(ax, ax + ex) + r - x0) / cs));
      const j0 = Math.max(0, Math.floor((Math.min(az, az + ez) - r - z0) / cs)), j1 = Math.min(H - 1, Math.ceil((Math.max(az, az + ez) + r - z0) / cs));
      for (let j = j0; j <= j1; j++) {
        const pz = z0 + j * cs - az;
        for (let i = i0; i <= i1; i++) {
          const px = x0 + i * cs - ax;
          const t = px * ux + pz * uz;
          let f, tc;
          if (t < 0) { if (k > 0) { tc = 0; f = hw - Math.hypot(px, pz); } else { tc = 0; f = Math.min(hw - Math.abs(px * uz - pz * ux), t); } }
          else if (t > L) { if (k < last) { tc = L; f = hw - Math.hypot(px - ex, pz - ez); } else { tc = L; f = Math.min(hw - Math.abs(px * uz - pz * ux), L - t); } }
          else { tc = t; f = hw - Math.abs(px * uz - pz * ux); }
          if (f < -mg) continue;
          const v = j * W + i;
          if (M[v] === m) {                       // samma bro, annat segment: bara den bästa
            if (f > F[v]) { F[v] = f; Hh[v] = deckH(b, b.s[k] + (b.s[k + 1] - b.s[k]) * tc / L); }
            continue;
          }
          const h = deckH(b, b.s[k] + (b.s[k + 1] - b.s[k]) * tc / L);
          if (f > F[v]) {
            // Däck i olika höjd ovanpå varandra: inte en bro (ritas var för sig som förut)
            if (f > 0.3 && F[v] > 0.3 && Math.abs(h - Hh[v]) > GROUP_DH) return null;
            F2[v] = F[v]; H2[v] = Hh[v]; F[v] = f; Hh[v] = h; M[v] = m;
          } else if (f > F2[v]) {
            if (f > 0.3 && F[v] > 0.3 && Math.abs(h - Hh[v]) > GROUP_DH) return null;
            F2[v] = f; H2[v] = h;
          }
        }
      }
    }
  }
  // Fyll glipor: stängning (utvidga GROUP_CLOSE, krymp lika mycket) – bara där däcken runt om har samma höjd
  const occ = new Uint8Array(N);
  for (let v = 0; v < N; v++) occ[v] = F[v] > 0 ? 1 : 0;
  const D = edt(occ, W, H), r = GROUP_CLOSE / cs, r2 = r * r;
  const out = new Uint8Array(N);
  for (let v = 0; v < N; v++) out[v] = D[v] > r2 ? 1 : 0;
  const E = edt(out, W, H);
  for (let v = 0; v < N; v++) {
    if (F[v] > 0) continue;
    const fc = Math.sqrt(E[v]) * cs - GROUP_CLOSE - cs * 0.5;
    if (fc <= F[v]) continue;
    if (F2[v] > -2 * GROUP_CLOSE && Math.abs(Hh[v] - H2[v]) > GROUP_DH * 0.6) continue;
    F[v] = fc;
  }
  // Ändar som inte sitter på ett annat däck: där fortsätter vägen (inget räcke tvärs över)
  const caps = [];
  for (let m = 0; m < mem.length; m++) {
    const b = mem[m], n = b.x.length;
    for (const e of [0, 1]) {
      const p = e ? n - 1 : 0, q = e ? n - 2 : 1;
      let inner = false;
      for (let o = 0; o < mem.length && !inner; o++) if (o !== m && deckField(mem[o], b.x[p], b.z[p], tmp).f > 0.3) inner = true;
      if (inner) continue;
      const dl = Math.hypot(b.x[p] - b.x[q], b.z[p] - b.z[q]) || 1, nx = -(b.z[p] - b.z[q]) / dl, nz = (b.x[p] - b.x[q]) / dl;
      caps.push([b.x[p] + nx * b.hw, b.z[p] + nz * b.hw, b.x[p] - nx * b.hw, b.z[p] - nz * b.hw]);
    }
  }
  const top = mem.map((b) => { const c = b.code & 15; return c === 8 ? BALLAST : c === 7 ? DECK_PATH : roadColor(c); });
  return { x0, z0, cs, W, H, F, Hh, M, caps, top };
}

// Brons däckhöjd i punkten (brons egna koordinater) eller null – för pelarna (b.hw från bridgeGroups)
const _df = {};
export function deckHeightAt(b, x, z) {
  if (b.hw == null) b.hw = bridgeHalfWidth(b.code);
  deckField(b, x, z, _df);
  return _df.f > -0.3 ? deckH(b, _df.s) : null;
}

// Gruppens däckhöjd i punkten (gruppens koordinater) eller null; groupEdge = hur långt in (m)
export let groupEdge = 0;
export function groupDeckAt(G, x, z) {
  const fx = (x - G.x0) / G.cs, fz = (z - G.z0) / G.cs, i = Math.floor(fx), j = Math.floor(fz);
  if (i < 0 || j < 0 || i >= G.W - 1 || j >= G.H - 1) return null;
  const u = fx - i, w = fz - j, v = j * G.W + i, W = G.W;
  const lerp = (A) => (A[v] * (1 - u) + A[v + 1] * u) * (1 - w) + (A[v + W] * (1 - u) + A[v + W + 1] * u) * w;
  const f = lerp(G.F);
  if (f <= 0) return null;
  groupEdge = f;
  return lerp(G.Hh);
}

// Ritar gruppen: däck (ovansida, undersida), kant och räcken längs konturen. ox/oz: gruppens origo i
// chunken, ts: vägrutans storlek (bara det som ligger i rutan ritas – grannrutan ritar resten).
// ja, jb: bara de här cellraderna (terrängens brokö bygger en remsa i taget)
const capNearOf = (G) => (x, z) => {
    const lim = G.cs * 0.9 + 0.3;
    for (const c of G.caps) {
      const ex = c[2] - c[0], ez = c[3] - c[1], el = ex * ex + ez * ez || 1;
      const t = Math.max(0, Math.min(1, ((x - c[0]) * ex + (z - c[1]) * ez) / el));
      if (Math.hypot(c[0] + ex * t - x, c[1] + ez * t - z) < lim) return true;
    }
    return false;
  };

function addGroup(B, DT, uvAt, G, ox, oz, size, ts, hAt, onRoad, isWater, groundAt, ja, jb) {
  const { x0, z0, cs, W, H, F, M } = G, HH = G.Hh, capNear = capNearOf(G);
  const under = [CONCRETE[0] * 0.55, CONCRETE[1] * 0.55, CONCRETE[2] * 0.55];
  const tri = (P) => {      // P: [[x, z, h, m], …] (3–4 hörn i gruppens koordinater)
    const vs = [], ws = [];
    for (const p of P) {
      const X = ox + p[0], Z = oz + p[1];
      if (DT) { const uv = uvAt(X, Z); DT.u.push(uv[0], uv[1]); vs.push(DT.v(X, p[2], Z, DECK_SHADE)); }
      else { const c = G.top[p[3] < 0 ? 0 : p[3]]; vs.push(B.v(X, p[2], Z, [c[0] * 0.95, c[1] * 0.95, c[2] * 0.95])); }
      ws.push(B.v(X, p[2] - DECK_T, Z, under));
    }
    const T = DT || B;
    for (let k = 1; k + 1 < P.length; k++) { T.i.push(vs[0], vs[k + 1], vs[k]); B.i.push(ws[0], ws[k], ws[k + 1]); }
  };
  const P = (v) => [x0 + (v % W) * cs, z0 + Math.floor(v / W) * cs, HH[v], M[v]];
  const cut = (a, b) => {   // punkt på kanten a–b där fältet är 0
    const t = F[a] / (F[a] - F[b]), A = P(a), Bp = P(b);
    return [A[0] + (Bp[0] - A[0]) * t, A[1] + (Bp[1] - A[1]) * t, A[2] + (Bp[2] - A[2]) * t, F[a] > 0 ? A[3] : Bp[3]];
  };
  // Konturbitar (p → q med däcket till vänster), kedjas ihop och förenklas efteråt
  const edges = [];
  const edge = (p, q, ins) => {
    const dx = q[0] - p[0], dz = q[1] - p[1];
    if (dx * dx + dz * dz < 1e-8) return;
    if (dx * (ins[1] - p[1]) - dz * (ins[0] - p[0]) < 0) edges.push([q, p]); else edges.push([p, q]);
  };
  // Bara cellerna som ligger i både vägrutan och chunken (gruppen kan vara mycket större än chunken)
  const xl = Math.max(0, -ox), xh = Math.min(ts, size - ox), zl = Math.max(0, -oz), zh = Math.min(ts, size - oz);
  const i0 = Math.max(0, Math.floor((xl - x0) / cs - 0.5)), i1 = Math.min(W - 1, Math.ceil((xh - x0) / cs + 0.5));
  const j0 = ja != null ? ja : Math.max(0, Math.floor((zl - z0) / cs - 0.5)), j1 = jb != null ? jb : Math.min(H - 1, Math.ceil((zh - z0) / cs + 0.5));
  // Plana delar av däcket slås ihop till större fyrhörningar (8 × 8, 4 × 4 eller 2 × 2 celler) där höjden
  // skiljer sig högst 2 cm – däcket är nästan helt plant, och en stor bro blev annars ~100 000 trianglar
  const RW = i1 - i0, used = new Uint8Array(Math.max(0, RW * (j1 - j0)));
  const flat = (i, j, n) => {
    if (i + n > i1 || j + n > j1) return false;
    const ax = x0 + (i + 0.5) * cs, az = z0 + (j + 0.5) * cs, bx = ax + (n - 1) * cs, bz = az + (n - 1) * cs;
    if (ax < 0 || bx >= ts || az < 0 || bz >= ts || !inside(ox + ax, oz + az, size) || !inside(ox + bx, oz + bz, size)) return false;
    const v = j * W + i, m = M[v], h0 = HH[v], h1 = HH[v + n], h2 = HH[v + n * W], h3 = HH[v + n * W + n];
    for (let b = 0; b <= n; b++) for (let a = 0; a <= n; a++) {
      const q = v + b * W + a;
      if (!(F[q] > 0) || (!DT && M[q] !== m)) return false;
      const s = a / n, t = b / n, e = HH[q] - ((h0 * (1 - s) + h1 * s) * (1 - t) + (h2 * (1 - s) + h3 * s) * t);
      if (e > 0.02 || e < -0.02) return false;
      if (a < n && b < n && used[(j - j0 + b) * RW + i - i0 + a]) return false;
    }
    return true;
  };
  for (let j = j0; j < j1; j++) for (let i = i0; i < i1; i++) {
    if (used[(j - j0) * RW + i - i0]) continue;
    const v = j * W + i;
    if (F[v] > 0) {
      let n = 8;
      while (n > 1 && ((i - i0) % n || (j - j0) % n || !flat(i, j, n))) n >>= 1;
      if (n > 1) {
        for (let b = 0; b < n; b++) used.fill(1, (j - j0 + b) * RW + i - i0, (j - j0 + b) * RW + i - i0 + n);
        tri([P(v), P(v + n), P(v + n * W + n), P(v + n * W)]);
        continue;
      }
    }
    const cx = x0 + (i + 0.5) * cs, cz = z0 + (j + 0.5) * cs;
    if (cx < 0 || cx >= ts || cz < 0 || cz >= ts) continue;              // i vägrutan
    if (!inside(ox + cx, oz + cz, size)) continue;                     // i chunken
    const c0 = v, c1 = v + 1, c2 = v + W + 1, c3 = v + W;
    const f0 = F[c0] > 0, f1 = F[c1] > 0, f2 = F[c2] > 0, f3 = F[c3] > 0;
    if (!f0 && !f1 && !f2 && !f3) continue;
    // Hela cellen på däcket (de flesta): en fyrhörning direkt, utan klippning
    if (f0 && f1 && f2 && f3) { tri([P(c0), P(c1), P(c2), P(c3)]); continue; }
    const c = [c0, c1, c2, c3];
    for (const t of [[c[0], c[1], c[2]], [c[0], c[2], c[3]]]) {
      const inn = t.filter((q) => F[q] > 0);
      if (inn.length === 3) { tri(t.map(P)); continue; }
      if (!inn.length) continue;
      // Klipp triangeln vid konturen
      const poly = [];
      for (let k = 0; k < 3; k++) {
        const a = t[k], b = t[(k + 1) % 3];
        if (F[a] > 0) poly.push(P(a));
        if ((F[a] > 0) !== (F[b] > 0)) poly.push(cut(a, b));
      }
      tri(poly);
      const cuts = [];
      for (let k = 0; k < 3; k++) { const a = t[k], b = t[(k + 1) % 3]; if ((F[a] > 0) !== (F[b] > 0)) cuts.push(cut(a, b)); }
      if (cuts.length === 2) edge(cuts[0], cuts[1], P(inn[0]));
    }
  }
  groupDrop(G, ox, oz, groundAt, isWater, Infinity);
  const gAt = (x, z) => { const g = groundAt(x, z); return g == null ? hAt(x, z) : g; };
  drawOutline(B, edges, ox, oz, (x, z) => capNear(x, z), gAt, onRoad, isWater, G.anyDrop !== false);
}

// Har bron vatten eller stup någonstans längs kanten (G.anyDrop)? En gång för hela gruppen, inte per chunk.
// Osäkert svar (höjddata saknas) görs om högst varannan sekund. Delas upp: false = inte klar innan "until".
export function groupDrop(G, ox, oz, groundAt, isWater, until) {
  if (G.anyDrop != null || G.dropT > performance.now() - 2000) return true;
  const { x0, z0, cs, W, H, F } = G, HH = G.Hh, capNear = capNearOf(G);
  let v = G.dropV || W, any = false;
  if (v === W) G.dropSure = true;
  for (const end = W * (H - 1); v < end; v++) {
    if (F[v] <= 0) continue;
    const l = F[v - 1], r = F[v + 1], u = F[v - W], d = F[v + W];
    if (l > 0 && r > 0 && u > 0 && d > 0) continue;                      // inte vid kanten
    const x = v % W;
    if (x === 0 || x === W - 1) continue;
    const gx = r - l, gz = d - u, gl = Math.hypot(gx, gz);
    if (gl < 1e-6) continue;
    const px = x0 + x * cs, pz = z0 + (v - x) / W * cs;
    if (capNear(px, pz)) continue;
    const q = dropOutside(ox + px, oz + pz, -gx / gl, -gz / gl, HH[v], groundAt, isWater);
    if (q == null) G.dropSure = false; else if (q) { any = true; break; }
    if (performance.now() > until) { G.dropV = v + 1; return false; }
  }
  G.dropV = 0; G.dropT = performance.now();
  if (any || G.dropSure) G.anyDrop = any;
  return true;
}

// Räcke där bron har ett stup utanför: inte där en väg i ungefär samma höjd ligger precis utanför kanten
// (vägen fortsätter i marknivå bredvid brodelen). x/z i chunken, h = däckets höjd, n = utåt.
// Ett räcke får aldrig stå på eller tvärs över en väg i samma höjd (bara över en väg som går under bron).
function railHere(x, z, nx, nz, h, hAt, onRoad) {
  if (!onRoad) return true;
  for (const d of [0, 0.9]) {
    const px = x + nx * d, pz = z + nz * d;
    if (onRoad(px, pz, 0.2) && h - hAt(px, pz) < 2.5) return false;
  }
  return true;
}

// Vatten eller minst 0,8 m fall utanför kanten (inom 5 m)?
function dropOutside(x, z, nx, nz, h, hAt, isWater) {
  let unknown = false;
  for (const d of [1.5, 3, 5]) {
    const px = x + nx * d, pz = z + nz * d;
    if (isWater && isWater(px, pz)) return true;
    const g = hAt(px, pz);
    if (g == null) unknown = true;
    else if (h - LIFT - g > 0.8) return true;
  }
  return unknown ? null : false;
}

// Konturen för en grupp: kanter (däckets tjocklek) och räcken längs ihopkedjade, förenklade linjer
function drawOutline(B, edges, ox, oz, capNear, hAt, onRoad, isWater, anyDrop) {
  const key = (p) => Math.round(p[0] * 500) + ',' + Math.round(p[1] * 500);
  const from = new Map();
  for (const e of edges) from.set(key(e[0]), e);
  const used = new Set(), back = new Map();
  for (const e of edges) back.set(key(e[1]), e);
  const chains = [];
  for (const e0 of edges) {
    if (used.has(e0)) continue;
    // Gå bakåt till kedjans början (eller ett varv runt)
    let s0 = e0;
    for (let n = 0; n < edges.length; n++) { const pr = back.get(key(s0[0])); if (!pr || pr === e0 || used.has(pr)) break; s0 = pr; }
    const pts = [s0[0]];
    let e = s0;
    while (e && !used.has(e)) { used.add(e); pts.push(e[1]); e = from.get(key(e[1])); }
    chains.push(pts);
  }
  const all = [];
  for (const pts of chains) {
    // Räcke eller inte per bit, dela kedjan där det ändras
    const flag = [];
    for (let i = 0; i + 1 < pts.length; i++) {
      const p = pts[i], q = pts[i + 1], dx = q[0] - p[0], dz = q[1] - p[1], dl = Math.hypot(dx, dz) || 1;
      const nx = dz / dl, nz = -dx / dl;                 // utåt (däcket till vänster)
      const mx = (p[0] + q[0]) / 2, mz = (p[1] + q[1]) / 2;
      const ok = !capNear(mx, mz) && railHere(ox + mx, oz + mz, nx, nz, (p[2] + q[2]) / 2, hAt, onRoad);
      flag.push(ok ? (dropOutside(ox + mx, oz + mz, nx, nz, (p[2] + q[2]) / 2, hAt, isWater) ? 2 : 1) : 0);
    }
    all.push(flag);
  }
  // Räcke där det är vatten eller ett stup utanför kanten. Där det varken är det eller en väg är det
  // oklart (OSM-broarna är linjer, och korsningen mellan dem är ofta mark i samma höjd): inget räcke,
  // om inte hela konturen är oklar (höjddatan jämnar ut bäckar under broar) – då räcke överallt.
  const any2 = anyDrop;
  for (let c = 0; c < chains.length; c++) {
    const pts = chains[c], flag = all[c].map((f) => f === 2 || (f === 1 && !any2));
    let i = 0;
    while (i < flag.length) {
      let j = i;
      while (j + 1 < flag.length && flag[j + 1] === flag[i]) j++;
      const run = simplify(pts.slice(i, j + 2), 0.12);
      for (let k = 0; k + 1 < run.length; k++) {
        const p = run[k], q = run[k + 1], dx = q[0] - p[0], dz = q[1] - p[1], dl = Math.hypot(dx, dz);
        if (dl < 1e-4) continue;
        const nx = dz / dl, nz = -dx / dl;
        const a = [ox + p[0], p[2], oz + p[1]], b = [ox + q[0], q[2], oz + q[1]];
        quad(B, [a[0], a[1] - DECK_T, a[2]], [b[0], b[1] - DECK_T, b[2]], b, a, CONCRETE, [nx, 0, nz]);
        if (!flag[i]) continue;
        const o = 0.15, ux = dx / dl * 0.08, uz = dz / dl * 0.08;
        slab(B, a[0] - nx * o - ux, a[2] - nz * o - uz, b[0] - nx * o + ux, b[2] - nz * o + uz, nx, nz, 0.3,
          a[1], a[1] + RAIL_H, b[1], b[1] + RAIL_H, CONCRETE, false);
      }
      i = j + 1;
    }
  }
}

// Douglas–Peucker i planet (punkter [x, z, h, …])
function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const st = [[0, pts.length - 1]];
  while (st.length) {
    const [a, b] = st.pop();
    const A = pts[a], Bp = pts[b], ex = Bp[0] - A[0], ez = Bp[1] - A[1], el = Math.hypot(ex, ez);
    let md = 0, mi = -1;
    for (let i = a + 1; i < b; i++) {
      const d = el < 1e-6 ? Math.hypot(pts[i][0] - A[0], pts[i][1] - A[1]) : Math.abs((pts[i][0] - A[0]) * ez - (pts[i][1] - A[1]) * ex) / el;
      if (d > md) { md = d; mi = i; }
    }
    if (mi >= 0 && md > tol) { keep[mi] = 1; st.push([a, mi], [mi, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}

// Markhöjd på en chunks trianglar (d: { h, G }, res: chunkens rutnät, u/v 0..1). Samma diagonal som terrain.js
export function sampleTri(d, res, u, v) {
  const N = d.G, step = (N - 1) / res;
  const fx = Math.min(Math.max(u, 0), 0.999999) * res, fy = Math.min(Math.max(v, 0), 0.999999) * res;
  const i = Math.floor(fx), j = Math.floor(fy), a = fx - i, b = fy - j;
  const h = d.h, k = j * step * N + i * step, h10 = h[k + step], h01 = h[k + step * N];
  if (a + b <= 1) { const h00 = h[k]; return h00 + (h10 - h00) * a + (h01 - h00) * b; }
  const h11 = h[k + step * N + step];
  return h11 + (h01 - h11) * (1 - a) + (h10 - h11) * (1 - b);
}
