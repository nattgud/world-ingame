/*
 * demworker.js – Hämtar och avkodar höjdbilder i en egen tråd, så att huvudtråden (och därmed
 * bildrutorna) aldrig väntar på avkodningen. Startas som modul-worker från terrain.js.
 * In:  { id, urls: [förstahand, reserv, …], z, sizeM, N, wantRoads }
 *      och, om wantRoads: { id, roads, water, f, sx, sy } (null om vägarna/vattnet inte hann komma)
 * Ut:  { id, h, water, min, max }   eller   { id, error }
 */
import { decodeTerrarium, flattenRoads, applyWaterMask } from './demdecode.js';

let canvas = null, ctx = null;
// Vägar per jobb: kommer i ett eget meddelande (hämtas parallellt med höjdbilden)
const roadMsgs = new Map();
function roadsFor(id) {
  return new Promise((resolve) => {
    const v = roadMsgs.get(id);
    if (v && v.data) { roadMsgs.delete(id); resolve(v.data); } else roadMsgs.set(id, { resolve });
  });
}

self.onmessage = (ev) => {
  const m = ev.data;
  if (m.roads !== undefined) {
    const v = roadMsgs.get(m.id);
    if (v && v.resolve) { roadMsgs.delete(m.id); v.resolve(m); return; }
    roadMsgs.set(m.id, { data: m });
    if (roadMsgs.size > 64) roadMsgs.delete(roadMsgs.keys().next().value);   // jobb som redan misslyckats
    return;
  }
  job(m);
};

async function job({ id, urls, z, sizeM, N, wantRoads }) {
  let err = 'ingen källa';
  for (const url of urls) {
    try {
      const r = await fetch(url);
      if (!r.ok) { err = 'HTTP ' + r.status; continue; }
      // Inga färgkonverteringar: pixlarna är höjdvärden, inte färger
      const bmp = await createImageBitmap(await r.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
      const W = bmp.width;
      if ((W !== 256 && W !== 512) || bmp.height !== W) { bmp.close(); err = 'fel storlek ' + W; continue; }
      if (!canvas || canvas.width !== W) { canvas = new OffscreenCanvas(W, W); ctx = canvas.getContext('2d', { willReadFrequently: true }); }
      ctx.clearRect(0, 0, W, W);
      ctx.drawImage(bmp, 0, 0);
      bmp.close();
      const px = ctx.getImageData(0, 0, W, W).data;
      const res = decodeTerrarium(px, W, z, sizeM, N);
      if (wantRoads) {
        const rm = await roadsFor(id);
        // Vattenytor från kartan (om de kom): ersätter gissningen ur höjden. Före vägarna, som hoppar över vatten.
        if (rm.water) {
          try { applyWaterMask(res, N, rm.water, rm.f, rm.sx, rm.sy); } catch (e) { /* gissningen duger */ }
        }
        if (rm.roads) {
          try { flattenRoads(px, W, res, N, sizeM, rm.roads, rm.f, rm.sx, rm.sy); } catch (e) { /* höjden utan vägar duger */ }
        }
      }
      self.postMessage({ id, h: res.h, water: res.water, min: res.min, max: res.max }, [res.h.buffer, res.water.buffer]);
      return;
    } catch (e) {
      err = e.message || String(e);
    }
  }
  roadMsgs.delete(id);
  self.postMessage({ id, error: err });
}
