/*
 * models.js – Lågpolygoniga fordonsmodeller med vertexfärger och inbakat ljus.
 * Formerna byggs som "loftar": ringar av punkter som binds ihop till ett skal (rundade kroppar,
 * vingprofiler, hjul). Varje modell slås ihop till en enda geometri = ett draw call.
 * Framåt är -Z, upp är +Y.
 *
 * OBS: karossfärgerna (planets röda, bilens blå, helikopterns gula) måste vara exakt BODY i
 * multiplayer.js, och skuggningen måste ligga inom 0,3…1,05 – annars kan andra spelares fordon
 * inte färgas om.
 */
import * as THREE from '../../lib/three/three.module.js';

const SUN = new THREE.Vector3(0.35, 0.85, 0.4).normalize();
const _a = new THREE.Vector3(), _b = new THREE.Vector3(), _n = new THREE.Vector3(), _c = new THREE.Vector3();

// Inbakat ljus: sol + lite himmelsljus uppifrån. Ger 0,42…1,0.
function shade(n) {
  return 0.42 + 0.48 * Math.max(0, n.dot(SUN)) + 0.1 * (0.5 + 0.5 * n.y);
}

// En triangel med platt skuggning. out = en punkt "utåt" (normalen vänds bort från den inre punkten).
function tri(P, C, a, b, c, color, inner) {
  _n.crossVectors(_a.subVectors(b, a), _b.subVectors(c, a));
  if (_n.lengthSq() < 1e-12) return;
  _n.normalize();
  if (inner) {
    _c.set((a.x + b.x + c.x) / 3 - inner.x, (a.y + b.y + c.y) / 3 - inner.y, (a.z + b.z + c.z) / 3 - inner.z);
    if (_c.dot(_n) < 0) _n.negate();
  }
  const s = shade(_n);
  for (const p of [a, b, c]) { P.push(p.x, p.y, p.z); C.push(color[0] * s, color[1] * s, color[2] * s); }
}

/*
 * Loft: rings = lista av ringar (lika många punkter i varje), binds ihop i ordning.
 * color(seg, ring, center) → färg för fyrhörningen mellan ring och ring+1, punkt seg och seg+1.
 * caps: täck första/sista ringen (solfjäder från ringens mittpunkt).
 */
function loft(P, C, rings, color, caps = true) {
  const n = rings[0].length;
  const cen = rings.map((r) => r.reduce((s, p) => s.add(p), new THREE.Vector3()).multiplyScalar(1 / n));
  const mid = new THREE.Vector3();
  for (let r = 0; r < rings.length - 1; r++) {
    const A = rings[r], B = rings[r + 1];
    mid.copy(cen[r]).add(cen[r + 1]).multiplyScalar(0.5);
    for (let s = 0; s < n; s++) {
      const s2 = (s + 1) % n;
      const ctr = new THREE.Vector3().add(A[s]).add(A[s2]).add(B[s]).add(B[s2]).multiplyScalar(0.25);
      const col = typeof color === 'function' ? color(s, r, ctr) : color;
      // Inre referenspunkt: loftens axel i höjd med fyrhörningen
      tri(P, C, A[s], A[s2], B[s2], col, mid);
      tri(P, C, A[s], B[s2], B[s], col, mid);
    }
  }
  if (caps) {
    for (const [ri, inner] of [[0, cen[1]], [rings.length - 1, cen[rings.length - 2]]]) {
      const R = rings[ri], c = cen[ri];
      const col = typeof color === 'function' ? color(-1, ri, c) : color;
      for (let s = 0; s < n; s++) tri(P, C, c, R[s], R[(s + 1) % n], col, inner);
    }
  }
}

// Ellipsring kring (cx, cy) i planet z. sq: "fyrkantighet" (2 = ellips, större = mer lådlik)
function ring(z, rx, ry, cx, cy, sides, sq = 2) {
  const out = [];
  for (let i = 0; i < sides; i++) {
    const t = (i + 0.5) / sides * Math.PI * 2, c = Math.cos(t), s = Math.sin(t);
    const e = 2 / sq;
    out.push(new THREE.Vector3(cx + rx * Math.sign(c) * Math.abs(c) ** e, cy + ry * Math.sign(s) * Math.abs(s) ** e, z));
  }
  return out;
}

// Kropp längs Z: secs = [[z, rx, ry, cy], …]
function body(P, C, secs, sides, color, sq = 2, cx = 0) {
  loft(P, C, secs.map(([z, rx, ry, cy]) => ring(z, rx, ry, cx, cy, sides, sq)), color);
}

// Profil (2D-punkter i ett plan) utdragen mellan stationer. place(punkt, station) → Vector3
function sweep(P, C, prof, stations, place, color) {
  loft(P, C, stations.map((st) => prof.map((p) => place(p, st))), color);
}

// Vingprofil (framkant i 0, bakkant i 1; tjockast fram): [längs korda, tjocklek]
const AIRFOIL = [[0, 0], [0.06, 0.42], [0.25, 0.6], [0.6, 0.42], [1, 0.04], [1, -0.04], [0.6, -0.18], [0.25, -0.28], [0.06, -0.22]];

// Vinge/stabilisator längs X: st = [x, framkant z, korda, tjocklek, y]
function wing(P, C, st, color) {
  sweep(P, C, AIRFOIL, st, ([u, v], [x, le, ch, th, y]) => new THREE.Vector3(x, y + v * th, le + u * ch), color);
}

// Fena (lodrät vingprofil) längs Y: st = [y, framkant z, korda, tjocklek, x]
function fin(P, C, st, color) {
  sweep(P, C, AIRFOIL, st, ([u, v], [y, le, ch, th, x]) => new THREE.Vector3(x + v * th, y, le + u * ch), color);
}

// Rör mellan två punkter (cylinder med "sides" sidor)
function tube(P, C, a, b, r, sides, color) {
  const d = new THREE.Vector3().subVectors(b, a).normalize();
  const u = new THREE.Vector3(Math.abs(d.y) < 0.9 ? 0 : 1, Math.abs(d.y) < 0.9 ? 1 : 0, 0).cross(d).normalize();
  const v = new THREE.Vector3().crossVectors(d, u);
  const mk = (o) => {
    const out = [];
    for (let i = 0; i < sides; i++) {
      const t = (i + 0.5) / sides * Math.PI * 2;
      out.push(new THREE.Vector3().copy(o).addScaledVector(u, Math.cos(t) * r).addScaledVector(v, Math.sin(t) * r));
    }
    return out;
  };
  loft(P, C, [mk(a), mk(b)], color);
}

// Hjul med axel längs X: däck + fälg (fälgen sitter på utsidan, side = ±1)
function wheel(P, C, x, y, z, r, w, side, tire, rim) {
  const sides = 14;
  const mk = (xx, rr) => {
    const out = [];
    for (let i = 0; i < sides; i++) {
      const t = (i + 0.5) / sides * Math.PI * 2;
      out.push(new THREE.Vector3(xx, y + Math.sin(t) * rr, z + Math.cos(t) * rr));
    }
    return out;
  };
  const x0 = x - side * w / 2, x1 = x + side * w / 2;
  // Däcket: lite rundad slitbana
  loft(P, C, [mk(x0, r * 0.82), mk(x0 + side * w * 0.12, r), mk(x1 - side * w * 0.12, r), mk(x1, r * 0.82)], tire);
  // Fälg: lite insänkt skiva på utsidan
  loft(P, C, [mk(x1 + side * 0.005, r * 0.6), mk(x1 + side * 0.01, r * 0.18)], rim);
}

// Låda (för små detaljer). taper = [skala x, skala y] på framsidan (-Z)
function box(P, C, w, h, d, cx, cy, cz, color, taper) {
  const t = taper || [1, 1];
  const r = (z, s) => [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sy]) =>
    new THREE.Vector3(cx + sx * w / 2 * s[0], cy + sy * h / 2 * s[1], z));
  loft(P, C, [r(cz - d / 2, t), r(cz + d / 2, [1, 1])], color);
}

function toMesh(P, C) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(C, 3));
  g.computeBoundingSphere();
  return new THREE.Mesh(g, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide }));
}

const V = (x, y, z) => new THREE.Vector3(x, y, z);

// ---------------------------------------------------------------------------------------------
// Flygplan: enmotorigt lågvingat sportplan. Origo i kroppens mitt, hjulen 1,6 m under (GEAR).
// Propellern snurrar: mesh.userData.prop
export function makePlane() {
  const P = [], C = [];
  const white = [0.95, 0.95, 0.97], red = [0.85, 0.15, 0.12], glass = [0.14, 0.2, 0.3], gray = [0.55, 0.57, 0.6],
    dark = [0.1, 0.1, 0.11], metal = [0.75, 0.77, 0.8];
  // Kropp: vit med röd rand längs sidan och röd nos
  body(P, C, [
    [-3.55, 0.12, 0.12, 0], [-3.35, 0.42, 0.44, 0], [-3.0, 0.6, 0.62, 0.02], [-2.2, 0.68, 0.72, 0.05],
    [-0.6, 0.7, 0.76, 0.08], [1.2, 0.6, 0.66, 0.12], [3.2, 0.36, 0.42, 0.25], [5.2, 0.17, 0.24, 0.38], [6.0, 0.07, 0.12, 0.42],
  ], 14, (s, r, c) => {
    if (r === 0 || c.z < -3.25) return red;
    const rel = c.y - (0.05 + c.z * 0.06);
    return rel > -0.28 && rel < -0.02 ? red : white;
  }, 2.3);
  // Cockpitkupol
  body(P, C, [[-1.9, 0.2, 0.08, 0.45], [-1.4, 0.5, 0.42, 0.42], [-0.5, 0.56, 0.52, 0.45], [0.5, 0.48, 0.42, 0.45], [1.5, 0.12, 0.08, 0.5]], 12, glass);
  // Vingar med svag V-form och röda spetsar
  wing(P, C, [[-5.25, -0.35, 1.25, 0.12, -0.05], [-4.55, -0.42, 1.38, 0.15, -0.1], [0, -0.85, 2.1, 0.3, -0.38],
    [4.55, -0.42, 1.38, 0.15, -0.1], [5.25, -0.35, 1.25, 0.12, -0.05]], (s, r) => (r === 0 || r === 3) ? red : gray);
  // Stabilisator och fena
  wing(P, C, [[-1.95, 4.95, 0.75, 0.07, 0.32], [0, 4.65, 1.15, 0.12, 0.32], [1.95, 4.95, 0.75, 0.07, 0.32]], gray);
  fin(P, C, [[0.2, 4.3, 1.6, 0.16, 0], [1.25, 4.95, 1.05, 0.12, 0], [2.0, 5.35, 0.65, 0.08, 0]], red);
  // Landställ: noshjul + två huvudhjul, hjulens underkant 1,6 m under origo
  tube(P, C, V(0, -0.5, -2.6), V(0, -1.3, -2.65), 0.06, 6, metal);
  wheel(P, C, 0.06, -1.33, -2.65, 0.27, 0.14, 1, dark, metal);
  for (const sx of [-1, 1]) {
    tube(P, C, V(sx * 0.55, -0.55, -0.1), V(sx * 1.25, -1.25, 0.05), 0.06, 6, metal);
    box(P, C, 0.22, 0.34, 0.72, sx * 1.3, -1.25, 0.05, white, [0.8, 0.7]);      // hjulkåpa
    wheel(P, C, sx * 1.3, -1.3, 0.05, 0.3, 0.16, sx, dark, metal);
  }
  // Avgasrör och antenn
  tube(P, C, V(0.45, -0.45, -2.4), V(0.5, -0.55, -1.9), 0.05, 6, dark);
  tube(P, C, V(0, 0.65, 2.4), V(0, 1.05, 2.8), 0.02, 4, dark);
  const g = new THREE.Group();
  g.add(toMesh(P, C));
  // Propeller: två blad + nav, snurrar kring Z
  const R = [], RC = [];
  for (const s of [-1, 1]) {
    sweep(R, RC, [[-0.1, -0.02], [0.1, -0.02], [0.08, 0.025], [-0.08, 0.025]], [[0.08, 1], [0.6, 1.1], [1.0, 0.55]],
      ([u, v], [rr, k]) => new THREE.Vector3(u * k, s * rr, v + Math.abs(u) * 0.15 * s), dark);
  }
  const prop = toMesh(R, RC); prop.position.set(0, 0, -3.62);
  g.add(prop);
  g.userData.prop = prop;
  return g;
}

export const CAR_SCALE = 0.95;

// ---------------------------------------------------------------------------------------------
// Bil: halvkombi i blått. Origo mellan hjulen på marken.
// parts: hjulen som egna delar (userData.wheels: vänster fram, vänster bak, höger fram, höger bak) som kan fjädra, svänga och snurra
export function makeCar(parts = false) {
  const hubs = [];
  const P = [], C = [];
  const blue = [0.15, 0.4, 0.85], glass = [0.1, 0.13, 0.18], tire = [0.07, 0.07, 0.07], rim = [0.72, 0.74, 0.78],
    light = [1, 0.95, 0.75], tail = [0.9, 0.1, 0.1], trim = [0.12, 0.12, 0.13], plate = [0.92, 0.92, 0.9], amber = [1, 0.6, 0.1];
  // Underrede/kaross: sidoprofil (z, y) utdragen i bredd, smalare upptill (inåtlutande sidor)
  const lower = [[-2.17, 0.3], [-2.2, 0.52], [-2.12, 0.74], [-1.85, 0.84], [-1.1, 0.95], [1.5, 1.0], [2.05, 0.95], [2.17, 0.75], [2.15, 0.3]];
  const width = (y) => 0.9 - Math.max(0, y - 0.62) * 0.18;
  sweep(P, C, lower, [-1, -0.97, 0.97, 1], ([z, y], s) => new THREE.Vector3(s * width(y) * (Math.abs(s) < 1 ? 1 : 0.96), y, z), (seg, r, c) => {
    if (c.y < 0.36) return trim;                       // trösklar/stötfångarnas underkant
    return blue;
  });
  // Kupé: glas, tak i karossfärg, A/C-stolpar i karossfärg
  const cabin = [[-1.08, 0.95], [-0.32, 1.43], [0.95, 1.46], [1.48, 1.12], [1.52, 0.99]];
  const cw = (y) => 0.8 - (y - 0.95) * 0.32;
  sweep(P, C, cabin, [-1, -0.9, 0.9, 1], ([z, y], s) => new THREE.Vector3(s * cw(y) * (Math.abs(s) < 1 ? 1 : 0.94), y, z), (seg, r, c) => {
    if (seg === -1) return glass;                       // sidorutorna (kupéns gavlar)
    if (seg === 1 || seg >= 3) return blue;             // taket och bakpartiet under bakrutan
    return r === 1 ? glass : blue;                      // vindruta/bakruta, kanterna = A/C-stolpar
  });
  // B-stolpe på sidorutorna
  for (const s of [-1, 1]) box(P, C, 0.04, 0.42, 0.1, s * 0.73, 1.19, 0.3, blue);
  // Stötfångare, grill och skärmar
  box(P, C, 1.76, 0.2, 0.14, 0, 0.42, -2.17, trim);
  box(P, C, 1.76, 0.2, 0.14, 0, 0.42, 2.17, trim);
  box(P, C, 0.9, 0.14, 0.04, 0, 0.62, -2.2, trim);                 // grill
  box(P, C, 0.5, 0.11, 0.02, 0, 0.42, -2.25, plate);                // nummerplåt fram
  box(P, C, 0.5, 0.11, 0.02, 0, 0.62, 2.2, plate);                  // nummerplåt bak
  for (const s of [-1, 1]) {
    box(P, C, 0.36, 0.13, 0.05, s * 0.6, 0.73, -2.15, light);       // strålkastare
    box(P, C, 0.1, 0.08, 0.05, s * 0.85, 0.72, -2.1, amber);        // blinkers
    box(P, C, 0.34, 0.15, 0.05, s * 0.66, 0.82, 2.14, tail);        // baklampor
    box(P, C, 0.06, 0.1, 0.18, s * 0.94, 1.0, -0.95, blue, [0.9, 0.7]); // backspeglar
    box(P, C, 0.02, 0.05, 0.12, s * 0.92, 0.78, 0.1, trim);         // dörrhandtag
    // Hjulhus (mörka) och hjul
    for (const z of [-1.35, 1.35]) {
      box(P, C, 0.06, 0.32, 0.86, s * 0.87, 0.5, z, trim);
      if (parts === true) {
        const p = [], c = [];
        wheel(p, c, 0, 0, 0, 0.33, 0.24, s, tire, rim);
        const w = toMesh(p, c);
        w.geometry.scale(CAR_SCALE, CAR_SCALE, CAR_SCALE);
        w.position.set(s * 0.8 * CAR_SCALE, 0.33 * CAR_SCALE, z * CAR_SCALE);
        w.rotation.order = 'YXZ';
        hubs.push(w);
      } else wheel(P, C, s * 0.8, 0.33, z, 0.33, 0.24, s, tire, rim);
    }
  }
  // Takreling
  for (const s of [-1, 1]) box(P, C, 0.04, 0.04, 1.1, s * 0.55, 1.475, 0.3, trim);
  const m = toMesh(P, C);
  for (const w of hubs) { w.material = m.material; m.add(w); }
  if (hubs.length) m.userData.wheels = hubs;
  m.geometry.scale(CAR_SCALE, CAR_SCALE, CAR_SCALE);   // något mindre än modellens måttstock – ser mer rätt ut mot husen
  m.geometry.computeBoundingSphere();
  return m;
}

// Enkel "skugga" under fordonet: en mörk genomskinlig kvadrat (2 trianglar)
export function makeBlob(size) {
  const g = new THREE.PlaneGeometry(size[0], size[1]);
  g.rotateX(-Math.PI / 2);
  const m = new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.35, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
  return new THREE.Mesh(g, m);
}

// Explosion vid krasch: en ikosaeder (20 trianglar) som växer och bleknar
export function makeBoom() {
  const m = new THREE.Mesh(new THREE.IcosahedronGeometry(1, 0), new THREE.MeshBasicMaterial({ color: 0xff7a1a, transparent: true, opacity: 0.9, fog: false }));
  m.visible = false;
  return m;
}

// ---------------------------------------------------------------------------------------------
// Helikopter: kropp + huvudrotor + stjärtrotor (rotorerna snurrar: group.userData.rotor / .tail)
// Origo vid medarnas undersida.
export function makeHeli() {
  const P = [], C = [];
  const yellow = [0.92, 0.72, 0.1], glass = [0.12, 0.17, 0.25], gray = [0.35, 0.36, 0.38], dark = [0.12, 0.13, 0.15],
    red = [0.85, 0.15, 0.12], metal = [0.62, 0.64, 0.68];
  // Kabin: droppform med glas fram och sidorutor
  body(P, C, [
    [-2.85, 0.18, 0.22, 1.35], [-2.65, 0.5, 0.55, 1.4], [-2.2, 0.76, 0.78, 1.48], [-1.3, 0.86, 0.86, 1.55],
    [-0.2, 0.86, 0.88, 1.6], [0.8, 0.74, 0.8, 1.72], [1.5, 0.45, 0.5, 1.85],
  ], 16, (s, r, c) => {
    const up = c.y - 1.5;
    if (r <= 1) return up > -0.45 ? glass : yellow;                // hela nosen glas utom undersidan
    if (r === 2 && up > -0.3) return glass;                        // framrutor
    if (r === 3 && up > 0.0 && up < 0.62 && Math.abs(c.x) > 0.55) return glass;   // sidorutor
    if (r === 3 && up > 0.25 && up < 0.62) return glass;          // takfönster fram
    if (Math.abs(up + 0.55) < 0.07) return dark;                  // mörk rand
    return yellow;
  }, 2.2);
  // Stjärtbom och motorhuv
  body(P, C, [[1.3, 0.34, 0.36, 1.88], [3.5, 0.22, 0.24, 1.92], [5.7, 0.13, 0.15, 1.98], [5.95, 0.08, 0.1, 2.0]], 10, (s, r) => r === 1 ? red : yellow);
  body(P, C, [[-0.7, 0.22, 0.1, 2.38], [-0.4, 0.52, 0.3, 2.42], [0.8, 0.54, 0.32, 2.45], [1.6, 0.3, 0.2, 2.3], [2.0, 0.1, 0.06, 2.2]], 10, gray, 3);
  // Avgasrör
  for (const s of [-1, 1]) tube(P, C, V(s * 0.4, 2.45, 1.3), V(s * 0.5, 2.38, 1.9), 0.09, 6, dark);
  // Fena, stabilisator och stjärtskydd
  fin(P, C, [[1.85, 5.15, 0.85, 0.1, 0], [3.1, 5.55, 0.6, 0.07, 0]], yellow);
  fin(P, C, [[1.95, 5.3, 0.6, 0.06, 0], [1.2, 5.45, 0.4, 0.05, 0]], yellow);
  wing(P, C, [[-0.85, 5.0, 0.5, 0.05, 1.95], [0, 4.95, 0.6, 0.07, 1.95], [0.85, 5.0, 0.5, 0.05, 1.95]], yellow);
  // Rotormast och nav
  tube(P, C, V(0, 2.6, 0), V(0, 3.1, 0), 0.1, 8, metal);
  // Medar: rör med uppåtböjd framände och två stag per sida
  for (const s of [-1, 1]) {
    const x = s * 0.9;
    tube(P, C, V(x, 0.06, 1.4), V(x, 0.06, -1.6), 0.06, 6, dark);
    tube(P, C, V(x, 0.06, -1.6), V(x, 0.3, -2.0), 0.06, 6, dark);
    tube(P, C, V(x, 0.06, -0.9), V(s * 0.6, 0.85, -0.85), 0.05, 6, dark);
    tube(P, C, V(x, 0.06, 0.8), V(s * 0.6, 0.85, 0.75), 0.05, 6, dark);
  }
  box(P, C, 0.22, 0.1, 0.06, 0, 1.05, -2.78, red);                // lanterna under nosen
  box(P, C, 0.08, 0.08, 0.08, 0, 2.4, 6.0, red);                   // antikollisionsljus
  const g = new THREE.Group();
  g.add(toMesh(P, C));
  // Huvudrotor: fyra smala, lätt avsmalnande blad + nav, 10 m diameter
  const R = [], RC = [];
  const blade = [[-0.16, -0.02], [0.16, -0.02], [0.12, 0.025], [-0.12, 0.025]];
  for (let k = 0; k < 4; k++) {
    const a = k * Math.PI / 2, ca = Math.cos(a), sa = Math.sin(a);
    sweep(R, RC, blade, [[0.25, 1], [4.6, 1], [5, 0.7]], ([u, v], [rr, w]) =>
      new THREE.Vector3(ca * rr - sa * u * w, v - rr * 0.012, sa * rr + ca * u * w), dark);
  }
  body(R, RC, [[-0.15, 0.3, 0.3, 0], [0.15, 0.3, 0.3, 0]], 8, metal);   // nav (ligger längs Z, platt nog)
  const rotor = toMesh(R, RC); rotor.position.set(0, 3.12, 0);
  // Stjärtrotor: två blad i kors + nav, snurrar kring X
  const T = [], TC = [];
  const tb = [[-0.09, -0.015], [0.09, -0.015], [0.09, 0.015], [-0.09, 0.015]];
  for (let k = 0; k < 4; k++) {
    const a = k * Math.PI / 2, ca = Math.cos(a), sa = Math.sin(a);
    sweep(T, TC, tb, [0.08, 0.75], ([u, v], rr) => new THREE.Vector3(v, ca * rr - sa * u, sa * rr + ca * u), dark);
  }
  tube(T, TC, V(-0.05, 0, 0), V(0.08, 0, 0), 0.09, 8, metal);
  const tail = toMesh(T, TC); tail.position.set(0.2, 2.25, 5.85);
  g.add(rotor, tail);
  g.userData.rotor = rotor; g.userData.tail = tail;
  return g;
}

// ---------------------------------------------------------------------------------------------
// Trafikflygplan (riktiga plan i realtid, live.js): tvåmotorigt jetplan, ~38 m långt (som en A320/737).
// Origo mitt i kroppen; hjulen ~3,6 m under. Större/mindre plan skalas om.
export function makeAirliner(tailColor) {
  const P = [], C = [];
  const white = [0.94, 0.95, 0.97], belly = [0.72, 0.74, 0.78], glass = [0.12, 0.15, 0.2], gray = [0.62, 0.64, 0.68],
    dark = [0.2, 0.21, 0.23], tail = tailColor || [0.12, 0.25, 0.55];
  body(P, C, [
    [-18.8, 0.15, 0.15, -0.2], [-18.2, 0.9, 0.95, -0.15], [-17.0, 1.55, 1.65, -0.05], [-15.0, 1.95, 2.02, 0], [-12, 2.0, 2.05, 0],
    [10, 2.0, 2.05, 0], [13.5, 1.65, 1.75, 0.3], [17.0, 0.9, 1.0, 0.95], [19.2, 0.2, 0.3, 1.3],
  ], 14, (s, r, c) => (c.y < -0.9 ? belly : white));
  // Cockpitrutor och fönsterrad
  box(P, C, 1.9, 0.45, 1.2, 0, 0.75, -16.6, glass, [0.7, 0.8]);
  for (const sx of [-1, 1]) box(P, C, 0.06, 0.25, 24, sx * 1.98, 0.55, -1.5, glass);
  // Vingar (pilform, svag V-form)
  wing(P, C, [[-17, 4.6, 1.6, 0.18, 0.1], [-6, -0.2, 4.6, 0.5, -0.8], [-1.8, -3.2, 7.2, 0.8, -1.2],
    [1.8, -3.2, 7.2, 0.8, -1.2], [6, -0.2, 4.6, 0.5, -0.8], [17, 4.6, 1.6, 0.18, 0.1]], gray);
  // Motorer under vingarna
  for (const sx of [-1, 1]) {
    body(P, C, [[-6.6, 0.85, 0.85, -2.1], [-6.2, 1.05, 1.05, -2.1], [-3.4, 1.0, 1.0, -2.1], [-2.0, 0.55, 0.55, -2.0]], 12,
      (s, r) => (r === 0 ? dark : gray), 2, sx * 5.8);
    box(P, C, 0.3, 1.0, 2.6, sx * 5.8, -1.2, -3.4, gray);
  }
  // Höjdroder och fena
  wing(P, C, [[-6.4, 15.6, 1.6, 0.15, 1.5], [0, 12.6, 4.2, 0.35, 1.1], [6.4, 15.6, 1.6, 0.15, 1.5]], gray);
  fin(P, C, [[1.5, 10.8, 6.5, 0.45, 0], [5, 14.2, 4.2, 0.32, 0], [8.6, 16.8, 2.4, 0.2, 0]], tail);
  // Landställ (syns bara när planet står på marken – är så litet att det inte stör i luften)
  for (const [x, z] of [[0, -14], [-2.6, 1], [2.6, 1]]) {
    tube(P, C, V(x, -1.6, z), V(x, -3.1, z), 0.15, 6, gray);
    wheel(P, C, x, -3.15, z, 0.55, 0.4, x < 0 ? -1 : 1, dark, gray);
  }
  return toMesh(P, C);
}

// Fartyg (AIS, live.js). Byggs i "typisk" storlek (L0 × W0 m) och skalas till fartygets verkliga mått.
// Origo i vattenlinjen mitt i skrovet, fören åt -Z.
export const SHIP_SIZE = { cargo: [180, 28], tanker: [180, 30], ferry: [150, 26], fishing: [22, 7], tug: [28, 10], sail: [12, 3.8], boat: [10, 3.2] };
export function makeShip(kind) {
  const P = [], C = [];
  const [L, W] = SHIP_SIZE[kind] || SHIP_SIZE.boat;
  const h = L / 2, w = W / 2;
  const red = [0.55, 0.16, 0.12], white = [0.93, 0.94, 0.95], dark = [0.12, 0.14, 0.18], glass = [0.1, 0.13, 0.18];
  const hullCol = { cargo: [0.1, 0.18, 0.32], tanker: [0.12, 0.12, 0.13], ferry: white, fishing: [0.15, 0.3, 0.55], tug: [0.12, 0.12, 0.13], sail: white, boat: white }[kind];
  const big = L > 60;
  const draft = big ? 7 : L * 0.12, free = big ? 6 : L * 0.12;    // djupgående och fribord
  // Skrov: lådaktiga ringar, fören smal och lite högre
  body(P, C, [
    [-h, w * 0.06, (draft + free) * 0.45, free * 0.6], [-h * 0.88, w * 0.62, (draft + free) * 0.52, (free - draft) / 2 + free * 0.15],
    [-h * 0.66, w * 0.97, (draft + free) / 2, (free - draft) / 2], [h * 0.8, w, (draft + free) / 2, (free - draft) / 2],
    [h * 0.97, w * 0.9, (draft + free) / 2 * 0.95, (free - draft) / 2 + 0.05 * free], [h, w * 0.75, (draft + free) / 2 * 0.85, (free - draft) / 2 + 0.15 * free],
  ], 10, (s, r, c) => (c.y < 0.3 ? red : hullCol), big ? 5 : 3);
  const deck = free;
  if (kind === 'cargo') {
    // Containrar i rader, däckshus och skorsten akterut
    const cols = [[0.75, 0.2, 0.15], [0.15, 0.4, 0.7], [0.85, 0.6, 0.15], [0.2, 0.5, 0.3], [0.55, 0.55, 0.58], [0.8, 0.8, 0.82]];
    let k = 0;
    for (let z = -h * 0.62; z < h * 0.55; z += 13) {
      const n = 1 + ((k * 7) % 3);
      for (let i = 0; i < 3; i++) box(P, C, W * 0.29, 2.6 * n * 0.8, 12, (i - 1) * W * 0.31, deck + 1.3 * n * 0.8, z, cols[(k * 3 + i * 5) % cols.length]);
      k++;
    }
    box(P, C, W * 0.9, 14, 12, 0, deck + 7, h * 0.72, white);
    box(P, C, W * 0.92, 1.6, 4, 0, deck + 12.5, h * 0.66, glass);
    box(P, C, 4, 7, 4, 0, deck + 17, h * 0.8, dark);
  } else if (kind === 'tanker') {
    box(P, C, 1.5, 1.5, L * 0.7, 0, deck + 0.75, -h * 0.1, [0.5, 0.52, 0.5]);
    for (let z = -h * 0.6; z < h * 0.5; z += 20) box(P, C, W * 0.7, 1.2, 1.2, 0, deck + 1.2, z, [0.5, 0.52, 0.5]);
    box(P, C, W * 0.9, 14, 12, 0, deck + 7, h * 0.74, white);
    box(P, C, W * 0.92, 1.6, 4, 0, deck + 12.5, h * 0.68, glass);
    box(P, C, 4, 7, 4, 0, deck + 17, h * 0.82, dark);
  } else if (kind === 'ferry') {
    // Höga däckshus längs nästan hela fartyget med fönsterrader
    box(P, C, W * 0.94, 8, L * 0.72, 0, deck + 4, h * 0.05, white);
    for (const sx of [-1, 1]) for (const y of [2.5, 5.5]) box(P, C, 0.2, 1.2, L * 0.68, sx * W * 0.47, deck + y, h * 0.05, glass);
    box(P, C, W * 0.8, 6, L * 0.4, 0, deck + 11, -h * 0.05, white);
    box(P, C, W * 0.82, 1.5, 3, 0, deck + 12.5, -h * 0.25, glass);
    box(P, C, 5, 6, 7, 0, deck + 17, h * 0.3, [0.15, 0.3, 0.6]);
  } else if (kind === 'fishing' || kind === 'tug') {
    const z0 = kind === 'fishing' ? -h * 0.4 : -h * 0.1;
    box(P, C, W * 0.7, L * 0.16, L * 0.22, 0, deck + L * 0.08, z0, white);
    box(P, C, W * 0.72, L * 0.04, L * 0.2, 0, deck + L * 0.12, z0, glass);
    tube(P, C, V(0, deck + L * 0.16, z0 + L * 0.05), V(0, deck + L * 0.42, z0 + L * 0.05), L * 0.012, 6, dark);
  } else if (kind === 'sail') {
    tube(P, C, V(0, deck, -h * 0.2), V(0, deck + L * 1.3, -h * 0.2), 0.08, 6, [0.7, 0.72, 0.75]);
    // Storsegel: tunn triangel bakom masten
    const a = V(0.04, deck + 1, -h * 0.2), b = V(0.04, deck + L * 1.25, -h * 0.2), c = V(0.04, deck + 1, h * 0.75);
    tri(P, C, a, b, c, [0.96, 0.96, 0.94]); tri(P, C, a, c, b, [0.96, 0.96, 0.94]);
    box(P, C, W * 0.5, 0.6, L * 0.25, 0, deck + 0.3, -h * 0.05, white);
  } else {
    box(P, C, W * 0.75, L * 0.13, L * 0.3, 0, deck + L * 0.065, -h * 0.05, white);
    box(P, C, W * 0.77, L * 0.05, L * 0.12, 0, deck + L * 0.09, -h * 0.25, glass);
  }
  return toMesh(P, C);
}

// Tågvagn (motorvagnståg): 25 m lång, origo på rälsen mitt under vagnen, fronten åt −z.
// front = förarhytt med sluttande nos (vänds för sista vagnen), annars mellanvagn. look = färger (TRAIN_LOOKS).
export const TRAIN_CAR = 25;
// Färger efter tågets namn/operatör (Trafikverkets produkt): korg, rand och nederkant
export const TRAIN_LOOKS = {
  oresund: { body: [0.56, 0.58, 0.6], stripe: [0.4, 0.42, 0.45], bottom: [0.3, 0.31, 0.33] },
  paga:    { body: [0.42, 0.28, 0.58], stripe: [0.2, 0.3, 0.68], bottom: [0.25, 0.17, 0.38] },
  krosa:   { body: [0.86, 0.87, 0.86], stripe: [0.96, 0.78, 0.1], bottom: [0.72, 0.1, 0.1] },
  sj:      { body: [0.5, 0.51, 0.53], stripe: [0.08, 0.08, 0.09], bottom: [0.08, 0.08, 0.09] },
  other:   { body: [0.88, 0.89, 0.9], stripe: [0.15, 0.3, 0.6], bottom: null },
};
export function trainLook(name) {
  const n = String(name || '');
  return /öresund/i.test(n) ? 'oresund' : /påga/i.test(n) ? 'paga' : /krösa/i.test(n) ? 'krosa' : /(^|\W)SJ(\W|$)/.test(n) ? 'sj' : 'other';
}
export function makeTrainCar(front, look = TRAIN_LOOKS.other) {
  const P = [], C = [];
  const L = TRAIN_CAR - 0.6, W = 3.1, H = 3.9, y0 = 0.95, h = L / 2;
  const body = look.body, glass = [0.1, 0.12, 0.16], dark = [0.16, 0.16, 0.18], stripe = look.stripe, grey = [0.45, 0.46, 0.5];
  const nose = front ? 3.2 : 0;
  // Vagnskorg
  box(P, C, W, H, L - nose, 0, y0 + H / 2, nose / 2, body);
  // Fönsterband och rand längs sidorna
  for (const sx of [-1, 1]) {
    box(P, C, 0.06, 1.0, L - nose - 2, sx * (W / 2 + 0.02), y0 + 2.45, nose / 2, glass);
    box(P, C, 0.06, 0.35, L - nose, sx * (W / 2 + 0.02), y0 + 1.25, nose / 2, stripe);
    if (look.bottom) box(P, C, 0.06, 0.7, L - nose, sx * (W / 2 + 0.02), y0 + 0.35, nose / 2, look.bottom);   // nederkant
    for (const dz of [-h * 0.62, h * 0.62]) box(P, C, 0.07, 2.2, 1.3, sx * (W / 2 + 0.03), y0 + 1.3, dz + nose / 2, grey);   // dörrar
  }
  if (front) {
    // Sluttande nos med vindruta och strålkastare
    const z0 = -h + nose, zf = -h;
    const a = [V(-W / 2, y0, z0), V(W / 2, y0, z0), V(W / 2, y0 + H, z0), V(-W / 2, y0 + H, z0)];
    const b = [V(-W * 0.42, y0, zf), V(W * 0.42, y0, zf), V(W * 0.38, y0 + H * 0.55, zf + 0.6), V(-W * 0.38, y0 + H * 0.55, zf + 0.6)];
    const IN = V(0, y0 + H * 0.4, z0 + 1);
    const quad = (P, C, p, q, r, t, col) => { tri(P, C, p, q, r, col, IN); tri(P, C, p, r, t, col, IN); };
    quad(P, C, b[0], b[1], b[2], b[3], body);                      // fronten
    quad(P, C, b[3], b[2], a[2], a[3], glass);                     // vindrutan (sluttande)
    quad(P, C, a[0], a[1], b[1], b[0], dark);                      // undersidan
    quad(P, C, b[1], a[1], a[2], b[2], body); quad(P, C, a[0], b[0], b[3], a[3], body);   // sidorna
    quad(P, C, V(-W * 0.42, y0 + 0.02, zf - 0.03), V(W * 0.42, y0 + 0.02, zf - 0.03), V(W * 0.41, y0 + 0.5, zf + 0.03 - 0.03), V(-W * 0.41, y0 + 0.5, zf), stripe);
    // Strömavtagare på taket
    box(P, C, 1.6, 0.25, 2.2, 0, y0 + H + 0.15, h * 0.3, dark);
    tube(P, C, V(0, y0 + H + 0.25, h * 0.3), V(0, y0 + H + 1.3, h * 0.1), 0.05, 4, dark);
  } else box(P, C, W * 0.9, 0.3, 3, 0, y0 + H + 0.15, 0, grey);   // takutrustning
  // Boggier och kopplingar
  for (const dz of [-h + 3, h - 3]) box(P, C, W * 0.8, 0.8, 3, 0, 0.55, dz, dark);
  box(P, C, W * 0.6, 0.6, L - 7, 0, 0.75, 0, dark);
  return toMesh(P, C);
}
