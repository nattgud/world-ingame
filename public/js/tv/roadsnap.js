/*
 * roadsnap.js – GPS-läget: håll bilen på vägen.
 *
 * Mobilens GPS slår ofta fel 5–20 m, och då hamnar bilen i diket eller bland husen. Här letas den
 * närmaste vägen upp bland samma vägdata som ritas på marken (OpenStreetMap, z14-rutor från servern),
 * och positionen flyttas till vägen:
 *  - bara vägar inom en radie som följer GPS:ens noggrannhet (15–40 m)
 *  - vägar som går åt samma håll som bilen färdas vinner (korsande vägar straffas)
 *  - den väg bilen redan är på vinner vid lika avstånd (så att den inte hoppar till en parallell väg)
 *  - i bilfart straffas gång- och cykelvägar; järnvägar används aldrig
 *  - på vägar med trafik åt båda hållen hamnar bilen i högra körfältet
 * Hittas ingen väg används GPS-positionen som den är (t.ex. på en parkering).
 */
import { geo } from './geo.js';

const RZ = 14;              // vägrutornas zoomnivå (samma som terrain.roadTile)
const CELL = 256;           // rutnät inne i vägrutan (rutans enheter: 0–4096) för snabb sökning
const ROAD_W = [14, 11, 9, 7.5, 6.5, 5, 3.2, 1.6, 2.2, 3];    // samma bredder som på kartan (m)

export class RoadSnap {
  constructor(terrain) {
    this.terrain = terrain;
    this.tiles = new Map();   // "x/y" -> { ready, r, grid }
    this.prev = null;         // vägen bilen var på senast: "x/y:linje"
    this.stamp = 0;
  }

  clear() { this.tiles.clear(); this.prev = null; }

  tile(rx, ry) {
    const k = rx + '/' + ry;
    let t = this.tiles.get(k);
    if (t) return t.ready ? t : null;
    t = { ready: false };
    this.tiles.set(k, t);
    if (this.tiles.size > 40) this.tiles.delete(this.tiles.keys().next().value);
    this.terrain.roadTile(rx, ry).then((r) => {
      if (this.tiles.get(k) !== t) return;
      if (!r) { this.tiles.delete(k); return; }          // försök igen nästa gång
      // Varje vägsegment läggs i de rutnätsceller dess omslutande rektangel täcker
      const grid = new Map();
      r.forEach((l, li) => {
        if ((l[0] & 15) === 8) return;                   // järnväg
        for (let j = 1; j + 3 < l.length; j += 2) {
          const x0 = Math.floor(Math.min(l[j], l[j + 2]) / CELL), x1 = Math.floor(Math.max(l[j], l[j + 2]) / CELL);
          const y0 = Math.floor(Math.min(l[j + 1], l[j + 3]) / CELL), y1 = Math.floor(Math.max(l[j + 1], l[j + 3]) / CELL);
          for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
            const ck = y * 64 + x;
            let a = grid.get(ck);
            if (!a) grid.set(ck, a = []);
            a.push(li, j);
          }
        }
      });
      t.r = r; t.grid = grid; t.ready = true;
    });
    return null;
  }

  // (x, z): GPS-position i världen, (vx, vz): färdriktning och fart (m/s), radius: sökavstånd (m).
  // Returnerar { x, z, dx, dz } (punkt på vägen och vägens riktning i färdriktningen) eller null.
  snap(x, z, vx, vz, radius) {
    const size = geo.tileSize(RZ), m = size / 4096;
    const c = geo.worldToTile(RZ, x, z);
    const sp = Math.hypot(vx, vz), hx = sp > 0.1 ? vx / sp : 0, hz = sp > 0.1 ? vz / sp : 0;
    const moving = sp > 2;
    const stamp = ++this.stamp;
    let best = null, bestCost = Infinity;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const rx = c.tx + dx, ry = c.ty + dy;
      const t = this.tile(rx, ry);
      if (!t) continue;
      const o = geo.tileOrigin(RZ, rx, ry);
      const px = (x - o.x) / m, pz = (z - o.z) / m, rl = radius / m;
      if (px < -rl || pz < -rl || px > 4096 + rl || pz > 4096 + rl) continue;
      const cx0 = Math.max(0, Math.floor((px - rl) / CELL)), cx1 = Math.min(15, Math.floor((px + rl) / CELL));
      const cy0 = Math.max(0, Math.floor((pz - rl) / CELL)), cy1 = Math.min(15, Math.floor((pz + rl) / CELL));
      const key = rx + '/' + ry + ':';
      for (let cy = cy0; cy <= cy1; cy++) for (let cx = cx0; cx <= cx1; cx++) {
        const a = t.grid.get(cy * 64 + cx);
        if (!a) continue;
        for (let i = 0; i < a.length; i += 2) {
          const li = a[i], j = a[i + 1], l = t.r[li];
          // Samma segment kan ligga i flera celler: räkna det bara en gång
          if (!l.seen) l.seen = new Map();
          if (l.seen.get(j) === stamp) continue;
          l.seen.set(j, stamp);
          const ax = l[j], az = l[j + 1], bx = l[j + 2], bz = l[j + 3];
          const sx = bx - ax, sz = bz - az, len2 = sx * sx + sz * sz;
          if (!len2) continue;
          const u = Math.max(0, Math.min(1, ((px - ax) * sx + (pz - az) * sz) / len2));
          const qx = ax + sx * u, qz = az + sz * u;
          const d = Math.hypot(px - qx, pz - qz) * m;
          if (d > radius) continue;
          const len = Math.sqrt(len2);
          let ux = sx / len, uz = sz / len;
          const dot = ux * hx + uz * hz;
          if (dot < 0) { ux = -ux; uz = -uz; }
          const cls = l[0] & 15;
          let cost = d;
          if (moving) cost += (1 - Math.abs(dot)) * 25;                 // korsande väg
          if (sp > 6 && cls >= 6) cost += 10;                            // grusväg/gångväg i bilfart
          if (this.prev === key + li) cost -= 5;                         // samma väg som förut
          if (cost < bestCost) {
            bestCost = cost;
            best = { x: o.x + qx * m, z: o.z + qz * m, dx: ux, dz: uz, cls, code: l[0], id: key + li };
          }
        }
      }
    }
    if (!best) { this.prev = null; return null; }
    this.prev = best.id;
    // Högertrafik: på vägar åt båda hållen hamnar bilen till höger om mitten (höger = (−dz, dx))
    const oneway = (best.code >> 8) & 1;
    if (!oneway && moving && best.cls <= 5) {
      const lanes = (best.code >> 4) & 15;
      const off = lanes >= 2 ? Math.min(ROAD_W[best.cls] / 2, lanes * 3.2 / 2) / 2 : ROAD_W[best.cls] / 4;
      best.x += -best.dz * off; best.z += best.dx * off;
    }
    return best;
  }
}
