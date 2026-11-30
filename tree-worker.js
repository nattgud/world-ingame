/*
 * tree-worker.js – Räknar fram trädtoppar för ett band (en rad z15-tiles) i en egen tråd.
 * Körs via worker_threads från server.js, så att den tunga avkodningen (~5 s CPU) aldrig blockerar
 * serverns huvudtråd – där WebSocket-reläet för styrningen går.
 * Meddelande in:  { id, url, row, minH }   (row = 0..63 inom z9-filen)
 * Meddelande ut:  { id, bufs: [64 × ArrayBuffer] | null, ms }   eller   { id, error }
 */
const { parentPort } = require('worker_threads');

const images = new Map();          // url -> Promise<GeoTIFFImage|null>

function image(url) {
  let p = images.get(url);
  if (!p) {
    p = (async () => {
      const head = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(15000) });
      if (head.status === 404 || head.status === 403) return null;    // ingen fil = inga träd (hav o.d.)
      if (!head.ok) throw new Error('HTTP ' + head.status);
      const { fromUrl } = require('geotiff');
      const tiff = await fromUrl(url);
      return tiff.getImage(0);
    })();
    p.catch(() => setTimeout(() => images.delete(url), 5 * 60 * 1000));
    images.set(url, p);
  }
  return p;
}

async function band(url, row, minH) {
  const img = await image(url);
  if (!img) return null;
  const W = img.getWidth(), R = W >> 6;            // pixlar per z15-tile (1024)
  const ras = await img.readRasters({ window: [0, row * R, W, row * R + R] });
  const a = ras[0];
  // 1) Maxpool 2×2 → rutnät med ~2,4 m (behåll positionen för maxvärdet)
  const PW = W >> 1, PH = R >> 1;
  const pv = new Uint8Array(PW * PH), pi = new Uint8Array(PW * PH);
  for (let j = 0; j < PH; j++) {
    const r0 = j * 2 * W, r1 = r0 + W;
    for (let i = 0; i < PW; i++) {
      const c = i * 2;
      let v = a[r0 + c], k = 0;
      if (a[r0 + c + 1] > v) { v = a[r0 + c + 1]; k = 1; }
      if (a[r1 + c] > v) { v = a[r1 + c]; k = 2; }
      if (a[r1 + c + 1] > v) { v = a[r1 + c + 1]; k = 3; }
      if (v > 80) v = 0;                           // 255 o.d. = saknar data
      pv[j * PW + i] = v; pi[j * PW + i] = k;
    }
  }
  // 2) Trädtoppar: lokala maxima i 3×3-grannskapet (~7 m), minst minH meter höga
  const out = [];
  for (let i = 0; i < 64; i++) out.push([]);
  for (let j = 0; j < PH; j++) {
    for (let i = 0; i < PW; i++) {
      const v = pv[j * PW + i];
      if (v < minH) continue;
      let top = true;
      for (let dj = -1; dj <= 1 && top; dj++) {
        const jj = j + dj;
        if (jj < 0 || jj >= PH) continue;
        for (let di = -1; di <= 1; di++) {
          const ii = i + di;
          if ((di === 0 && dj === 0) || ii < 0 || ii >= PW) continue;
          const w = pv[jj * PW + ii];
          // Lika höga grannar: bara den första (i läsordning) blir topp
          if (w > v || (w === v && (dj < 0 || (dj === 0 && di < 0)))) { top = false; break; }
        }
      }
      if (!top) continue;
      const k = pi[j * PW + i];
      const px = i * 2 + (k & 1) + 0.5, py = j * 2 + (k >> 1) + 0.5;   // pixel i bandet
      const tile = Math.floor(px / R);
      out[tile].push(Math.round((px - tile * R) / R * 65535), Math.round(py / R * 65535), v);
    }
  }
  // 3) Binärformat per tile: 5 byte per träd (x uint16, y uint16, höjd uint8)
  return out.map((t) => {
    const n = t.length / 3, buf = Buffer.alloc(n * 5);
    for (let k = 0; k < n; k++) {
      buf.writeUInt16LE(t[k * 3], k * 5); buf.writeUInt16LE(t[k * 3 + 1], k * 5 + 2); buf.writeUInt8(t[k * 3 + 2], k * 5 + 4);
    }
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length);
  });
}

parentPort.on('message', async ({ id, url, row, minH }) => {
  const t0 = Date.now();
  try {
    const bufs = await band(url, row, minH);
    parentPort.postMessage({ id, bufs, ms: Date.now() - t0 }, bufs || []);
  } catch (e) {
    parentPort.postMessage({ id, error: e.message || String(e) });
  }
});
