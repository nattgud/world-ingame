/*
 * craters.js – Kratrar efter explosioner nära marken.
 *
 * Terrängen ändras själv: chunkarna där en krater ligger byggs om med ett finare nät som sänks i kraterns
 * form (terrain.craterCells), och markens shader (headlight.js) ger kratern jord och grus. Fysiken
 * (terrain.surfaceAt) följer samma form. Servern håller kratrarna (samma för alla) och återställer marken
 * när ingen spelare är inom 2 km; här används de CRATER_MAX närmaste.
 */
import { craterUniforms, CRATER_MAX } from './headlight.js';

const OUT = 1.35;                 // kanten (upptryckt jord) når ut till OUT × radien

// Formen: djup ned till mitten, en kant strax utanför radien. t = avstånd / radie
function profile(t, depth) {
  const lip = depth * 0.28 * Math.exp(-(((t - 1) / 0.2) ** 2));
  return (t < 1 ? -depth * (1 - t * t) : 0) + lip;
}

export class Craters {
  constructor(terrain, geo) {
    this.terrain = terrain; this.geo = geo;
    this.all = new Map();                               // id -> { id, lat, lon, alt, r } (från servern)
    this.list = [];                                     // de som används: { id, x, z, y, r, depth }
    this.air = new Set();                               // explosioner i luften: ingen krater
    this.lastUpd = 0;
    terrain.craterAt = (x, z) => this.at(x, z);
    terrain.craterList = this.list;
  }

  // Från servern: alla kratrar (när man ansluter), en ny (med explosionen) eller en som återställts
  setAll(list) { for (const c of list) this.all.set(c.id, c); this.lastUpd = 0; }
  addOne(c) { this.all.set(c.id, c); this.lastUpd = 0; }
  removeOne(id) {
    this.all.delete(id); this.air.delete(id);
    const c = this.list.find((o) => o.id === id);
    if (c) this.drop(c);
  }

  // Varje sekund: de CRATER_MAX närmaste inom 2 km används (när marken där har laddats)
  update(pos, now) {
    if (now - this.lastUpd < 1000) return;
    this.lastUpd = now;
    const T = this.terrain, want = [];
    for (const c of this.all.values()) {
      if (this.air.has(c.id)) continue;
      const w = this.geo.toWorld(c.lat, c.lon), d = Math.hypot(w.x - pos.x, w.z - pos.z);
      if (d < 2000) want.push([d, c, w]);
    }
    want.sort((a, b) => a[0] - b[0]);
    want.length = Math.min(want.length, CRATER_MAX);
    const keep = new Set(want.map((x) => x[1].id));
    for (const c of [...this.list]) if (!keep.has(c.id)) this.drop(c);
    for (const [, c, w] of want) {
      if (this.list.some((o) => o.id === c.id)) continue;
      const y = T.heightAt(w.x, w.z);
      if (y == null) continue;                                       // marken har inte laddats
      if (c.alt - y > Math.max(3, c.r * 1.5) || (T.isWaterAt && T.isWaterAt(w.x, w.z))) { this.air.add(c.id); continue; }
      this.list.push({ id: c.id, x: w.x, z: w.z, y, r: c.r, depth: c.r * 0.38 });
      this.changed(w.x, w.z, c.r);
    }
  }

  drop(c) {
    this.list.splice(this.list.indexOf(c), 1);
    this.changed(c.x, c.z, c.r);
  }

  // Terrängen där byggs om, och shadern får de nya kratrarna
  changed(x, z, r) {
    this.terrain.craterDirty(x, z, r * OUT + 1);
    const U = craterUniforms.uCrater.value;
    for (let i = 0; i < CRATER_MAX; i++) {
      const c = this.list[i];
      if (c) U[i].set(c.x, c.y, c.z, c.r); else U[i].set(0, 0, 0, 0);
    }
  }

  // Höjdändringen i (x, z) från kratrarna (terrängens nät och fysiken)
  at(x, z) {
    let h = 0;
    for (const c of this.list) {
      const dx = x - c.x, dz = z - c.z, R = c.r * OUT;
      if (dx * dx + dz * dz < R * R) h += profile(Math.hypot(dx, dz) / c.r, c.depth);
    }
    return h;
  }

  shift(dx, dz) {
    for (const c of this.list) { c.x -= dx; c.z -= dz; }
    const U = craterUniforms.uCrater.value;
    for (let i = 0; i < this.list.length; i++) { U[i].x -= dx; U[i].z -= dz; }
  }

  // Ny startplats (marken laddas om): kratrarna läggs in igen när marken finns
  reset() { this.list.length = 0; this.air.clear(); this.lastUpd = 0; for (const u of craterUniforms.uCrater.value) u.set(0, 0, 0, 0); }
}
