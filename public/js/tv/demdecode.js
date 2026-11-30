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

export function flattenRoads(px, W, res, N, sizeM, roads, f, sx, sy) {
  const M = W - 1, mpp = sizeM / W, cellPx = W / (N - 1);
  const h = res.h, water = res.water;
  // Bilinjär höjd i kontinuerliga pixelkoordinater (0..W över rutan)
  const hAt = (X, Y) => {
    let fx = X - 0.5, fy = Y - 0.5;
    fx = fx < 0 ? 0 : fx > M ? M : fx; fy = fy < 0 ? 0 : fy > M ? M : fy;
    const x0 = Math.min(M - 1, fx | 0), y0 = Math.min(M - 1, fy | 0), ax = fx - x0, ay = fy - y0;
    const i = (y0 * W + x0) * 4, j = i + W * 4;
    const v = (k) => px[k] * 256 + px[k + 1] + px[k + 2] / 256;
    return (v(i) * (1 - ax) + v(i + 4) * ax) * (1 - ay) + (v(j) * (1 - ax) + v(j + 4) * ax) * ay - 32768;
  };
  // Per punkt: största vikten, och viktat medelvärde av vägarnas höjder (korsningar blandas mjukt).
  // Varje väg räknas en gång per punkt (med sin största vikt där).
  const NN = N * N, wmax = new Float32Array(NN), wsum = new Float32Array(NN), hsum = new Float32Array(NN);
  const stamp = new Int32Array(NN).fill(-1), rw = new Float32Array(NN), rh = new Float32Array(NN);
  const step = 2 / mpp;                          // ett mätvärde varannan meter
  const k = W * f / 4096, ox = sx * W, oy = sy * W;
  const xs = [], ys = [], hs = [], tmp = [];
  const cross = [0, 0, 0, 0, 0];
  let touched = 0;
  for (let ri = 0; ri < roads.length; ri++) {
    const l = roads[ri], c = l[0] & 15;
    if (c === 7 || c === 9 || (l[0] & 0x200)) continue;      // gångvägar, infarter, broar
    // Snabb koll: ligger linjen alls i närheten av rutan?
    const mg = 40 / mpp;
    let inside = false;
    for (let i = 1; i < l.length; i += 2) {
      const X = l[i] * k - ox, Y = l[i + 1] * k - oy;
      if (X > -mg && X < W + mg && Y > -mg && Y < W + mg) { inside = true; break; }
    }
    if (!inside) continue;
    const half = roadWidth(l[0]) / 2 / mpp;
    // Jämna steg längs linjen
    xs.length = ys.length = 0;
    for (let i = 1; i + 3 < l.length; i += 2) {
      const ax = l[i] * k - ox, ay = l[i + 1] * k - oy, bx = l[i + 2] * k - ox, by = l[i + 3] * k - oy;
      const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / step));
      for (let s = 0; s < n; s++) { xs.push(ax + (bx - ax) * s / n); ys.push(ay + (by - ay) * s / n); }
    }
    xs.push(l[l.length - 2] * k - ox); ys.push(l[l.length - 1] * k - oy);
    const P = xs.length;
    if (P < 2) continue;
    // Höjd per mätpunkt: median tvärs över vägen (mittlinjen i OSM kan ligga någon meter fel)
    hs.length = P;
    for (let p = 0; p < P; p++) {
      const a = Math.max(0, p - 1), b = Math.min(P - 1, p + 1);
      let dx = xs[b] - xs[a], dy = ys[b] - ys[a];
      const dl = Math.hypot(dx, dy) || 1; dx /= dl; dy /= dl;
      for (let q = 0; q < 5; q++) { const o = (q - 2) * 0.35 * half; cross[q] = hAt(xs[p] - dy * o, ys[p] + dx * o); }
      cross.sort((u, v) => u - v);
      hs[p] = cross[2];
    }
    // Utjämning längs vägen: glidande medelvärde (±8 m) två gånger
    for (let pass = 0; pass < 2; pass++) {
      tmp.length = P;
      for (let p = 0; p < P; p++) {
        const a = Math.max(0, p - 4), b = Math.min(P - 1, p + 4);
        let s = 0;
        for (let q = a; q <= b; q++) s += hs[q];
        tmp[p] = s / (b - a + 1);
      }
      for (let p = 0; p < P; p++) hs[p] = tmp[p];
    }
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
