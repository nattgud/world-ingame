/*
 * roadworker.js – Bygger vägarnas geometri (vanliga vägar, skogsvägar, filmarkeringar) för en terrängruta
 * i en egen tråd, så att huvudtråden aldrig hackar när nya rutor byggs. Broar byggs i terrain.js
 * (de behöver fysikens däck och grannrutornas vägar).
 * In:  { id, h, G, res, size, step, marks, lines: [{ l, ox, oz, sc }], forest: [{ rings, ls, ox, oz, sc }] }
 * Ut:  { id, road, mark }  där road/mark = { p, c, i } (Float32Array/Float32Array/Uint16|Uint32Array) eller null
 */
import { buildRoadGeometry, forestRuns, sampleTri } from './roadmesh.js';

const pack = (g, tr) => {
  if (!g) return null;
  const p = g.attributes.position.array, c = g.attributes.color.array, i = g.index.array;
  tr.push(p.buffer, c.buffer, i.buffer);
  return { p, c, i };
};

self.onmessage = (ev) => {
  const { id, h, G, res, size, step, marks, lines, forest } = ev.data;
  try {
    const d = { h, G };
    const all = lines;
    for (const f of forest) {
      for (const l of f.ls) for (const part of forestRuns(l, f.rings, f.sc)) all.push({ l: part, ox: f.ox, oz: f.oz, sc: f.sc });
    }
    const g = buildRoadGeometry(all, size, (x, z) => sampleTri(d, res, x / size, z / size), () => null, { roads: true, marks, bridges: false, step });
    const tr = [];
    self.postMessage({ id, road: pack(g.road, tr), mark: pack(g.mark, tr) }, tr);
  } catch (e) {
    self.postMessage({ id, error: String(e) });
  }
};
