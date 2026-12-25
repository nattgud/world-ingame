/*
 * demdecode.js – Avkodning av höjdbilder (Terrarium: höjd = R*256 + G + B/256 − 32768).
 * Används både i demworker.js (egen tråd) och i terrain.js (reserv om webbläsaren saknar Worker/OffscreenCanvas).
 *
 * px: RGBA-pixlar (W × W), W: 256 (AWS) eller 512 (Mapterhorn), z: zoomnivå, sizeM: rutans bredd i meter,
 * N: antal höjdpunkter per sida i rutnätet som byggs.
 * Returnerar { h: Float32Array(N*N), water: Uint8Array(N*N), min, max } eller kastar fel om bilden är trasig.
 */
const NB = [[-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [1, 1], [-1, 1], [1, -1]];

export function decodeTerrarium(px, W, z, sizeM, N) {
  const M = W - 1;
  const hp = (ix, iy) => {
    ix = ix < 0 ? 0 : ix > M ? M : ix;
    iy = iy < 0 ? 0 : iy > M ? M : iy;
    const i = (iy * W + ix) * 4;
    return px[i] * 256 + px[i + 1] + px[i + 2] / 256 - 32768;
  };
  const h = new Float32Array(N * N), water = new Uint8Array(N * N);
  // Vattentestet: AWS jämför 4 px bort (±4 cm). Mapterhorn: ±1 cm, 20 m bort på z15 och längre på
  // grövre nivåer (där avrundas höjden mer, och plana åkrar kan annars se ut som sjöar).
  const wm = z >= 15 ? 20 : z === 14 ? 35 : 60;
  const o = W === 512 ? Math.max(4, Math.round(wm / (sizeM / W))) : 4, tol = W === 512 ? 0.01 : 0.04;
  const h2 = o >> 1;
  let min = 1e9, max = -1e9;
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      // Bilinjär sampling vid pixelns position
      const fx = i / (N - 1) * W - 0.5, fy = j / (N - 1) * W - 0.5;
      const x0 = Math.floor(fx), y0 = Math.floor(fy), ax = fx - x0, ay = fy - y0;
      const v = (hp(x0, y0) * (1 - ax) + hp(x0 + 1, y0) * ax) * (1 - ay) +
                (hp(x0, y0 + 1) * (1 - ax) + hp(x0 + 1, y0 + 1) * ax) * ay;
      const k = j * N + i;
      h[k] = v;
      if (v < min) min = v;
      if (v > max) max = v;
      // Vatten: hav (≤ 0 m) eller helt platt yta (sjöar är platta i höjddata)
      const cx = Math.round(fx), cy = Math.round(fy);
      const c0 = hp(cx, cy);
      let flat = Math.abs(hp(cx - o, cy) - c0) < tol && Math.abs(hp(cx + o, cy) - c0) < tol &&
                 Math.abs(hp(cx, cy - o) - c0) < tol && Math.abs(hp(cx, cy + o) - c0) < tol;
      if (flat && W === 512) {
        // Mapterhorn avrundar höjden grövre på låga zoomnivåer (z13: 0,25 m), så en plan åker kan se ut
        // som en sjö: kräv att även diagonalerna och halva avståndet är exakt lika (sjöar är helt plana)
        flat = Math.abs(hp(cx - o, cy - o) - c0) < tol && Math.abs(hp(cx + o, cy + o) - c0) < tol &&
               Math.abs(hp(cx - o, cy + o) - c0) < tol && Math.abs(hp(cx + o, cy - o) - c0) < tol &&
               Math.abs(hp(cx - h2, cy) - c0) < tol && Math.abs(hp(cx + h2, cy) - c0) < tol &&
               Math.abs(hp(cx, cy - h2) - c0) < tol && Math.abs(hp(cx, cy + h2) - c0) < tol;
      }
      // Låg mark (≤ 0,2 m) är bara hav om den också är (nästan) plan: havet har en enda höjd i höjddatan,
      // men land under havsnivån (t.ex. Kristianstad, ned till −2,4 m) är ojämnt. Vid stranden är halva
      // grannarna land, så där räcker det att minst 3 av 8 grannar ligger på samma höjd.
      let wet = flat;
      if (!wet && v <= 0.2) {
        let same = 0;
        for (const [dx, dy] of NB) if (Math.abs(hp(cx + dx * o, cy + dy * o) - c0) < tol) same++;
        wet = same >= 3;
      }
      water[k] = wet ? 1 : 0;
    }
  }
  // Rimlighetskontroll (Mariandjupet … Mount Everest): annars är bilden trasig
  if (!(min > -11500 && max < 9000)) throw new Error('orimlig höjd ' + min + '…' + max);
  // Land under havsnivån (Kristianstad ned till −3 m) är inte vatten. Höjden där är avrundad i steg om
  // ~6 cm, så plan mark ser exakt plan ut och klarar sjötestet ovan. Havet ligger på −0,2 … +0,15 m,
  // så under −0,4 m räknas det bara som vatten om hela rutan har samma höjd (en sjö under havsytan).
  if (max - min > 0.05) for (let k = 0; k < h.length; k++) if (h[k] < -0.4) water[k] = 0;
  return { h, water, min, max };
}

/*
 * Vägar i höjddatan. Rutnätet nära fordonet har en punkt ungefär var 10:e meter, och punkterna
 * hamnar ofta i diken och slänter bredvid vägen – då blir vägytan mellan dem knölig och sned.
 * Här mäts vägens verkliga höjd i full upplösning (1 m-modellen) längs mittlinjen, profilen jämnas
 * ut längs vägen, och rutnätspunkter nära vägen läggs på den höjden (mjuk övergång utåt).
 * Broar hoppas över: höjdmodellen är marken under bron.
 *
 * roads: vägar för z14-rutan ([kod, x0, y0, x1, y1, …] i 0..4096), f = antal höjdrutor per z14-ruta
 * på bredden, (sx, sy) = höjdrutans plats i z14-rutan. h/water: rutnätet från decodeTerrarium (ändras).
 */
const RW = [14, 11, 9, 7.5, 6.5, 5, 3.2, 1.6, 2.2, 3];                // samma bredder som kartan (m)
const LW = [3.6, 3.5, 3.25, 3.25, 3.0, 2.9], SH = [3.0, 2.2, 1.2, 1.0, 0.7, 0.4];
function roadWidth(code) {
  const c = code & 15, n = (code >> 4) & 15, ow = (code >> 8) & 1;
  if (c <= 5) {
    const l = c > 4 && !n ? 0 : (n || (ow && c >= 2 ? 1 : 2));
    if (l) return l * LW[c] + SH[c];
  }
  return RW[c];
}

// Största tillåtna lutningsändring (per 20 m) och utjämningens halva fönster (m) per vägklass: stora vägar
// är byggda mjuka, små följer marken mer. Är profilen ändå knölig (brus i höjddatan) breddas fönstret.
// Järnvägen är jämnast av alla: stora radier och aldrig en knyck där en väg korsar.
const BEND = [0.015, 0.02, 0.025, 0.03, 0.04, 0.05, 0.07, 1, 0.005, 1];
const SMOOTH = [30, 26, 22, 18, 14, 12, 10, 8, 60, 8];

// Glidande medelvärde (±w punkter) två gånger. Utanför ändarna speglas profilen kring ändpunkten, så att
// lutningen behålls ända ut (ett vanligt medelvärde ger ett hopp där två vägbitar möts i en backe).
function smoothProfile(src, out, P, w) {
  w = Math.min(w, P - 1);
  const E = new Float64Array(P + 2 * w + 1);
  for (let p = 0; p < P; p++) out[p] = src[p];
  for (let pass = 0; pass < 2 && w > 0; pass++) {
    const a = out[0], b = out[P - 1];
    let sum = 0;
    for (let q = -w; q < P + w; q++) {
      sum += q < 0 ? 2 * a - out[-q] : q >= P ? 2 * b - out[2 * (P - 1) - q] : out[q];
      E[q + w + 1] = sum;
    }
    for (let p = 0; p < P; p++) out[p] = (E[p + 2 * w + 1] - E[p]) / (2 * w + 1);
  }
}

// Flytta profilen dv i punkten p0, mjukt uttonat över n punkter åt varje håll
function pull(hs, P, p0, dv, n) {
  for (let p = Math.max(0, p0 - n + 1); p <= Math.min(P - 1, p0 + n - 1); p++) { const u = 1 - Math.abs(p - p0) / n; hs[p] += dv * u * u * (3 - 2 * u); }
}

// Vägbitar som bara möter en enda annan bit läggs ihop till en lång linje (kartan delar vägar vid varje
// ändring av namn, filer m.m.) – profilen jämnas då ut förbi skarven. Störst väg först.
function joinRoads(roads) {
  const ls = [], ends = new Map(), key = (x, y) => x * 65536 + y;
  for (const l of roads) {
    const c = l[0] & 15;
    if (c === 7 || c === 9 || (l[0] & 0x200) || l.length < 5) continue;      // gångvägar, infarter, broar
    const i = ls.length; ls.push(l);
    for (const k of [key(l[1], l[2]), key(l[l.length - 2], l[l.length - 1])]) { const e = ends.get(k); if (e) e.push(i); else ends.set(k, [i]); }
  }
  const used = new Uint8Array(ls.length), out = [];
  for (let i = 0; i < ls.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    let pts = ls[i].slice(1), code = ls[i][0];
    for (let side = 0; side < 2; side++) {
      for (;;) {
        const n = pts.length, e = ends.get(key(pts[n - 2], pts[n - 1]));
        if (!e || e.length !== 2) break;
        const o = used[e[0]] ? e[1] : e[0];
        if (used[o] || ((ls[o][0] & 15) === 8) !== ((code & 15) === 8)) break;
        used[o] = 1;
        const l = ls[o];
        if (roadWidth(l[0]) > roadWidth(code)) code = l[0];
        if (l[1] === pts[n - 2] && l[2] === pts[n - 1]) for (let q = 3; q < l.length; q++) pts.push(l[q]);
        else for (let q = l.length - 4; q > 0; q -= 2) pts.push(l[q], l[q + 1]);
      }
      const rev = [];
      for (let q = pts.length - 2; q >= 0; q -= 2) rev.push(pts[q], pts[q + 1]);
      pts = rev;
    }
    pts.unshift(code);
    out.push(pts);
  }
  // Järnvägen först: vägarna rättar sig efter spåret där de korsas
  const rank = (l) => ((l[0] & 15) === 8 ? -1 : l[0] & 15);
  return out.sort((a, b) => rank(a) - rank(b));
}

export function flattenRoads(px, W, res, N, sizeM, roads, f, sx, sy) {
  const M = W - 1, mpp = sizeM / W, cellPx = W / (N - 1);
  const h = res.h, water = res.water;
  // Bilinjär höjd i kontinuerliga pixelkoordinater (0..W över rutan)
  const hIn = (X, Y) => {
    let fx = X - 0.5, fy = Y - 0.5;
    fx = fx < 0 ? 0 : fx > M ? M : fx; fy = fy < 0 ? 0 : fy > M ? M : fy;
    const x0 = Math.min(M - 1, fx | 0), y0 = Math.min(M - 1, fy | 0), ax = fx - x0, ay = fy - y0;
    const i = (y0 * W + x0) * 4, j = i + W * 4;
    const v = (k) => px[k] * 256 + px[k + 1] + px[k + 2] / 256;
    return (v(i) * (1 - ax) + v(i + 4) * ax) * (1 - ay) + (v(j) * (1 - ax) + v(j + 4) * ax) * ay - 32768;
  };
  // Strax utanför rutan: spegla kring kanten så att backen fortsätter (grannrutan får då samma höjd i kanten)
  const hAt = (X, Y) => {
    if (X >= 0 && X <= W && Y >= 0 && Y <= W) return hIn(X, Y);
    const ex = X < 0 ? 0 : X > W ? W : X, ey = Y < 0 ? 0 : Y > W ? W : Y;
    return 2 * hIn(ex, ey) - hIn(2 * ex - X, 2 * ey - Y);
  };
  const nodes = new Map();                       // korsningar: höjden från den största vägen gäller alla
  const bridges = roads.filter((l) => l[0] & 0x200), profs = [], rails = [];
  roads = joinRoads(roads);
  // Per punkt: största vikten, och viktat medelvärde av vägarnas höjder (korsningar blandas mjukt).
  // Varje väg räknas en gång per punkt (med sin största vikt där).
  const NN = N * N, wmax = new Float32Array(NN), wsum = new Float32Array(NN), hsum = new Float32Array(NN);
  const stamp = new Int32Array(NN).fill(-1), rw = new Float32Array(NN), rh = new Float32Array(NN);
  const step = 2 / mpp;                          // ett mätvärde varannan meter
  const k = W * f / 4096, ox = sx * W, oy = sy * W;
  const raw = [], vert = [];
  const cross = [0, 0, 0, 0, 0];
  let touched = 0;
  for (let ri = 0; ri < roads.length; ri++) {
    const l = roads[ri], c = l[0] & 15;
    // Snabb koll: ligger linjen alls i närheten av rutan?
    const mg = 130 / mpp;
    let i0 = 0, i1 = 0;                          // bara biten av vägen som är i närheten
    for (let i = 1; i + 3 < l.length; i += 2) {
      const ax = l[i] * k - ox, ay = l[i + 1] * k - oy, bx = l[i + 2] * k - ox, by = l[i + 3] * k - oy;
      if (Math.max(ax, bx) > -mg && Math.min(ax, bx) < W + mg && Math.max(ay, by) > -mg && Math.min(ay, by) < W + mg) { if (!i0) i0 = i; i1 = i; }
    }
    if (!i0) continue;
    const half = roadWidth(l[0]) / 2 / mpp;
    // Jämna steg längs linjen
    const xs = [], ys = [], hs = [];
    vert.length = 0;
    for (let i = i0; i <= i1; i += 2) {
      vert.push(xs.length, l[i] * 65536 + l[i + 1]);
      const ax = l[i] * k - ox, ay = l[i + 1] * k - oy, bx = l[i + 2] * k - ox, by = l[i + 3] * k - oy;
      const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / step));
      for (let s = 0; s < n; s++) { xs.push(ax + (bx - ax) * s / n); ys.push(ay + (by - ay) * s / n); }
    }
    vert.push(xs.length, l[i1 + 2] * 65536 + l[i1 + 3]);
    xs.push(l[i1 + 2] * k - ox); ys.push(l[i1 + 3] * k - oy);
    const P = xs.length;
    if (P < 2) continue;
    // Höjd per mätpunkt: median tvärs över vägen (mittlinjen i OSM kan ligga någon meter fel)
    raw.length = hs.length = P;
    for (let p = 0; p < P; p++) {
      const a = Math.max(0, p - 1), b = Math.min(P - 1, p + 1);
      let dx = xs[b] - xs[a], dy = ys[b] - ys[a];
      const dl = Math.hypot(dx, dy) || 1; dx /= dl; dy /= dl;
      for (let q = 0; q < 5; q++) { const o = (q - 2) * 0.35 * half; cross[q] = hAt(xs[p] - dy * o, ys[p] + dx * o); }
      cross.sort((u, v) => u - v);
      raw[p] = cross[2];
    }
    // Vägens ändar styr hela anslutningen. Vid ett brofäste har de sista metrarna ofta hamnat nere i slänten
    // (bron är borttagen ur höjddatan): avviker de från vägens lutning innan dess följs lutningen i stället.
    if (P >= 30) for (let e = 0; e < 2; e++) {
      const at = (q) => (e ? P - 1 - q : q);
      let s0 = 0, s1 = 0;
      for (let q = 5; q < 9; q++) s0 += raw[at(q)];
      for (let q = 11; q < 15; q++) s1 += raw[at(q)];
      const g = Math.max(-0.2, Math.min(0.2, (s0 - s1) / 24)), m = s0 / 4;
      for (let q = 0; q < 5; q++) { const v = m + g * (6.5 - q); if (Math.abs(raw[at(q)] - v) > 0.3) raw[at(q)] = v; }
    }
    // Utjämning längs vägen: bredare fönster tills vägen är så jämn som en sådan väg brukar vara
    let w = Math.round(SMOOTH[c] / 2 / 2);       // (två varv ger dubbla räckvidden)
    for (let tryN = 0; ; tryN++) {
      smoothProfile(raw, hs, P, w);
      if (tryN === 2 || w >= P || (c === 8 && tryN)) break;
      let bend = 0;
      for (let p = 10; p + 10 < P; p++) {
        if (xs[p] < 0 || ys[p] < 0 || xs[p] > W || ys[p] > W) continue;
        const v = Math.abs(hs[p + 10] - 2 * hs[p] + hs[p - 10]) / 20;
        if (v > bend) bend = v;
      }
      if (bend <= BEND[c]) break;
      w *= 2;
    }
    // Korsningar: vägen ansluter till den höjd en större väg redan har där (tonas ut över 40 m)
    for (let q = 0; q < vert.length; q += 2) {
      const p0 = vert[q], nh = nodes.get(vert[q + 1]);
      if (nh === undefined) continue;
      const dv = nh - hs[p0];
      if (Math.abs(dv) < 0.02 || Math.abs(dv) > 4) continue;
      pull(hs, P, p0, dv, c === 8 ? 75 : 20);
    }
    // Plankorsningar: vägen går i spårets höjd (kartan har sällan en gemensam punkt för väg och spår)
    if (c !== 8) for (const r of rails) for (let q = 0; q + 2 < vert.length; q += 2) {
      const a0 = vert[q], a1 = vert[q + 2], ax = xs[a0], ay = ys[a0], ex = xs[a1] - ax, ey = ys[a1] - ay;
      if (Math.max(ax, xs[a1]) < r.x0 || Math.min(ax, xs[a1]) > r.x1 || Math.max(ay, ys[a1]) < r.y0 || Math.min(ay, ys[a1]) > r.y1) continue;
      for (let s = 0; s + 1 < r.vs.length; s++) {
        const b0 = r.vs[s], b1 = r.vs[s + 1], bx = r.xs[b0], by = r.ys[b0], fx = r.xs[b1] - bx, fy = r.ys[b1] - by, D = ex * fy - ey * fx;
        if (!D) continue;
        const t = ((bx - ax) * fy - (by - ay) * fx) / D, u = ((bx - ax) * ey - (by - ay) * ex) / D;
        if (t < 0 || t > 1 || u < 0 || u > 1) continue;
        const p0 = Math.round(a0 + t * (a1 - a0)), dv = r.hs[Math.round(b0 + u * (b1 - b0))] - hs[p0];
        if (Math.abs(dv) > 0.02 && Math.abs(dv) < 2.5) pull(hs, P, p0, dv, 20);
      }
    }
    for (let q = 0; q < vert.length; q += 2) if (!nodes.has(vert[q + 1])) nodes.set(vert[q + 1], hs[vert[q]]);
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (let p = 0; p < P; p++) { x0 = Math.min(x0, xs[p]); x1 = Math.max(x1, xs[p]); y0 = Math.min(y0, ys[p]); y1 = Math.max(y1, ys[p]); }
    const pr = { ri, xs, ys, hs, half, x0, x1, y0, y1 };
    profs.push(pr);
    if (c === 8) { pr.vs = vert.filter((v, q) => !(q & 1)); rails.push(pr); }
  }

  // Vägportar: där en väg går i en djup skärning under en bro bestämmer vägen markhöjden (platt botten över hela
  // vägens bredd). Vägen eller banan som leder upp till bron får inte dra upp marken där – då blir porten ett V.
  // Däcket förlängs av sig självt ut till där marken är hög (bridgeExt).
  let zone = null;
  for (const b of bridges) {
    const n = b.length, X = (i) => b[i] * k - ox, Y = (i) => b[i + 1] * k - oy;
    const ax = X(1), ay = Y(1), bx = X(n - 2), by = Y(n - 2), L = Math.hypot(bx - ax, by - ay), m = 60 / mpp;
    if (!L || Math.max(ax, bx) < -m || Math.min(ax, bx) > W + m || Math.max(ay, by) < -m || Math.min(ay, by) > W + m) continue;
    const ex = (bx - ax) / L, ey = (by - ay) / L, o = 6 / mpp;
    const top = Math.min(hAt(ax - ex * o, ay - ey * o), hAt(bx + ex * o, by + ey * o));
    const bw = (b[0] & 15) === 8 ? 5.5 : roadWidth(b[0]) + 2;
    for (const r of profs) {
      if (r.x1 < Math.min(ax, bx) || r.x0 > Math.max(ax, bx) || r.y1 < Math.min(ay, by) || r.y0 > Math.max(ay, by)) continue;
      const { xs, ys, hs } = r;
      for (let p = 0; p + 1 < xs.length; p++) {
        // Skär vägen brons mittlinje mellan p och p + 1?
        const s0 = (xs[p] - ax) * ey - (ys[p] - ay) * ex, s1 = (xs[p + 1] - ax) * ey - (ys[p + 1] - ay) * ex;
        if ((s0 > 0) === (s1 > 0)) continue;
        const t = s0 / (s0 - s1), cx = xs[p] + (xs[p + 1] - xs[p]) * t, cy = ys[p] + (ys[p + 1] - ys[p]) * t;
        const a = (cx - ax) * ex + (cy - ay) * ey, hc = hs[p] + (hs[p + 1] - hs[p]) * t;
        if (a < 0 || a > L || top - hc < 2.5) continue;
        const dl = Math.hypot(xs[p + 1] - xs[p], ys[p + 1] - ys[p]) || 1, ux = (xs[p + 1] - xs[p]) / dl, uy = (ys[p + 1] - ys[p]) / dl;
        const sin = Math.abs(ux * ey - uy * ex);
        if (sin < 0.3) continue;
        const Lh = (bw / 2 / sin + 4) / mpp + 1.45 * cellPx, wide = r.half + 1.45 * cellPx, R = Lh + Math.max(wide, L / 2) + cellPx;
        const i0 = Math.max(0, Math.ceil((cx - R) / cellPx)), i1 = Math.min(N - 1, Math.floor((cx + R) / cellPx));
        const j0 = Math.max(0, Math.ceil((cy - R) / cellPx)), j1 = Math.min(N - 1, Math.floor((cy + R) / cellPx));
        for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
          const px2 = i * cellPx - cx, py2 = j * cellPx - cy, kk = j * N + i;
          if (Math.abs(px2 * ux + py2 * uy) > Lh) continue;
          if (Math.abs(px2 * uy - py2 * ux) > wide && h[kk] > hc + 1.5) continue;       // väggen eller banken utanför
          if (!zone) zone = new Float32Array(NN).fill(Infinity);
          if (hc < zone[kk]) zone[kk] = hc;
        }
      }
    }
  }

  for (const { ri, xs, ys, hs, half } of profs) {
    const P = xs.length;
    // Lägg in i rutnätet: full vikt för alla hörn i rutor som vägen går igenom (diagonalen är 1,42
    // rutsteg – annars blandas sluttningen bredvid in i vägytan), sedan mjukt ned till 0 en ruta längre ut
    const full = half + 1.45 * cellPx, R = full + 1.0 * cellPx;
    for (let p = 0; p + 1 < P; p++) {
      const ax = xs[p], ay = ys[p], bx = xs[p + 1], by = ys[p + 1];
      const i0 = Math.max(0, Math.ceil((Math.min(ax, bx) - R) / cellPx)), i1 = Math.min(N - 1, Math.floor((Math.max(ax, bx) + R) / cellPx));
      const j0 = Math.max(0, Math.ceil((Math.min(ay, by) - R) / cellPx)), j1 = Math.min(N - 1, Math.floor((Math.max(ay, by) + R) / cellPx));
      if (i0 > i1 || j0 > j1) continue;
      const ex = bx - ax, ey = by - ay, el = ex * ex + ey * ey || 1;
      for (let j = j0; j <= j1; j++) {
        const Y = j * cellPx;
        for (let i = i0; i <= i1; i++) {
          const X = i * cellPx;
          let t = ((X - ax) * ex + (Y - ay) * ey) / el;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const d = Math.hypot(ax + ex * t - X, ay + ey * t - Y);
          if (d >= R) continue;
          let w = 1;
          if (d > full) { const u = (R - d) / (R - full); w = u * u * (3 - 2 * u); }
          if (zone && hs[p] > zone[j * N + i] + 1.2) continue;       // banken upp mot bron: inte i vägporten
          // Blandningsvikt: närmaste vägen dominerar (parallella vägar på olika höjd blandas inte),
          // i korsningar är avstånden lika och höjderna blandas
          const dm = d * mpp * 0.25, kk = j * N + i, hv = hs[p] + (hs[p + 1] - hs[p]) * t, w2 = w * w / (1 + dm * dm * dm * dm);
          if (stamp[kk] !== ri) { stamp[kk] = ri; rw[kk] = w2; rh[kk] = hv; wsum[kk] += w2; hsum[kk] += w2 * hv; }
          else if (w2 > rw[kk]) {
            const o2 = rw[kk];
            wsum[kk] += w2 - o2; hsum[kk] += w2 * hv - o2 * rh[kk];
            rw[kk] = w2; rh[kk] = hv;
          } else continue;
          if (w > wmax[kk]) wmax[kk] = w;
        }
      }
    }
  }
  for (let kk = 0; kk < NN; kk++) {
    if (wmax[kk] <= 0 || water[kk]) continue;
    const v = h[kk] + (hsum[kk] / wsum[kk] - h[kk]) * wmax[kk];
    h[kk] = v; touched++;
    if (v < res.min) res.min = v;
    if (v > res.max) res.max = v;
  }
  return touched;
}

/*
 * Vatten från OSM (OpenFreeMaps lager water) i stället för gissningen ur höjden: en punkt i rutnätet är
 * vatten om den ligger i någon vattenyta. polys: [[ring, ring, …], …] med ringar [x0, y0, x1, y1, …] i
 * z14-rutans 0..4096; udda–jämn-regeln inom varje yta (hål), ytorna läggs ihop. (f, sx, sy) som i
 * flattenRoads: höjdrutan är f × f gånger mindre än z14-rutan och ligger på plats (sx, sy) i den.
 */
export function applyWaterMask(res, N, polys, f, sx, sy) {
  const water = res.water;
  water.fill(0);
  const U = 4096 / f, x0 = sx * U, y0 = sy * U, step = U / (N - 1);
  const xs = [];
  for (const rings of polys) {
    // Ytans utsträckning: hoppa över ytor som inte når rutan
    let minx = 1e9, maxx = -1e9, miny = 1e9, maxy = -1e9;
    for (const r of rings) for (let i = 0; i < r.length; i += 2) {
      if (r[i] < minx) minx = r[i]; if (r[i] > maxx) maxx = r[i];
      if (r[i + 1] < miny) miny = r[i + 1]; if (r[i + 1] > maxy) maxy = r[i + 1];
    }
    if (maxx < x0 || minx > x0 + U || maxy < y0 || miny > y0 + U) continue;
    const j0 = Math.max(0, Math.ceil((miny - y0) / step)), j1 = Math.min(N - 1, Math.floor((maxy - y0) / step));
    for (let j = j0; j <= j1; j++) {
      const Y = y0 + j * step;
      xs.length = 0;
      for (const r of rings) {
        const n = r.length / 2;
        for (let a = 0, b = n - 1; a < n; b = a++) {
          const ya = r[a * 2 + 1], yb = r[b * 2 + 1];
          if ((ya > Y) !== (yb > Y)) xs.push(r[a * 2] + (Y - ya) / (yb - ya) * (r[b * 2] - r[a * 2]));
        }
      }
      if (xs.length < 2) continue;
      xs.sort((p, q) => p - q);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const i0 = Math.max(0, Math.ceil((xs[k] - x0) / step)), i1 = Math.min(N - 1, Math.floor((xs[k + 1] - x0) / step));
        for (let i = i0; i <= i1; i++) water[j * N + i] = 1;
      }
    }
  }
}
