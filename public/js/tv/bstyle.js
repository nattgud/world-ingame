/*
 * bstyle.js – Vad för slags hus är det, och hur ska det se ut?
 *
 * Typen avgörs av taggen (Overture/OSM:s building), verksamheten i huset, markanvändningen under det,
 * storleken, formen, höjden och grannarna. Taggen rimlighetskollas mot storleken (ett "house" på 9 m² är
 * en bod). Utseendet (material, färg, tak, fönster) väljs sedan per typ och del av världen, med ett slumptal
 * som alltid är detsamma för samma hus.
 */
import { W, D } from './facade.js';

const FALU = [0.56, 0.17, 0.13], DARK = [0.2, 0.2, 0.22], METAL = [0.74, 0.76, 0.78], WHITE = [0.93, 0.92, 0.89];
const REDB = [0.62, 0.34, 0.26], BROWNB = [0.48, 0.32, 0.26], YELLOWB = [0.8, 0.68, 0.48], GREYB = [0.62, 0.6, 0.57];
const WOODS = [WHITE, [0.9, 0.8, 0.52], [0.78, 0.8, 0.8], [0.62, 0.7, 0.75], [0.66, 0.72, 0.62], [0.84, 0.78, 0.66], [0.36, 0.38, 0.4], FALU];
const PLASTER = [WHITE, [0.9, 0.85, 0.74], [0.88, 0.78, 0.62], [0.82, 0.82, 0.8], [0.9, 0.8, 0.55], [0.84, 0.7, 0.6]];
const BRICKS = [REDB, REDB, BROWNB, YELLOWB, [0.7, 0.44, 0.34]];
const STONE = [[0.66, 0.6, 0.52], [0.58, 0.55, 0.51], [0.74, 0.68, 0.58]];
const PANELS = [METAL, [0.86, 0.87, 0.87], [0.5, 0.56, 0.62], [0.42, 0.45, 0.48], [0.72, 0.68, 0.58], [0.5, 0.58, 0.5], [0.58, 0.28, 0.24]];
const TILE = [0.55, 0.27, 0.19], SLATE = [0.3, 0.32, 0.35], GRAVEL = [0.47, 0.47, 0.47], SHEET = [0.52, 0.54, 0.56];

// Ytskikten: fönsterväggen och den tomma väggen (gavelspetsar, smala bitar) av samma material
export const BLANK = { [W.WOOD]: W.BOARDS, [W.PLANK]: W.PLANKS, [W.SMALL]: W.PLANKS, [W.BRICK]: W.BRICKS, [W.FLATBRICK]: W.BRICKS,
  [W.CIVICBRICK]: W.BRICKS, [W.METALWIN]: W.METAL, [W.METAL]: W.METAL, [W.BOARDS]: W.BOARDS, [W.PLANKS]: W.PLANKS, [W.BRICKS]: W.BRICKS, [W.PANEL]: W.PANEL };

// Taggen -> grundtyp (storleken kan ändra den, se classify)
const TYPE_OF = {};
for (const [k, list] of Object.entries({
  barn: 'barn,farm_auxiliary,stable,cowshed,sty,agricultural,riding_hall',
  shed: 'outbuilding,shed,hut,boathouse,storage_tank_house,allotment_house,guardhouse,toilets',
  garage: 'garage,garages', canopy: 'carport,roof,shelter',
  house: 'house,detached,bungalow,farm,villa,static_caravan,dwelling_house', cabin: 'cabin,beach_hut',
  duplex: 'semidetached_house,duplex', row: 'terrace', res: 'residential', flats: 'apartments,dormitory,hotel',
  industry: 'industrial,manufacture,factory,works', warehouse: 'warehouse,hangar,transportation,depot', service: 'service,transformer_tower,digester',
  shop: 'commercial,retail', bigbox: 'supermarket', office: 'office', kiosk: 'kiosk', parking: 'parking', green: 'greenhouse,glasshouse',
  tank: 'storage_tank,silo,gasometer', sport: 'sports_hall,sports_centre,stadium,grandstand',
  civic: 'school,kindergarten,university,college,public,civic,government,hospital,townhall,fire_station,library,post_office,train_station,museum,religious,monastery,mosque,temple,synagogue,military',
  structure: 'bridge_structure,bridge,tower,water_tower',
})) for (const c of list.split(',')) TYPE_OF[c] = k;

// Fönster- och dörrsätt per typ. n = portar i rad (m per port), row = en dörr per radhusdel
export const KINDS = {
  house: { door: D.SINGLE }, cabin: { door: D.SINGLE }, duplex: { door: D.SINGLE, unit: 9 }, row: { door: D.SINGLE, unit: 6.5 },
  flats: { door: D.DOUBLE }, tower: { door: D.GLASS }, office: { door: D.GLASS }, shop: { door: D.GLASS }, bigbox: { door: D.GLASS },
  kiosk: { door: D.SINGLE }, civic: { door: D.DOUBLE }, sport: { door: D.GLASS },
  industry: { door: D.ROLLER, extra: D.SINGLE, port: 18, max: 5 }, warehouse: { door: D.ROLLER, extra: D.SINGLE, port: 9, max: 9 },
  workshop: { door: D.ROLLER, extra: D.SINGLE, port: 9, max: 3 },
  garage: { door: D.GARAGE, port: 3, max: 2, short: true }, garages: { door: D.GARAGE, port: 2.95, max: 40 },
  shed: { door: D.PLANK, short: true }, service: { door: D.SINGLE }, barn: { door: D.BARN, port: 30, max: 2 },
  green: { door: D.GLASS, short: true }, parking: { door: D.SINGLE }, canopy: {}, tank: {}, structure: {},
};

// Del av världen: n Norden, s Sydsverige/Danmark, u Brittiska öarna, a Nordamerika, e övriga
export function regionOf(lat, lon) {
  if (lat > 54.4 && lat < 72 && lon > 7.5 && lon < 32) return lat < 56.6 || (lon < 11 && lat < 57.9) ? 's' : 'n';
  if (lat > 49.8 && lat < 72 && lon > -25 && lon <= 7.5) return lon < 2 && lat < 61.5 ? 'u' : lat > 57.5 ? 'n' : 'e';
  if (lat > 24 && lon > -170 && lon < -50) return 'a';
  return 'e';
}

export const rnd = (b, k) => { const v = Math.sin((b.col + 1) * 12.9898 + k * 78.233) * 43758.5453; return v - Math.floor(v); };
const pick = (a, r) => a[Math.min(a.length - 1, Math.floor(r * a.length))];

// Typen. m = { area, len, wid, fill, n }, env = { dense, homes } (hus och bostadshus i närheten)
export function classify(b, m, env) {
  const { area, len, wid } = m, asp = len / Math.max(1, wid), lu = b.lu, tall = b.real ? b.h0 : 0;
  const poi = b.poi, big = area > 700;
  const round = m.n >= 8 && asp < 1.15 && m.fill > 0.74 && m.fill < 0.87;
  const tag = b.cls ? TYPE_OF[b.cls] : null;
  const homes = lu === 'r' || env.homes > 3;
  // Garage eller bod efter storleken
  const small = () => (area < 15 ? 'shed' : asp > 2.8 && area > 45 ? 'garages' : area < 21 ? (rnd(b, 1) < 0.5 ? 'shed' : 'garage')
    : homes || lu === 'c' ? 'garage' : area > 30 && env.dense < 12 ? 'cabin' : 'garage');
  switch (tag) {
    case 'garage': return area > 65 || asp > 2.4 && area > 40 ? 'garages' : area < 9 ? 'shed' : 'garage';
    case 'house': return area < 16 ? 'shed' : asp > 3.4 && len > 24 ? 'row' : 'house';
    case 'res': return area < 16 ? 'shed' : tall >= 9 && area > 160 || area > 420 ? 'flats' : asp > 3 && len > 22 ? 'row' : 'house';
    case 'duplex': return len > 24 && asp > 2.6 ? 'row' : 'duplex';
    case 'row': return 'row';
    case 'flats': return tall > 32 ? 'tower' : 'flats';
    case 'industry': return area < 60 ? 'shed' : area < 450 ? 'workshop' : 'industry';
    case 'warehouse': return area < 60 ? 'shed' : area < 300 ? 'workshop' : 'warehouse';
    case 'service': return area < 70 ? 'service' : area < 450 ? 'workshop' : 'industry';
    case 'shop': return area < 30 ? 'kiosk' : tall >= 15 ? 'office' : area > 1300 && tall < 12 ? 'bigbox' : 'shop';
    case 'bigbox': return area < 500 ? 'shop' : 'bigbox';
    case 'office': return 'office';
    case 'kiosk': return area < 60 ? 'kiosk' : 'shop';
    case 'parking': return area > 250 ? 'parking' : 'garages';
    case 'shed': return area > 220 ? 'barn' : area > 60 ? (wid > 7 ? 'barn' : 'garages') : 'shed';
    case 'civic': return area < 30 ? 'shed' : 'civic';
    case 'barn': return area < 40 ? 'shed' : 'barn';
    case null: case undefined: break;
    default: return tag;
  }
  // Ingen tagg: verksamheten först
  if (poi) {
    if (b.design && b.design.sign === 'pylon' && b.design.win) return poi === 'fuel' ? 'shop' : b.design.win === W.INDUSTRY ? 'sport' : 'civic';
    if (poi === 'lodging') return 'flats';
    if (tall < 9 && b.h0 <= 9) return area < 25 ? 'kiosk' : area > 900 ? 'bigbox' : homes && area < 200 ? 'house' : 'shop';
  }
  if (round && area > 25 && (lu !== 'r' || area > 60) && (!tall || tall < 25)) return 'tank';
  if (tall > 32) return lu === 'r' || (lu === '-' && rnd(b, 2) < 0.5) ? 'tower' : 'office';
  if (area < 58 && tall < 5.5) return lu === 'i' ? (area < 15 ? 'shed' : area < 35 ? 'service' : 'workshop') : small();
  if (lu === 'i') return area < 450 ? 'workshop' : wid > 25 && asp > 1.3 ? 'warehouse' : 'industry';
  if (lu === 's' || lu === 'h') return area < 90 ? 'shed' : 'civic';
  // Långa smala låga längor: garagelänga (bredd 5–7,5 m) eller radhus
  if (asp > 3.2 && wid < 7.6 && tall < 4.5 && len > 17) return homes || env.dense > 10 ? 'garages' : 'barn';
  if (lu === 't') return area > 1300 && tall < 13 ? 'bigbox' : tall >= 12 ? 'flats' : area < 70 ? 'kiosk' : 'shop';
  if (lu === 'c') return tall >= 11 || area > 900 && wid < 24 ? 'office' : area > 1300 ? 'bigbox' : 'shop';
  if (tall >= 10.5 && area > 130) return 'flats';
  // På landet är de större husen ladugårdar
  if (env.dense < 9 && area > 230 && !big && wid < 26 && tall < 12) return 'barn';
  if (area < 330) return asp > 3 && len > 22 ? 'row' : 'house';
  if (area < 800) return wid < 11 && asp > 2.6 ? (tall >= 7.5 ? 'flats' : 'row') : wid < 18 && homes ? 'flats' : homes ? 'civic' : 'shop';
  // Brett och platt: fabrik eller lager. Smalt och långt vid bostäder: lamellhus
  if (wid < 17 || m.fill < 0.5 && homes) return 'flats';
  return wid > 40 && asp > 1.5 ? 'warehouse' : 'industry';
}

// Höjd till takfoten när den verkliga saknas
function guessH(type, b, m) {
  const r = rnd(b, 5);
  switch (type) {
    case 'shed': return m.area < 12 ? 2.3 : 2.5;
    case 'garage': case 'garages': return 2.6;
    case 'service': case 'kiosk': case 'canopy': return m.area > 90 ? 4.6 : 2.9;
    case 'cabin': return 2.6;
    case 'green': return 2.8;
    case 'house': return m.area < 75 ? (r < 0.6 ? 2.8 : 5.4) : r < 0.5 ? 2.9 : r < 0.75 ? 4 : 5.5;
    case 'duplex': case 'row': return r < 0.3 ? 2.9 : 5.5;
    case 'flats': return 3 * (3 + Math.floor(r * 2)) + 0.3;
    case 'tower': return 40;
    case 'office': return 3.6 * (3 + Math.floor(r * 3));
    case 'barn': return m.area > 250 ? 4.6 : 3.4;
    case 'workshop': return 4.8;
    case 'shop': return 4.4;
    case 'bigbox': return 6.5;
    case 'sport': return 8;
    case 'parking': return 8.7;
    case 'tank': return Math.min(14, Math.max(4, m.wid * 0.8));
    case 'industry': case 'warehouse': return m.area > 6000 ? 11 : m.area > 1800 ? 9 : 7;
    case 'civic': return m.area > 1200 ? 7.6 : 4.2;
  }
  return b.h0;
}

// Utseendet: { kind, wall, win, roof, gable, hip, wmax, hmax, rise, eave, chimney, unit, open }
export function styleFor(type, b, m, reg) {
  const r1 = rnd(b, 11), r2 = rnd(b, 12), r3 = rnd(b, 13), x = b.x;
  const s = { kind: type, wall: WHITE, win: 0, roof: GRAVEL, gable: false, hip: false, wmax: 16, hmax: 14, rise: 0.32, eave: 0.4, chimney: false };
  const home = (small) => {
    // Material efter del av världen: trä i Norden och Nordamerika, tegel i Storbritannien och Danmark, puts söderut
    const [wo, br] = { n: [0.7, 0.82], s: [0.28, 0.68], a: [0.72, 0.9], u: [0, 0.62], e: [0.06, 0.24] }[reg];
    if (r1 < wo) {
      const plank = reg !== 'a' && r2 < 0.5;
      s.win = plank ? W.PLANK : W.WOOD;
      s.wall = plank && r3 < 0.6 ? FALU : pick(reg === 'a' ? WOODS.slice(0, 6) : WOODS, r3);
    } else if (r1 < br) { s.win = W.BRICK; s.wall = pick(BRICKS, r3); }
    else { s.win = !small && r2 < 0.2 ? W.MODERN : W.HOUSE; s.wall = pick(PLASTER, r3); }
    s.roof = reg === 'a' || reg === 'u' ? SLATE : r2 < (reg === 'n' ? 0.45 : 0.7) ? TILE : r2 < 0.85 ? DARK : SLATE;
    s.gable = true;
  };
  switch (type) {
    case 'house': home(); s.wmax = 19; s.hip = r2 > (reg === 'e' ? 0.6 : 0.8); s.rise = 0.28 + r3 * 0.14; s.chimney = r1 * 7 % 1 < 0.7; if (s.win === W.MODERN && r3 < 0.6) s.gable = false; break;
    case 'cabin': home(true); s.win = W.SMALL; s.wall = r3 < 0.5 ? FALU : pick(WOODS, r3); s.chimney = r2 < 0.5; break;
    case 'duplex': home(); s.chimney = true; break;
    case 'row': home(); s.chimney = r2 < 0.5; s.rise = 0.3; break;
    case 'flats': {
      const old = b.h0 < 28 && (reg === 'u' ? r1 < 0.6 : reg === 'e' ? r1 < 0.35 : reg === 'a' ? r1 < 0.3 : r1 < 0.15) || m.fill < 0.6 && r1 < 0.5;
      if (old) { s.win = W.SASH; s.wall = reg === 'a' ? pick(BRICKS, r2) : reg === 'u' ? pick(STONE, r2) : pick(PLASTER, r2); }
      else if (r1 < 0.6) { s.win = W.FLATBRICK; s.wall = pick(BRICKS, r2); } else { s.win = r2 < 0.55 ? W.BALCONY : W.FLATS; s.wall = pick(PLASTER, r3); }
      s.gable = m.wid < 15 && b.h0 < 17 && reg !== 'a' && r3 < 0.6; s.hip = r2 > 0.6; s.rise = 0.24; s.hmax = 20; s.roof = s.gable ? (r2 < 0.6 ? TILE : SLATE) : GRAVEL;
      break;
    }
    case 'tower': s.win = r1 < 0.5 ? W.BALCONY : W.FLATS; s.wall = pick(PLASTER, r2); break;
    case 'office': s.win = r1 < 0.7 ? W.OFFICE : W.FLATBRICK; s.wall = r1 < 0.7 ? pick([[0.72, 0.74, 0.76], [0.55, 0.58, 0.6], [0.85, 0.85, 0.83], STONE[2]], r2) : pick(BRICKS, r2); break;
    case 'shop': s.win = W.SHOP; s.wall = pick([[0.88, 0.87, 0.84], [0.78, 0.78, 0.78], REDB, YELLOWB, [0.4, 0.42, 0.44]], r1); break;
    case 'bigbox': s.win = W.METAL; s.gfs = W.SHOP; s.wall = pick(PANELS, r1); s.roof = SHEET; s.vents = 3; break;
    case 'kiosk': s.win = W.SHOP; s.wall = pick(PLASTER, r1); break;
    case 'civic': s.win = r1 < 0.6 ? W.CIVICBRICK : W.CIVIC; s.wall = r1 < 0.6 ? pick(BRICKS, r2) : pick(PLASTER, r2); s.vents = 1; break;
    case 'sport': s.win = W.METALWIN; s.wall = pick(PANELS.slice(0, 4), r1); s.roof = SHEET; break;
    case 'industry': s.win = r1 < 0.65 ? W.METALWIN : r1 < 0.85 ? W.BRICKS : W.INDUSTRY; s.wall = r1 < 0.65 ? pick(PANELS, r2) : r1 < 0.85 ? pick(BRICKS, r2) : GREYB; s.roof = SHEET; s.vents = 3; break;
    case 'warehouse': s.win = r1 < 0.75 ? W.METAL : W.PANEL; s.wall = pick(PANELS, r2); s.roof = SHEET; s.vents = 2; s.gable = m.wid < 30; s.wmax = 30; s.rise = 0.1; s.eave = 0.1; break;
    case 'workshop': s.win = r1 < 0.7 ? W.METALWIN : W.INDUSTRY; s.wall = pick(PANELS, r2); s.roof = SHEET; s.gable = m.wid < 22 && r3 < 0.7; s.wmax = 22; s.rise = 0.16; s.eave = 0.15; break;
    case 'garage': case 'garages': {
      const wood = (reg === 'n' || reg === 'a' || reg === 's' && r1 < 0.4) && type === 'garage';
      s.win = wood ? (r2 < 0.5 ? W.PLANKS : W.BOARDS) : r2 < 0.4 ? W.BRICKS : W.PANEL;
      s.wall = wood ? (r2 < 0.5 && r3 < 0.6 && reg !== 'a' ? FALU : pick(WOODS, r3)) : s.win === W.BRICKS ? pick(BRICKS, r3) : pick(PLASTER, r3);
      s.roof = DARK; s.gable = type === 'garage' && r1 < 0.75; s.wmax = 10; s.hmax = 7; s.rise = 0.24; s.eave = 0.25;
      break;
    }
    case 'shed': s.win = m.area > 12 && r3 < 0.5 ? W.SMALL : W.PLANKS; s.wall = r1 < 0.45 && reg !== 'e' && reg !== 'u' ? FALU : pick([[0.45, 0.34, 0.25], [0.55, 0.5, 0.42], [0.35, 0.37, 0.36], WHITE], r2); s.roof = DARK; s.gable = r2 < 0.8; s.wmax = 12; s.hmax = 8; s.rise = 0.26; s.eave = 0.2; break;
    case 'service': s.win = r1 < 0.6 ? W.BRICKS : W.PANEL; s.wall = r1 < 0.6 ? pick(BRICKS, r2) : pick(PLASTER, r2); break;
    case 'barn': s.win = W.PLANKS; s.wall = reg === 'n' || reg === 's' || reg === 'a' ? (r1 < 0.75 ? FALU : pick(WOODS, r2)) : pick([STONE[0], STONE[1], [0.45, 0.36, 0.28]], r2);
      if (reg === 'u' || reg === 'e') s.win = W.BRICKS;
      if (m.area > 700) { s.win = W.METAL; s.wall = pick(PANELS, r2); }
      s.roof = r2 < 0.5 ? SHEET : reg === 'e' || reg === 's' ? TILE : DARK; s.gable = true; s.wmax = 34; s.hmax = 16; s.rise = m.wid > 16 ? 0.2 : 0.34; s.eave = 0.3; break;
    case 'green': s.win = W.GREEN; s.wall = [0.85, 0.92, 0.9]; s.roof = [0.7, 0.8, 0.78]; s.gable = true; s.wmax = 30; s.rise = 0.25; s.eave = 0; break;
    case 'parking': s.win = W.PARKING; s.wall = [0.68, 0.68, 0.66]; s.roof = [0.4, 0.4, 0.41]; break;
    case 'canopy': s.open = true; s.wall = [0.8, 0.8, 0.8]; s.roof = SHEET; break;
    case 'tank': s.win = W.METAL; s.wall = pick([METAL, WHITE, [0.6, 0.62, 0.62]], r1); s.roof = SHEET; break;
    case 'structure': s.wall = [0.6, 0.56, 0.5]; s.roof = [0.46, 0.44, 0.4]; break;
  }
  // Uppgifter om just det här huset (OSM/Overture) går före gissningen
  if (x) {
    if (x[0] === 'g' || x[0] === 'h') { s.gable = true; s.hip = x[0] === 'h'; s.wmax = Math.max(s.wmax, 24); s.hmax = 40; } else if (x[0] === 'f') s.gable = false;
    const mat = x[4], res = type === 'house' || type === 'duplex' || type === 'row' || type === 'cabin';
    if (mat === 'brick') { s.win = res ? W.BRICK : type === 'civic' ? W.CIVICBRICK : type === 'flats' || type === 'office' ? W.FLATBRICK : s.win; if (!x[2]) s.wall = pick(BRICKS, r2); }
    else if (mat === 'wood' && res) s.win = W.WOOD;
    else if (mat === 'glass' && b.h0 > 6) s.win = W.OFFICE;
    else if (mat === 'plaster' || mat === 'concrete') { if (res) s.win = W.HOUSE; else if (s.win === W.FLATBRICK) s.win = W.FLATS; }
    if (x[2]) s.wall = hex(x[2]);
    if (x[3]) s.roof = hex(x[3]);
  }
  return s;
}
const hex = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16) / 255);

// Sätter typ, utseende och höjd på huset
export function design(b, m, env, reg) {
  b.type = classify(b, m, env);
  b.style = styleFor(b.type, b, m, reg);
  if (!b.real || (b.type === 'garage' || b.type === 'garages' || b.type === 'shed') && b.h0 > 6) b.h0 = guessH(b.type, b, m);
  if (b.type === 'canopy' && b.h0 < 2.4) b.h0 = 2.6;
  b.h = b.h0;
}

// ---------------------------------------------------------------------------
// Tak: vinklade hus delas i rektanglar som får varsitt sadeltak (nockarna möts)
// ---------------------------------------------------------------------------
// Minsta omskrivna rektangel: axel u, sträckor a (längs) och b (tvärs, v = (−uz, ux)), fill = fyllnadsgrad
export function mbr(q) {
  const n = q.length >> 1;
  if (n < 3) return null;
  let best = null;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    let ux = q[j * 2] - q[i * 2], uz = q[j * 2 + 1] - q[i * 2 + 1];
    const l = Math.hypot(ux, uz);
    if (l < 0.5) continue;
    ux /= l; uz /= l;
    let a0 = 1e9, a1 = -1e9, b0 = 1e9, b1 = -1e9;
    for (let k = 0; k < n; k++) {
      const a = q[k * 2] * ux + q[k * 2 + 1] * uz, c = -q[k * 2] * uz + q[k * 2 + 1] * ux;
      if (a < a0) a0 = a; if (a > a1) a1 = a; if (c < b0) b0 = c; if (c > b1) b1 = c;
    }
    const area = (a1 - a0) * (b1 - b0);
    if (!best || area < best.area) best = { area, ux, uz, a0, a1, b0, b1 };
  }
  if (!best || best.area <= 0) return null;
  best.fill = Math.abs(area2(q)) / 2 / best.area;
  return best;
}
function area2(q) {
  let a = 0;
  for (let n = q.length >> 1, i = 0, j = n - 1; i < n; j = i++) a += q[j * 2] * q[i * 2 + 1] - q[i * 2] * q[j * 2 + 1];
  return a;
}
// Måtten som classify behöver
export function measure(q) {
  const m = mbr(q);
  if (!m) return { area: Math.abs(area2(q)) / 2, len: 1, wid: 1, fill: 1, n: q.length >> 1 };
  const p = m.a1 - m.a0, r = m.b1 - m.b0;
  return { area: m.fill * m.area, len: Math.max(p, r), wid: Math.min(p, r), fill: m.fill, n: q.length >> 1 };
}
function rectOf(q, minFill) {
  const m = mbr(q);
  if (!m || m.fill < minFill) return null;
  const P = (a, c) => [a * m.ux - c * m.uz, a * m.uz + c * m.ux];
  return m.a1 - m.a0 >= m.b1 - m.b0 ? [...P(m.a0, m.b0), ...P(m.a1, m.b0), ...P(m.a1, m.b1), ...P(m.a0, m.b1)]
    : [...P(m.a1, m.b0), ...P(m.a1, m.b1), ...P(m.a0, m.b1), ...P(m.a0, m.b0)];
}
// Ta bort hörn som ligger (nästan) på en rät linje
function clean(q) {
  const out = [], n = q.length >> 1;
  for (let i = 0; i < n; i++) {
    const h = (i + n - 1) % n, j = (i + 1) % n;
    const ax = q[i * 2] - q[h * 2], az = q[i * 2 + 1] - q[h * 2 + 1], bx = q[j * 2] - q[i * 2], bz = q[j * 2 + 1] - q[i * 2 + 1];
    const la = Math.hypot(ax, az), lb = Math.hypot(bx, bz);
    if (la < 0.05 || Math.abs(ax * bz - az * bx) < 0.12 * la * lb && ax * bx + az * bz > 0) continue;
    out.push(q[i * 2], q[i * 2 + 1]);
  }
  return out;
}
function split(q, out, depth) {
  q = clean(q);
  const n = q.length >> 1;
  if (n < 4) return n === 3 ? false : true;
  const r = rectOf(q, 0.9);
  if (r) { out.push(r); return out.length <= 4; }
  if (depth > 3) return false;
  const sg = Math.sign(area2(q));
  let best = null;
  for (let i = 0; i < n; i++) {
    const h = (i + n - 1) % n, j = (i + 1) % n, x = q[i * 2], z = q[i * 2 + 1];
    if (((x - q[h * 2]) * (q[j * 2 + 1] - z) - (z - q[h * 2 + 1]) * (q[j * 2] - x)) * sg >= 0) continue;   // utåtgående hörn
    for (const o of [h, j]) {
      const dx = x - q[o * 2], dz = z - q[o * 2 + 1], l = Math.hypot(dx, dz) || 1;
      for (let k = 0; k < n; k++) {
        const k2 = (k + 1) % n;
        if (k === i || k2 === i) continue;
        const ex = q[k2 * 2] - q[k * 2], ez = q[k2 * 2 + 1] - q[k * 2 + 1], den = dx * ez - dz * ex;
        if (Math.abs(den) < 1e-6) continue;
        const wx = q[k * 2] - x, wz = q[k * 2 + 1] - z, t = (wx * ez - wz * ex) / den, u = (wx * dz - wz * dx) / den;
        if (t <= 0.001 || u < -0.001 || u > 1.001) continue;
        // Närmaste träffen i den här riktningen är snittet
        let near = true;
        for (let c = 0; c < n && near; c++) {
          const c2 = (c + 1) % n;
          if (c === k || c === i || c2 === i) continue;
          const fx = q[c2 * 2] - q[c * 2], fz = q[c2 * 2 + 1] - q[c * 2 + 1], d2 = dx * fz - dz * fx;
          if (Math.abs(d2) < 1e-6) continue;
          const vx = q[c * 2] - x, vz = q[c * 2 + 1] - z, t2 = (vx * fz - vz * fx) / d2, u2 = (vx * dz - vz * dx) / d2;
          if (t2 > 0.001 && t2 < t - 0.001 && u2 >= 0 && u2 <= 1) near = false;
        }
        if (near && (!best || t * l < best.l)) best = { l: t * l, i, k, x: x + dx * t, z: z + dz * t };
      }
    }
  }
  if (!best) return false;
  const A = [best.x, best.z], B = [];
  for (let k = (best.k + 1) % n; ; k = (k + 1) % n) { A.push(q[k * 2], q[k * 2 + 1]); if (k === best.i) break; }
  for (let k = best.i; ; k = (k + 1) % n) { B.push(q[k * 2], q[k * 2 + 1]); if (k === best.k) break; }
  B.push(best.x, best.z);
  return split(A, out, depth + 1) && split(B, out, depth + 1);
}

// Taket: { parts: [{ r0, r1 (nockens ändar i markplanet), v (tvärs), hw, rise, e0, e1, hip }], rise, p } eller null (platt).
// e0/e1: hur långt nocken går in i en annan del (0 = fri gavel). p = rektangeln när hela huset är en.
export function roofOf(b, sun) {
  const st = b.style;
  if (!st || !st.gable || b.h0 > st.hmax) return null;
  let R = null, whole = null;
  const one = rectOf(b.pts, (b.pts.length >> 1) === 4 ? 0.88 : 0.85);
  if (one) R = [whole = one];
  else {
    if (b.pts.length > 48) return null;
    R = [];
    if (!split(Array.from(b.pts), R, 0) || !R.length) return null;
  }
  const parts = [];
  for (const p of R) {
    const w = Math.hypot(p[4] - p[2], p[5] - p[3]), L = Math.hypot(p[2] - p[0], p[3] - p[1]);
    if (w > st.wmax || (whole && w < 2)) return null;
    if (w < 1.2) continue;                      // burspråk o.d.: inget eget tak
    const ux = (p[2] - p[0]) / L, uz = (p[3] - p[1]) / L;
    const vx = (p[0] - p[6]) / w, vz = (p[1] - p[7]) / w;
    parts.push({ x0: (p[0] + p[6]) / 2, z0: (p[1] + p[7]) / 2, ux, uz, vx, vz, L, hw: w / 2, rise: w * st.rise, e0: 0, e1: 0,
      light: 0.5 + 0.5 * (vx * sun.x + vz * sun.z), area: w * L });
  }
  if (!parts.length) return null;
  parts.sort((a, c) => c.area - a.area);
  for (const a of parts) for (const c of parts) {
    if (a === c || Math.abs(a.ux * c.ux + a.uz * c.uz) > 0.5) continue;
    for (const end of [0, 1]) {
      const d = end ? a.L + 0.4 : -0.4, x = a.x0 + a.ux * d - c.x0, z = a.z0 + a.uz * d - c.z0;
      const s = x * c.ux + z * c.uz, t = x * c.vx + z * c.vz;
      if (s > 0 && s < c.L && Math.abs(t) < c.hw) a[end ? 'e1' : 'e0'] = Math.max(a[end ? 'e1' : 'e0'], Math.min(c.hw, c.hw * a.rise / c.rise));
    }
  }
  return { parts, rise: Math.max(...parts.map((a) => a.rise)), p: whole };
}
