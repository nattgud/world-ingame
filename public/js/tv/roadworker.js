/*
 * roadworker.js – Bygger vägarnas geometri (väglagret: vägar och filmarkeringar) för en terrängruta
 * i en egen tråd, så att huvudtråden aldrig hackar när nya rutor byggs. Broar byggs i terrain.js
 * (de behöver fysikens däck och grannrutornas vägar).
 * In:  { id, h, G, res, size, step, marks, lines: [{ l, ox, oz, sc }] }
 * Ut:  { id, road, mark }  där road/mark = { p, c, i } (Float32Array/Float32Array/Uint16|Uint32Array) eller null
 */
import { buildRoadGeometry, sampleTri, bridgeGroups } from './roadmesh.js';

const pack = (g, tr) => {
  if (!g) return null;
  const p = g.attributes.position.array, c = g.attributes.color.array, i = g.index.array;
  tr.push(p.buffer, c.buffer, i.buffer);
  return { p, c, i };
};

self.onmessage = (ev) => {
  if (ev.data.groups) {
    // Brogrupper: samma uträkning som bridgeGroups i huvudtråden. Svar: grupp-index per bro + grupperna
    const { sig, list } = ev.data;
    try {
      bridgeGroups(list);
      const res = [], gi = new Int32Array(list.length).fill(-1), tr = [];
      for (let i = 0; i < list.length; i++) {
        const g = list[i].group;
        if (!g) continue;
        let j = res.indexOf(g);
        if (j < 0) { j = res.length; res.push(g); tr.push(g.F.buffer, g.Hh.buffer, g.M.buffer); }
        gi[i] = j;
      }
      self.postMessage({ groups: true, sig, gi, res }, tr);
    } catch (e) {
      self.postMessage({ groups: true, sig, error: String(e) });
    }
    return;
  }
  const { id, h, G, res, size, step, marks, lines } = ev.data;
  try {
    const d = { h, G };
    const g = buildRoadGeometry(lines, size, (x, z) => sampleTri(d, res, x / size, z / size), () => null, { roads: true, marks, bridges: false, step });
    const tr = [];
    self.postMessage({ id, road: pack(g.road, tr), mark: pack(g.mark, tr) }, tr);
  } catch (e) {
    self.postMessage({ id, error: String(e) });
  }
};
