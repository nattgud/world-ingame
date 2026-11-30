/*
 * geo.js – Omvandling mellan lat/lon, kart-tiles och spelvärldens koordinater (meter).
 *
 * Världen: X = öster, Y = upp, Z = söder (alltså är norr -Z, som i Three.js "framåt").
 * Vi använder Web Mercator (samma som kart-tiles) skalad med cos(startlatitud) så att
 * en enhet ≈ en meter runt startpunkten.
 *
 * "Flytande origo": när fordonet kommit långt från origo flyttas origo (shift) så att
 * flyttalsprecisionen i grafikkortet räcker även efter hundratals kilometer flygning.
 */
export const EARTH_C = 40075016.686;   // jordens omkrets i meter

export const geo = {
  X0: 0.5, Y0: 0.5,    // origo i normerade mercatorkoordinater (0..1)
  k: 1,                // skala: meter per normerad enhet = EARTH_C * cos(lat0)
  M: EARTH_C,

  setOrigin(lat, lon) {
    this.X0 = lonToX(lon);
    this.Y0 = latToY(lat);
    this.k = Math.cos(lat * Math.PI / 180);
    this.M = EARTH_C * this.k;
  },

  // Flytta origo med (dx, dz) meter
  shift(dx, dz) {
    this.X0 += dx / this.M;
    this.Y0 += dz / this.M;
  },

  toWorld(lat, lon) {
    return { x: (lonToX(lon) - this.X0) * this.M, z: (latToY(lat) - this.Y0) * this.M };
  },

  toLatLon(x, z) {
    return { lat: yToLat(this.Y0 + z / this.M), lon: xToLon(this.X0 + x / this.M) };
  },

  // Sidlängd i meter för en tile på zoomnivå z
  tileSize(z) { return this.M / (1 << z); },

  // Nordvästra hörnet av tile (z, tx, ty) i världskoordinater
  tileOrigin(z, tx, ty) {
    const n = 1 << z;
    return { x: (tx / n - this.X0) * this.M, z: (ty / n - this.Y0) * this.M };
  },

  // Vilken tile (och var i den, 0..1) en världspunkt ligger i
  worldToTile(z, x, wz) {
    const n = 1 << z;
    const fx = (this.X0 + x / this.M) * n;
    const fy = (this.Y0 + wz / this.M) * n;
    const tx = Math.floor(fx), ty = Math.floor(fy);
    return { tx, ty, u: fx - tx, v: fy - ty };
  },
};

export function lonToX(lon) { return (lon + 180) / 360; }
export function latToY(lat) {
  const r = lat * Math.PI / 180;
  return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2;
}
export function xToLon(x) { return x * 360 - 180; }
export function yToLat(y) {
  const n = Math.PI - 2 * Math.PI * y;
  return 180 / Math.PI * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}
