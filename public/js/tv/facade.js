/*
 * facade.js – Fasader: fönster- och dörrtyper, fasadshadern och skyltar på/vid byggnaderna.
 *
 * - Fönster och dörrar ritas i en atlas (8 × 4 rutor à 128 px). Varje väggvertex har ett attribut
 *   wt = (typ, ljus): typ 0 = slät vägg, 1–7 fönstertyper (rutan upprepas per fönsterfack och våning),
 *   9–16 dörrar (17–32 är fönster/väggar i olika material) (rutan täcker hela dörren). Shadern väljer rutan i atlasen, så alla typer ritas i samma
 *   draw call som förut.
 * - Atlasens alfakanal är en mask: 255 = vägg (får väggens färg), 128 = karm/dörr (egen färg),
 *   0 = glas (tänds slumpvis på natten).
 * - Måtten är verkliga: t.ex. flerbostadshus 1,2 × 1,4 m fönster i 2,7 m fack och 2,9 m våningar,
 *   villor 1,0 × 1,2 m med spröjs, kontor glasband, skolor/sjukhus höga fönster, butiker skyltfönster.
 * - Skyltar (namn från OpenStreetMap via OpenFreeMap) ritas i en egen atlas som fylls efter behov.
 */
import * as THREE from '../../lib/three/three.module.js';
import { tunnelUniforms, TUNNEL_DECL, tunnelDiscard } from './headlight.js';

// Fönstertyper (atlasruta = typ − 1) och dörrar
export const W = { FLATS: 1, HOUSE: 2, OFFICE: 3, CIVIC: 4, INDUSTRY: 5, SHOP: 6, CHURCH: 7, MODERN: 8,
  // Rad 3–4: samma fönster i olika väggmaterial, och tomma väggar (BOARDS, PLANKS, BRICKS, METAL, PANEL)
  WOOD: 17, PLANK: 18, BRICK: 19, METAL: 20, PLANKS: 21, FLATBRICK: 22, BALCONY: 23, GREEN: 24,
  PARKING: 25, BRICKS: 26, METALWIN: 27, SASH: 28, BOARDS: 29, SMALL: 30, CIVICBRICK: 31, PANEL: 32 };
export const D = { SINGLE: 9, DOUBLE: 10, GLASS: 11, GARAGE: 12, FIRE: 13, ROLLER: 14, BARN: 15, PLANK: 16 };
const FIRST_DOOR = 9, LAST_DOOR = 16;
// Fönsterfackets bredd och våningshöjden (m) per fönstertyp
export const WIN = {
  1: { bay: 2.7, floor: 2.9 },
  2: { bay: 3.4, floor: 2.7 },
  3: { bay: 3.0, floor: 3.6 },
  4: { bay: 3.4, floor: 3.8 },
  5: { bay: 4.5, floor: 5.0 },
  6: { bay: 4.2, floor: 3.8 },
  7: { bay: 4.2, floor: 7.0 },
  8: { bay: 4.5, floor: 2.8 },
  17: { bay: 3.4, floor: 2.7 }, 18: { bay: 3.4, floor: 2.7 }, 19: { bay: 3.4, floor: 2.7 },
  20: { bay: 3, floor: 3, blank: true }, 21: { bay: 3, floor: 3, blank: true },
  22: { bay: 2.7, floor: 2.9 }, 23: { bay: 3.6, floor: 2.9 }, 24: { bay: 3, floor: 3, blank: true },
  25: { bay: 5, floor: 2.9 }, 26: { bay: 3, floor: 3, blank: true }, 27: { bay: 4.5, floor: 5.0 },
  28: { bay: 2.4, floor: 3.2 }, 29: { bay: 3, floor: 3, blank: true }, 30: { bay: 3, floor: 2.7 },
  31: { bay: 3.4, floor: 3.8 }, 32: { bay: 3, floor: 3, blank: true },
};
// Dörrarnas bredd och höjd (m)
export const DOOR = { 9: [1.0, 2.1], 10: [1.8, 2.3], 11: [2.2, 2.4], 12: [2.6, 2.2], 13: [3.6, 4.2], 14: [4.0, 4.4], 15: [3.2, 3.2], 16: [0.9, 1.9] };

const WALL = '#ffffff', FRAME = '#808080', GLASS = '#000000';

function makeAtlas(aniso) {
  const CW = 1024, CH = 512, S = 128;
  const cv = document.createElement('canvas'); cv.width = CW; cv.height = CH;
  const mv = document.createElement('canvas'); mv.width = CW; mv.height = CH;
  const g = cv.getContext('2d'), m = mv.getContext('2d');
  g.fillStyle = '#ffffff'; g.fillRect(0, 0, CW, CH);
  m.fillStyle = WALL; m.fillRect(0, 0, CW, CH);
  let ox = 0, oy = 0, sx = 1, sy = 1;
  // Rutan för typ id, wm × hm meter. Koordinater i meter, y uppåt från rutans underkant.
  const cell = (id, wm, hm) => { const ci = id - 1; ox = (ci % 8) * S; oy = (4 - Math.floor(ci / 8)) * S; sx = S / wm; sy = S / hm; };
  const r = (x, y, w, h, col, mask) => {
    const X = ox + x * sx, Y = oy - (y + h) * sy, Wp = w * sx, Hp = h * sy;
    g.fillStyle = col; g.fillRect(X, Y, Wp, Hp);
    m.fillStyle = mask; m.fillRect(X, Y, Wp, Hp);
  };
  const glass = (x, y, w, h, top = '#7f95a7', bot = '#2a3540') => {
    const Y = oy - (y + h) * sy, gr = g.createLinearGradient(0, Y, 0, Y + h * sy);
    gr.addColorStop(0, top); gr.addColorStop(0.5, '#43566a'); gr.addColorStop(1, bot);
    r(x, y, w, h, gr, GLASS);
  };
  const WHITE = '#e9e8e4', ALU = '#3d4146';

  // 1 Flerbostadshus: 1,2 × 1,4 m, vit karm, mittpost, fönsterbleck
  cell(W.FLATS, 2.7, 2.9);
  r(0.75, 0.85, 1.2, 1.4, WHITE, FRAME); glass(0.82, 0.92, 1.06, 1.26); r(1.32, 0.92, 0.06, 1.26, WHITE, FRAME);
  r(0.7, 0.79, 1.3, 0.06, '#8c8c8c', FRAME);
  // 2 Villa: 1,0 × 1,2 m med spröjs (korsposter)
  cell(W.HOUSE, 3.4, 2.7);
  r(1.2, 0.85, 1.0, 1.2, WHITE, FRAME); glass(1.28, 0.93, 0.84, 1.04);
  r(1.67, 0.93, 0.06, 1.04, WHITE, FRAME); r(1.28, 1.6, 0.84, 0.05, WHITE, FRAME);
  r(1.15, 0.79, 1.1, 0.06, '#8c8c8c', FRAME);
  // 3 Kontor: glasband 2,9 × 2,4 m med smala aluminiumprofiler
  cell(W.OFFICE, 3.0, 3.6);
  r(0, 0.85, 3.0, 2.5, ALU, FRAME); glass(0.05, 0.9, 2.9, 2.4, '#9db3c3', '#3b4b58'); r(1.47, 0.9, 0.06, 2.4, ALU, FRAME);
  // 4 Skola/sjukhus/offentligt: höga fönster 1,6 × 2,2 m, tredelade med överljus
  cell(W.CIVIC, 3.4, 3.8);
  r(0.9, 0.9, 1.6, 2.2, WHITE, FRAME); glass(0.97, 0.97, 1.46, 2.06);
  r(1.43, 0.97, 0.05, 1.5, WHITE, FRAME); r(1.92, 0.97, 0.05, 1.5, WHITE, FRAME); r(0.97, 2.47, 1.46, 0.06, WHITE, FRAME);
  // 5 Industri: högt sittande fönsterband 3,6 × 0,8 m
  cell(W.INDUSTRY, 4.5, 5.0);
  r(0.45, 3.55, 3.6, 0.9, '#6c7075', FRAME); glass(0.5, 3.6, 3.5, 0.8);
  for (let i = 1; i < 4; i++) r(0.5 + i * 0.875 - 0.03, 3.6, 0.06, 0.8, '#6c7075', FRAME);
  // 6 Butik i bottenvåningen: skyltfönster 3,6 × 2,5 m
  cell(W.SHOP, 4.2, 3.8);
  r(0.3, 0.4, 3.6, 2.6, '#2e3135', FRAME); glass(0.36, 0.46, 3.48, 2.48, '#a9bccb', '#34424e');
  r(2.07, 0.46, 0.06, 2.48, '#2e3135', FRAME);
  // 7 Kyrka: höga fönster med rundbåge, blyinfattat glas
  cell(W.CHURCH, 4.2, 7.0);
  {
    const arch = (x, y, w, h, col, mask) => {
      for (const [ctx, c] of [[g, col], [m, mask]]) {
        ctx.fillStyle = c; ctx.beginPath();
        const X = ox + x * sx, Y = oy - y * sy, Wp = w * sx, Hr = (h - w / 2) * sy;
        ctx.moveTo(X, Y); ctx.lineTo(X, Y - Hr);
        ctx.ellipse(X + Wp / 2, Y - Hr, Wp / 2, (w / 2) * sy, 0, Math.PI, 0);
        ctx.lineTo(X + Wp, Y); ctx.closePath(); ctx.fill();
      }
    };
    arch(1.4, 1.6, 1.4, 3.6, '#d9d5cc', FRAME);
    arch(1.5, 1.7, 1.2, 3.4, '#33414f', GLASS);
    for (let k = 1; k < 6; k++) r(1.5, 1.7 + k * 0.5, 1.2, 0.03, '#4a4a4a', GLASS);
    r(2.085, 1.7, 0.03, 3.0, '#4a4a4a', GLASS);
  }

  // Dörrar (rutan = hela dörren)
  // 9 Enkel ytterdörr i trä med litet glas
  cell(D.SINGLE, 1.0, 2.1);
  r(0, 0, 1.0, 2.1, WHITE, FRAME); r(0.07, 0, 0.86, 2.03, '#6b4a33', FRAME);
  r(0.12, 0.1, 0.76, 0.03, '#5a3d2a', FRAME); glass(0.28, 1.35, 0.44, 0.5);
  r(0.78, 0.98, 0.1, 0.04, '#c9c9c9', FRAME);
  // 10 Pardörr (trapphus/entré) med glas och överljus
  cell(D.DOUBLE, 1.8, 2.3);
  r(0, 0, 1.8, 2.3, '#4b5057', FRAME);
  glass(0.1, 0.12, 0.74, 1.7); glass(0.96, 0.12, 0.74, 1.7); glass(0.1, 1.94, 1.6, 0.3);
  r(0.75, 0.95, 0.05, 0.25, '#c9c9c9', FRAME); r(1.0, 0.95, 0.05, 0.25, '#c9c9c9', FRAME);
  // 11 Skjutdörrar i glas (butik, sjukhus)
  cell(D.GLASS, 2.2, 2.4);
  r(0, 0, 2.2, 2.4, '#a2a7ad', FRAME);
  glass(0.06, 0.06, 1.02, 2.0, '#b4c6d4', '#3b4b58'); glass(1.12, 0.06, 1.02, 2.0, '#b4c6d4', '#3b4b58');
  r(0.06, 2.12, 2.08, 0.22, '#5c6167', FRAME);
  // 12 Garageport (vit, lamellerad)
  cell(D.GARAGE, 2.6, 2.2);
  r(0, 0, 2.6, 2.2, '#e6e6e4', FRAME);
  for (let y = 0.45; y < 2.2; y += 0.48) r(0, y, 2.6, 0.04, '#b9b9b6', FRAME);
  // 13 Brandstationens vagnhallsport: röd med fönsterrad
  cell(D.FIRE, 3.6, 4.2);
  r(0, 0, 3.6, 4.2, '#e4e2dc', FRAME); r(0.14, 0, 3.32, 4.06, '#b3201c', FRAME);
  for (let y = 0.6; y < 4.0; y += 0.6) r(0.14, y, 3.32, 0.05, '#7d1414', FRAME);
  for (let i = 0; i < 4; i++) glass(0.3 + i * 0.8, 2.5, 0.62, 0.45);
  // 14 Rullport (industri)
  cell(D.ROLLER, 4.0, 4.4);
  r(0, 0, 4.0, 4.4, '#9ea3a8', FRAME);
  for (let y = 0.12; y < 4.4; y += 0.14) r(0, y, 4.0, 0.03, '#868b90', FRAME);
  r(0, 4.2, 4.0, 0.2, '#6f7479', FRAME);

  // 15 Ladugårdsport: plank med vita snedsträvor
  cell(D.BARN, 3.2, 3.2);
  r(0, 0, 3.2, 3.2, WHITE, FRAME);
  for (const x of [0.12, 1.64]) {
    r(x, 0.08, 1.44, 3.0, '#6e2a20', FRAME);
    for (let k = 1; k < 7; k++) r(x + k * 0.2, 0.08, 0.02, 3.0, '#54201a', FRAME);
    r(x, 1.5, 1.44, 0.12, WHITE, FRAME);
  }
  // 16 Boddörr i plank
  cell(D.PLANK, 0.9, 1.9);
  r(0, 0, 0.9, 1.9, '#5b4635', FRAME);
  for (let k = 1; k < 6; k++) r(k * 0.15, 0, 0.015, 1.9, '#43321f', FRAME);
  r(0.05, 0.3, 0.8, 0.09, '#4d3a2a', FRAME); r(0.05, 1.45, 0.8, 0.09, '#4d3a2a', FRAME); r(0.74, 0.9, 0.08, 0.04, '#c9c9c9', FRAME);

  // --- Väggmaterial (gråskala: väggens färg läggs på) ---
  let seed = 7;
  const rd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const grey = (v) => { const q = Math.max(0, Math.min(255, Math.round(v))); return 'rgb(' + q + ',' + q + ',' + q + ')'; };
  const boards = (w, h) => { for (let i = 0, n = Math.round(h / 0.18); i < n; i++) { const y = i * h / n; r(0, y, w, h / n, grey(244 + rd() * 10), WALL); r(0, y, w, 0.035, grey(196), WALL); } };
  const planks = (w, h) => { for (let i = 0, n = Math.round(w / 0.2); i < n; i++) { const x = i * w / n; r(x, 0, w / n, h, grey(236 + rd() * 19), WALL); r(x, 0, 0.035, h, grey(178), WALL); } };
  const bricks = (w, h) => {
    r(0, 0, w, h, grey(222), WALL);
    const nr = Math.round(h / 0.15), nc = Math.round(w / 0.3), cw = w / nc, chh = h / nr;
    for (let i = 0; i < nr; i++) for (let k = -1; k < nc; k++) {
      const x = (k + (i & 1) / 2) * cw, a = Math.max(0, x + 0.02), e = Math.min(w, x + cw - 0.02);
      if (e > a) r(a, i * chh + 0.02, e - a, chh - 0.035, grey(k < 0 || k === nc - 1 ? 240 : 226 + rd() * 29), WALL);
    }
  };
  const metal = (w, h) => { const n = Math.round(w / 0.25), d = w / n; for (let i = 0; i < n; i++) { r(i * d, 0, d * 0.55, h, grey(250), WALL); r(i * d + d * 0.55, 0, d * 0.15, h, grey(205), WALL); r(i * d + d * 0.7, 0, d * 0.3, h, grey(232), WALL); } };
  const win = (x, y, w, h, post, bar) => {
    r(x, y, w, h, WHITE, FRAME); glass(x + 0.08, y + 0.08, w - 0.16, h - 0.16);
    if (post) r(x + w / 2 - 0.03, y + 0.08, 0.06, h - 0.16, WHITE, FRAME);
    if (bar) r(x + 0.08, y + h * bar, w - 0.16, 0.05, WHITE, FRAME);
  };
  // 8 Modern villa: panoramafönster
  cell(W.MODERN, 4.5, 2.8);
  r(0.9, 0.3, 2.7, 2.1, '#33373b', FRAME); glass(0.97, 0.37, 2.56, 1.96); r(2.2, 0.37, 0.07, 1.96, '#33373b', FRAME);
  // 17–19 Villafönster i liggande panel, stående panel och tegel
  cell(W.WOOD, 3.4, 2.7); boards(3.4, 2.7); r(1.08, 0.73, 1.24, 1.44, WHITE, FRAME); win(1.2, 0.85, 1.0, 1.2, true, 0.62);
  cell(W.PLANK, 3.4, 2.7); planks(3.4, 2.7); r(1.08, 0.73, 1.24, 1.44, WHITE, FRAME); win(1.2, 0.85, 1.0, 1.2, true, 0.62);
  cell(W.BRICK, 3.4, 2.7); bricks(3.4, 2.7); win(1.1, 0.85, 1.2, 1.2, true); r(1.05, 0.76, 1.3, 0.09, '#a9a49c', FRAME);
  cell(W.METAL, 3, 3); metal(3, 3);
  cell(W.PLANKS, 3, 3); planks(3, 3);
  // 22 Tegelhus, 23 balkonger
  cell(W.FLATBRICK, 2.7, 2.9); bricks(2.7, 2.9); win(0.7, 0.85, 1.3, 1.4, true); r(0.65, 0.76, 1.4, 0.09, '#a9a49c', FRAME);
  cell(W.BALCONY, 3.6, 2.9);
  win(0.35, 0.1, 0.9, 2.15); win(1.25, 0.85, 0.9, 1.4); r(0.1, 0.0, 2.3, 0.12, '#8f9193', FRAME); r(0.1, 0.12, 2.3, 0.95, '#b9c4cb', FRAME);
  for (let k = 0; k < 6; k++) r(0.1 + k * 0.452, 0.12, 0.04, 0.95, '#6d7275', FRAME);
  r(0.1, 1.05, 2.3, 0.05, '#6d7275', FRAME); r(0, 0, 0.1, 2.9, grey(214), WALL); win(2.65, 0.95, 0.7, 1.2);
  // 24 Växthus: glas i smala spröjs
  cell(W.GREEN, 3, 3); r(0, 0, 3, 3, '#a9c0bb', FRAME); for (let k = 0; k < 4; k++) { r(k * 0.75, 0, 0.05, 3, '#e4e8e6', FRAME); r(0, k * 0.75, 3, 0.05, '#e4e8e6', FRAME); }
  // 25 Parkeringshus: öppna våningar med betongbröstning
  cell(W.PARKING, 5, 2.9); r(0, 1.0, 5, 1.55, '#1d1f22', FRAME); r(0, 0, 0.35, 2.9, grey(225), WALL);
  cell(W.BRICKS, 3, 3); bricks(3, 3);
  // 27 Plåthall med fönsterband
  cell(W.METALWIN, 4.5, 5.0); metal(4.5, 5.0); r(0.45, 3.55, 3.6, 0.9, '#6c7075', FRAME); glass(0.5, 3.6, 3.5, 0.8);
  for (let i = 1; i < 4; i++) r(0.5 + i * 0.875 - 0.03, 3.6, 0.06, 0.8, '#6c7075', FRAME);
  // 28 Äldre stenhus: höga fönster med omfattning och våningsband
  cell(W.SASH, 2.4, 3.2); r(0, 0, 2.4, 0.14, grey(205), WALL); r(0.55, 0.65, 1.3, 2.1, grey(232), WALL); r(0.5, 2.75, 1.4, 0.13, grey(200), WALL); win(0.7, 0.75, 1.0, 1.95, false, 0.5); r(0.55, 0.62, 1.3, 0.1, grey(190), WALL);
  cell(W.BOARDS, 3, 3); boards(3, 3);
  cell(W.SMALL, 3, 2.7); planks(3, 2.7); win(1.15, 1.05, 0.7, 0.8, true, 0.45);
  cell(W.CIVICBRICK, 3.4, 3.8); bricks(3.4, 3.8);
  r(0.7, 0.9, 2.0, 2.1, WHITE, FRAME); glass(0.78, 0.98, 1.84, 1.94); r(1.36, 0.98, 0.05, 1.94, WHITE, FRAME); r(1.99, 0.98, 0.05, 1.94, WHITE, FRAME); r(0.78, 2.35, 1.84, 0.06, WHITE, FRAME);
  cell(W.PANEL, 3, 3); r(0, 0, 3, 3, grey(246), WALL); r(0, 0, 0.05, 3, grey(190), WALL); r(0, 0, 3, 0.05, grey(200), WALL);

  // Färg från den ena duken, alfa (masken) från den andra; raderna vänds så att v = 0 är nederst
  const cd = g.getImageData(0, 0, CW, CH).data, md = m.getImageData(0, 0, CW, CH).data;
  const out = new Uint8Array(CW * CH * 4);
  for (let y = 0; y < CH; y++) {
    const src = (CH - 1 - y) * CW * 4, dst = y * CW * 4;
    for (let x = 0; x < CW * 4; x += 4) {
      out[dst + x] = cd[src + x]; out[dst + x + 1] = cd[src + x + 1]; out[dst + x + 2] = cd[src + x + 2];
      out[dst + x + 3] = md[src + x];
    }
  }
  const tex = new THREE.DataTexture(out, CW, CH, THREE.RGBAFormat);
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = aniso || 1;
  tex.needsUpdate = true;
  return tex;
}

// Väggmaterialet. userData.uNight sätts av daynight.glowWindows (tända fönster på natten).
export function facadeMaterial(aniso) {
  const mat = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide, map: makeAtlas(aniso) });
  mat.userData.uNight = { value: 0 };
  mat.userData.uFacade = { value: 1 };            // 0 = släta väggar (inga fönster/dörrar): billigare på svaga enheter
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, tunnelUniforms);
    sh.uniforms.uNight = mat.userData.uNight;
    sh.uniforms.uFacade = mat.userData.uFacade;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec2 wt;\nvarying vec2 vWt;\nvarying vec3 vWp;')
      .replace('#include <fog_vertex>', '#include <fog_vertex>\nvWt = wt;\nvWp = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uNight;\nuniform float uFacade;\nvarying vec2 vWt;\nvarying vec3 vWp;' + TUNNEL_DECL)
      .replace('#include <clipping_planes_fragment>', '#include <clipping_planes_fragment>\n' + tunnelDiscard('vWp', 'min(abs(b.w), 5.0)'))
      .replace('#include <map_fragment>', `
        float wType = floor(vWt.x + 0.5);
        vec4 wTex = vec4(1.0);
        if (wType > 0.5 && uFacade > 0.5) {
          float ci = wType - 1.0;
          vec2 cellO = vec2(mod(ci, 8.0), floor(ci / 8.0));
          vec2 f = wType < ${FIRST_DOOR - 0.5} || wType > ${LAST_DOOR + 0.5} ? fract(vMapUv) : clamp(vMapUv, 0.0, 1.0);
          vec2 k = vec2(0.96875 / 8.0, 0.96875 / 4.0);
          vec2 auv = (cellO + 0.015625) / vec2(8.0, 4.0) + f * k;
          wTex = textureGrad(map, auv, dFdx(vMapUv) * k, dFdy(vMapUv) * k);
        }
        float wWall = smoothstep(0.6, 0.9, wTex.a);
        float wGlass = 1.0 - smoothstep(0.1, 0.4, wTex.a);`)
      .replace('#include <color_fragment>', 'diffuseColor.rgb *= wTex.rgb * mix(vec3(vWt.y), vColor, wWall);')
      .replace('#include <fog_fragment>', `
        if (uNight > 0.0) {
          vec2 cell = floor(vMapUv) + floor(vWp.xz / 41.0) * 7.0 + wType * 3.0;
          float r = fract(sin(dot(cell, vec2(12.9898, 78.233))) * 43758.5453);
          float lit = (wType > ${FIRST_DOOR - 0.5} && wType < ${LAST_DOOR + 0.5} ? 1.0 : step(0.5, r)) * (0.75 + 0.5 * fract(r * 13.7));
          vec3 warm = mix(vec3(1.0, 0.72, 0.38), vec3(0.85, 0.9, 1.0), step(0.9, fract(r * 7.3)));
          gl_FragColor.rgb += uNight * (wGlass * lit * warm * 0.95 + vec3(0.035, 0.03, 0.02));
        }
        #include <fog_fragment>`);
  };
  return mat;
}

// ---------------------------------------------------------------------------
// Skyltar
// ---------------------------------------------------------------------------
// Utseende per verksamhet: bakgrund, text, symbol och ord när namnet saknas
const LOOK = {
  hospital: ['#1d4f9c', '#fff', 'H', 'Sjukhus'], police: ['#0d3a8a', '#fff', '', 'Polis'],
  fire_station: ['#c0281e', '#fff', '', 'Räddningstjänst'], pharmacy: ['#0a7d3b', '#fff', '+', 'Apotek'],
  school: ['#2d4a5f', '#fff', '', 'Skola'], college: ['#2d4a5f', '#fff', '', 'Högskola'],
  town_hall: ['#3c4249', '#fff', '', 'Kommunhus'], library: ['#3c4249', '#fff', '', 'Bibliotek'],
  museum: ['#6b4423', '#fff', '', 'Museum'], railway: ['#14417a', '#fff', '', 'Station'],
  ferry_terminal: ['#14417a', '#fff', '', 'Färjeterminal'], place_of_worship: ['#4b3a63', '#fff', '', 'Kyrka'],
  fuel: ['#f2f2f2', '#c62828', '', 'Drivmedel'], grocery: ['#f2f2f2', '#b71c1c', '', 'Livsmedel'],
  lodging: ['#1f3b4d', '#f1d48a', '', 'Hotell'], bank: ['#24364a', '#fff', '', 'Bank'], post: ['#f6c700', '#123a7a', '', 'Post'],
  cinema: ['#1a1a1a', '#f5c542', '', 'Bio'], theatre: ['#5a1630', '#fff', '', 'Teater'],
  sports_centre: ['#1f5f73', '#fff', '', 'Sporthall'], stadium: ['#1f5f73', '#fff', '', 'Arena'],
  swimming_pool: ['#1677a8', '#fff', '', 'Simhall'], ice_rink: ['#1677a8', '#fff', '', 'Ishall'],
  restaurant: [null, null, '', 'Restaurang'], fast_food: [null, null, '', 'Snabbmat'], cafe: [null, null, '', 'Kafé'],
  bar: [null, null, '', 'Bar'], beer: [null, null, '', 'Pub'], bakery: [null, null, '', 'Bageri'],
  clothing_store: [null, null, '', 'Kläder'], hairdresser: [null, null, '', 'Frisör'], car: [null, null, '', 'Bilhandel'],
  shop: [null, null, '', 'Butik'], office: ['#e9ebee', '#22303c', '', 'Kontor'], clinic: ['#e8f3f1', '#0b5d57', '', 'Klinik'],
};
const PALETTE = [['#1e2a38', '#f4e9d0'], ['#7a1f1f', '#fff'], ['#20402e', '#f1e6c8'], ['#f3efe6', '#1d1d1d'], ['#2f2f2f', '#f0c64a'], ['#0f4c5c', '#fff'], ['#5b3a29', '#f6e7c8']];

export class SignAtlas {
  constructor() {
    this.W = 2048; this.H = 2048; this.SW = 256; this.SH = 64;
    this.cols = this.W / this.SW; this.n = this.cols * (this.H / this.SH);
    this.cv = document.createElement('canvas'); this.cv.width = this.W; this.cv.height = this.H;
    this.g = this.cv.getContext('2d');
    this.g.fillStyle = '#8a8d91'; this.g.fillRect(0, 0, this.SW, this.SH);      // ruta 0: grått (stolpar, kanter)
    this.tex = new THREE.CanvasTexture(this.cv);
    this.tex.anisotropy = 4;
    // Nya skyltar skickas en och en till grafikkortet (inte hela kartan): se flush
    this.wait = [];
    this.small = document.createElement('canvas'); this.small.width = this.SW; this.small.height = this.SH;
    this.smallTex = new THREE.CanvasTexture(this.small);
    this.slots = new Map();     // nyckel -> { i, frame }
    this.byIndex = new Array(this.n).fill(null);
    this.frame = 0;
    this.grey = this.uv(0);
  }

  uv(i) {
    const px = (i % this.cols) * this.SW, py = Math.floor(i / this.cols) * this.SH;
    return [(px + 3) / this.W, 1 - (py + this.SH - 3) / this.H, (px + this.SW - 3) / this.W, 1 - (py + 3) / this.H];
  }

  begin() { this.frame++; }

  // Körs när skyltarna ritas (onBeforeRender)
  flush(renderer) {
    if (!this.sent) { this.sent = true; this.wait.length = 0; return; }        // första gången laddas hela kartan
    if (!this.wait.length) return;
    const g = this.small.getContext('2d'), t = this.tex;
    for (let n = 0; n < 12 && this.wait.length; n++) {
      const i = this.wait.shift(), x = (i % this.cols) * this.SW, y = Math.floor(i / this.cols) * this.SH;
      g.drawImage(this.cv, x, y, this.SW, this.SH, 0, 0, this.SW, this.SH);
      t.generateMipmaps = n === 11 || !this.wait.length;
      renderer.copyTextureToTexture({ x, y: this.H - y - this.SH }, this.smallTex, t);
    }
    t.generateMipmaps = true;
  }

  // UV-rektangeln [u0, v0, u1, v1] för skylten (ritas om den inte redan finns), eller null om atlasen är full
  get(cls, name) {
    const key = cls + '|' + (name || '');
    let s = this.slots.get(key);
    if (!s) {
      let i = this.byIndex.indexOf(null, 1);
      if (i < 0) {
        // Återanvänd en ruta som inte används i den här ombyggnaden
        let best = -1, bf = Infinity;
        for (let k = 1; k < this.n; k++) { const o = this.slots.get(this.byIndex[k]); if (o.frame < this.frame && o.frame < bf) { bf = o.frame; best = k; } }
        if (best < 0) return null;
        this.slots.delete(this.byIndex[best]);
        i = best;
      }
      s = { i, frame: this.frame };
      this.slots.set(key, s); this.byIndex[i] = key;
      this.draw(i, cls, name);
      if (this.sent) this.wait.push(i); else this.tex.needsUpdate = true;
    }
    s.frame = this.frame;
    return this.uv(s.i);
  }

  draw(i, cls, name) {
    const g = this.g, x = (i % this.cols) * this.SW, y = Math.floor(i / this.cols) * this.SH, w = this.SW, h = this.SH;
    const L = LOOK[cls] || [null, null, '', ''];
    let bg = L[0], fg = L[1];
    if (!bg) {
      let hsh = 0;
      for (const ch of name || cls) hsh = (hsh * 31 + ch.charCodeAt(0)) | 0;
      [bg, fg] = PALETTE[Math.abs(hsh) % PALETTE.length];
    }
    g.fillStyle = bg; g.fillRect(x, y, w, h);
    g.strokeStyle = fg; g.globalAlpha = 0.5; g.lineWidth = 2; g.strokeRect(x + 4, y + 4, w - 8, h - 8); g.globalAlpha = 1;
    let tx = x + 14;
    if (L[2]) {
      // Symbol i en ruta: H för sjukhus, kors för apotek
      g.fillStyle = fg; g.fillRect(x + 10, y + 10, h - 20, h - 20);
      g.fillStyle = bg; g.font = 'bold 34px Arial, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(L[2], x + 10 + (h - 20) / 2, y + h / 2 + 2);
      tx = x + h;
    }
    const text = name || L[3] || cls;
    g.fillStyle = fg; g.textAlign = 'center'; g.textBaseline = 'middle';
    let fs = 34;
    g.font = `bold ${fs}px Arial, sans-serif`;
    const room = x + w - 12 - tx;
    while (fs > 14 && g.measureText(text).width > room) { fs -= 2; g.font = `bold ${fs}px Arial, sans-serif`; }
    g.save(); g.beginPath(); g.rect(tx, y, room, h); g.clip();
    g.fillText(text, tx + room / 2, y + h / 2 + 2);
    g.restore();
  }
}

// Låda (skylt) i hinken h: mitt (cx, y0, cz), bredd w längs (ux, uz), höjd hh, djup d längs normalen (nx, nz).
// Framsidan (mot normalen) och baksidan får skylten (uv, läsbar från båda håll), övriga sidor grått.
export function signBox(h, cx, y0, cz, ux, uz, nx, nz, w, hh, d, uv, grey, sun, back = true) {
  const c = [];
  for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) c.push([cx + ux * a * w / 2 + nx * b * d / 2, cz + uz * a * w / 2 + nz * b * d / 2]);
  // c0 = vänster bak, c1 = höger bak, c2 = höger fram, c3 = vänster fram (sett från framsidan med u åt höger)
  const y1 = y0 + hh;
  const shade = (fx, fz) => 0.6 + 0.4 * Math.abs(fx * sun.x + fz * sun.z) + 0.05;
  const quad = (p, q, ya, yb, uvq, k) => {
    // p → q längs nederkanten, uvq = [u0, v0, u1, v1]
    const [u0, v0, u1, v1] = uvq;
    h.P.push(p[0], ya, p[1], q[0], ya, q[1], q[0], yb, q[1], p[0], ya, p[1], q[0], yb, q[1], p[0], yb, p[1]);
    h.U.push(u0, v0, u1, v0, u1, v1, u0, v0, u1, v1, u0, v1);
    for (let i = 0; i < 6; i++) { h.C.push(k, k, k); h.T.push(0, 1); }
  };
  const ks = shade(nx, nz), ke = shade(ux, uz);
  // Framsidan: från vänster fram (c3) till höger fram (c2) – u åt höger sett framifrån
  quad(c[3], c[2], y0, y1, uv, ks);
  // Baksidan: från höger bak (c1) till vänster bak (c0), så att texten läses rätt bakifrån
  quad(c[1], c[0], y0, y1, back ? uv : grey, ks * 0.9);
  quad(c[0], c[3], y0, y1, grey, ke); quad(c[2], c[1], y0, y1, grey, ke);
  // Ovansida
  h.P.push(c[0][0], y1, c[0][1], c[1][0], y1, c[1][1], c[2][0], y1, c[2][1], c[0][0], y1, c[0][1], c[2][0], y1, c[2][1], c[3][0], y1, c[3][1]);
  for (let i = 0; i < 6; i++) { h.U.push(grey[0], grey[1]); h.C.push(1, 1, 1); h.T.push(0, 1); }
}

// Fyrkantig stolpe (s = halva tjockleken) från y0 till y1
export function post(h, x, z, y0, y1, s, grey, sun) {
  signBox(h, x, y0, z, 1, 0, 0, 1, s * 2, y1 - y0, s * 2, grey, grey, sun, false);
}
