/*
 * terrain.js – Terräng från AWS Terrain Tiles (Terrarium-PNG) uppdelad i chunks med LOD.
 *
 * - Varje chunk = en kart-tile. Höjddatat avkodas till ett rutnät 33×33.
 * - Quadtree: marken delas upp i tiles av olika storlek. Nära fordonet används små tiles (z15),
 *   och för varje fördubbling av avståndet en zoomnivå grövre. Därför kan man se 10–40 km bort med
 *   ungefär lika många chunks som en sikt på 2 km. Kanter mellan nivåer döljs med "kjolar" (skirts).
 * - Medan en ny chunk laddas visas dess förälder (eller barn) i stället, så att det aldrig blir hål.
 * - Chunks som inte längre behövs tas bort och minnet frigörs med dispose().
 * - Belysning bakas in i vertexfärgerna, så materialet är billigaste möjliga (MeshBasicMaterial).
 */
import * as THREE from '../../lib/three/three.module.js';
import { geo, EARTH_C } from './geo.js';
import { work } from './work.js';
import { decodeTerrarium } from './demdecode.js';
import { addHeadlight } from './headlight.js';
import { buildRoadGeometry, groupDrop, sampleTri, bridgeDeckAt, bridgeHalfWidth, deckEdge, crossBridges, footTouch, drawsRoad, railCuts, roadWidth, bridgeGroups, groupDeckAt, deckHeightAt } from './roadmesh.js';
const smooth01 = (t) => t * t * (3 - 2 * t);
// Fri höjd (m) från marken till körbanan på en bro över en väg (per vägklass), och största lutning på
// rampen upp dit. 0 motorväg … 6 skogsbilväg, 7 gång/cykel, 8 järnväg, 9 infart.
const UNDER_CLEAR = [5.8, 5.8, 5.8, 5.8, 5.6, 5.4, 5, 4, 6.8, 5];
const UNDER_SLOPE = 0.07;
const UNDER_FREE = 5;     // m: minsta fria höjd under ett brodäck på land (U-botten, levelUnder)
// Gångbroar går upp med trappor/hiss vid ändarna: brant, och de förlängs aldrig utanför sin egen längd
const underSlope = (code) => ((code & 15) === 7 ? 0.5 : UNDER_SLOPE);
// Så långt (m) en bro högst förlängs åt varje håll (bank/landfäste som höjddatan missat). Förr upp till
// 25 + 90 m – broarna började då långt före den verkliga bron.
const BRIDGE_EXT = 25;
// Sluttar marken brant ned mot brons ände (höjddatan har bron/dalen bredare än OSM-linjen, eller OSM-linjen
// slutar för tidigt) flyttas änden ut till där sluttningen börjar: brantare än BRIDGE_DIP, högst BRIDGE_CLIMB m
const BRIDGE_DIP = 0.03, BRIDGE_CLIMB = 60, BRIDGE_IN = 3;
const FLAT_DIP = 1.2;         // m: så djup svacka under en bro krävs (vatten, en väg i skärning) om inget annat kräver bron

const G = 33;                                 // höjdpunkter per sida i det avkodade rutnätet (grövre nivåer)
const GF = 65;                                // … på finaste nivån (z15: ~10 m mellan punkterna, nära fordonet)
// Kvalitet Hög: z15 avkodas tätare (cfg.fineGrid = 129, ~5 m). Mapterhorns z15-bilder har ~1,3 m per pixel
// (Lantmäteriets laserdata), så detaljerna finns redan i bilderna – det kostar inga fler nedladdningar.
const ULTRA_DIST = 350;                        // m: inom detta avstånd får rutorna hela det täta rutnätet (cfg.fineRes)
const DEM_WORKERS = 2;                        // trådar som hämtar och avkodar höjdbilder
const FINE_DIST = 1000;                         // m: inom detta avstånd används finaste höjdrutnätet
const NEAR_TEX = 400;                           // m: inom detta avstånd får alla rutor skarpaste flygbilden
const SUN = new THREE.Vector3(0.35, 0.85, 0.4).normalize();
const SUN_FLAT = SUN.y;                       // ljus på helt plan mark
const MAX_LOADS = 10;                         // samtidiga nedladdningar
const MAX_IMG = 8;                            // samtidiga bildtiles (flyg-/kartbilder)
const IMAGERY_MAX_Z = 13;                     // Sentinel-2 har ~10 m upplösning, z13 räcker
const HIRES_MAX_Z = 19;                       // Lantmäteriet 0,16 m ≈ z19 (Bing/Esri har inget skarpare än z18)
const WAIT_GREEN = [0.4, 0.53, 0.28], WAIT_WATER = [0.33, 0.5, 0.66];   // mark innan bilderna laddats
const STREET_MAX_Z = 18;                      // kartan (Lantmäteriet/OSM) finns till z18
const ROAD_Z = 14;                             // vägarna ritas som egen geometri på chunks från z14 (~2–5 km)
const MARK_Z = 15;                             // filmarkeringar bara närmast
const BRIDGE_Z = 15;                           // broar bara på närmaste nivån (~1–2 km): i storstäder kostar broarna längre bort för mycket
const MAX_Z = 15;                             // finaste höjddata (Terrarium) och minsta chunk
const MIN_Z = 3;
const BASE_Z = 9;                              // baslagret: grova rutor (~45 km) som alltid fyller hål i marken

export class Terrain {
  constructor(scene) {
    this.group = new THREE.Group();
    scene.add(this.group);
    this.data = new Map();      // "z/x/y" -> höjddata { z, tx, ty, h, water, min, max, state, used }
    this.chunks = new Map();    // "z/x/y" -> { mesh, res, z, dirty, hiddenSince, texKey }
    this.textures = new Map();  // "z/x/y" -> { tex, mat, state, refs }
    this.loadQueue = [];
    this.loading = 0;
    this.imgQueue = [];         // bildtiles som väntar, närmast/framför fordonet först
    this.imgLoading = 0;
    this.motion = { x: 0, z: 0, v: 0 };   // fordonets färdriktning (enhetsvektor) och fart
    this.buildQueue = [];
    this.bridgeJobs = [];       // broarnas geometri: byggs en per bildruta, aldrig samtidigt med annat tungt
    this.texReady = [];         // färdiga texturer som väntar på att tas i bruk (inom tidsbudgeten, work.js)
    this.decodeQueue = [];      // nedladdade höjdbilder som väntar på avkodning (inom tidsbudgeten)
    this.ghosts = [];           // gamla rutor som ligger kvar under en ny ruta medan den tonas in
    this.fades = [];            // rutor som tonas in
    this.z = MAX_Z;            // finaste zoomnivå (närmast fordonet)
    this.shownZ = MAX_Z;       // (för byggnadernas cache av markhöjd)
    // lods = rutnät för z15-chunks på 0/1/2+ tiles avstånd, farRes = rutnät för grövre chunks,
    // split = hur tidigt en tile delas (större = mer detaljer längre bort), view = siktavstånd i meter,
    // texLevels/farTex = flygbildsnivå (2^nivå × 2^nivå bildtiles per chunk) nära resp. längre bort.
    this.cfg = { lods: [16, 8, 8], farRes: 8, split: 2, view: 10000, photo: true, texLevels: [2, 1, 0], farTex: 0, aniso: 1, maxTex: 2048, source: 'hires', fineGrid: GF, fineRes: true, leadMul: 1 };
    this.leaves = [];          // chunks som ska visas enligt senaste planeringen
    this.visDirty = false;
    this.D = 10000;            // aktuellt siktavstånd (meter)
    this.matColor = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide });
    // Vattenyta över sjöar och hav: genomskinligt blå, i nivå med vattnet i höjddatan (sjöar är helt plana
    // i Lantmäteriets höjdmodell). Stranden blir rätt av sig själv: där marken är högre än vattnet döljs ytan.
    this.waterColor = new THREE.Color(0.16, 0.42, 0.62);
    this.matWater = new THREE.MeshBasicMaterial({ color: this.waterColor.clone(), transparent: true, opacity: 0.42,
      depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -8 });
    // Vägar: halvgenomskinlig asfalt (flygbildens detaljer anas). Stencil: varje pixel får vägfärg
    // högst en gång per bildruta, så att korsningar (överlappande band) inte blir mörkare.
    // DoubleSide: vägbandens trianglar vänder nedåt (sågs bara underifrån)
    this.matRoad = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.82, depthWrite: false, side: THREE.DoubleSide,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -6,
      stencilWrite: true, stencilRef: 1, stencilFunc: THREE.NotEqualStencilFunc, stencilZPass: THREE.ReplaceStencilOp });
    this.matMark = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.85, depthWrite: false, side: THREE.DoubleSide,
      polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -10 });
    this.matBridge = new THREE.MeshBasicMaterial({ vertexColors: true });
    addHeadlight(this.matColor, 'ground'); addHeadlight(this.matRoad, 'cut'); addHeadlight(this.matMark, 'cut'); addHeadlight(this.matBridge);
    this.waterData = new Map(); // z14-vägruta "x/y" -> vattenytor från OSM (följer med vägrutan)
    this.passData = new Map();     // z14-vägruta -> korta vägportar (tunnels.js: öppning i husen över)
    this.tunnelData = new Map();   // z14-vägruta "x/y" -> tunnlarna (tunnels.js)
    this.roadData = new Map();  // z14-vägruta "x/y" -> vägar (när de laddats)
    this.bridgeCache = new Map();   // z14-vägruta -> { t, list } (broarnas däck för fysiken)
    this.tint = new THREE.Color(1, 1, 1);   // dygnsrytmen: ljuset (månsken på natten)
    this.lastPlan = 0;
    this.stats = { chunks: 0, tris: 0 };
    // Höjdbilderna hämtas och avkodas i egna trådar (demworker.js). Saknar webbläsaren stöd görs det här.
    this.demJobs = new Map();   // id -> d
    this.demId = 0;
    this.workers = null;
    try {
      if (typeof OffscreenCanvas !== 'undefined' && typeof createImageBitmap !== 'undefined') {
        const url = new URL('./demworker.js' + new URL(import.meta.url).search, import.meta.url);
        this.workers = [];
        for (let i = 0; i < DEM_WORKERS; i++) {
          const w = new Worker(url, { type: 'module' });
          w.onmessage = (ev) => this.onDem(ev.data);
          w.onerror = () => this.dropWorkers();
          this.workers.push(w);
        }
      }
    } catch (e) { this.workers = null; }
    // Delad canvas för avkodning av PNG (reserv utan Worker)
    this.canvas = document.createElement('canvas');
    this.canvas.width = this.canvas.height = 256;
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
  }

  // Byt kvalitet/utseende: alla chunks byggs om
  configure(cfg) {
    const oldGrid = this.cfg.fineGrid, oldNear = this.nearRes();
    Object.assign(this.cfg, cfg);
    this.resetBridges(oldNear);
    // Annat rutnät på finaste nivån: hämta om den (rutorna syns kvar tills de nya är klara)
    if (this.cfg.fineGrid !== oldGrid) {
      for (const [k, d] of Array.from(this.data)) if (d.z >= MAX_Z) this.data.delete(k);
      this.loadQueue = this.loadQueue.filter((d) => d.z < MAX_Z);
      this.hcache = null;
    }
    for (const ch of this.chunks.values()) ch.dirty = true;
  }

  // Ändringar som inte kräver att rutorna byggs om (siktavstånd, extremsikt, övertoningar, filtrering
  // av nya texturer) – används av den automatiska kvaliteten
  tune(cfg) {
    const oldNear = this.nearRes();
    Object.assign(this.cfg, cfg);
    this.resetBridges(oldNear);
  }

  gridOf(z) { return z >= MAX_Z ? this.cfg.fineGrid || GF : G; }

  // Rutnätet på rutorna närmast fordonet (där man kör). Broarnas ändar räknas på samma trianglar,
  // annars kan däcket sluta en bit ovanför eller under marken man faktiskt kör på.
  nearRes() {
    const c = this.cfg;
    if (c.fineRes && c.fineGrid > GF) return c.fineGrid - 1;
    return GF - 1;
  }

  // Ny täthet närmast: broarnas ändar räknas om
  resetBridges(old) {
    if (this.nearRes() === old) return;
    this.bridgeExtCache = null;
    this.bridgeRawCache = null;
    this.bridgeCache.clear();
    this.fineGen = (this.fineGen || 0) + 1;
  }

  // Rensa allt (t.ex. ny startplats)
  clear() {
    if (this.base) { for (const b of this.base.values()) this.disposeBase(b); this.base.clear(); }
    for (const key of Array.from(this.chunks.keys())) this.disposeChunk(key);
    for (const g of this.ghosts) this.disposeObj(g);
    this.ghosts.length = 0; this.fades.length = 0;
    for (const t of this.textures.values()) { if (t.tex) t.tex.dispose(); if (t.mat) t.mat.dispose(); }
    this.textures.clear();
    for (const r of this.texReady) r[2].dispose();
    this.texReady.length = 0;
    this.decodeQueue.length = 0;
    this.bridgeJobs.length = 0;
    this.brPrep = null; this.levelCur = null;
    this.data.clear();
    this.loadQueue.length = 0;
    this.buildQueue.length = 0;
    this.imgQueue.length = 0;
  }

  // Fordonets hastighet: det som ligger framför fordonet laddas först
  setMotion(vx, vz) {
    const v = Math.hypot(vx, vz), m = this.motion;
    m.v = v;
    if (v > 1) { m.x = vx / v; m.z = vz / v; } else { m.x = m.z = 0; }
  }

  // Prioritet (lägre = tidigare): avstånd, men det som ligger framför fordonet räknas som närmare
  // och det bakom som längre bort. I hög fart blir framåtviktningen starkare.
  prioAt(px, pz, cx, cz, agl) {
    const dx = cx - px, dz = cz - pz, d = Math.hypot(dx, dz);
    const m = this.motion, f = (dx * m.x + dz * m.z);
    const k = Math.min(0.7, 0.3 + m.v / 150);
    return Math.hypot(Math.max(0, d - k * f), agl);
  }

  // Flytande origo: flytta alla meshar
  shift(dx, dz) {
    if (this.levelCur) { this.queueLevel(this.levelCur.d); this.levelCur = null; }     // räknas om från det nya origot
    this.bridgeCache.clear();   // broarnas koordinater gäller det gamla origot
    for (const j of this.bridgeJobs) j.O = { x: j.O.x - dx, z: j.O.z - dz };
    for (const ch of [...this.chunks.values(), ...this.ghosts, ...(this.base ? this.base.values() : [])]) {
      if (!ch.mesh) continue;
      ch.mesh.position.x -= dx; ch.mesh.position.z -= dz;
      ch.mesh.updateMatrix();      // matrixAutoUpdate är av – utan detta ritas marken kvar på gamla stället
    }
  }

  // Dygnsrytm: alla markmaterial (och taken, som delar dem) får ljusets färg
  setTint(c) {
    this.tint.copy(c);
    this.matColor.color.copy(c);
    this.matWater.color.copy(this.waterColor).multiply(c);
    this.matRoad.color.copy(c); this.matMark.color.copy(c); this.matBridge.color.copy(c);
    for (const t of this.textures.values()) if (t.mat) t.mat.color.copy(c);
    if (this.base) for (const b of this.base.values()) if (b.mesh) b.mesh.material.color.copy(c);
  }

  // Synligt avstånd (används för dimma och kamerans far-plan). Högt upp ser man längre.
  viewDistance() { return this.D; }

  // ---------------------------------------------------------------------------
  // Huvuduppdatering – körs varje bildruta, planeringen 4 ggr/s
  // ---------------------------------------------------------------------------
  update(pos, camera, vehicle, agl, speed, now) {
    if (now - this.lastPlan > 250) {
      this.lastPlan = now;
      this.plan(pos, agl, now, speed);
    }
    this.pumpLoads();
    this.pumpImages();
    this.stepBase();
    this.stepFades(performance.now());
    // Tyngre jobb inom bildrutans tidsbudget (work.js). Högst ETT jobb per bildruta får gå över budgeten
    // (turas om mellan avkodning, bygge och textur), så att svaga enheter (TV-boxar) aldrig får flera
    // tunga jobb i samma bildruta – det var de som gav hack.
    const turn = this._turn = ((this._turn || 0) + 1) % 3;
    let heavy = 0;
    const may = (q) => work.ok() || (!heavy && (q === turn || !this.queueFor(turn)));   // turn 2: ingen avkodning/bygge över budgeten
    while (this.decodeQueue.length && may(0)) {
      const [d, img, m] = this.decodeQueue.shift();
      if (this.data.get(d.key) !== d) continue;
      heavy++;
      try {
        if (m) { d.h = m.h; d.water = m.water; d.min = m.min; d.max = m.max; d.G = Math.round(Math.sqrt(m.h.length)); }
        else this.decode(d, img);
        d.state = 'ok'; d.synthetic = false; d.ver = (d.ver || 0) + 1; d.leveled = false; if (d.z === MAX_Z) this.queueLevel(d); this.stitch(d);
        if (d.z === MAX_Z) this.fineGen = (this.fineGen || 0) + 1;   // grovt uträknade broar räknas om
        const ch = this.chunks.get(d.key);
        if (ch) ch.dirty = true;
        if (d.redo) this.redoData(d);
      } catch (e) { console.warn('Avkodning misslyckades', d.key, e); this.failed(d); }
    }
    let n = 0;
    while (this.buildQueue.length && n < 8 && may(1)) {
      const job = this.buildQueue.shift();
      const d = this.data.get(job.key);
      if (!d || d.state !== 'ok') continue;
      const ch = this.chunks.get(job.key);
      if (ch && ch.res === job.res && ch.lvl === job.lvl && !ch.dirty && ch.sig === job.conf.sig) continue;
      this.buildChunk(d, job.res, job.lvl, job.conf);
      n++; heavy++;
    }
    // En ny textur per bildruta: uppladdningen sker när den ritas och räknas inte av work.ok()
    // (alltid en per bildruta: annars hinner rutor byggas med grön mark i väntan på bilden)
    if (this.texReady.length) this.activateTexture(...this.texReady.shift());
    // Broar (storstäder har hundratals): högst en per bildruta, bara när inget annat tungt gjorts
    while (this.bridgeJobs.length && !heavy && (work.ok() || turn === 2)) {
      const j = this.bridgeJobs.shift(), ch = this.chunks.get(j.d.key);
      if (!ch || ch.mesh !== j.mesh) continue;
      if (!this.runBridgeJob(j)) this.bridgeJobs.unshift(j);    // inte klar: fortsätt nästa bildruta
      heavy++;
    }
    if (this.levelCur && !heavy && (work.ok() || turn === 2)) {
      // Utjämningen under broar: högst ~3 ms per bildruta
      const { d, g } = this.levelCur, end = performance.now() + 3;
      let q;
      do q = g.next(); while (!q.done && performance.now() < end);
      if (q.done) {
        this.levelCur = null;
        if (q.value) { this.stitch(d); const ch = this.chunks.get(d.key); if (ch) ch.dirty = true; }
      }
      heavy++;
    } else if (!this.levelCur && this.levelQ && this.levelQ.size && !heavy && (work.ok() || turn === 2)) {
      const d = this.levelQ.values().next().value, rx = d.tx >> 1, ry = d.ty >> 1;
      this.levelQ.delete(d);
      // Broarnas förlängningar räknas först i kön (prepBridges) – annars görs de här i ett svep
      if (this.roadData.has(rx + '/' + ry) && !(this.bridgeListCache && this.bridgeListCache.has(rx + '/' + ry))) { this.listQuick(rx, ry); this.levelQ.add(d); }
      else if (this.data.get(d.key) === d && d.state === 'ok' && !d.synthetic) this.levelCur = { d, g: this.levelUnder(d) };
      heavy++;
    }
    // Broarnas uträkning för nya vägrutor (förlängning, korsningar, ramper): i små bitar, högst ~3 ms per bildruta
    // (minst var fjärde bildruta även när annat tar hela budgeten – annars kommer broarna aldrig fram)
    if (this.brPrep && (this.brPrep.list.length || this.brPrep.cur)) {
      const late = (this._brSkip = (this._brSkip || 0) + 1) >= 4;
      if (work.ok() || late) { this._brSkip = 0; this.stepBrPrep(performance.now() + 3); }
    }
    if (n || this.visDirty) this.updateVisibility();
    // Frigör texturer som laddats klart men inte längre används
    if (now - (this.lastTexGc || 0) > 3000) {
      this.lastTexGc = now;
      for (const [k, t] of Array.from(this.textures)) {
        if (t.refs <= 0 && t.state !== 'loading' && now - t.born > 20000) {
          if (t.tex) { t.tex.dispose(); t.mat.dispose(); }
          this.textures.delete(k);
        }
      }
    }
  }

  // Är marken under punkten färdigbyggd på finaste nivån? (för att placera fordonet)
  ready(pos) {
    const c = geo.worldToTile(MAX_Z, pos.x, pos.z);
    const ch = this.chunks.get(MAX_Z + '/' + c.tx + '/' + c.ty);
    return !!ch && ch.mesh.visible;
  }

  // Avstånd från fordonet till en tile (vågrätt avstånd till rektangeln, kombinerat med höjden)
  tileDist(z, tx, ty, pos, agl) {
    const o = geo.tileOrigin(z, tx, ty), s = geo.tileSize(z);
    const dx = Math.max(o.x - pos.x, 0, pos.x - (o.x + s));
    const dz = Math.max(o.z - pos.z, 0, pos.z - (o.z + s));
    return Math.hypot(dx, dz, agl);
  }

  plan(pos, agl, now, speed = 0) {
    this.lastPos = { x: pos.x, z: pos.z, agl };
    const cfg = this.cfg;
    // Extremläge: högt upp (från ~1 km, fullt vid 5 km) och i hög fart ser man ända till horisonten,
    // men med grövre rutor – färre och större rutor som var och en bara behöver en bild och ett
    // höjdrutnät. e = 0 (vanligt) … 1 (fullt extremläge).
    const e = cfg.extreme ? Math.max(clamp((agl - 1000) / 4000, 0, 1), clamp((speed - 120) / 200, 0, 1) * 0.6) : 0;
    this.extreme = e;
    const S = Math.max(1.1, cfg.split * (1 - 0.55 * e));
    // Siktavstånd: inställningen, men högt upp minst ~4 × höjden. I extremläget upp till horisonten
    // (√(2·R·h), ~320 km på 8 km höjd), högst 450 km.
    const horizon = Math.sqrt(2 * 6371000 * Math.max(0, agl));
    const D = Math.min(cfg.extreme ? 450000 * (cfg.extMul || 1) : 300000, Math.max(cfg.view, agl * 4, e * horizon));
    this.D = D;
    // Rotnivå: tiles som är minst halva siktavståndet stora
    let zr = MAX_Z;
    while (zr > MIN_Z && geo.tileSize(zr) < D / 2) zr--;
    const leaves = [];
    const n0 = 1 << zr, rc = geo.worldToTile(zr, pos.x, pos.z);
    const k = Math.ceil(D / geo.tileSize(zr)) + 1;
    const visit = (z, tx, ty, dist) => {
      if (z < MAX_Z && dist < S * geo.tileSize(z)) {
        for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) {
          const cx = tx * 2 + i, cy = ty * 2 + j, cd = this.tileDist(z + 1, cx, cy, pos, agl);
          if (cd <= D) visit(z + 1, cx, cy, cd);
        }
      } else leaves.push({ z, tx, ty, dist });
    };
    for (let ty = rc.ty - k; ty <= rc.ty + k; ty++) {
      for (let tx = rc.tx - k; tx <= rc.tx + k; tx++) {
        if (tx < 0 || ty < 0 || tx >= n0 || ty >= n0) continue;
        const d = this.tileDist(zr, tx, ty, pos, agl);
        if (d <= D) visit(zr, tx, ty, d);
      }
    }

    // Upplösning och flygbildsnivå per chunk
    const fc = geo.worldToTile(MAX_Z, pos.x, pos.z);
    const want = new Set(), jobs = [];
    const lead = Math.min(400, 80 + Math.abs(speed) * 5) * (cfg.leadMul ?? 1);    // m: ~5 s framåt, minst 80 m (mindre vid lagg)
    const leafMap = new Map();
    for (const L of leaves) {
      const key = L.z + '/' + L.tx + '/' + L.ty;
      let res, lvl;
      if (L.z === MAX_Z) {
        const ring = Math.max(Math.abs(L.tx - fc.tx), Math.abs(L.ty - fc.ty));
        res = cfg.lods[Math.min(ring, cfg.lods.length - 1)];
        // Närmaste kilometern (nära marken): alltid fullt rutnät, så att marken under bilen inte
        // ändrar form när man rör sig mellan LOD-ringarna
        if (L.dist < FINE_DIST) res = GF - 1;   // ~10 m mellan punkterna: plan botten under broar får plats
        // Allra närmast (Hög, och inte nedtrappat av den automatiska kvaliteten): hela det täta rutnätet
        if (cfg.fineRes && cfg.fineGrid > GF && L.dist < ULTRA_DIST) res = cfg.fineGrid - 1;
        // Rutor man snart kan köra/flyga in i får också skarpaste flygbilden direkt – inte först när
        // man passerat gränsen (då syns en tydlig skarv mellan rutorna)
        lvl = cfg.texLevels[Math.min(ring, cfg.texLevels.length - 1)];
        if (L.dist < NEAR_TEX) lvl = cfg.texLevels[0];
      } else {
        res = cfg.farRes;
        lvl = cfg.farTex;
      }
      // Högt upp (eller långt bort) syns inte detaljerna: begränsa flygbildsnivån efter avståndet så att
      // en bildpixel blir ungefär 6 mm per meter avstånd. På 200 m höjd räcker då halva upplösningen,
      // på 400 m den lägsta – det sparar 4–16 bildtiles per ruta och marken laddar mycket snabbare.
      // Grannrutor räknas som närmare än de är (försprång efter farten), så att den skarpa bilden hinner
      // laddas innan man kommer dit – annars syns den lägre nivån ända tills man nästan är vid gränsen.
      if (lvl > 0) {
        const mpp = geo.tileSize(L.z) / 256;
        const hd = Math.sqrt(Math.max(0, L.dist * L.dist - agl * agl));
        const ed = Math.hypot(Math.max(0, hd - lead), agl);
        lvl = Math.min(lvl, Math.max(0, Math.round(Math.log2(mpp / (ed * 0.006 + 0.01)))));
      }
      // Aldrig tätare än höjddatan (t.ex. rutor som laddades innan rutnätet byttes)
      const d0 = this.data.get(key);
      if (d0 && d0.state === 'ok' && d0.h) res = Math.min(res, d0.G - 1);
      L.key = key; L.res = res; L.lvl = lvl;
      want.add(key);
      leafMap.set(key, L);
    }
    for (const L of leaves) {
      const key = L.key, res = L.res, lvl = L.lvl;
      let d = this.data.get(key);
      if (!d) d = this.requestData(L.z, L.tx, L.ty);
      d.used = now;
      { const o = geo.tileOrigin(L.z, L.tx, L.ty), hs = geo.tileSize(L.z) / 2;
        d.prio = Math.min(L.dist + hs, this.prioAt(pos.x, pos.z, o.x + hs, o.z + hs, agl)); }
      if ((d.state === 'err' || d.synthetic) && d.retryAt && performance.now() > d.retryAt && !this.loadQueue.includes(d)) {
        d.retryAt = 0;
        if (!d.synthetic) d.state = 'queued';
        this.loadQueue.push(d);
      }
      if (d.state !== 'ok') continue;
      const conf = this.conformFor(L, leafMap);
      const ch = this.chunks.get(key);
      // Brofästen byggda på grövre data: bygg om först när det som saknades har kommit (inte på tid –
      // en chunk med många broar tar 100–400 ms att bygga)
      if (ch && ch.deckWait && performance.now() > ch.deckRetry) {
        ch.deckRetry = performance.now() + 1000;
        if (this.missArrived(ch.deckWait)) ch.dirty = true;
      }
      if (!ch || ch.res !== res || ch.lvl !== lvl || ch.dirty || ch.sig !== conf.sig) jobs.push({ key, res, lvl, conf, prio: L.dist });
    }
    jobs.sort((a, b) => a.prio - b.prio);
    this.buildQueue = jobs;
    this.leaves = leaves;
    this.want = want;
    this.planBase(pos, now);
    this.updateVisibility();

    // Släng nedladdningar som inte längre behövs och sortera kön (närmast först)
    this.loadQueue = this.loadQueue.filter((d) => {
      if (want.has(d.key) || d.keep) return true;
      this.data.delete(d.key);
      return false;
    });
    this.loadQueue.sort((a, b) => a.prio - b.prio);
    // Bildtiles: släng de som ingen chunk längre väntar på, sortera resten efter läget nu
    const need = new Set();
    for (const ch of this.chunks.values()) { if (ch.waitTex) need.add(ch.waitTex); if (ch.waitLow) need.add(ch.waitLow); }
    for (const [k, t] of Array.from(this.textures)) {
      if (t.state === 'loading' && t.queued && !need.has(k) && now - t.born > 1500) this.textures.delete(k);
    }
    this.imgQueue = this.imgQueue.filter((q) => this.textures.get(q.key) === q.t);
    for (const q of this.imgQueue) {
      const o = geo.tileOrigin(q.z, q.x, q.y), hs = geo.tileSize(q.z) / 2;
      q.prio = q.t.base ? 0 : this.prioAt(pos.x, pos.z, o.x + hs, o.z + hs, agl) * (1 + 0.75 * q.lvl);
    }
    this.imgQueue.sort((a, b) => a.prio - b.prio);
    // Begränsa minnet för höjddata (LRU). Ett höjdrutnät är bara ~5 kB.
    if (this.data.size > 1200) {
      const arr = Array.from(this.data.values()).filter((d) => d.state !== 'loading' && !want.has(d.key));
      arr.sort((a, b) => a.used - b.used);
      for (let i = 0; i < arr.length && this.data.size > 1000; i++) this.data.delete(arr[i].key);
    }
  }

  // Baslager: grova rutor (BASE_Z, en enda flygbild och ett glest höjdrutnät var) runt och framför fordonet.
  // De hämtas först av allt och ritas före och under all annan mark utan djup, så att de bara syns där
  // de vanliga rutorna inte hunnit laddas – även i extrem fart och höjd ser man direkt hur marken ser ut.
  planBase(pos, now) {
    if (!this.base) this.base = new Map();
    const keys = new Set(), n = 1 << BASE_Z, m = this.motion;
    const add = (x, z, r) => {
      const t = geo.worldToTile(BASE_Z, x, z);
      for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) {
        const tx = t.tx + i, ty = t.ty + j;
        if (tx >= 0 && ty >= 0 && tx < n && ty < n) keys.add(BASE_Z + '/' + tx + '/' + ty);
      }
    };
    add(pos.x, pos.z, 1);
    if (m.v > 50) for (const sec of [3, 6, 10]) add(pos.x + m.x * m.v * sec, pos.z + m.z * m.v * sec, 0);
    const P = this.cfg.source === 'street' ? 'm' : 'h', photo = this.cfg.photo && (this.cfg.source === 'hires' || this.cfg.source === 'street');
    for (const key of keys) {
      const [, tx, ty] = key.split('/').map(Number);
      let d = this.data.get(key);
      if (!d) d = this.requestData(BASE_Z, tx, ty);
      d.used = now; d.prio = 0;
      this.want.add(key);
      let b = this.base.get(key);
      if (!b) this.base.set(key, b = { mesh: null, tex: null, wantTex: photo ? P + '0/' + key : null });
      if (b.wantTex) this.getTexture(b.wantTex).base = true;
    }
    for (const [key, b] of Array.from(this.base)) if (!keys.has(key)) { this.disposeBase(b); this.base.delete(key); }
  }

  // Täcker en basruta med flygbild rutan (z, tx, ty)?
  baseHasTex(z, tx, ty) {
    if (!this.base || z < BASE_Z) return false;
    const sh = z - BASE_Z, b = this.base.get(BASE_Z + '/' + (tx >> sh) + '/' + (ty >> sh));
    return !!(b && b.mesh && b.tex);
  }

  // En basruta per bildruta: byggs när höjddatan finns, och igen när flygbilden kommit
  stepBase() {
    if (!this.base) return;
    for (const [key, b] of this.base) {
      if (b.mesh && (b.tex || !b.wantTex || !this.textures.has(b.wantTex) || this.textures.get(b.wantTex).state !== 'ok')) continue;
      const d = this.data.get(key);
      if (!d || d.state !== 'ok' || !d.h) continue;
      this.buildBase(b, d);
      return;
    }
  }

  buildBase(b, d) {
    this.disposeBase(b);
    const t = b.wantTex ? this.textures.get(b.wantTex) : null, photo = !!(t && t.state === 'ok');
    const R = 16, n = R + 1, size = geo.tileSize(d.z), cell = size / R, DG = d.G, st = (DG - 1) / R;
    const pos = new Float32Array(n * n * 3), uv = new Float32Array(n * n * 2), col = new Float32Array(n * n * 3);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const k = j * n + i, gi = Math.round(i * st), gj = Math.round(j * st), g = gj * DG + gi;
      // Lägsta höjden runt punkten minus en marginal: det glesa nätet får aldrig ligga ovanför den riktiga
      // marken (då syns det som ett tak över himlen i kuperad terräng) – det ska bara synas i hål
      let lo = Infinity;
      const r = Math.ceil(st);
      for (let jj = Math.max(0, gj - r); jj <= Math.min(DG - 1, gj + r); jj++) for (let ii = Math.max(0, gi - r); ii <= Math.min(DG - 1, gi + r); ii++) lo = Math.min(lo, d.h[jj * DG + ii]);
      pos[k * 3] = i * cell; pos[k * 3 + 1] = lo - 40; pos[k * 3 + 2] = j * cell;
      uv[k * 2] = i / R; uv[k * 2 + 1] = 1 - j / R;
      const c = d.water && d.water[g] === 1 ? WAIT_WATER : WAIT_GREEN;
      col[k * 3] = c[0]; col[k * 3 + 1] = c[1]; col[k * 3 + 2] = c[2];
    }
    const idx = new Uint16Array(R * R * 6);
    let p = 0;
    for (let j = 0; j < R; j++) for (let i = 0; i < R; i++) {
      const a = j * n + i, bb = a + 1, c = a + n, dd = c + 1;
      idx[p++] = a; idx[p++] = c; idx[p++] = bb; idx[p++] = bb; idx[p++] = c; idx[p++] = dd;
    }
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    if (photo) geom.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    else geom.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geom.setIndex(new THREE.BufferAttribute(idx, 1));
    geom.computeBoundingSphere();
    const mat = new THREE.MeshBasicMaterial(photo ? { map: t.tex } : { vertexColors: true });
    mat.depthWrite = false;                 // all annan mark ritas ovanpå
    mat.color.copy(this.tint);
    const mesh = new THREE.Mesh(geom, mat);
    mesh.renderOrder = -10;
    const o = geo.tileOrigin(d.z, d.tx, d.ty);
    mesh.position.set(o.x, 0, o.z);
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    if (photo) t.refs++;
    b.mesh = mesh; b.tex = photo ? b.wantTex : null;
    this.group.add(mesh);
  }

  disposeBase(b) {
    if (!b.mesh) return;
    this.group.remove(b.mesh);
    b.mesh.geometry.dispose(); b.mesh.material.dispose();
    if (b.tex) { const t = this.textures.get(b.tex); if (t) t.refs--; }
    b.mesh = null; b.tex = null;
  }

  // Kanter mot grövre grannar (lägre zoomnivå eller glesare rutnät): kantpunkterna läggs exakt på
  // grannens kant, annars blir det ett trappsteg (upp till några meter) längs en rak linje.
  conformFor(L, leafMap) {
    const sides = [[1, 0], [-1, 0], [0, 1], [0, -1]];   // öster, väster, söder, norr
    const list = [];
    let sig = '';
    const sp = geo.tileSize(L.z) / L.res;
    for (let e = 0; e < 4; e++) {
      const [dx, dy] = sides[e];
      for (let zz = L.z, sh = 0; zz >= MIN_Z; zz--, sh++) {
        const nk = zz + '/' + ((L.tx + dx) >> sh) + '/' + ((L.ty + dy) >> sh);
        const N = leafMap.get(nk);
        if (!N) continue;
        if (geo.tileSize(N.z) / N.res > sp * 1.001) {
          const nd = this.data.get(nk);
          if (nd && nd.state === 'ok' && nd.h) {
            list.push({ e, nd, nz: N.z, ntx: (L.tx + dx) >> sh, nty: (L.ty + dy) >> sh, nres: N.res });
            sig += e + nk + '@' + N.res + 'v' + (nd.ver || 0) + ';';
          } else sig += e + nk + '?;';
        }
        break;
      }
    }
    return { list, sig };
  }

  // Vilka chunks som syns: önskade chunks som är byggda, annars närmaste byggda förälder eller
  // de byggda barnen. Allt annat tas bort.
  updateVisibility() {
    this.visDirty = false;
    const show = new Set();
    for (const L of this.leaves) {
      const own = this.chunks.get(L.key);
      if (own) {
        // Ny, större ruta utan bild än (rutor har slagits ihop): visa de mindre rutorna med bild så länge
        // de täcker hela rutan, i stället för egenritade färger
        if (this.cfg.photo && !own.texKey) {
          const kids = []; let area = 0;
          for (const [k, ch] of this.chunks) {
            if (ch.z <= L.z || !ch.texKey) continue;
            const sh = ch.z - L.z;
            if ((ch.tx >> sh) === L.tx && (ch.ty >> sh) === L.ty) { kids.push(k); area += 1 / (1 << (2 * sh)); }
          }
          // Räkna bara bort överlapp: en ruta vars förälder också finns bland dem räknas inte
          const ks = new Set(kids);
          for (const k of kids) {
            const ch = this.chunks.get(k);
            for (let z = ch.z - 1, x = ch.tx >> 1, y = ch.ty >> 1; z > L.z; z--, x >>= 1, y >>= 1) {
              if (ks.has(z + '/' + x + '/' + y)) { area -= 1 / (1 << (2 * (ch.z - L.z))); break; }
            }
          }
          if (area >= 0.999) { for (const k of kids) show.add(k); continue; }
          // Annars en förälder med bild (grövre men riktig mark) – grön mark bara när ingen bild alls finns
          let up = null;
          for (let z = L.z - 1, x = L.tx >> 1, y = L.ty >> 1; z >= MIN_Z && !up; z--, x >>= 1, y >>= 1) {
            const pc = this.chunks.get(z + '/' + x + '/' + y);
            if (pc && pc.texKey) up = pc.key;
          }
          if (up) { show.add(up); continue; }
          // Ingen alls: visa inte den gröna rutan om baslagret har bild där (det syns då i stället)
          if (this.baseHasTex(L.z, L.tx, L.ty)) continue;
        }
        show.add(L.key); continue;
      }
      let found = false;
      for (let z = L.z - 1, x = L.tx >> 1, y = L.ty >> 1; z >= MIN_Z; z--, x >>= 1, y >>= 1) {
        const k = z + '/' + x + '/' + y;
        if (this.chunks.has(k)) { show.add(k); found = true; break; }
      }
      if (found) continue;
      for (const [k, ch] of this.chunks) {
        if (ch.z <= L.z) continue;
        const sh = ch.z - L.z;
        if ((ch.tx >> sh) === L.tx && (ch.ty >> sh) === L.ty) show.add(k);
      }
    }
    // En förälder som visas döljer sina barn (annars ritas samma mark två gånger)
    for (const k of Array.from(show)) {
      const ch = this.chunks.get(k);
      for (let z = ch.z - 1, x = ch.tx >> 1, y = ch.ty >> 1; z >= MIN_Z; z--, x >>= 1, y >>= 1) {
        if (show.has(z + '/' + x + '/' + y)) { show.delete(k); break; }
      }
    }
    // Övertoning: rutor som just blir synliga tonas in ovanpå de rutor de ersätter, som ligger kvar
    // tills övertoningen är klar. Rutor utan något under (första laddningen) visas direkt.
    const now = performance.now(), newly = [], gone = [];
    for (const [key, ch] of this.chunks) {
      const vis = show.has(key);
      if (vis && !ch.mesh.visible) newly.push(ch);
      else if (!vis && ch.mesh.visible && !(ch.hideAt > now)) gone.push(ch);
    }
    const related = (a, b) => {
      if (a.z > b.z) { const t = a; a = b; b = t; }
      const sh = b.z - a.z;
      return (b.tx >> sh) === a.tx && (b.ty >> sh) === a.ty;
    };
    for (const ch of newly) {
      if (ch.fadeIn || gone.some((g) => related(g, ch))) this.startFade(ch, now);
      ch.fadeIn = false;
    }
    for (const g of gone) {
      if (!newly.some((ch) => ch.fade && related(g, ch))) continue;
      const until = now + this.fadeDur(g) + 200;
      if (!(this.want && this.want.has(g.key))) { this.chunks.delete(g.key); this.ghost(g, until); }
      else g.hideAt = until;               // ligger kvar (behövs senare) – dölj först efter övertoningen
    }
    let tris = 0, count = 0;
    for (const [key, ch] of Array.from(this.chunks)) {
      let vis = show.has(key);
      if (!vis && !(this.want && this.want.has(key))) { this.disposeChunk(key); continue; }
      if (!vis && ch.hideAt > now) { this.visDirty = true; ch.mesh.visible = true; continue; }
      ch.hideAt = 0;
      if (ch.mesh.visible !== vis) this.drawGen = (this.drawGen || 0) + 1;
      ch.mesh.visible = vis;
      if (vis) { count++; tris += ch.tris; }
    }
    this.stats.chunks = count; this.stats.tris = tris;
  }

  // ---------------------------------------------------------------------------
  // Hämtning och avkodning av höjddata
  // ---------------------------------------------------------------------------
  requestData(z, tx, ty) {
    const key = z + '/' + tx + '/' + ty;
    const d = { key, z, tx, ty, prio: 0, state: 'queued', h: null, water: null, min: 0, max: 0, used: 0, tries: 0, retryAt: 0 };
    this.data.set(key, d);
    this.loadQueue.push(d);
    return d;
  }

  // Hämta om en ruta som redan används (bilden ligger i webbläsarens cache)
  redoData(d) {
    d.redo = false;
    if (this.data.get(d.key) !== d || this.loadQueue.includes(d)) return;
    d.synthetic = true;
    this.loadQueue.push(d);
  }

  pumpLoads() {
    while (this.loading < MAX_LOADS && this.loadQueue.length) {
      const d = this.loadQueue.shift();
      if (this.data.get(d.key) !== d) continue;
      if (!d.synthetic) d.state = 'loading';     // en ersättningsruta används tills den riktiga finns
      this.loading++;
      const tail = d.z + '/' + d.tx + '/' + d.ty;
      // Höjddata: Mapterhorn (Lantmäteriets 1 m-modell i Sverige) i första hand, AWS Terrarium som reserv
      if (this.workers) {
        const id = ++this.demId;
        this.demJobs.set(id, d);
        const base = document.baseURI;
        const w = this.workers[id % this.workers.length];
        // Nära (z14–15): vägarna jämnas ut i höjddatan. Vägrutan hämtas samtidigt som höjdbilden
        // (den delas med gatlyktorna och träden); hinns den inte på 2 s blir det utan.
        const wantRoads = d.z >= 14;
        w.postMessage({
          id, z: d.z, sizeM: geo.tileSize(d.z), N: this.gridOf(d.z), wantRoads,
          urls: [new URL('tiles/dem/' + tail + '.webp', base).href, new URL('tiles/terrain/' + tail + '.png', base).href],
        });
        if (wantRoads) {
          const rz = d.z - 14, f = 1 << rz, rx = d.tx >> rz, ry = d.ty >> rz;
          let sent = false;
          // Vattenytorna (OSM) kommer i samma svar som vägarna: de avgör var det är vatten
          const send = (roads) => { if (!sent) { sent = true; w.postMessage({ id, roads: roads || null, water: (roads && this.waterData.get(rx + '/' + ry)) || null, f, sx: d.tx - rx * f, sy: d.ty - ry * f }); } };
          let late = false;
          setTimeout(() => { if (!sent) { late = true; send(null); } }, 4500);
          this.roadTile(rx, ry).then((v) => {
            send(v);
            // Vägarna kom för sent: gör om höjdrutan med dem (den gamla syns under tiden)
            if (late && v) { d.redo = true; if (d.state === 'ok') this.redoData(d); }
          }, () => send(null));
        }
        continue;
      }
      const img = new Image();
      // Avkodningen görs i update() inom bildrutans tidsbudget (flera bilder kan bli klara samtidigt)
      img.onload = () => decoded(img).then(() => {
        this.loading--;
        if (this.data.get(d.key) !== d) return;
        this.decodeQueue.push([d, img]);
      });
      // Misslyckad hämtning (t.ex. tillfälligt fel hos servern): rutan används INTE – gissad höjd
      // (som havsnivå) ger lodräta väggar mot grannarna. Föräldern (grövre men rätt höjd) syns och
      // styr fysiken tills ett nytt försök lyckas.
      img.onerror = () => {
        if (!img.fallback) { img.fallback = true; img.src = 'tiles/terrain/' + tail + '.png'; return; }
        this.loading--;
        if (this.data.get(d.key) !== d) return;
        this.failed(d);
      };
      img.src = 'tiles/dem/' + tail + '.webp';
    }
  }

  // Svar från en höjdtråd: lägg resultatet i kön (att ta det i bruk är billigt, men görs ändå i update())
  onDem(m) {
    const d = this.demJobs.get(m.id);
    if (!d) return;
    this.demJobs.delete(m.id);
    this.loading--;
    if (this.data.get(d.key) !== d) return;
    if (m.error) { this.failed(d); return; }
    this.decodeQueue.push([d, null, m]);
  }

  // Trådarna fungerar inte (t.ex. modul-workers saknas): avkoda i huvudtråden i stället
  dropWorkers() {
    if (!this.workers) return;
    for (const w of this.workers) w.terminate();
    this.workers = null;
    for (const d of this.demJobs.values()) {
      this.loading--;
      if (this.data.get(d.key) === d) this.loadQueue.unshift(d);
    }
    this.demJobs.clear();
    console.warn('Höjdtrådarna fungerar inte – avkodar i huvudtråden');
  }

  // Nytt försök efter 3, 6, 12 … högst 60 sekunder. Under tiden: höjden från närmaste laddade
  // förälder (uppsamplad), så att det varken blir vägg eller hål. Finns ingen förälder hämtas den.
  failed(d) {
    d.tries++;
    d.retryAt = performance.now() + Math.min(60000, 3000 * Math.pow(2, d.tries - 1));
    if (d.synthetic) { d.state = 'ok'; return; }
    d.state = 'err';
    d.h = null; d.water = null;
    for (let up = 1; up <= d.z - MIN_Z; up++) {
      const pz = d.z - up, px = d.tx >> up, py = d.ty >> up;
      const p = this.data.get(pz + '/' + px + '/' + py);
      if (!p || p.state !== 'ok' || !p.h) {
        if (up === 1 && !p) { const r = this.requestData(pz, px, py); r.prio = d.prio; r.keep = true; }
        continue;
      }
      const N = this.gridOf(d.z), PG = p.G || G;
      const f = 1 << up, h = new Float32Array(N * N), water = new Uint8Array(N * N);
      let min = 1e9, max = -1e9;
      for (let j = 0; j < N; j++) {
        for (let i = 0; i < N; i++) {
          const u = ((d.tx - (px << up)) + i / (N - 1)) / f, v = ((d.ty - (py << up)) + j / (N - 1)) / f;
          const fx = u * (PG - 1), fy = v * (PG - 1);
          const x0 = Math.min(PG - 2, Math.floor(fx)), y0 = Math.min(PG - 2, Math.floor(fy)), ax = fx - x0, ay = fy - y0;
          const k0 = y0 * PG + x0;
          const val = (p.h[k0] * (1 - ax) + p.h[k0 + 1] * ax) * (1 - ay) + (p.h[k0 + PG] * (1 - ax) + p.h[k0 + PG + 1] * ax) * ay;
          h[j * N + i] = val;
          water[j * N + i] = p.water[Math.round(fy) * PG + Math.round(fx)];
          if (val < min) min = val;
          if (val > max) max = val;
        }
      }
      d.h = h; d.water = water; d.min = min; d.max = max; d.G = N;
      d.state = 'ok'; d.synthetic = true; d.ver = (d.ver || 0) + 1;
      this.stitch(d);
      return;
    }
  }

  // Terrarium: höjd = (R*256 + G + B/256) - 32768. 256 px (AWS) eller 512 px (Mapterhorn).
  decode(d, img) {
    const W = img.naturalWidth;
    if ((W !== 256 && W !== 512) || img.naturalHeight !== W) throw new Error('fel storlek ' + W + '×' + img.naturalHeight);
    const ctx = this.ctx;
    if (this.canvas.width !== W) this.canvas.width = this.canvas.height = W;
    ctx.clearRect(0, 0, W, W);
    ctx.drawImage(img, 0, 0);
    const N = this.gridOf(d.z);
    const r = decodeTerrarium(ctx.getImageData(0, 0, W, W).data, W, d.z, geo.tileSize(d.z), N);
    d.h = r.h; d.water = r.water; d.min = r.min; d.max = r.max; d.G = N;
  }

  // Gör kanterna mellan grannar exakt lika (medelvärde), så att fysik och grafik inte får glapp
  stitch(d) {
    const nb = (dx, dy) => {
      const n = this.data.get(d.z + '/' + (d.tx + dx) + '/' + (d.ty + dy));
      return n && n.state === 'ok' ? n : null;
    };
    const N = d.G, L = N - 1;
    const pairs = [
      [nb(1, 0), (k) => k * N + L, (k) => k * N],       // höger kant ↔ grannens vänstra
      [nb(-1, 0), (k) => k * N, (k) => k * N + L],
      [nb(0, 1), (k) => L * N + k, (k) => k],           // nedre kant ↔ grannens övre
      [nb(0, -1), (k) => k, (k) => L * N + k],
    ];
    for (const [n, a, b] of pairs) {
      if (!n || n.G !== N) continue;
      for (let k = 0; k < N; k++) {
        const v = (d.h[a(k)] + n.h[b(k)]) * 0.5;
        d.h[a(k)] = v; n.h[b(k)] = v;
      }
      n.ver = (n.ver || 0) + 1;
      const ch = this.chunks.get(n.key);
      if (ch) ch.dirty = true;
    }
    // Hörn: delas av fyra rutor – alla får samma höjd (annars en liten kil i hörnet)
    this.stitchCorners(d);
  }

  stitchCorners(d) {
    const N = d.G, L = N - 1;
    // Hörnpunkt (X, Y) i "tile-hörn"-koordinater: rutan (X-1+a, Y-1+b) har punkten i sitt hörn
    for (const [X, Y] of [[d.tx, d.ty], [d.tx + 1, d.ty], [d.tx, d.ty + 1], [d.tx + 1, d.ty + 1]]) {
      const items = [];
      for (const [a, b] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
        const t = this.data.get(d.z + '/' + (X - 1 + a) + '/' + (Y - 1 + b));
        if (!t || t.state !== 'ok' || !t.h || t.G !== N) continue;
        items.push([t, (a ? 0 : L) + (b ? 0 : L) * N]);
      }
      if (items.length < 2) continue;
      let sum = 0;
      for (const [t, k] of items) sum += t.h[k];
      const v = sum / items.length;
      for (const [t, k] of items) {
        if (t.h[k] === v) continue;
        t.h[k] = v;
        if (t !== d) { t.ver = (t.ver || 0) + 1; const ch = this.chunks.get(t.key); if (ch) ch.dirty = true; }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Höjd för fysiken – interpolerar på exakt samma trianglar som den synliga meshen
  // ---------------------------------------------------------------------------
  heightAt(x, z) {
    const d = this.findData(x, z);
    if (!d) return null;
    return sampleTri(d.data, d.res, d.u, d.v);
  }

  isWaterAt(x, z) {
    const d = this.findData(x, z);
    if (!d) return false;
    const N = d.data.G, i = Math.round(d.u * (N - 1)), j = Math.round(d.v * (N - 1));
    return d.data.water[j * N + i] === 1;
  }

  // Höjddata under punkten: i första hand den chunk som syns (så att fysiken följer grafiken),
  // annars finaste nivån som är laddad
  findData(x, z) {
    // Snabbväg: samma synliga z15-ruta som förra frågan (fysiken, träden och ljusen frågar oftast
    // om punkter nära varandra). Bara finaste nivån – där kan ingen finare ruta ligga ovanpå.
    const c = this.hcache;
    if (c && this.data.get(c.key) === c.data && c.data.state === 'ok' && this.chunks.get(c.key) === c.ch && c.ch.mesh.visible) {
      const t = geo.worldToTile(MAX_Z, x, z);
      if (t.tx === c.tx && t.ty === c.ty) return { data: c.data, u: t.u, v: t.v, res: c.ch.res };
    }
    let best = null;
    for (let zz = MAX_Z; zz >= MIN_Z; zz--) {
      const t = geo.worldToTile(zz, x, z);
      const key = zz + '/' + t.tx + '/' + t.ty;
      const d = this.data.get(key);
      if (!d || d.state !== 'ok') continue;
      const ch = this.chunks.get(key);
      if (ch && ch.mesh.visible) {
        if (zz === MAX_Z) this.hcache = { key, data: d, ch, tx: t.tx, ty: t.ty };
        return { data: d, u: t.u, v: t.v, res: ch.res };
      }
      if (!best) best = { data: d, u: t.u, v: t.v, res: d.G - 1 };
    }
    return best;
  }

  // Kratrar i chunken. Varje krater är ett klot (x, y, z, r) där jorden sprängts bort. Marken runt
  // kloten byggs om som en volym (surface nets): fast mark = under terrängens yta och utanför alla klot.
  // Så kan klot på klot gräva hur djupt som helst, och klot in i en sluttning blir en tunnel. Rutorna
  // runt kloten (plus en ruta marginal) ersätts. Kanterna sätts på rutornas kanter med samma höjd som
  // grannrutorna, så det blir inga glipor.
  // Returnerar { cells: Set(j * res + i), pos, col, uv, idx } (nya hörn, index från 0) eller null.
  craterCells(d, res, cell, size, pos, col, uv, n) {
    const L = this.craterList;
    if (!L || !L.length) return null;
    const o = geo.tileOrigin(d.z, d.tx, d.ty);
    // Klotens rutor (med en rutas marginal); överlappande lådor slås ihop
    let boxes = [];
    for (const c of L) {
      const lx = c.x - o.x, lz = c.z - o.z, r = c.r;
      if (lx + r < 0 || lx - r > size || lz + r < 0 || lz - r > size) continue;
      const s = { x: lx, y: c.y, z: lz, r };
      boxes.push({
        i0: Math.max(0, Math.floor((lx - r) / cell) - 1), i1: Math.min(res - 1, Math.floor((lx + r) / cell) + 1),
        j0: Math.max(0, Math.floor((lz - r) / cell) - 1), j1: Math.min(res - 1, Math.floor((lz + r) / cell) + 1), S: [s],
      });
    }
    if (!boxes.length) return null;
    for (let merged = true; merged;) {
      merged = false;
      for (let a = 0; a < boxes.length && !merged; a++) for (let b = a + 1; b < boxes.length; b++) {
        const A = boxes[a], B = boxes[b];
        if (A.i0 > B.i1 || B.i0 > A.i1 || A.j0 > B.j1 || B.j0 > A.j1) continue;
        A.i0 = Math.min(A.i0, B.i0); A.i1 = Math.max(A.i1, B.i1); A.j0 = Math.min(A.j0, B.j0); A.j1 = Math.max(A.j1, B.j1);
        A.S.push(...B.S); boxes.splice(b, 1); merged = true; break;
      }
    }
    // Terrängens höjd, färg och uv i en punkt: samma trianglar som rutan (diagonal NO–SV)
    const W = [0, 0, 0, 0, 0];
    const tri = (x, z) => {
      const i = Math.min(res - 1, Math.max(0, Math.floor(x / cell))), j = Math.min(res - 1, Math.max(0, Math.floor(z / cell)));
      const fx = x / cell - i, fz = z / cell - j, a = j * n + i;
      W[4] = a;
      if (fx + fz <= 1) { W[0] = 1 - fx - fz; W[1] = fx; W[2] = fz; W[3] = 0; } else { W[0] = 0; W[3] = fx + fz - 1; W[2] = 1 - fx; W[1] = 1 - fz; }
      return W;
    };
    const mix = (arr, k, q) => { const a = W[4]; return W[0] * arr[a * k + q] + W[1] * arr[(a + 1) * k + q] + W[2] * arr[(a + n) * k + q] + W[3] * arr[(a + n + 1) * k + q]; };
    const H = (x, z) => { tri(x, z); return mix(pos, 3, 1); };

    const cells = new Set(), P = [], C = [], U = [], I = [];
    const SX = SUN.x, SY = SUN.y, SZ = SUN.z;
    for (const B of boxes) {
      const S = B.S;
      // > 0 = luft (ovanför marken eller i ett klot)
      const f = (x, y, z, h) => {
        let v = y - h;
        for (const s of S) { const dx = x - s.x, dy = y - s.y, dz = z - s.z, e = s.r - Math.sqrt(dx * dx + dy * dy + dz * dz); if (e > v) v = e; }
        return v;
      };
      for (let j = B.j0; j <= B.j1; j++) for (let i = B.i0; i <= B.i1; i++) cells.add(j * res + i);
      // Voxlar: storleken efter minsta klotet, rutorna delas jämnt (kanterna hamnar på rutornas kanter)
      const x0 = B.i0 * cell, z0 = B.j0 * cell, cw = B.i1 - B.i0 + 1, chh = B.j1 - B.j0 + 1;
      let rmin = Infinity; for (const s of S) rmin = Math.min(rmin, s.r);
      let per = Math.max(1, Math.ceil(cell / Math.max(0.5, rmin / 3.5)));
      let lo = Infinity, hi = -Infinity;
      for (const s of S) lo = Math.min(lo, s.y - s.r);
      for (let j = B.j0; j <= B.j1 + 1; j++) for (let i = B.i0; i <= B.i1 + 1; i++) { const h = pos[(j * n + i) * 3 + 1]; lo = Math.min(lo, h); hi = Math.max(hi, h); }
      while (per > 1 && (cw * per + 1) * (chh * per + 1) * ((hi - lo) / (cell / per) + 5) > 6e5) per--;
      const v = cell / per, nx = cw * per + 1, nz = chh * per + 1;
      const yb = lo - 2 * v, ny = Math.ceil((hi - lo) / v) + 5;
      // Värdena i hörnen
      const HC = new Float32Array(nx * nz), F = new Float32Array(nx * ny * nz);
      for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) HC[k * nx + i] = H(x0 + i * v, z0 + k * v);
      for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++)
        F[i + nx * (j + ny * k)] = f(x0 + i * v, yb + j * v, z0 + k * v, HC[k * nx + i]);
      // Ett hörn per voxel som ytan går igenom: medel av kanternas skärningar
      const vx = nx - 1, vy = ny - 1, vz = nz - 1, VI = new Int32Array(vx * vy * vz).fill(-1), base = P.length / 3;
      const E = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
      const cv = new Float32Array(8);
      let cnt = 0;
      for (let k = 0; k < vz; k++) for (let j = 0; j < vy; j++) for (let i = 0; i < vx; i++) {
        let pos0 = 0, neg = 0;
        for (let q = 0; q < 8; q++) { const val = F[(i + (q & 1)) + nx * ((j + ((q >> 1) & 1)) + ny * (k + (q >> 2)))]; cv[q] = val; if (val > 0) pos0++; else neg++; }
        if (!pos0 || !neg) continue;
        let sx = 0, sy = 0, sz = 0, m = 0;
        for (const [a, b] of E) {
          if ((cv[a] > 0) === (cv[b] > 0)) continue;
          const t = cv[a] / (cv[a] - cv[b]);
          sx += (a & 1) + ((b & 1) - (a & 1)) * t; sy += ((a >> 1) & 1) + (((b >> 1) & 1) - ((a >> 1) & 1)) * t; sz += (a >> 2) + ((b >> 2) - (a >> 2)) * t; m++;
        }
        let x = x0 + (i + sx / m) * v, y = yb + (j + sy / m) * v, z = z0 + (k + sz / m) * v;
        // Lådans kant: på rutornas kant och (om inget klot når dit) på terrängens höjd, som grannrutan
        const ex = i === 0 ? x0 : i === vx - 1 ? x0 + cw * cell : null, ez = k === 0 ? z0 : k === vz - 1 ? z0 + chh * cell : null;
        if (ex != null || ez != null) {
          if (ex != null) x = ex;
          if (ez != null) z = ez;
          const h = H(x, z);
          if (f(x, h, z, h) <= 0.01) y = h;
        }
        VI[i + vx * (j + vy * k)] = base + cnt++;
        // Skuggning efter ytans lutning, färg och uv från terrängen där
        const h = H(x, z), e = 0.3, g0 = f(x, y, z, h);
        tri(x, z);
        const cl = [mix(col, 3, 0), mix(col, 3, 1), mix(col, 3, 2)], u = uv ? [mix(uv, 2, 0), mix(uv, 2, 1)] : null;
        let sh = 1;
        if (g0 > (y - h) + 0.02 || y < h - 0.05) {                     // bortsprängd yta
          const gx = f(x + e, y, z, H(x + e, z)) - f(x - e, y, z, H(x - e, z)), gy = f(x, y + e, z, h) - f(x, y - e, z, h), gz = f(x, y, z + e, H(x, z + e)) - f(x, y, z - e, H(x, z - e));
          const l = Math.hypot(gx, gy, gz) || 1, dot = (gx * SX + gy * SY + gz * SZ) / l;
          sh = clamp(1 + (dot - SUN_FLAT) * 1.8, 0.4, 1.15);
        }
        P.push(x, y, z);
        C.push(clamp(cl[0] * sh, 0, 255), clamp(cl[1] * sh, 0, 255), clamp(cl[2] * sh, 0, 255));
        if (u) U.push(u[0], u[1]);
      }
      // Fyrhörningar över varje kant där ytan går igenom
      const at = (i, j, k) => (i < 0 || j < 0 || k < 0 || i >= vx || j >= vy || k >= vz) ? -1 : VI[i + vx * (j + vy * k)];
      const quad = (a, b, c, dd) => { if (a < 0 || b < 0 || c < 0 || dd < 0) return; I.push(a, b, c, b, dd, c); };
      for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
        const s0 = F[i + nx * (j + ny * k)] > 0;
        if (i < vx && (F[i + 1 + nx * (j + ny * k)] > 0) !== s0) quad(at(i, j - 1, k - 1), at(i, j, k - 1), at(i, j - 1, k), at(i, j, k));
        if (j < vy && (F[i + nx * (j + 1 + ny * k)] > 0) !== s0) quad(at(i - 1, j, k - 1), at(i, j, k - 1), at(i - 1, j, k), at(i, j, k));
        if (k < vz && (F[i + nx * (j + ny * (k + 1))] > 0) !== s0) quad(at(i - 1, j - 1, k), at(i, j - 1, k), at(i - 1, j, k), at(i, j, k));
      }
    }
    return { cells, pos: new Float32Array(P), col: new Uint8Array(C), uv: uv ? new Float32Array(U) : null, idx: I };
  }

  // En krater kom eller försvann i (x, z) med räckvidden R: chunkarna där byggs om
  craterDirty(x, z, R) {
    for (const ch of this.chunks.values()) {
      const o = ch.mesh.position, s = geo.tileSize(ch.z);
      if (x + R > o.x && x - R < o.x + s && z + R > o.z && z - R < o.z + s) ch.dirty = true;
    }
  }

  // ---------------------------------------------------------------------------
  // Bygga en chunk-mesh
  // ---------------------------------------------------------------------------
  queueFor(i) { return i === 0 ? this.decodeQueue.length : i === 1 ? this.buildQueue.length : this.texReady.length; }

  buildChunk(d, res, wantLvl, conf) {
    const key = d.key;
    const old = this.chunks.get(key);
    const size = geo.tileSize(d.z);
    const DG = d.G, n = res + 1, step = (DG - 1) / res, cell = size / res;
    const skirt = Math.max(3, size * 0.012);

    // Flygbild (om vald och laddad), annars färger
    let tex = null, texKey = null, wantKey = null, lowKey = null;
    // 'hires' = flygbilder, 'street' = vanlig karta – samma uppbyggnad, olika bildtiles (prefix h/m)
    const street = this.cfg.source === 'street';
    const hires = this.cfg.source === 'hires' || street;
    const P = street ? 'm' : 'h';
    if (this.cfg.photo) {
      if (hires) {
        // Högupplöst: egen textur per chunk med 2^nivå × 2^nivå bildtiles. Nivån kommer från
        // kvalitetsinställningen (Hög: 16×16 tiles = 4096 px under fordonet). Bilderna finns till z19.
        let lvl = Math.max(0, Math.min(wantLvl, (street ? STREET_MAX_Z : HIRES_MAX_Z) - d.z));
        while (lvl > 0 && 256 << lvl > this.cfg.maxTex) lvl--;     // texturen får inte bli större än grafikkortet klarar
        wantKey = P + lvl + '/' + d.key;
        const t = this.getTexture(wantKey);
        if (t.state === 'ok') { tex = t; texKey = wantKey; }
        else {
          // Använd en annan nivå som redan finns medan den rätta laddas (skarpare först)
          for (let l = 5; l >= 0 && !tex; l--) {
            const k = P + l + '/' + d.key, lt = this.textures.get(k);
            if (l !== lvl && lt && lt.state === 'ok') { tex = lt; texKey = k; }
          }
          // En skarpare bild finns redan (t.ex. när man stiger): behåll den i stället för att ladda en sämre
          if (tex && +texKey.charAt(1) > lvl) wantKey = texKey;
          // Ingen bild alls än: ladda först en lågupplöst utan vägar (en enda bildtile, ingen väntan på
          // vägdata) som visas tills den rätta kommer
          if (!tex && lvl > 0) {
            lowKey = P + '0/' + d.key;
            const lt = this.getTexture(lowKey);
            if (lt.state === 'ok') { tex = lt; texKey = lowKey; }
          }
        }
      } else {
        wantKey = texKey = this.texKeyFor(d.z, d.tx, d.ty);
        tex = this.getTexture(texKey);
        if (tex.state !== 'ok') { tex = null; texKey = null; }
      }
    }
    // Ingen egen bild än (t.ex. när en ruta just delats): låna en grövre bild från närmaste förälder
    // som har en och visa rätt del av den, tills den rätta kommer. Egenritade färger bara om ingen finns.
    if (this.cfg.photo && !tex) {
      for (let az = d.z - 1, ax = d.tx >> 1, ay = d.ty >> 1; az >= MIN_Z && az >= d.z - 8 && !tex; az--, ax >>= 1, ay >>= 1) {
        const ak = az + '/' + ax + '/' + ay, cands = [];
        if (hires) for (let l = 5; l >= 0; l--) { cands.push(P + l + '/' + ak); if (P !== 'h') cands.push('h' + l + '/' + ak); }
        else cands.push(this.texKeyFor(az, ax, ay));
        for (const k of cands) { const lt = this.textures.get(k); if (lt && lt.state === 'ok') { tex = lt; texKey = k; break; } }
      }
    }
    const photo = !!tex;

    const vcount = n * n + 4 * n;
    const pos = new Float32Array(vcount * 3);
    const col = new Uint8Array(vcount * 3);
    const uv = photo ? new Float32Array(vcount * 2) : null;

    // Flygbildens del av texturen (en imagery-tile kan täcka flera chunks)
    // (en imagery-tile eller en lånad förälderbild täcker flera chunks: använd rätt del)
    let s = 1, ou = 0, ov = 0;
    if (photo) {
      const [tz, ttx, tty] = texTile(texKey), dz = d.z - tz;
      s = 1 << dz;
      ou = d.tx - (ttx << dz);
      ov = d.ty - (tty << dz);
    }
    const nz = 1 << d.z, DH = d.h, K = 1 / (2 * cell), DL = DG - 1, uvk = 1 / (res * s), u0 = ou / s, v0 = ov / s;
    for (let j = 0, k = 0; j < n; j++) {
      const gj = j * step, row = Math.min(DL, gj) * DG, up = Math.max(0, gj - step) * DG, dn = Math.min(DL, gj + step) * DG;
      for (let i = 0; i < n; i++, k++) {
        const gi = i * step, h = DH[row + gi], k3 = k * 3;
        pos[k3] = i * cell; pos[k3 + 1] = h; pos[k3 + 2] = j * cell;
        // Normal från grannpunkter → bakad belysning
        const nx = (DH[row + (gi > 0 ? gi - step : 0)] - DH[row + (gi < DL ? gi + step : DL)]) * K, nzz = (DH[up + gi] - DH[dn + gi]) * K;
        const inv = 1 / Math.sqrt(nx * nx + 1 + nzz * nzz);
        const dot = Math.max(0, (nx * SUN.x + SUN.y + nzz * SUN.z) * inv);
        if (photo) {
          const sh = 0.97 + (dot - SUN_FLAT) * 1.8;
          col[k3] = col[k3 + 1] = col[k3 + 2] = (sh < 0.4 ? 0.4 : sh > 1 ? 1 : sh) * 255;
          uv[k * 2] = u0 + i * uvk;
          uv[k * 2 + 1] = 1 - v0 - j * uvk;
        } else {
          // Globala koordinater i meter (oberoende av origo) för brus i färgerna
          const wet = d.water[gj * DG + gi] === 1;
          // Väntar på flyg-/kartbilden: enfärgat grönt (vatten blått) i stället för färgläget
          const c = this.cfg.photo ? (wet ? WAIT_WATER : WAIT_GREEN) : landColor(h, 1 - inv, wet, (d.tx + i / res) / nz * EARTH_C, (d.ty + j / res) / nz * EARTH_C);
          const sh = clamp(0.3 + 0.8 * dot, 0.3, 1.05);
          col[k3] = clamp(c[0] * sh, 0, 1) * 255; col[k3 + 1] = clamp(c[1] * sh, 0, 1) * 255; col[k3 + 2] = clamp(c[2] * sh, 0, 1) * 255;
        }
      }
    }

    // Kanter mot grövre grannar: följ grannens kant exakt (ingen trappa i skarven)
    if (conf) {
      const zf = 1 << d.z;
      for (const c of conf.list) {
        const f = (1 << c.nz) / zf;
        for (let k = 0; k <= res; k++) {
          const i = c.e === 0 ? res : c.e === 1 ? 0 : k, j = c.e === 2 ? res : c.e === 3 ? 0 : k;
          const u = (d.tx + i / res) * f - c.ntx, v = (d.ty + j / res) * f - c.nty;
          pos[(j * n + i) * 3 + 1] = sampleTri(c.nd, c.nres, clamp(u, 0, 1), clamp(v, 0, 1));
        }
      }
    }

    // Kjolar: en rad punkter under varje kant som döljer glipor mot grannar med annan LOD
    const edges = [
      (k) => k,                    // norra kanten
      (k) => res * n + k,          // södra
      (k) => k * n,                // västra
      (k) => k * n + res,          // östra
    ];
    let base = n * n;
    for (let e = 0; e < 4; e++) {
      for (let k = 0; k < n; k++) {
        const src = edges[e](k), dst = base + e * n + k;
        pos[dst * 3] = pos[src * 3]; pos[dst * 3 + 1] = pos[src * 3 + 1] - skirt; pos[dst * 3 + 2] = pos[src * 3 + 2];
        col[dst * 3] = col[src * 3] * 0.8; col[dst * 3 + 1] = col[src * 3 + 1] * 0.8; col[dst * 3 + 2] = col[src * 3 + 2] * 0.8;
        if (uv) { uv[dst * 2] = uv[src * 2]; uv[dst * 2 + 1] = uv[src * 2 + 1]; }
      }
    }

    // Kratrar (craters.js): rutorna som en krater når delas upp i ett finare nät som sänks i kraterns form
    const cr = this.craterCells(d, res, cell, size, pos, col, uv, n);

    // Index: två trianglar per ruta, diagonalen från NO till SV (måste matcha sampleTri)
    let tris = 2 * res * res + 8 * res;
    if (cr) tris += cr.idx.length / 3 - cr.cells.size * 2;
    const vtot = vcount + (cr ? cr.pos.length / 3 : 0);
    // Utan kratrar är nätet likadant för alla rutor med samma upplösning: en enda gemensam indexbuffert på
    // grafikkortet (kopplas loss i disposeObj innan geometrin släpps)
    const IA = this._idx || (this._idx = new Map()), shared = !cr && IA.get(res);
    const idx = shared ? null : vtot > 65535 ? new Uint32Array(tris * 3) : new Uint16Array(tris * 3);
    let p = 0;
    if (idx) for (let j = 0; j < res; j++) {
      for (let i = 0; i < res; i++) {
        if (cr && cr.cells.has(j * res + i)) continue;          // ersatt av kraterns nät
        const a = j * n + i, b = a + 1, c = a + n, dd = c + 1;
        idx[p++] = a; idx[p++] = c; idx[p++] = b;
        idx[p++] = b; idx[p++] = c; idx[p++] = dd;
      }
    }
    if (idx) for (let e = 0; e < 4; e++) {
      for (let k = 0; k < res; k++) {
        const a = edges[e](k), b = edges[e](k + 1), sa = base + e * n + k, sb = sa + 1;
        idx[p++] = a; idx[p++] = sa; idx[p++] = b;
        idx[p++] = b; idx[p++] = sa; idx[p++] = sb;
      }
    }
    let PS = pos, Cl = col, UV = uv;
    if (cr) {
      for (const v of cr.idx) idx[p++] = vcount + v;
      PS = new Float32Array(vtot * 3); PS.set(pos); PS.set(cr.pos, pos.length);
      Cl = new Uint8Array(vtot * 3); Cl.set(col); Cl.set(cr.col, col.length);
      if (uv) { UV = new Float32Array(vtot * 2); UV.set(uv); UV.set(cr.uv, uv.length); }
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(PS, 3));
    geom.setAttribute('color', new THREE.BufferAttribute(Cl, 3, true));
    if (UV) geom.setAttribute('uv', new THREE.BufferAttribute(UV, 2));
    const ia = shared || new THREE.BufferAttribute(idx, 1);
    if (!cr) { IA.set(res, ia); geom.userData.shared = true; }
    geom.setIndex(ia);
    // Klotet runt rutan direkt ur höjderna (i stället för att gå igenom alla punkter två gånger)
    let lo = Infinity, hi = -Infinity;
    for (let q = 1; q < PS.length; q += 3) { const v = PS[q]; if (v < lo) lo = v; if (v > hi) hi = v; }
    geom.boundingSphere = new THREE.Sphere(new THREE.Vector3(size / 2, (lo + hi) / 2, size / 2), Math.sqrt(size * size / 2 + (hi - lo) * (hi - lo) / 4));

    const mesh = new THREE.Mesh(geom, photo ? tex.mat : this.matColor);
    const o = geo.tileOrigin(d.z, d.tx, d.ty);
    mesh.position.set(o.x, 0, o.z);
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    const water = this.waterMesh(d, res, step, cell);
    if (water) mesh.add(water);
    this._deckCoarse = false; this._deckMiss = new Set();
    const roadWait = this.addRoads(mesh, d, res, size, cell, photo ? { mat: tex.mat, s, ou, ov } : null);
    // Brofästen byggda på grövre höjddata: bygg om om en stund (när finaste nivån laddats)
    const deckTries = this._deckCoarse ? (old && old.deckTries || 0) + 1 : 0;
    const deckWait = this._deckCoarse && deckTries <= 5 && this._deckMiss.size ? [...this._deckMiss] : null;
    const deckRetry = deckWait ? performance.now() + 1000 : 0;

    if (photo) tex.refs++;            // öka före borttagning av gamla chunken (kan dela textur)
    // Ny bild på samma ruta: den gamla ligger kvar under medan den nya tonas in
    let fadeIn = false;
    if (old) {
      if (old.mesh.visible && old.texKey !== (photo ? texKey : null)) {
        this.chunks.delete(key);
        this.ghost(old, performance.now() + this.fadeDur(old) + 200);
        fadeIn = true;
      } else this.disposeChunk(key);
    }
    // Om flygbilden inte är laddad än: bygg om när den kommer
    const waitTex = this.cfg.photo && texKey !== wantKey ? wantKey : null;
    this.chunks.set(key, { key, mesh, res, lvl: wantLvl, sig: conf ? conf.sig : '', z: d.z, tx: d.tx, ty: d.ty, tris, dirty: false, texKey: photo ? texKey : null, waitTex, waitLow: lowKey, fadeIn, roadWait, deckRetry, deckTries, deckWait });
    mesh.visible = false;
    this.visDirty = true;
    this.group.add(mesh);
  }

  // Vägarna (inte broarna) för en chunk byggs i vägtråden; meshen läggs till när svaret kommer (om chunken
  // finns kvar). Utan tråd byggs de direkt.
  startRoadWorker() {
    if (this.roadWorker !== undefined) return this.roadWorker;
    this.roadWorker = null; this.roadJobs = new Map(); this.roadId = 0;
    try {
      const w = new Worker(new URL('./roadworker.js' + new URL(import.meta.url).search, import.meta.url), { type: 'module' });
      w.onmessage = (ev) => (ev.data.groups ? this.onGroups(ev.data) : this.onRoadGeom(ev.data));
      w.onerror = () => { this.roadWorker = null; };
      this.roadWorker = w;
    } catch (e) { this.roadWorker = null; }
    return this.roadWorker;
  }

  // Brogrupper (sammanhängande däck) räknas i vägtråden – i storstäder tog det upp till 60 ms per vägruta.
  // Tills svaret kommit ritas broarna var för sig; sedan byggs vägrutans chunkar om med grupperna.
  // Sätter b.group/b.hw på listan direkt om svaret redan finns.
  // Vägrutans broar utan tung uträkning: det som finns sparat (även om det är inaktuellt – då räknas det om
  // i kön och chunkarna byggs om), annars null (köas)
  listQuick(rx, ry) {
    const hit = this.bridgeListCache && this.bridgeListCache.get(rx + '/' + ry);
    if (!hit) { this.prepBridges(rx, ry); return null; }
    if (!this.listFresh(rx, ry, hit)) this.prepBridges(rx, ry);
    else if (hit.coarse) this.markCoarse(hit.miss || []);
    return hit.list;
  }

  rawFresh(rx, ry) {
    const r = this.roadData.get(rx + '/' + ry);
    if (!r) return null;
    const hit = this.bridgeRawCache && this.bridgeRawCache.get(r);
    if (!hit || (hit.coarse && !this.stillCoarse(hit))) return null;
    const NB = [[0, 0], [-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]];
    for (let i = 0; i < 9; i++) if (this.roadData.get((rx + NB[i][0]) + '/' + (ry + NB[i][1])) !== hit.deps[i]) return null;
    return hit.list;
  }

  listFresh(rx, ry, hit) {
    if (hit.coarse && performance.now() - hit.t >= 1500) return false;
    if (!hit.raw.length) return this.roadData.get(rx + '/' + ry) === hit.rd && (!hit.rd || this.rawFresh(rx, ry) === hit.raw);
    if (this.rawFresh(rx, ry) !== hit.raw) return false;
    return hit.owners.every(([x, y, ref]) => this.rawFresh(x, y) === ref);
  }

  prepBridges(rx, ry) {
    if (!this.brPrep) this.brPrep = { list: [], keys: new Set(), cur: null };
    const k = rx + '/' + ry;
    if (this.brPrep.keys.has(k)) return;
    this.brPrep.keys.add(k);
    this.brPrep.list.push([rx, ry]);
  }

  *brPrepGen(rx, ry) {
    const sc = geo.tileSize(14) / 4096;
    // Förlängningarna (bridgeExt) för alla broar i 5 × 5 rutor (ägarrutorna räknar med sina grannar)
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      const r = this.roadData.get((rx + dx) + '/' + (ry + dy));
      if (!r) continue;
      const on = geo.tileOrigin(14, rx + dx, ry + dy);
      for (const l of r) if (l[0] & 0x200) { this.bridgeExt(l, on.x, on.z, sc); yield; }
    }
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { yield* this.bridgeRawGen(rx + dx, ry + dy); yield; }
    // Brosystemen (bridgeRamps → bridgeSystem, sparas)
    const o = geo.tileOrigin(14, rx, ry);
    for (const b of yield* this.bridgeRawGen(rx, ry)) { this.bridgeRamps(b, o.x, o.z); yield; }
    const L = yield* this.bridgeListGen(rx, ry);
    const k = rx + '/' + ry, h = this.bridgeListCache.get(k);
    const sig = L.map((b) => b.code + ',' + b.hA.toFixed(1) + ',' + b.hB.toFixed(1) + ',' + b.len.toFixed(0) + ',' + (b.ramp ? b.ramp.gA + ',' + b.ramp.gB : '') + (b.group ? 'g' : '')).join('|');
    if (h) h.sig = sig;
    if (this.brPrep.old === sig) return;
    for (const ch of this.chunks.values()) {
      if (ch.z < BRIDGE_Z) continue;
      const sh = ch.z - 14;
      if ((ch.tx >> sh) + '/' + (ch.ty >> sh) === k) ch.dirty = true;
    }
  }

  stepBrPrep(deadline) {
    const P = this.brPrep, pm = this._deckMiss, pc = this._deckCoarse;
    this._deckMiss = P.miss || (P.miss = new Set()); this._deckCoarse = false;
    try {
      while (performance.now() < deadline) {
        if (!P.cur) {
          if (!P.list.length) break;
          const [rx, ry] = P.list.shift();
          P.keys.delete(rx + '/' + ry);
          const h0 = this.bridgeListCache && this.bridgeListCache.get(rx + '/' + ry);
          if (h0 && this.listFresh(rx, ry, h0)) continue;
          P.old = h0 ? h0.sig : null;
          P.cur = this.brPrepGen(rx, ry); P.miss = this._deckMiss = new Set();
        }
        if (P.cur.next().done) P.cur = null;
      }
    } finally { this._deckMiss = pm; this._deckCoarse = pc; }
  }

  groupsFor(k, list) {
    for (const b of list) { b.group = null; b.hw = bridgeHalfWidth(b.code); }
    if (list.length < 2) return true;
    const sig = list.map((b) => b.code + ',' + b.x[0].toFixed(1) + ',' + b.z[0].toFixed(1) + ',' + b.len.toFixed(1) + ',' + b.hA.toFixed(2) + ',' + b.hB.toFixed(2) + ',' +
      (b.bumps ? b.bumps.map((q) => q.s.toFixed(1) + ':' + q.a.toFixed(2)).join(';') : '')).join('|');
    if (!this.grpRes) { this.grpRes = new Map(); this.grpWait = new Map(); }
    const hit = this.grpRes.get(sig);
    if (hit) { for (let i = 0; i < list.length; i++) if (hit.gi[i] >= 0) list[i].group = hit.groups[hit.gi[i]]; return true; }
    const w = this.startRoadWorker();
    if (!w) { bridgeGroups(list); return true; }
    if (!this.grpWait.has(sig)) {
      this.grpWait.set(sig, k);
      w.postMessage({ groups: true, sig, list: list.map((b) => ({ code: b.code, x: b.x, z: b.z, s: b.s, len: b.len, hA: b.hA, hB: b.hB, ramp: b.ramp, bumps: b.bumps })) });
    }
    return false;
  }

  onGroups(m) {
    const k = this.grpWait.get(m.sig);
    this.grpWait.delete(m.sig);
    if (m.error) return;
    this.grpRes.set(m.sig, { gi: m.gi, groups: m.res });
    if (this.grpRes.size > 300) this.grpRes.delete(this.grpRes.keys().next().value);
    if (k == null) return;
    // Vägrutans broar räknas om (nu med grupperna) och chunkarna där byggs om
    if (this.bridgeListCache) this.bridgeListCache.delete(k);
    for (const ch of this.chunks.values()) {
      if (ch.z < BRIDGE_Z) continue;
      const sh = ch.z - 14;
      if ((ch.tx >> sh) + '/' + (ch.ty >> sh) === k) ch.dirty = true;
    }
  }

  roadJob(mesh, d, res, size, step, marks, lines) {
    if (this.startRoadWorker()) {
      const id = ++this.roadId;
      this.roadJobs.set(id, { mesh, key: d.key });
      this.roadWorker.postMessage({ id, h: d.h.slice(), G: d.G, res, size, step, marks, lines });
      return;
    }
    const g = buildRoadGeometry(lines, size, (x, z) => sampleTri(d, res, x / size, z / size), () => null, { roads: true, marks, bridges: false, step });
    this.addRoadMeshes(mesh, g.road, g.mark);
  }

  onRoadGeom(m) {
    const j = this.roadJobs.get(m.id);
    this.roadJobs.delete(m.id);
    const ch = j && this.chunks.get(j.key);
    if (!ch || ch.mesh !== j.mesh || m.error) return;   // chunken är redan ersatt eller borttagen
    const mesh = j.mesh;
    const geom = (o) => {
      if (!o) return null;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(o.p, 3));
      g.setAttribute('color', new THREE.BufferAttribute(o.c, 3));
      g.setIndex(new THREE.BufferAttribute(o.i, 1));
      g.computeBoundingSphere();
      return g;
    };
    this.addRoadMeshes(mesh, geom(m.road), geom(m.mark));
  }

  addRoadMeshes(mesh, road, mark) {
    if (road) { const m = new THREE.Mesh(road, this.matRoad); m.renderOrder = 1; mesh.add(m); }
    if (mark) { const m = new THREE.Mesh(mark, this.matMark); m.renderOrder = 2; mesh.add(m); }
  }

  // Vattenytan för en chunk: en fyrkant per ruta där något hörn är vatten, på vattnets nivå
  // (hav: 0 m). Ingen vattenyta = null. Barn till chunkens mesh: syns, flyttas och tas bort med den.
  // Vägar (om valt) och broar som egna barn-meshar till chunken: de följer chunkens trianglar och byggs
  // om med den. Returnerar de vägrutor som saknades (chunken byggs om när de kommit) eller null.
  addRoads(mesh, d, res, size, cell, ph) {
    if (d.z < BRIDGE_Z) return null;
    const roads = !!this.cfg.roads && d.z >= ROAD_Z && this.cfg.source !== 'street';   // kartläget har redan vägar
    const RZ = 14, keys = [], raw = [], wait = [], plain = [];
    let pend = false;            // broar som inte är uträknade än
    if (d.z >= RZ) keys.push([d.tx >> (d.z - RZ), d.ty >> (d.z - RZ)]);
    else { const f = 1 << (RZ - d.z); for (let j = 0; j < f; j++) for (let i = 0; i < f; i++) keys.push([d.tx * f + i, d.ty * f + j]); }
    const O = geo.tileOrigin(d.z, d.tx, d.ty), sc = geo.tileSize(RZ) / 4096;
    this._deckCoarse = false;
    this._deckMiss = new Set();          // det som saknades (finaste höjddatan, vägrutor) – chunken byggs om när det kommer
    for (const [rx, ry] of keys) {
      const k = rx + '/' + ry, r = this.roadData.get(k);
      if (r) { this.roadData.delete(k); this.roadData.set(k, r); }   // LRU: används nu
      if (!r) { wait.push(k); this.roadTile(rx, ry); continue; }
      const o = geo.tileOrigin(RZ, rx, ry);
      // Broar: förlängda till svackans kanter, med däckets höjd vid ändarna och lyft där de korsar
      // varandra (samma som fysiken)
      // Broarnas höjder beror på grannrutornas broar: saknas någon grannruta som hämtas ritas broarna
      // först när den kommit (annars räknas alla broar i 3 × 3 rutor om för varje ny grannruta – i en
      // stad med hundratals broar 100–700 ms varje gång)
      let nbWait = false;
      if (r.some((l) => l[0] & 0x200)) {
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nk = (rx + dx) + '/' + (ry + dy);
          if ((dx || dy) && !this.roadData.has(nk)) {
            wait.push(nk); this.roadTile(rx + dx, ry + dy);
            const p = this.roadCache && this.roadCache.get(nk);
            if (p && !p.done) nbWait = true;
          }
        }
      }
      // Broarna ritas först när deras uträkning gjorts i kön (prepBridges) – annars 50–200 ms i ett svep i en storstad
      const bl = nbWait ? null : this.listQuick(rx, ry);
      if (!bl) pend = true; else if (bl.length) raw.push({ rx, ry, bl, ox: o.x - O.x, oz: o.z - O.z });
      // Väglagret (bara om det är valt): byggs i vägtråden (roadworker.js). Broar utan däck (platta) ritas inte.
      if (roads) for (const l of r) if (!(l[0] & 0x200)) plain.push({ l, ox: o.x - O.x, oz: o.z - O.z, sc });
    }
    const step = Math.min(cell, d.z >= MAX_Z ? 6 : 15), marks = d.z >= MARK_Z;
    if (plain.length) this.roadJob(mesh, d, res, size, step, marks, plain);
    // Förra byggets broar flyttas med direkt. Kön (runBridgeJob) räknar broarnas höjder och bygger om dem om
    // något ändrats – marken syns direkt, och broarna försvinner aldrig medan de räknas om.
    const old = this.chunks.get(d.key), om = old && old.mesh.userData;
    if (om && om.brMeshes && (raw.length || pend) && (ph || !om.brMeshes.some((m) => m.userData.deck))) {
      for (const m of om.brMeshes) { old.mesh.remove(m); if (m.userData.deck) m.material = ph.mat; mesh.add(m); }
      mesh.userData.brSig = om.brSig; mesh.userData.brMeshes = om.brMeshes; om.brMeshes = null;
    }
    if (raw.length) this.bridgeJobs.push({ mesh, d, res, size, ph, raw, lines: [], O, step, tries: old && old.deckTries || 0 });
    return wait.length ? wait : null;
  }

  // Broarnas ändhöjder m.m. för en ruta, några ms i taget. true = klart
  bridgeLines(j, until) {
    const { raw, lines, size } = j, pm = this._deckMiss, pc = this._deckCoarse;
    this._deckMiss = j.miss || (j.miss = new Set()); this._deckCoarse = false;
    try {
      for (j.r = j.r || 0; j.r < raw.length; j.r++, j.k = 0) {
        const { rx, ry, bl, ox, oz } = raw[j.r], o = geo.tileOrigin(14, rx, ry);
        for (j.k = j.k || 0; j.k < bl.length; j.k++) {
          if (performance.now() > until) return false;
          const b = bl[j.k], ends = [b.hA, b.hB];
          ends.bumps = b.bumps; ends.cut = b.cut; ends.grouped = !!b.group;
          ends.ramp = this.bridgeRamps(b, o.x, o.z);           // samma övergång vid ändarna som fysiken
          // Linjen i den här rutans koordinater (samma punkter som fysiken): en grannrutas bro har sin
          // egen ruta som origo i b.l
          const n = b.x.length, l = new Array(1 + n * 2);
          l[0] = b.code;
          for (let i = 0; i < n; i++) { l[1 + i * 2] = b.x[i]; l[2 + i * 2] = b.z[i]; }
          lines.push({ l, ox, oz, sc: 1, ends });
        }
        // Broar som hänger ihop: ett gemensamt däck med räcken längs ytterkanten (bara den här rutans del)
        // (stora grupper delas i remsor om 24 cellrader som byggs var för sig)
        const ts = geo.tileSize(14);
        for (const G of new Set(bl.map((b) => b.group).filter(Boolean))) {
          const a = Math.max(0, Math.floor((Math.max(0, -oz) - G.z0) / G.cs - 0.5)), b = Math.min(G.H - 1, Math.ceil((Math.min(ts, size - oz) - G.z0) / G.cs + 0.5));
          for (let q = a; q < b; q += 24) lines.push({ group: G, ox, oz, ts, ja: q, jb: Math.min(b, q + 24) });
        }
      }
      return true;
    } finally {
      j.coarse = j.coarse || this._deckCoarse;
      this._deckMiss = pm; this._deckCoarse = pc;
    }
  }

  // Signatur av innehållet (broarna, deras ändhöjder och grupper) – inte globala räknare som ändras hela tiden
  bridgeSig({ lines, res, d, ph }) {
    if (!this._gid) { this._gid = new WeakMap(); this._gn = 0; }
    const gid = (G) => { let v = this._gid.get(G); if (!v) this._gid.set(G, v = ++this._gn); return v; };
    let sig = res + ':' + (d.ver || 0) + ':' + (ph ? ph.s + ',' + ph.ou + ',' + ph.ov : '-');
    for (const L of lines) {
      if (L.group) { sig += ';G' + gid(L.group) + ',' + L.ox.toFixed(1) + ',' + L.ja; continue; }
      const e = L.ends, r = e.ramp || {};
      sig += ';' + L.l[0] + ',' + L.l[1] + ',' + L.l[2] + ',' + L.l.length + ',' + e[0] + ',' + e[1] + ',' + r.gA + ',' + r.gB + ',' + (e.grouped ? 1 : 0) + ',' + L.ox.toFixed(1);
    }
    return sig;
  }

  runBridgeJob(j) {
    const { mesh, d, res, size, ph, lines, O, step } = j, tj = performance.now(), ud = mesh.userData;
    if (!j.sig) {
      if (!this.bridgeLines(j, tj + 2.5)) return false;
      j.sig = this.bridgeSig(j);
      // Brofästen räknade på grövre höjddata: rutan byggs om när finaste nivån laddats
      const ch = this.chunks.get(d.key);
      if (j.coarse && ch && ch.mesh === mesh) {
        ch.deckTries = j.tries + 1;
        if (ch.deckTries <= 5 && j.miss.size) { ch.deckWait = [...new Set([...(ch.deckWait || []), ...j.miss])]; ch.deckRetry = performance.now() + 1000; }
      }
      if (ud.brMeshes && ud.brSig === j.sig) return true;       // samma broar som förut
      if (performance.now() - tj > 1.5) return false;
    }
    const miss = this._deckMiss; this._deckMiss = null;
    const hAt = (x, z) => sampleTri(d, res, x / size, z / size);
    const deck = (line) => line.ends || null;
    const onRoad = (x, z, r) => this.roadNear(O.x + x, O.z + z, r);
    const isWater = (x, z) => this.inWaterPoly(O.x + x, O.z + z);
    const groundAt = (x, z) => this.heightAt(O.x + x, O.z + z);
    const deckBelow = (x, z, h) => this.deckBelow(O.x + x, O.z + z, h);
    // Brodäckens ovansida får chunkens flygbild (samma koordinater som marken)
    const uv = ph ? (x, z) => [(ph.ou + x / size) / ph.s, 1 - (ph.ov + z / size) / ph.s] : null;
    // Några broar i taget (högst ~3 ms per bildruta); allt samlas i samma buffertar och blir en mesh på slutet
    const t0 = performance.now(), opt = { roads: false, marks: false, bridges: true, step, onRoad, isWater, groundAt, deckBelow, uv, buf: j.buf || (j.buf = {}) };
    let i = j.i || 0, g = null;
    do {
      const L = lines[i];
      if (L.group && !groupDrop(L.group, L.ox, L.oz, groundAt, isWater, t0 + 3)) break;
      i++;
      opt.last = i === lines.length;
      g = buildRoadGeometry([L], size, hAt, deck, opt);
    } while (i < lines.length && performance.now() - t0 < 2.5);
    j.i = i;
    this._deckMiss = miss;
    if (!g || !opt.last) return false;
    const list = [];
    if (g.road) { const m = new THREE.Mesh(g.road, this.matRoad); m.renderOrder = 1; list.push(m); }
    if (g.mark) { const m = new THREE.Mesh(g.mark, this.matMark); m.renderOrder = 2; list.push(m); }
    if (g.bridge) list.push(new THREE.Mesh(g.bridge, this.matBridge));
    if (g.deck) { const m = new THREE.Mesh(g.deck, ph.mat); m.userData.deck = true; list.push(m); }
    if (ud.brMeshes) for (const m of ud.brMeshes) { mesh.remove(m); m.geometry.dispose(); }
    for (const m of list) mesh.add(m);
    ud.brSig = j.sig; ud.brMeshes = list;
    return true;
  }

  // Brons ändar: markens höjd där (ändarna ligger en bit in i marken). Däcket går rakt mellan dem – samma
  // för ritningen och fysiken. b: en bro ur bridgeList, (ox, oz): rutans hörn i världen.
  bridgeRamps(b, ox, oz) {
    if (b.fixed) return { gA: null, gB: null };       // gångbro med egna höjder (footLift)
    const n = b.x.length;
    // Den ursprungliga marken (sänkningen under når aldrig ändarna); saknas finaste höjddatan byggs chunken om
    const g = (i) => this.origHeight(ox + b.x[i], oz + b.z[i]);
    // En bro i flera OSM-bitar (t.ex. Ölandsbron, bitar i rad eller omlott): alla bitar delar EN rak linje
    // mellan hela brons två yttersta ändar
    const xA = ox + b.x[0], zA = oz + b.z[0], xB = ox + b.x[n - 1], zB = oz + b.z[n - 1];
    const S = this.bridgeSystem(xA, zA, xB, zB);
    if (S) {
      const ex = S.x1 - S.x0, ez = S.z1 - S.z0, L2 = ex * ex + ez * ez || 1;
      const at = (x, z) => S.h0 + (S.h1 - S.h0) * Math.max(0, Math.min(1, ((x - S.x0) * ex + (z - S.z0) * ez) / L2));
      return { gA: at(xA, zA), gB: at(xB, zB) };
    }
    // En ände som sitter på en annan bro (crossBridges) får den brons höjd (hA/hB), inte markens
    let gA = b.attA ? null : g(0), gB = b.attB ? null : g(n - 1);
    if (gA != null && gB != null) {   // en ände i vattnet: plant i den andra ändens höjd
      const wA = this.waterAt(xA, zA), wB = this.waterAt(xB, zB);
      if (wA && !wB) gA = gB; else if (wB && !wA) gB = gA;
    }
    return { gA, gB };
  }

  // Alla broar (OSM-linjer) som hänger ihop med bron A–B: en ände ligger på (inom 5 m från) en annan. Ger de två
  // ändar som ligger längst isär { x0, z0, h0, x1, z1, h1 } eller null om bron är ensam. Höjden är marken där;
  // en ände i vattnet eller utan höjddata får den andra ändens höjd (aldrig ner till havsytan mitt i bron).
  bridgeSystem(xA, zA, xB, zB) {
    // Sparas tills fler vägrutor eller höjdrutor kommit
    if (!this.sysCache) this.sysCache = new Map();
    const ck = Math.round(xA) + ',' + Math.round(zA) + ',' + Math.round(xB) + ',' + Math.round(zB), gen = this.roadData.size + ':' + (this.fineGen || 0);
    const hit = this.sysCache.get(ck);
    // (ny data – vägrutor, höjdrutor – kommer hela tiden under laddningen: räkna om högst varannan sekund)
    if (hit && (hit.gen === gen || performance.now() - hit.t < 2000)) return hit.v;
    const mem = [];
    const v = this.bridgeSystemCalc(xA, zA, xB, zB, mem);
    // Samma svar för alla broar i systemet (annars räknar varje bro om hela systemet – i en storstad tusentals gånger)
    const t = performance.now();
    this.sysCache.set(ck, { gen, v, t });
    for (const Q of mem) {
      const a = Q[0], b = Q[Q.length - 1];
      this.sysCache.set(Math.round(a[0]) + ',' + Math.round(a[1]) + ',' + Math.round(b[0]) + ',' + Math.round(b[1]), { gen, v, t });
    }
    while (this.sysCache.size > 3000) this.sysCache.delete(this.sysCache.keys().next().value);
    return v;
  }

  // Vägrutans broar som punktlistor (rutans egna koordinater) med omslutande ruta – räknas en gång per vägruta
  bridgePts(r) {
    let c = this._brPts && this._brPts.get(r);
    if (c) return c;
    if (!this._brPts) this._brPts = new WeakMap();
    const sc = geo.tileSize(14) / 4096;
    c = [];
    for (const l of r) {
      if (!(l[0] & 0x200) || l.length < 5) continue;
      const Q = [];
      let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
      for (let k = 1; k + 1 < l.length; k += 2) {
        const x = l[k] * sc, z = l[k + 1] * sc;
        Q.push([x, z]);
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (z < z0) z0 = z; if (z > z1) z1 = z;
      }
      c.push({ l, Q, x0, z0, x1, z1 });
    }
    this._brPts.set(r, c);
    return c;
  }

  bridgeSystemCalc(xA, zA, xB, zB, mem) {
    const sc = geo.tileSize(14) / 4096, lines = [], seen = new Set();
    const tilesOf = (x0, z0, x1, z1) => {
      const a = geo.worldToTile(14, Math.min(x0, x1), Math.min(z0, z1)), b = geo.worldToTile(14, Math.max(x0, x1), Math.max(z0, z1)), out = [];
      for (let ty = a.ty - 1; ty <= b.ty + 1; ty++) for (let tx = a.tx - 1; tx <= b.tx + 1; tx++) out.push([tx, ty]);
      return out;
    };
    const near = (P, x, z) => {
      for (let i = 0; i + 1 < P.length; i += 1) {
        const [ax, az] = P[i], [bx, bz] = P[i + 1] || P[i], ex = bx - ax, ez = bz - az, L2 = ex * ex + ez * ez || 1;
        const t = Math.max(0, Math.min(1, ((x - ax) * ex + (z - az) * ez) / L2));
        if (Math.hypot(ax + ex * t - x, az + ez * t - z) < 5) return true;
      }
      return false;
    };
    const touches = (P, Q) => near(P, Q[0][0], Q[0][1]) || near(P, Q[Q.length - 1][0], Q[Q.length - 1][1]) ||
      near(Q, P[0][0], P[0][1]) || near(Q, P[P.length - 1][0], P[P.length - 1][1]);
    const queue = [[[xA, zA], [xB, zB]]];
    for (let q = 0; q < queue.length && q < 60; q++) {
      const P = queue[q];
      let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
      for (const [x, z] of P) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); }
      for (const [tx, ty] of tilesOf(x0, z0, x1, z1)) {
        const r = this.roadData.get(tx + '/' + ty);
        if (!r) continue;
        const o = geo.tileOrigin(14, tx, ty);
        for (const e of this.bridgePts(r)) {
          if (seen.has(e.l)) continue;
          // Snabb koll först: ligger brons omslutande ruta alls inom 5 m från den här?
          if (o.x + e.x0 > x1 + 5 || o.x + e.x1 < x0 - 5 || o.z + e.z0 > z1 + 5 || o.z + e.z1 < z0 - 5) continue;
          const Q = e.Q.map((p) => [o.x + p[0], o.z + p[1]]);
          if (!touches(P, Q)) continue;
          seen.add(e.l); lines.push(Q); queue.push(Q);
        }
      }
    }
    if (mem) mem.push(...lines);
    if (lines.length < 2) return null;
    const E = [];
    for (const Q of lines) E.push(Q[0], Q[Q.length - 1]);
    let best = -1, e0 = null, e1 = null;
    for (let i = 0; i < E.length; i++) for (let j = i + 1; j < E.length; j++) {
      const d = Math.hypot(E[i][0] - E[j][0], E[i][1] - E[j][1]);
      if (d > best) { best = d; e0 = E[i]; e1 = E[j]; }
    }
    // Når systemet inte längre än bron själv (förlängd till kanterna) är det bara parallella broar, t.ex. två spår:
    // bron har sina egna ändar (OSM-linjernas ändar kan ligga nere i vägporten)
    if (best <= Math.hypot(xB - xA, zB - zA)) return null;
    const hOf = (P) => { const h = this.waterAt(P[0], P[1]) ? null : this.origHeight(P[0], P[1]); return h == null || !isFinite(h) ? null : h; };
    let h0 = hOf(e0), h1 = hOf(e1);
    if (h0 == null && h1 == null) h0 = h1 = 2; else if (h0 == null) h0 = h1; else if (h1 == null) h1 = h0;
    return { x0: e0[0], z0: e0[1], h0, x1: e1[0], z1: e1[1], h1 };
  }

  bridgeAt(x, z, y) {
    const t = geo.worldToTile(14, x, z), k = t.tx + '/' + t.ty;
    let c = this.bridgeCache.get(k);
    const now = performance.now();
    if (!c || now - c.t > 2000) {
      const r = this.roadData.get(k);
      if (!r) return null;
      // Ritningen väntar med broarna tills grannrutorna kommit (se bygget av chunken): då finns de inte
      // för fysiken heller, annars kör bilen på en bro som inte syns
      if (this.roadCache && r.some((l) => l[0] & 0x200)) {
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nk = (t.tx + dx) + '/' + (t.ty + dy);
          if ((dx || dy) && !this.roadData.has(nk)) { const p = this.roadCache.get(nk); if (p && !p.done) return null; }
        }
      }
      const BL = this.listQuick(t.tx, t.ty);
      if (!BL) return null;                 // räknas i kön (ritas inte heller än)
      const o = geo.tileOrigin(14, t.tx, t.ty), sc = geo.tileSize(14) / 4096, list = [];
      for (const br of BL) {
        const l = br.l, hA = br.hA, hB = br.hB, n = br.x.length, bs = br.s, len = br.len;
        const bx = new Float32Array(n), bz = new Float32Array(n);
        let minx = 1e9, maxx = -1e9, minz = 1e9, maxz = -1e9;
        for (let i = 0; i < n; i++) {
          bx[i] = o.x + br.x[i]; bz[i] = o.z + br.z[i];
          minx = Math.min(minx, bx[i]); maxx = Math.max(maxx, bx[i]); minz = Math.min(minz, bz[i]); maxz = Math.max(maxz, bz[i]);
        }
        const hw = bridgeHalfWidth(l[0]), R = this.bridgeRamps(br, o.x, o.z);
        list.push({ x: bx, z: bz, s: bs, len, hA, hB, hw, minx: minx - hw, maxx: maxx + hw, minz: minz - hw, maxz: maxz + hw,
          gA: R.gA, gB: R.gB, bumps: br.bumps });
      }
      const groups = new Set();
      for (const br of BL) if (br.group) groups.add(br.group);
      c = { t: now, list, groups: [...groups], ox: o.x, oz: o.z };
      this.bridgeCache.set(k, c);
      if (this.bridgeCache.size > 64) this.bridgeCache.delete(this.bridgeCache.keys().next().value);
    }
    // Flera däck under punkten (broar som går ihop, delar sig eller ligger tätt): det högsta som fordonet
    // når utan att kliva upp (högst 0,5 m över det), annars det lägsta av de högre – så att fordonet inte
    // hoppar upp på ett däck som ligger en bit över det där däcken överlappar
    // Däck som nästan ligger i samma höjd där de överlappar (en ramp som går ihop med en viadukt i en
    // annan lutning) vägs ihop efter hur långt in på varje däck punkten ligger: inget trappsteg mellan dem.
    let best = null, above = null, n = 0;
    const hs = this._deckH || (this._deckH = new Float64Array(16)), es = this._deckE || (this._deckE = new Float64Array(16));
    for (const b of c.list) {
      const h = bridgeDeckAt(b, x, z);
      if (h == null || (y != null && y <= h - 2.5)) continue;
      if (n < 16) { hs[n] = h; es[n++] = deckEdge; }
      if (y == null || h <= y + 0.5) { if (best == null || h > best) best = h; }
      else if (above == null || h < above) above = h;
    }
    // Där däcken i en grupp fogats ihop (mellan dem) finns bara gruppens däck
    if (!n && c.groups.length) {
      for (const G of c.groups) {
        const h = groupDeckAt(G, x - c.ox, z - c.oz);
        if (h == null || (y != null && y <= h - 2.5)) continue;
        if (y == null || h <= y + 0.5) { if (best == null || h > best) best = h; }
        else if (above == null || h < above) above = h;
      }
    }
    const ref = best != null ? best : above;
    if (n < 2) return ref;
    let sw = 0, sh = 0;
    for (let i = 0; i < n; i++) {
      const dh = Math.abs(hs[i] - ref);
      if (dh >= 1.2) continue;
      const wd = dh <= 0.6 ? 1 : 1 - smooth01((dh - 0.6) / 0.6);
      const w = Math.max(0.02, Math.min(1, es[i] / 2.5)) * wd;
      sw += w; sh += w * hs[i];
    }
    return sw > 0 ? sh / sw : ref;
  }

  // Broarna i z14-vägrutan (rx, ry), förlängda (bridgeExt), med ändar som sitter på andra broar,
  // lyft där de korsar varandra (crossBridges) och räcken borttagna där broar möts (railCuts):
  // [{ l, hA, hB, x, z, s (m från rutans hörn, båglängd), len, code, bumps, cut }].
  // Samma lista för ritningen och fysiken. Broarna i grannrutorna (3 × 3) räknas med, så att en bro som
  // når in i flera rutor får samma höjder i alla. Sparas tills någon av rutorna byts (inte om
  // höjddatan var grov).
  bridgeRaw(rx, ry) {
    const g = this.bridgeRawGen(rx, ry);
    for (;;) { const r = g.next(); if (r.done) return r.value; }
  }

  // I bitar. Vid varje yield lämnas _deckMiss/_deckCoarse som de var och tas tillbaka efteråt.
  *bridgeRawGen(rx, ry) {
    const r = this.roadData.get(rx + '/' + ry);
    if (!r) return [];
    if (!this.bridgeRawCache) this.bridgeRawCache = new WeakMap();
    const NB = [[0, 0], [-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]];
    const hit = this.bridgeRawCache.get(r);
    if (hit && (!hit.coarse || this.stillCoarse(hit)) && NB.every(([dx, dy], i) => this.roadData.get((rx + dx) + '/' + (ry + dy)) === hit.deps[i])) {
      if (hit.coarse) this.markCoarse(hit.miss || []);
      return hit.list;
    }
    const pm = this._deckMiss;
    const mine = this._deckMiss = new Set();
    const o = geo.tileOrigin(14, rx, ry), sc = geo.tileSize(14) / 4096, all = [], deps = [];
    const prev = this._deckCoarse;
    this._deckCoarse = false;
    let mc = false;
    const out = () => { mc = this._deckCoarse; this._deckMiss = pm; this._deckCoarse = prev; };
    const back = () => { this._deckMiss = mine; this._deckCoarse = mc; };
    const nbr = NB.map(([dx, dy]) => this.roadData.get((rx + dx) + '/' + (ry + dy)));
    for (const [dx, dy] of NB) {
      const rr = nbr[deps.length];
      deps.push(rr);
      if (!rr) continue;
      const on = geo.tileOrigin(14, rx + dx, ry + dy), offx = on.x - o.x, offz = on.z - o.z, home = !dx && !dy, ts = geo.tileSize(14);
      for (const l0 of rr) {
        if (!(l0[0] & 0x200)) continue;
        out(); yield; back();
        const e = this.bridgeExt(l0, on.x, on.z, sc);
        if (!e || e.flat) continue;
        const l = e.l, n = (l.length - 1) / 2, x = new Float64Array(n), z = new Float64Array(n), s = new Float64Array(n);
        let len = 0;
        for (let i = 0; i < n; i++) {
          x[i] = offx + l[1 + i * 2] * sc; z[i] = offz + l[2 + i * 2] * sc;
          if (i) len += Math.hypot(x[i] - x[i - 1], z[i] - z[i - 1]);
          s[i] = len;
        }
        // En grannrutas bro som (förlängd, bridgeExt) når in i vår ruta räknas också som vår
        let own = home;
        for (let i = 0; !own && i + 1 < n; i++) {
          if (Math.max(x[i], x[i + 1]) > -5 && Math.min(x[i], x[i + 1]) < ts + 5 && Math.max(z[i], z[i + 1]) > -5 && Math.min(z[i], z[i + 1]) < ts + 5) own = true;
        }
        // Samma bro finns ofta i flera rutor (hopfogad över rutkanten): bara en gång
        if (!home && all.some((b) => b.code === l[0] && Math.abs(b.len - len) < 4 &&
          ((Math.hypot(b.x[0] - x[0], b.z[0] - z[0]) < 3 && Math.hypot(b.x[b.x.length - 1] - x[n - 1], b.z[b.z.length - 1] - z[n - 1]) < 3) ||
           (Math.hypot(b.x[0] - x[n - 1], b.z[0] - z[n - 1]) < 3 && Math.hypot(b.x[b.x.length - 1] - x[0], b.z[b.z.length - 1] - z[0]) < 3)))) continue;
        all.push({ l, hA: e.hA, hB: e.hB, x, z, s, len, code: l[0], bumps: null, cut: null, own, under: e.under });
      }
    }
    const coarse = this._deckCoarse;
    for (const step of [() => crossBridges(all, (x, z) => this.heightAt(o.x + x, o.z + z)), () => railCuts(all.filter((b) => b.own), all)]) {
      const it = step();
      while (!it.next().done) { out(); yield; back(); }
    }
    const list = all.filter((b) => b.own);
    this._deckCoarse = prev || coarse;
    const miss = [...this._deckMiss];
    this._deckMiss = pm;
    if (pm) for (const k of miss) pm.add(k);
    this.bridgeRawCache.set(r, coarse ? { list, deps, coarse: true, gen: this.fineGen || 0, miss } : { list, deps });
    return list;
  }

  // Broarna i rutan som de ska användas: varje bro räknas i sin "ägarruta" (där brons mitt ligger, med
  // den rutans grannar) och kopieras därifrån, så att den har samma höjder i alla rutor den når in i
  // (fysiken frågar rutan under bilen, ritningen rutan under chunken).
  bridgeList(rx, ry) {
    const g = this.bridgeListGen(rx, ry);
    let r;
    while (!(r = g.next()).done);
    return r.value;
  }

  // Samma som bridgeList men i bitar (yield mellan broarna) – för kön (stepBrPrep)
  *bridgeListGen(rx, ry) {
    const raw = yield* this.bridgeRawGen(rx, ry);
    const k = rx + '/' + ry;
    if (!this.bridgeListCache) this.bridgeListCache = new Map();
    if (!raw.length) { this.bridgeListCache.set(k, { raw, owners: [], list: raw, coarse: false, t: 0, rd: this.roadData.get(k) }); return raw; }
    const hit = this.bridgeListCache.get(k);
    // (grova ändhöjder – finaste höjddatan saknas – sparas också, men räknas om efter 1,5 s)
    if (hit && hit.raw === raw && (!hit.coarse || performance.now() - hit.t < 1500) && hit.owners.every(([x, y, ref]) => this.bridgeRaw(x, y) === ref)) {
      if (hit.coarse) this.markCoarse(hit.miss || []);
      return hit.list;
    }
    const o = geo.tileOrigin(14, rx, ry), owners = [], list = [];
    for (const b0 of raw) {
      const b = Object.assign({}, b0);
      list.push(b);
      let i = 0;
      const m = b.len / 2;
      while (i < b.x.length - 2 && b.s[i + 1] < m) i++;
      const tw = geo.worldToTile(14, o.x + (b.x[i] + b.x[i + 1]) / 2, o.z + (b.z[i] + b.z[i + 1]) / 2);
      if (tw.tx === rx && tw.ty === ry) continue;
      const ol = yield* this.bridgeRawGen(tw.tx, tw.ty);
      owners.push([tw.tx, tw.ty, ol]);
      const oo = geo.tileOrigin(14, tw.tx, tw.ty), offx = oo.x - o.x, offz = oo.z - o.z, n = b.x.length;
      const src = ol.find((c) => c.code === b.code && Math.abs(c.len - b.len) < 4 &&
        Math.hypot(c.x[0] + offx - b.x[0], c.z[0] + offz - b.z[0]) < 3 &&
        Math.hypot(c.x[c.x.length - 1] + offx - b.x[n - 1], c.z[c.z.length - 1] + offz - b.z[n - 1]) < 3);
      if (!src) continue;
      b.hA = src.hA; b.hB = src.hB; b.bumps = src.bumps; b.cut = src.cut; b.attA = src.attA; b.attB = src.attB; b.fixed = src.fixed;
      yield;
    }
    // En bro vars båda ändar ligger på en längre bro (samma bro i flera OSM-bitar, t.ex. Ölandsbron) tas
    // bort: annars ligger flera raka däck med olika lutning omlott (sicksack)
    const onLine = (c, x, z) => {
      for (let i = 0; i + 1 < c.x.length; i++) {
        const ex = c.x[i + 1] - c.x[i], ez = c.z[i + 1] - c.z[i], L2 = ex * ex + ez * ez || 1;
        const t = Math.max(0, Math.min(1, ((x - c.x[i]) * ex + (z - c.z[i]) * ez) / L2));
        if (Math.hypot(c.x[i] + ex * t - x, c.z[i] + ez * t - z) < 3) return true;
      }
      return false;
    };
    // (omslutande rutor först: ändarna måste ligga inom 3 m från c; ursprungsordningen i stället för indexOf)
    const bx = list.map((c, i) => {
      let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
      for (let k = 0; k < c.x.length; k++) { x0 = Math.min(x0, c.x[k]); x1 = Math.max(x1, c.x[k]); z0 = Math.min(z0, c.z[k]); z1 = Math.max(z1, c.z[k]); }
      c._oi = i;
      return [x0 - 3, x1 + 3, z0 - 3, z1 + 3];
    });
    const inB = (c, x, z) => { const q = bx[c._oi]; return x >= q[0] && x <= q[1] && z >= q[2] && z <= q[3]; };
    for (let i = list.length - 1; i >= 0; i--) {
      const b = list[i], n = b.x.length;
      if (list.some((c) => c !== b && (c.len > b.len || (c.len === b.len && c._oi < b._oi)) &&
          inB(c, b.x[0], b.z[0]) && inB(c, b.x[n - 1], b.z[n - 1]) &&
          onLine(c, b.x[0], b.z[0]) && onLine(c, b.x[n - 1], b.z[n - 1]))) list.splice(i, 1);
    }
    yield;
    const pc = this._deckCoarse;
    let coarse = false;
    for (const b of list) {
      this._deckCoarse = false;
      b.ramp = this.bridgeRamps(b, o.x, o.z);   // för grupperade däck (deckH)
      if (this._deckCoarse) coarse = true;
      yield;
    }
    this._deckCoarse = pc || coarse;
    this.groupsFor(k, list);
    this.bridgeListCache.set(k, { raw, owners, list, coarse, t: performance.now(), miss: coarse && this._deckMiss ? [...this._deckMiss] : null });
    if (this.bridgeListCache.size > 600) this.bridgeListCache.delete(this.bridgeListCache.keys().next().value);
    return list;
  }

  // Bro l (kod, x0, y0, … i z14-rutans enheter; rutans origo ox/oz i världen, sc m per enhet), förlängd
  // till svackans kanter: { l, hA, hB } med däckets höjd vid de nya ändarna, eller null.
  // Höjddatan saknar broar och svackan under är ofta bredare än OSM:s bro – annars slutar däcket nere i
  // sluttningen. Från varje ände går vi utåt (rakt fram) så länge marken stiger brantare än 5 % (en
  // slänt; vägar lutar mindre), högst 25 m. Finaste höjddatan används (inte den nivå som råkar synas);
  // saknas den sätts this._deckCoarse (chunken byggs då om) och resultatet sparas inte.
  // Även grovt uträknade broar sparas (annars räknas alla broar i 3 × 3 vägrutor om vid varje ombyggnad –
  // 100–400 ms i en stad med många broar). De gäller tills ny finare höjddata eller nya vägar kommit (fineGen).
  bridgeExt(l, ox, oz, sc) {
    if (!this.bridgeExtCache) this.bridgeExtCache = new WeakMap();
    const hit = this.bridgeExtCache.get(l);
    if (hit && !hit.coarseOf) return hit;
    if (hit && this.stillCoarse(hit)) { this.markCoarse(hit.miss); return hit.coarseOf.v; }
    const pm = this._deckMiss, pc = this._deckCoarse;
    this._deckMiss = new Set(); this._deckCoarse = false;
    const v = this.bridgeExtCalc(l, ox, oz, sc);
    const coarse = this._deckCoarse, miss = [...this._deckMiss];
    this._deckMiss = pm; this._deckCoarse = pc;
    if (coarse) {
      this.bridgeExtCache.set(l, { coarseOf: { v }, gen: this.fineGen || 0, miss });
      this.markCoarse(miss);
    }
    return v;
  }

  // Gäller ett grovt uträknat resultat fortfarande? Ja tills något av det som saknades (finaste höjdrutan,
  // vägrutan) har kommit. Rutor utanför området där finaste nivån laddas kommer aldrig – förr räknades
  // allt grovt om så fort någon ruta alls kom (fineGen), i en stad med många broar nästan hela tiden.
  // Kollas bara en gång per fineGen.
  stillCoarse(hit) {
    const g = this.fineGen || 0;
    if (hit.gen === g || hit.chk === g) return true;
    if (!hit.miss || !hit.miss.length) return false;
    if (!this.missArrived(hit.miss)) { hit.chk = g; return true; }
    return false;
  }

  // Har något av det som saknades (miss: 'h'+höjdruta, 'r'+vägruta) kommit, och laddas inget av resten
  // längre? Annars räknas broarna om en gång för varje ny höjdruta (upp till ~20 gånger per vägruta
  // medan en stad laddas, 50–300 ms varje gång).
  missArrived(miss) {
    let got = false;
    for (const k of miss) {
      if (k[0] === 'r') {
        const rk = k.slice(1);
        if (this.roadData.has(rk)) got = true;
        else if (this.roadCache && this.roadCache.has(rk) && !this.roadCache.get(rk).done) return false;   // hämtas
        continue;
      }
      const t = this.data.get(k.slice(1));
      if (!t) continue;
      if (t.state === 'ok' && !t.synthetic) got = true;
      else if (t.state === 'queued' || t.state === 'loading') return false;
    }
    return got;
  }

  // Resultatet bygger på grövre data: chunken byggs om när det som saknades kommit
  markCoarse(miss) {
    this._deckCoarse = true;
    if (this._deckMiss) for (const k of miss) this._deckMiss.add(k);
  }

  bridgeExtCalc(l, ox, oz, sc) {
    const n = (l.length - 1) / 2;
    if (n < 2) return null;
    const prev = this._deckCoarse;
    this._deckCoarse = false;
    const X = (i) => ox + l[1 + i * 2] * sc, Z = (i) => oz + l[2 + i * 2] * sc;
    const foot = (l[0] & 15) === 7, slope = underSlope(l[0]);
    const end = (i, j) => {
      const dx = X(i) - X(j), dz = Z(i) - Z(j), L = Math.hypot(dx, dz) || 1, ux = dx / L, uz = dz / L;
      let s = 0, h = this.origHeight(X(i), Z(i));
      if (h == null) return { e: BRIDGE_IN / sc, ux, uz, h: 0 };   // ingen höjddata ännu: provisoriskt (räknas om när den kommit)
      while (s < BRIDGE_CLIMB) {
        // Lutningen över 4 m (mindre brus än 2 m)
        const h4 = this.origHeight(X(i) + ux * (s + 4), Z(i) + uz * (s + 4));
        if (h4 == null) break;
        if (h4 - h < 4 * BRIDGE_DIP) {
          // Platt botten i en vägport: fortsätt om en brant slänt (minst 12 %, 1,5 m) börjar strax framför
          let up = false;
          for (let d = 8; d <= 24 && !up; d += 4) {
            const hd = this.origHeight(X(i) + ux * (s + d), Z(i) + uz * (s + d));
            up = hd != null && hd - h > Math.max(1.5, d * 0.12);
          }
          if (!up) break;
        }
        const h2 = this.origHeight(X(i) + ux * (s + 2), Z(i) + uz * (s + 2));
        s += 2; h = Math.max(h, h2 == null ? h : h2);
      }
      return { e: (s + BRIDGE_IN) / sc, ux, uz, h };   // änden en bit in i marken: ingen glipa
    };
    const A = end(0, 1), B = end(n - 1, n - 2);
    // Gångbro som fortsätter i en annan gångbro (ramp, trappa): ingen förlängning där
    const jA = foot && this.footJoint(X(0), Z(0), A.ux, A.uz), jB = foot && this.footJoint(X(n - 1), Z(n - 1), B.ux, B.uz);
    if (jA) A.e = 0;
    if (jB) B.e = 0;
    if (!A || !B) { this._deckCoarse = prev || this._deckCoarse; return null; }
    // Ingen svacka under bron och bara gång-/cykelvägar under: vägen går i markhöjd
    // över en tunnel (en cykeltunnel under en rondell) – ingen bro, vägen ritas som vanligt
    // Långa broar (över 200 m) är alltid broar: deras grannrutor kan ligga långt bort och aldrig laddas
    let rawLen = 0;
    for (let k = 1; k + 3 < l.length; k += 2) rawLen += Math.hypot(l[k + 2] - l[k], l[k + 3] - l[k + 1]) * sc;
    const flat = rawLen > 200 ? false : this.bridgeIsFlat(l, ox, oz, sc);
    if (flat !== false) {
      const coarse = this._deckCoarse || flat == null;
      this._deckCoarse = prev || coarse;
      if (flat == null) return null;
      const res = { flat: true };
      if (!coarse) this.bridgeExtCache.set(l, res);
      return res;
    }
    let l2 = l.slice();
    l2[1] = Math.round(l[1] + A.ux * A.e); l2[2] = Math.round(l[2] + A.uz * A.e);
    const m = l.length;
    l2[m - 2] = Math.round(l[m - 2] + B.ux * B.e); l2[m - 1] = Math.round(l[m - 1] + B.uz * B.e);
    let hA = A.h, hB = B.h;
    // Vägar, järnvägar och gångvägar under bron: däcket måste gå så högt att man kan köra under.
    // Höjddatan är ofta för grov för bankarna upp mot bron, så landfästena hamnar i markhöjd. Räcker
    // inte bron till för en ramp upp till den höjden förlängs den längs vägen (som en bank), högst 90 m
    // åt varje håll. Själva lyftet görs i crossBridges (under).
    // Den ursprungliga brons del av linjen (vägar som korsar utanför den ligger i markhöjd: en korsning
    // vid landfästet, inte under bron)
    const X0 = ox + l[1] * sc, Z0 = oz + l[2] * sc, X1 = ox + l[m - 2] * sc, Z1 = oz + l[m - 1] * sc;
    let U = this.underRoads(l2, ox, oz, sc, X0, Z0, X1, Z1);
    // Ingen förlängning längre: däcket är rakt och vägen under sänks i stället (levelUnder). Utom för gångbroar:
    // de går upp med trappor över vägen eller spåret (lyftet görs i footLift i roadmesh.js)
    if (foot) U.list = U.list.filter((u) => u.road);
    for (let round = 0; round < (foot ? 1 : 0) && U.list.length; round++) {
      let needA = 0, needB = 0;
      for (const u of U.list) {
        const a = u.h - (hA + (hB - hA) * u.s / (U.len || 1));
        if (a <= 0) continue;
        const W = Math.PI * a / (2 * slope);
        needA = Math.max(needA, W - (u.s - u.plat - 3));
        needB = Math.max(needB, W - (U.len - u.s - u.plat - 3));
      }
      if (jA) needA = 0;
      if (jB) needB = 0;
      if (needA < 2 && needB < 2) break;
      // Banken går ut tills rampen (med genomsnittlig lutning slope · 2/π) möter marken
      const avg = slope * 2 / Math.PI, list = U.list, L0 = U.len;
      const meets = (fromA) => (x, z, d) => {
        const g = this.fineHeight(x, z);
        if (g == null) return true;
        let req = -Infinity;
        for (const u of list) req = Math.max(req, u.h - avg * ((fromA ? u.s : L0 - u.s) - u.plat - 3 + d));
        return g + 0.3 >= req;
      };
      // Högst BRIDGE_EXT utöver sluttningen ovan; räcker det inte blir rampen på bron brantare
      const lenA = Math.hypot(l2[1] - l[1], l2[2] - l[2]) * sc - A.e * sc, lenB = Math.hypot(l2[l2.length - 2] - l[m - 2], l2[l2.length - 1] - l[m - 1]) * sc - B.e * sc;
      if (needA >= 2 && lenA < BRIDGE_EXT - 2) l2 = this.extendLine(l2, 0, BRIDGE_EXT - lenA, ox, oz, sc, meets(true));
      if (needB >= 2 && lenB < BRIDGE_EXT - 2) l2 = this.extendLine(l2, 1, BRIDGE_EXT - lenB, ox, oz, sc, meets(false));
      const ga = this.fineHeight(ox + l2[1] * sc, oz + l2[2] * sc), gb = this.fineHeight(ox + l2[l2.length - 2] * sc, oz + l2[l2.length - 1] * sc);
      if (ga != null) hA = ga;
      if (gb != null) hB = gb;
      U = this.underRoads(l2, ox, oz, sc, X0, Z0, X1, Z1);
    }
    const coarse = this._deckCoarse;
    this._deckCoarse = prev || coarse;
    const res = { l: l2, hA, hB, under: U.list.length ? U.list : null };
    if (!coarse) this.bridgeExtCache.set(l, res);
    return res;
  }

  // Ritas bron l (i z14-rutan med origo o) som vanlig väg? (bridgeExt: ingen svacka och inget som kräver bro under)
  // Bara det som redan är uträknat (bridgeRaw räknar ut alla broar i rutan innan vägarna ritas) – den här
  // anropas för varje gatlykta, skylt och pelare och får inte räkna om något.
  flatBridge(l) {
    let e = this.bridgeExtCache && this.bridgeExtCache.get(l);
    if (e && e.coarseOf) e = e.coarseOf.v;
    return !!(e && e.flat);
  }

  // Vatten under punkten för fysiken: OSM-ytorna där de finns (exakta stränder), annars höjddatans vattenmask
  waterAt(x, z) {
    const t = geo.worldToTile(14, x, z);
    return this.waterData.has(t.tx + '/' + t.ty) ? this.inWaterPoly(x, z) : this.isWaterAt(x, z);
  }

  // Ligger världspunkten i en vattenyta från OSM (hav, sjö, å, kanal)? Saknas ytorna: false.
  inWaterPoly(x, z) {
    const t = geo.worldToTile(14, x, z), ws = this.waterData.get(t.tx + '/' + t.ty);
    if (!ws || !ws.length) return false;
    const px = t.u * 4096, py = t.v * 4096;
    for (const rings of ws) {
      let inside = false;
      for (const r of rings) {
        for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
          const yi = r[i + 1], yj = r[j + 1];
          if ((yi > py) !== (yj > py) && px < (r[j] - r[i]) * (py - yi) / (yj - yi) + r[i]) inside = !inside;
        }
      }
      if (inside) return true;
    }
    return false;
  }

  // Ligger marken under bron l i nivå med landfästena (ingen svacka på FLAT_DIP m eller mer, inget vatten)
  // och korsar bara gång-/cykelvägar under den (minst en)? true/false, null om höjddatan eller grannrutorna saknas.
  bridgeIsFlat(l, ox, oz, sc) {
    const n = (l.length - 1) / 2, X = (i) => ox + l[1 + i * 2] * sc, Z = (i) => oz + l[2 + i * 2] * sc;
    let len = 0;
    for (let i = 0; i + 1 < n; i++) len += Math.hypot(X(i + 1) - X(i), Z(i + 1) - Z(i));
    const gA = this.fineHeight(X(0), Z(0)), gB = this.fineHeight(X(n - 1), Z(n - 1));
    if (gA == null || gB == null) return null;
    let s0 = 0;
    for (let i = 0; i + 1 < n; i++) {
      const L = Math.hypot(X(i + 1) - X(i), Z(i + 1) - Z(i));
      for (let d = 0; d < L; d += 2) {
        const f = d / L, g = this.fineHeight(X(i) + (X(i + 1) - X(i)) * f, Z(i) + (Z(i + 1) - Z(i)) * f);
        if (g == null) return null;
        if (gA + (gB - gA) * (s0 + d) / (len || 1) - g >= FLAT_DIP) return false;
        if (this.inWaterPoly(X(i) + (X(i + 1) - X(i)) * f, Z(i) + (Z(i + 1) - Z(i)) * f)) return false;
      }
      s0 += L;
    }
    const prev = this._deckCoarse;
    this._deckCoarse = false;
    const U = this.underRoads(l, ox, oz, sc, X(0), Z(0), X(n - 1), Z(n - 1));
    const coarse = this._deckCoarse;
    this._deckCoarse = prev || coarse;
    // Inget alls under (en bro över vatten som höjddatan har jämnat ut, en å utan vattenyta): bro
    if (!U.list.length || U.list.some((u) => u.road)) return false;
    return coarse ? null : true;
  }

  // Finns ett brodäck under höjden h (m) i världspunkten? (pelare ska inte stå på en lägre bro)
  deckBelow(x, z, h) {
    const t = geo.worldToTile(14, x, z), k = t.tx + '/' + t.ty;
    if (!this.roadData.has(k)) return true;                            // vet inte: hellre ingen pelare
    // Bara redan uträknade broar (anropas per pelare – får inte räkna om rutans broar)
    const hit = this.bridgeListCache && this.bridgeListCache.get(k), bl = hit ? hit.list : null;
    if (!bl || !bl.length) return false;
    const o = geo.tileOrigin(14, t.tx, t.ty), lx = x - o.x, lz = z - o.z;
    for (const b of bl) {
      let bb = b._bb;
      if (!bb) {
        const m = bridgeHalfWidth(b.code) + 2;
        bb = b._bb = [Infinity, -Infinity, Infinity, -Infinity];
        for (let i = 0; i < b.x.length; i++) { bb[0] = Math.min(bb[0], b.x[i] - m); bb[1] = Math.max(bb[1], b.x[i] + m); bb[2] = Math.min(bb[2], b.z[i] - m); bb[3] = Math.max(bb[3], b.z[i] + m); }
      }
      if (lx < bb[0] || lx > bb[1] || lz < bb[2] || lz > bb[3]) continue;
      const d = deckHeightAt(b, lx, lz);
      if (d != null && d < h - 1.5) return true;
    }
    return false;
  }

  // Ligger någon väg (inte bro) inom r m från vägkanten vid världspunkten x, z? (pelare under broar)
  roadNear(x, z, r) {
    const t = geo.worldToTile(14, x, z), rd = this.roadData.get(t.tx + '/' + t.ty);
    if (!rd) { this.roadTile(t.tx, t.ty); return true; }              // vägarna har inte kommit: räkna med väg
    const o = geo.tileOrigin(14, t.tx, t.ty), sc = geo.tileSize(14) / 4096;
    const px = (x - o.x) / sc, pz = (z - o.z) / sc;
    if (!this.roadBox) this.roadBox = new WeakMap();
    // Rutnät över vägrutan (128 × 128 celler à 32 enheter, ~20 m) med varje vägsegment i de celler det
    // når (halva vägbredden + RN m): bara segmenten nära punkten prövas. En stadsruta har tusentals
    // vägar och frågan ställs tusentals gånger per chunk (pelare, räcken, skyltar).
    const RN = 2;
    if (r <= RN && px >= 0 && px < 4096 && pz >= 0 && pz < 4096) {
      if (!this.roadGrid) this.roadGrid = new WeakMap();
      let G = this.roadGrid.get(rd);
      if (!G) {
        // Kompakt: G.at[cell]..G.at[cell + 1] i G.it pekar ut segmenten (linje G.L[k], punkt G.I[k])
        const L = [], I = [], B = [], at = new Uint32Array(128 * 128 + 1);
        const c = (v) => (v < 0 ? 0 : v > 4095 ? 127 : v >> 5);
        for (const l of rd) {
          const m = (roadWidth(l[0]) / 2 + RN) / sc;
          for (let i = 1; i + 3 < l.length; i += 2) {
            const ax = l[i], az = l[i + 1], bx = l[i + 2], bz = l[i + 3];
            const i0 = c((ax < bx ? ax : bx) - m), i1 = c((ax < bx ? bx : ax) + m), j0 = c((az < bz ? az : bz) - m), j1 = c((az < bz ? bz : az) + m);
            L.push(l); I.push(i); B.push(i0, i1, j0, j1);
            for (let j = j0; j <= j1; j++) for (let k = i0; k <= i1; k++) at[j * 128 + k]++;
          }
        }
        let sum = 0;
        for (let q = 0; q <= 16384; q++) { sum += at[q]; at[q] = sum; }           // slutet av varje cell; fylls bakifrån
        const it = new Uint32Array(sum);
        for (let n = L.length - 1; n >= 0; n--) {
          for (let j = B[n * 4 + 2]; j <= B[n * 4 + 3]; j++) for (let k = B[n * 4]; k <= B[n * 4 + 1]; k++) it[--at[j * 128 + k]] = n;
        }
        G = { L, I, at, it };
        this.roadGrid.set(rd, G);
      }
      const cell = (pz >> 5) * 128 + (px >> 5);
      for (let q = G.at[cell], e = G.at[cell + 1]; q < e; q++) {
        const n = G.it[q], l = G.L[n], i = G.I[n];
        if (l[0] & 0x200 && !this.flatBridge(l)) continue;   // broar räknas inte (platta broar är vägar)
        const lim = (roadWidth(l[0]) / 2 + r) / sc;
        const ax = l[i], az = l[i + 1], ex = l[i + 2] - ax, ez = l[i + 3] - az, el = ex * ex + ez * ez || 1;
        const tt = Math.max(0, Math.min(1, ((px - ax) * ex + (pz - az) * ez) / el));
        const dx = ax + ex * tt - px, dz = az + ez * tt - pz;
        if (dx * dx + dz * dz < lim * lim) return true;
      }
      return false;
    }
    const cand = rd;
    for (const l of cand) {
      if (l[0] & 0x200 && !this.flatBridge(l)) continue;     // broar räknas inte (platta broar är vägar)
      let bx = this.roadBox.get(l);
      if (!bx) {
        bx = [Infinity, -Infinity, Infinity, -Infinity];
        for (let i = 1; i < l.length; i += 2) { bx[0] = Math.min(bx[0], l[i]); bx[1] = Math.max(bx[1], l[i]); bx[2] = Math.min(bx[2], l[i + 1]); bx[3] = Math.max(bx[3], l[i + 1]); }
        this.roadBox.set(l, bx);
      }
      const lim = (roadWidth(l[0]) / 2 + r) / sc;
      if (px < bx[0] - lim || px > bx[1] + lim || pz < bx[2] - lim || pz > bx[3] + lim) continue;
      for (let i = 1; i + 3 < l.length; i += 2) {
        const ax = l[i], az = l[i + 1], ex = l[i + 2] - ax, ez = l[i + 3] - az, el = ex * ex + ez * ez || 1;
        const tt = Math.max(0, Math.min(1, ((px - ax) * ex + (pz - az) * ez) / el));
        if (Math.hypot(ax + ex * tt - px, az + ez * tt - pz) < lim) return true;
      }
    }
    return false;
  }

  // Vägar som korsar bron l (i rutan med origo ox/oz) och inte själva är broar:
  // { len, list: [{ s (m längs bron), h (lägsta höjd för körbanan), plat (halva bredden längs bron) }] }.
  // Saknas en vägruta sätts this._deckCoarse (hämtas, och bron räknas om).
  underRoads(l, ox, oz, sc, X0, Z0, X1, Z1) {
    const n = (l.length - 1) / 2, X = new Float64Array(n), Z = new Float64Array(n), S = new Float64Array(n);
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (let i = 0; i < n; i++) {
      X[i] = ox + l[1 + i * 2] * sc; Z[i] = oz + l[2 + i * 2] * sc;
      if (i) S[i] = S[i - 1] + Math.hypot(X[i] - X[i - 1], Z[i] - Z[i - 1]);
      x0 = Math.min(x0, X[i]); x1 = Math.max(x1, X[i]); z0 = Math.min(z0, Z[i]); z1 = Math.max(z1, Z[i]);
    }
    const len = S[n - 1], list = [];
    // Var den ursprungliga bron börjar och slutar längs linjen
    const at = (px, pz) => {
      let best = 0, bd = Infinity;
      for (let i = 0; i + 1 < n; i++) {
        const ex = X[i + 1] - X[i], ez = Z[i + 1] - Z[i], el = ex * ex + ez * ez || 1;
        const t = Math.max(0, Math.min(1, ((px - X[i]) * ex + (pz - Z[i]) * ez) / el));
        const d = Math.hypot(X[i] + ex * t - px, Z[i] + ez * t - pz);
        if (d < bd) { bd = d; best = S[i] + (S[i + 1] - S[i]) * t; }
      }
      return best;
    };
    const sA = at(X0, Z0), sB = at(X1, Z1);
    const ta = geo.worldToTile(14, x0, z0), tb = geo.worldToTile(14, x1, z1);
    const sc14 = geo.tileSize(14) / 4096;
    for (let ty = Math.min(ta.ty, tb.ty); ty <= Math.max(ta.ty, tb.ty); ty++) for (let tx = Math.min(ta.tx, tb.tx); tx <= Math.max(ta.tx, tb.tx); tx++) {
      const r = this.roadData.get(tx + '/' + ty);
      if (!r) { this._deckCoarse = true; if (this._deckMiss) this._deckMiss.add('r' + tx + '/' + ty); this.roadTile(tx, ty); continue; }
      const o = geo.tileOrigin(14, tx, ty), ts = geo.tileSize(14);
      for (const rl of r) {
        const c = rl[0] & 15;
        if (rl[0] & 0x200 || UNDER_CLEAR[c] == null) continue;
        for (let k = 1; k + 3 < rl.length; k += 2) {
          const px = o.x + rl[k] * sc14, pz = o.z + rl[k + 1] * sc14, qx = o.x + rl[k + 2] * sc14, qz = o.z + rl[k + 3] * sc14;
          if (Math.max(px, qx) < x0 || Math.min(px, qx) > x1 || Math.max(pz, qz) < z0 || Math.min(pz, qz) > z1) continue;
          const fx = qx - px, fz = qz - pz;
          for (let i = 0; i + 1 < n; i++) {
            const ex = X[i + 1] - X[i], ez = Z[i + 1] - Z[i], den = ex * fz - ez * fx;
            if (!den) continue;
            const u = ((px - X[i]) * fz - (pz - Z[i]) * fx) / den, v = ((px - X[i]) * ez - (pz - Z[i]) * ex) / den;
            if (u < 0 || u > 1 || v < 0 || v > 1) continue;
            const cx = X[i] + ex * u, cz = Z[i] + ez * u;
            // Bara korsningar inne i den här rutan (vägen finns även i grannrutornas marginal)
            if (cx < o.x || cx >= o.x + ts || cz < o.z || cz >= o.z + ts) continue;
            const sin = Math.abs(den) / (Math.hypot(ex, ez) * Math.hypot(fx, fz) || 1);
            if (sin < 0.3) continue;                         // längs bron: vägen som fortsätter
            const s = S[i] + (S[i + 1] - S[i]) * u;
            const halfW = roadWidth(rl[0]) / 2 / sin + 1;
            if (s < sA + 2 || s > sB - 2) continue;           // utanför bron: en korsning vid landfästet
            const g = this.fineHeight(cx, cz);
            if (g == null) continue;
            const h = g + UNDER_CLEAR[c], plat = Math.min(30, halfW + 1);
            const same = list.find((q) => Math.abs(q.s - s) < 2), road = c !== 7;
            if (same) { same.h = Math.max(same.h, h); same.plat = Math.max(same.plat, plat); same.road = same.road || road; } else list.push({ s, h, plat, road });
          }
        }
      }
    }
    return { len, list };
  }

  // Sitter gångbrons ände (riktning ut: ux, uz) ihop med en annan gångbro?
  footJoint(x, z, ux, uz) {
    const t = geo.worldToTile(14, x, z), r = this.roadData.get(t.tx + '/' + t.ty);
    if (!r) return false;
    const o = geo.tileOrigin(14, t.tx, t.ty), px = x - o.x, pz = z - o.z;
    for (const { l, Q, x0, z0, x1, z1 } of this.bridgePts(r)) {
      if ((l[0] & 15) !== 7 || px < x0 - 2 || px > x1 + 2 || pz < z0 - 2 || pz > z1 + 2) continue;
      if (footTouch(Q.length, (i) => Q[i][0], (i) => Q[i][1], px, pz, ux, uz)) return true;
    }
    return false;
  }

  // Förläng bron l (end 0 = början, 1 = slutet) dist meter längs vägen som ansluter där (rakt fram om
  // ingen sådan väg finns eller den tar slut). Ny linje i samma enheter.
  extendLine(l, end, dist, ox, oz, sc, stop) {
    const m = l.length, i0 = end ? m - 2 : 1, i1 = end ? m - 4 : 3;
    let x = ox + l[i0] * sc, z = oz + l[i0 + 1] * sc;
    const L = Math.hypot(x - (ox + l[i1] * sc), z - (oz + l[i1 + 1] * sc)) || 1;
    let ux = (x - (ox + l[i1] * sc)) / L, uz = (z - (oz + l[i1 + 1] * sc)) / L;
    const pts = [];
    // Vägen som fortsätter från brons ände
    const t = geo.worldToTile(14, x, z), r = this.roadData.get(t.tx + '/' + t.ty);
    let path = null;
    if (r) {
      const o = geo.tileOrigin(14, t.tx, t.ty), s14 = geo.tileSize(14) / 4096;
      let best = null;
      for (const rl of r) {
        if (rl[0] & 0x200 || (rl[0] & 15) !== (l[0] & 15)) continue;
        for (let k = 1; k + 3 < rl.length; k += 2) {
          const px = o.x + rl[k] * s14, pz = o.z + rl[k + 1] * s14, fx = o.x + rl[k + 2] * s14 - px, fz = o.z + rl[k + 3] * s14 - pz;
          const fl = Math.hypot(fx, fz) || 1, tt = Math.max(0, Math.min(1, ((x - px) * fx + (z - pz) * fz) / (fl * fl)));
          const d = Math.hypot(px + fx * tt - x, pz + fz * tt - z), dot = (fx * ux + fz * uz) / fl;
          if (d > 4 || Math.abs(dot) < 0.7) continue;
          if (!best || d < best.d) best = { d, rl, k, fwd: dot > 0, o, s14 };
        }
      }
      if (best) {
        const { rl, o, s14 } = best;
        path = [];
        if (best.fwd) for (let k = best.k + 2; k < rl.length; k += 2) path.push(o.x + rl[k] * s14, o.z + rl[k + 1] * s14);
        else for (let k = best.k; k >= 1; k -= 2) path.push(o.x + rl[k] * s14, o.z + rl[k + 1] * s14);
      }
    }
    // Gå i steg om 2 m längs vägen (rakt fram om den tar slut eller svänger tvärt) tills stop() säger till
    let walked = 0, k = 0, done = false;
    while (walked < dist && !done) {
      let tx = x + ux * 2, tz = z + uz * 2;
      if (path) {
        while (k < path.length && Math.hypot(path[k] - x, path[k + 1] - z) < 2) k += 2;
        if (k < path.length) {
          const dx = path[k] - x, dz = path[k + 1] - z, dd = Math.hypot(dx, dz);
          if ((dx * ux + dz * uz) / dd >= 0.85) { ux = dx / dd; uz = dz / dd; tx = x + ux * 2; tz = z + uz * 2; }
          else path = null;              // tvärt in i en korsning: rakt fram i stället
        }
      }
      x = tx; z = tz; walked += 2;
      if (stop && stop(x, z, walked)) done = true;
      if (done || walked >= dist || walked % 10 === 0) pts.push(x, z);
    }
    if (!pts.length) pts.push(x, z);
    const q = [];
    for (let k = 0; k < pts.length; k += 2) q.push(Math.round((pts[k] - ox) / sc), Math.round((pts[k + 1] - oz) / sc));
    if (end) return [...l, ...q];
    const rev = [];
    for (let k = q.length - 2; k >= 0; k -= 2) rev.push(q[k], q[k + 1]);
    return [l[0], ...rev, ...l.slice(1)];
  }

  fineHeight(x, z) {
    const t = geo.worldToTile(MAX_Z, x, z), d = this.data.get(MAX_Z + '/' + t.tx + '/' + t.ty);
    if (d && d.state === 'ok' && !d.synthetic) return sampleTri(d, Math.min(d.G - 1, this.nearRes()), t.u, t.v);
    this._deckCoarse = true;
    if (this._deckMiss) this._deckMiss.add('h' + MAX_Z + '/' + t.tx + '/' + t.ty);
    return this.heightAt(x, z);
  }

  // Den ursprungliga marken (före sänkningen under broar, levelUnder) – som fineHeight. Brons ändar räknas
  // på den så att de inte flyttas när vägen under sänks (och sänkningen hålls borta från ändarna)
  origHeight(x, z) {
    const t = geo.worldToTile(MAX_Z, x, z), d = this.data.get(MAX_Z + '/' + t.tx + '/' + t.ty);
    if (d && d.state === 'ok' && !d.synthetic) {
      let v = d;
      if (d.h0) { v = d.v0; if (!v || v.h !== d.h0 || v.G !== d.G) v = d.v0 = { h: d.h0, G: d.G }; }
      return sampleTri(v, Math.min(d.G - 1, this.nearRes()), t.u, t.v);
    }
    return this.fineHeight(x, z);
  }

  // Marken som bilen kör på (som fineHeight, men utan sidoeffekter), eller null om finaste höjdrutan saknas
  // Höjden på marken som faktiskt ritas (den synliga rutans trianglar, även en grov ruta långt bort).
  // Saker som står på marken (lyktstolpar) följer den – annars svävar eller sjunker de där den ritade
  // marken skiljer sig från höjddatan. drawGen ökar när någon ruta byts, så att de kan justeras.
  drawnHeight(x, z) {
    for (let zz = MAX_Z; zz >= MIN_Z; zz--) {
      const t = geo.worldToTile(zz, x, z), ch = this.chunks.get(zz + '/' + t.tx + '/' + t.ty);
      if (!ch || !ch.mesh.visible) continue;
      const d = this.data.get(ch.key);
      if (!d || !d.h) break;
      return sampleTri(d, Math.min(ch.res, d.G - 1), t.u, t.v);
    }
    return this.heightAt(x, z);
  }

  meshHeight(x, z) {
    const t = geo.worldToTile(MAX_Z, x, z), d = this.data.get(MAX_Z + '/' + t.tx + '/' + t.ty);
    return d && d.state === 'ok' && !d.synthetic ? sampleTri(d, Math.min(d.G - 1, this.nearRes()), t.u, t.v) : null;
  }

  // Marken eller bron under fordonet
  surfaceAt(x, z, y) {
    const tf = this.tunnels ? this.tunnels.floorAt(x, z, y) : null;      // inne i en tunnel
    if (tf != null) return tf;
    let g = this.heightAt(x, z);
    if (g == null) return null;
    const cut = this.tunnels ? this.tunnels.openAt(x, z, g) : null;      // framför en mynning, eller taket på röret
    if (cut != null) g = cut;
    const b = this.bridgeAt(x, z, y);
    if (b != null && b > g) return b;
    if (this.craterFloor) g = this.craterFloor(x, z, y, g);   // bortsprängt (craters.js)
    return g;
  }

  waterMesh(d, res, step, cell) {
    const n = res + 1, W = d.water, h = d.h, G = d.G;
    let cnt = 0;
    const wet = new Uint8Array(n * n);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const k = Math.min(G - 1, j * step) * G + Math.min(G - 1, i * step);
      if (W[k]) { wet[j * n + i] = 1; cnt++; }
    }
    if (!cnt) return null;
    const lvl = (i, j) => { const v = h[Math.min(G - 1, j * step) * G + Math.min(G - 1, i * step)]; return v < 0.2 ? 0 : v; };
    const pos = [], idx = [];
    for (let j = 0; j < res; j++) for (let i = 0; i < res; i++) {
      const a = j * n + i;
      if (!(wet[a] || wet[a + 1] || wet[a + n] || wet[a + n + 1])) continue;
      // Lägsta vattenhörnet: kartans strandlinje och höjddatan stämmer inte på metern, så ett vattenhörn
      // kan ligga uppe på stranden – med det högsta skulle vattnet lyftas upp över land
      let L = 1e9;
      if (wet[a]) L = Math.min(L, lvl(i, j));
      if (wet[a + 1]) L = Math.min(L, lvl(i + 1, j));
      if (wet[a + n]) L = Math.min(L, lvl(i, j + 1));
      if (wet[a + n + 1]) L = Math.min(L, lvl(i + 1, j + 1));
      L += 0.15;
      const v = pos.length / 3;
      pos.push(i * cell, L, j * cell, (i + 1) * cell, L, j * cell, i * cell, L, (j + 1) * cell, (i + 1) * cell, L, (j + 1) * cell);
      idx.push(v, v + 2, v + 1, v + 1, v + 2, v + 3);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
    g.setIndex(new THREE.BufferAttribute(pos.length / 3 > 65535 ? new Uint32Array(idx) : new Uint16Array(idx), 1));
    g.computeBoundingSphere();
    const m = new THREE.Mesh(g, this.matWater);
    m.matrixAutoUpdate = false;
    m.renderOrder = 1;
    return m;
  }

  disposeChunk(key) {
    const ch = this.chunks.get(key);
    if (!ch) return;
    this.chunks.delete(key);
    this.disposeObj(ch);
  }

  // Övertoningens längd: 1 s nära, upp till 5 s långt bort
  fadeDur(ch) {
    const p = this.lastPos;
    const d = p ? this.tileDist(ch.z, ch.tx, ch.ty, p, p.agl) : 0;
    return Math.max(80, (1000 + 4000 * clamp(d / 8000, 0, 1)) * (this.cfg.fadeMul ?? 1));
  }

  ghost(ch, until) {
    this.endFade(ch);
    ch.mesh.visible = true;
    for (const c of ch.mesh.children) c.visible = false;     // den nya chunken har redan en vattenyta
    ch.ghostUntil = until;
    this.ghosts.push(ch);
  }

  // Tona in: en egen kopia av materialet (texturen delas) med stigande opacitet, ritad ovanpå
  startFade(ch, now) {
    const base = ch.mesh.material, m = base.clone();
    m.transparent = true; m.opacity = 0;
    m.polygonOffset = true; m.polygonOffsetFactor = -1; m.polygonOffsetUnits = -4;
    ch.mesh.material = m;
    ch.fade = { m, base, t0: now, dur: this.fadeDur(ch) };
    this.fades.push(ch);
  }

  endFade(ch) {
    if (!ch.fade) return;
    ch.mesh.material = ch.fade.base;
    ch.fade.m.dispose();
    ch.fade = null;
  }

  stepFades(now) {
    if (this.fades.length) {
      this.fades = this.fades.filter((ch) => {
        if (!ch.fade) return false;
        const k = Math.min(1, (now - ch.fade.t0) / ch.fade.dur);
        ch.fade.m.opacity = k * k * (3 - 2 * k);
        if (k >= 1) { this.endFade(ch); return false; }
        return true;
      });
    }
    if (this.ghosts.length) {
      this.ghosts = this.ghosts.filter((g) => {
        if (now < g.ghostUntil) return true;
        this.disposeObj(g);
        return false;
      });
    }
  }

  disposeObj(ch) {
    this.endFade(ch);
    this.group.remove(ch.mesh);
    if (ch.mesh.geometry.userData.shared) ch.mesh.geometry.index = null;      // delas med andra rutor: får inte släppas
    ch.mesh.geometry.dispose();
    for (const c of ch.mesh.children) c.geometry.dispose();
    if (ch.texKey) {
      const t = this.textures.get(ch.texKey);
      if (t && --t.refs <= 0 && t.state === 'ok') {
        // Frigör texturen när ingen chunk använder den
        t.tex.dispose(); t.mat.dispose();
        this.textures.delete(ch.texKey);
      }
    }
  }

  // Färdiga texturer tas i bruk en per bildruta: varje ny textur laddas upp till grafikkortet (med mipmaps)
  // när den ritas första gången, och flera på en gång gav märkbara hack på mobiler.
  finishTexture(key, t, tex) {
    this.texReady.push([key, t, tex]);
  }

  activateTexture(key, t, tex) {
    if (this.textures.get(key) !== t) { tex.dispose(); return; }
    t.tex = tex;
    t.mat = addHeadlight(new THREE.MeshBasicMaterial({ map: tex, vertexColors: true, side: THREE.DoubleSide }), 'ground');
    t.mat.color.copy(this.tint);
    t.state = 'ok';
    t.born = performance.now();
    for (const ch of this.chunks.values()) if (ch.waitTex === key || ch.waitLow === key) ch.dirty = true;
  }

  // Högupplösta flygbilder: nyckel "h<nivå>/z/x/y". Nivå L = 2^L × 2^L tiles på zoom z+L.
  loadHires(key, t) {
    const m = key.match(/^([hmr])(\d)\/(\d+)\/(\d+)\/(\d+)$/);
    const lvl = +m[2], z = +m[3], tx = +m[4], ty = +m[5];
    const url = m[1] === 'm' ? 'tiles/street/' : 'tiles/hires/', ext = m[1] === 'm' ? '.png' : '.jpg';
    const n = 1 << lvl, iz = z + lvl;
    const cv = document.createElement('canvas');
    cv.width = cv.height = 256 * n;
    const cx = cv.getContext('2d');
    cx.fillStyle = '#66873f';             // saknad bildtile: samma gröna som marken innan bilderna laddats
    cx.fillRect(0, 0, cv.width, cv.height);
    let left = n * n;
    const done = () => {
      if (--left > 0 || this.textures.get(key) !== t) return;
      finish();
    };
    // Klar bild: görs om till en ImageBitmap i bakgrunden (redan vänd), så att uppladdningen till grafikkortet
    // blir en snabb kopiering i stället för att läsa tillbaka en stor canvas mitt i en bildruta. Bitmappen
    // släpps när den laddats upp, och canvasen direkt – mindre minne i mobilen.
    const make = (src, flip) => {
      const tex = new THREE.Texture(src);
      tex.flipY = flip;
      tex.anisotropy = this.cfg.aniso;
      tex.generateMipmaps = true;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
      if (src.close) tex.onUpdate = () => { src.close(); tex.onUpdate = null; };
      tex.needsUpdate = true;
      this.finishTexture(key, t, tex);
    };
    const finish = () => {
      if (typeof createImageBitmap !== 'function') { make(cv, true); return; }
      createImageBitmap(cv, { imageOrientation: 'flipY' }).then((bm) => {
        cv.width = cv.height = 0;
        if (this.textures.get(key) !== t) { bm.close(); return; }
        make(bm, false);
      }, () => make(cv, true));
    };
    t.queued = true;
    const s = geo.tileSize(iz), p = this.lastPos;
    const addTile = (i, j) => {
      {
        const o = geo.tileOrigin(iz, tx * n + i, ty * n + j);
        const q = { key, t, z: iz, x: tx * n + i, y: ty * n + j, prio: 0, lvl,
          src: url + iz + '/' + (tx * n + i) + '/' + (ty * n + j) + ext,
          ok: (img) => { if (this.textures.get(key) === t) cx.drawImage(img, i * 256, j * 256); done(); }, fail: null, tries: 0 };
        // Misslyckad bildtile: försök igen om en stund (4 s, och 32 s – efter serverns korta felminne). Går det ändå inte: rita motsvarande del av
        // den grövre bilden ovanför i stället för en helgrön ruta.
        q.fail = () => {
          if (this.textures.get(key) !== t) return;
          if (++q.tries <= 2) {
            setTimeout(() => { if (this.textures.get(key) === t) { this.imgQueue.unshift(q); } }, q.tries === 1 ? 4000 : 32000);
            return;
          }
          if (iz <= 1) { done(); return; }
          const sh = Math.min(3, iz - 1), pz = iz - sh, px = q.x >> sh, py = q.y >> sh, k = 1 << sh;
          const im = new Image();
          im.onload = () => {
            if (this.textures.get(key) === t) {
              const w = 256 / k;
              cx.drawImage(im, (q.x - (px << sh)) * w, (q.y - (py << sh)) * w, w, w, i * 256, j * 256, 256, 256);
            }
            done();
          };
          im.onerror = done;
          im.src = url + pz + '/' + px + '/' + py + ext;
        };
        // Skarpare nivåer väntar lite: grova bilder (även långt bort) först, så att marken snabbt täcks
        q.prio = p ? this.prioAt(p.x, p.z, o.x + s / 2, o.z + s / 2, p.agl) * (1 + 0.75 * lvl) : 0;
        this.imgQueue.push(q);
      }
    };
    // Flygbild i Sverige: be först om hela blocket som EN bild (servern hämtar det med ett enda anrop till
    // Lantmäteriet, högst 8 × 8 tiles per bild). Svarar servern 404 (utanför täckningen, eller småbilderna
    // finns redan i cachen) hämtas blockets tiles en och en som förut.
    const lon = (tx + 0.5) / (1 << z) * 360 - 180, lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * (ty + 0.5) / (1 << z)))) * 180 / Math.PI;
    const mm = m[1] === 'm' || !(lat > 55.2 && lat < 69.2 && lon > 10.8 && lon < 24.3) ? 0 : Math.min(lvl, 3);
    if (mm > 0) {
      const K = 1 << mm, B = n / K, mz = z + lvl - mm;
      left = B * B;
      for (let bj = 0; bj < B; bj++) {
        for (let bi = 0; bi < B; bi++) {
          const o = geo.tileOrigin(mz, tx * B + bi, ty * B + bj), bs = geo.tileSize(mz);
          this.imgQueue.push({ key, t, z: mz, x: tx * B + bi, y: ty * B + bj, lvl, prio: p ? this.prioAt(p.x, p.z, o.x + bs / 2, o.z + bs / 2, p.agl) * (1 + 0.75 * lvl) : 0,
            src: 'tiles/hiresm/' + mm + '/' + mz + '/' + (tx * B + bi) + '/' + (ty * B + bj) + '.jpg',
            ok: (img) => { if (this.textures.get(key) === t) cx.drawImage(img, bi * K * 256, bj * K * 256, K * 256, K * 256); done(); },
            fail: () => {
              if (this.textures.get(key) !== t) return;
              left += K * K - 1;
              for (let j = 0; j < K; j++) for (let i = 0; i < K; i++) addTile(bi * K + i, bj * K + j);
              this.imgQueue.sort((a, b) => a.prio - b.prio);
            } });
        }
      }
    } else {
      for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) addTile(i, j);
    }
    // Sortera in direkt (nästa planering sorterar om efter nytt läge)
    this.imgQueue.sort((a, b) => a.prio - b.prio);
  }

  pumpImages() {
    while (this.imgLoading < MAX_IMG && this.imgQueue.length) {
      const q = this.imgQueue.shift();
      if (this.textures.get(q.key) !== q.t) continue;
      this.imgLoading++;
      const img = new Image();
      // Svarar servern inte inom 20 s: ge upp (annars tar den en av nedladdningsplatserna för alltid)
      let over = false;
      const end = (ok) => { if (over) return; over = true; clearTimeout(tm); this.imgLoading--; if (ok) q.ok(img); else { img.src = ''; q.fail(); } };
      const tm = setTimeout(() => end(false), 20000);
      img.onload = () => decoded(img).then(() => end(true));
      img.onerror = () => end(false);
      img.src = q.src;
    }
  }

  // Vägdata för alla z14-tiles som täcker chunken (z, tx, ty). Cachas i minnet (en tile ~10–30 kB).
  // En z14-tile med vägar (delas med gatlyktorna). Promise → lista eller null vid fel.
  // Skogen för z14-rutan k har kommit: bygg om rutor som väntade på den
  forestLoaded(k) {
    for (const ch of this.chunks.values()) if (ch.roadWait && ch.roadWait.includes('w' + k)) ch.dirty = true;
  }

  storeRoads(k, v) {
    this.roadData.set(k, v);
    if (this.roadData.size > 800) this.roadData.delete(this.roadData.keys().next().value);
    this.bridgeCache.delete(k);
    this.fineGen = (this.fineGen || 0) + 1;
    // Rutor som byggdes utan de här vägarna: bygg om
    for (const ch of this.chunks.values()) if (ch.roadWait && ch.roadWait.includes(k)) ch.dirty = true;
    // Höjdrutorna i vägrutan som väntade på vägarna: jämna marken under broarna
    const [rx, ry] = k.split('/').map(Number);
    if (v) for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) {
      const d = this.data.get(MAX_Z + '/' + (rx * 2 + i) + '/' + (ry * 2 + j));
      if (d && d.state === 'ok' && !d.synthetic && !d.leveled) this.queueLevel(d);
    }
  }

  // Jämna marken under broar där en väg eller järnväg går under. Höjddatan (en ytmodell) har ofta kvar
  // bron som en puckel, eller brus, mitt i vägen. Längs vägen under bron blir marken en rak linje mellan
  // markhöjden på var sida om bron, en bit ut i sidled tonas den in mot marken runt omkring.
  // Bara finaste höjdrutan (z15, ryms i en z14-vägruta). true om något ändrades.
  // Utjämningen (upp till ~30–80 ms i en storstad) görs i update, högst en per bildruta inom budgeten
  queueLevel(d) { (this.levelQ || (this.levelQ = new Set())).add(d); }

// Generator (delas upp över bildrutor): räknar i en kopia (nh) som läggs in först när allt är klart
  *levelUnder(d) {
    if (d.z !== MAX_Z || !d.h) return false;
    const rk = (d.tx >> 1) + '/' + (d.ty >> 1), r = this.roadData.get(rk);
    if (!r) return false;
    // Från originalhöjderna varje gång (görs om när bron under/över blivit känd)
    let first = false;
    if (!d.leveled || !d.h0) { d.h0 = d.h.slice(); d.deckTry = 0; first = true; }
    const nh = d.h0.slice(), src = d.h;
    d.leveled = true; d.needDeck = false;
    const N = d.G, o = geo.tileOrigin(MAX_Z, d.tx, d.ty), S = geo.tileSize(MAX_Z), cell = S / (N - 1);
    const o14 = geo.tileOrigin(14, d.tx >> 1, d.ty >> 1), sc = geo.tileSize(14) / 4096;
    const orig = d.h0;
    const sample = (x, z) => {
      const u = (x - o.x) / S, v = (z - o.z) / S;
      if (u < 0 || u > 1 || v < 0 || v > 1) {
        const t = geo.worldToTile(MAX_Z, x, z), n = this.data.get(MAX_Z + '/' + t.tx + '/' + t.ty);
        if (!n || n.state !== 'ok' || n.synthetic || !n.h) return null;
        const H = n.h0 || n.h, G = n.G, gx = t.u * (G - 1), gy = t.v * (G - 1), ii = Math.min(G - 2, Math.floor(gx)), jj = Math.min(G - 2, Math.floor(gy)), aa = gx - ii, bb = gy - jj, kk = jj * G + ii;
        return (H[kk] * (1 - aa) + H[kk + 1] * aa) * (1 - bb) + (H[kk + G] * (1 - aa) + H[kk + G + 1] * aa) * bb;
      }
      const fx = u * (N - 1), fy = v * (N - 1), i = Math.min(N - 2, Math.floor(fx)), j = Math.min(N - 2, Math.floor(fy)), a = fx - i, b = fy - j, k = j * N + i;
      return (orig[k] * (1 - a) + orig[k + 1] * a) * (1 - b) + (orig[k + N] * (1 - a) + orig[k + N + 1] * a) * b;
    };
    const M = 220;  // marginal runt höjdrutan (sänkningens ramper är långa)
    const inTile = (ax, az, bx, bz) => Math.max(ax, bx) > o.x - M && Math.min(ax, bx) < o.x + S + M && Math.max(az, bz) > o.z - M && Math.min(az, bz) < o.z + S + M;
    const segs = (pred) => {
      const out = [];
      for (const l of r) {
        if (!pred(l[0])) continue;
        for (let k = 1; k + 3 < l.length; k += 2) {
          const ax = o14.x + l[k] * sc, az = o14.z + l[k + 1] * sc, bx = o14.x + l[k + 2] * sc, bz = o14.z + l[k + 3] * sc;
          if (inTile(ax, az, bx, bz)) out.push([ax, az, bx, bz, l[0], l]);
        }
      }
      return out;
    };
    const br = segs((c) => (c & 0x200) !== 0 && (c & 15) !== 7);      // gångbroar går över i stället: marken rörs inte
    // (inga egna broar: grannrutornas kan ändå ge U-botten här)
    const un = segs((c) => !(c & 0x200) && UNDER_CLEAR[c & 15] != null);
    let changed = false;
    const jobs = [];
    // Vägsegmenten i ett rutnät (50 m): varje brosegment testas bara mot vägar i samma celler
    const CS = 50, ug = new Map(), cellsOf = (q, f) => {
      const i0 = Math.floor(Math.min(q[0], q[2]) / CS), i1 = Math.floor(Math.max(q[0], q[2]) / CS);
      const j0 = Math.floor(Math.min(q[1], q[3]) / CS), j1 = Math.floor(Math.max(q[1], q[3]) / CS);
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) f(i + ',' + j);
    };
    for (const U of un) cellsOf(U, (k) => { const c = ug.get(k); if (c) c.push(U); else ug.set(k, [U]); });
    const pairs = [];
    for (const B of br) {
      const seen = new Set();
      cellsOf(B, (k) => { const c = ug.get(k); if (c) for (const U of c) if (!seen.has(U)) { seen.add(U); pairs.push(B, U); } });
    }
    for (let pi = 0; pi < pairs.length; pi += 2) {
      if ((pi & 31) === 30) yield;
      const B = pairs[pi], U = pairs[pi + 1];
      const ex = B[2] - B[0], ez = B[3] - B[1], fx = U[2] - U[0], fz = U[3] - U[1], den = ex * fz - ez * fx;
      if (!den) continue;
      const t = ((U[0] - B[0]) * fz - (U[1] - B[1]) * fx) / den, w = ((U[0] - B[0]) * ez - (U[1] - B[1]) * ex) / den;
      if (t < 0 || t > 1 || w < 0 || w > 1) continue;
      const fl = Math.hypot(fx, fz), sin = Math.abs(den) / (Math.hypot(ex, ez) * fl || 1);
      if (sin < 0.3) continue;
      const cx = B[0] + ex * t, cz = B[1] + ez * t, ux = fx / fl, uz = fz / fl;
      // Längs vägen: brons bredd (snett) + 8 m på var sida. I sidled: vägens bredd + 1,5 rutor, sedan toning.
      const Lh = bridgeHalfWidth(B[4]) / sin + 8, W = roadWidth(U[4]) / 2 + 1.5 * cell, T = 1.5 * cell, Wf = W - 0.05 * cell;
      const h1 = sample(cx - ux * Lh, cz - uz * Lh), h2 = sample(cx + ux * Lh, cz + uz * Lh);
      if (h1 == null || h2 == null) { d.needDeck = true; continue; }   // grannrutan har inte kommit: görs om
      const X = this.bridgeExt(B[5], o14.x, o14.z, sc), L2 = X && X.l ? X.l : B[5], m2 = L2.length;
      jobs.push({ cx, cz, ux, uz, Lh, W, T, h1, h2, c: U[4] & 15, E: [o14.x + L2[1] * sc, o14.z + L2[2] * sc, o14.x + L2[m2 - 2] * sc, o14.z + L2[m2 - 1] * sc] });
      const R = Lh + W + T;
      const i0 = Math.max(0, Math.floor((cx - R - o.x) / cell)), i1 = Math.min(N - 1, Math.ceil((cx + R - o.x) / cell));
      const j0 = Math.max(0, Math.floor((cz - R - o.z) / cell)), j1 = Math.min(N - 1, Math.ceil((cz + R - o.z) / cell));
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        const px = o.x + i * cell - cx, pz = o.z + j * cell - cz;
        const a = px * ux + pz * uz, lat = Math.abs(px * uz - pz * ux);
        const wa = Math.abs(a) <= Lh ? 1 : 1 - (Math.abs(a) - Lh) / T, wl = lat <= W ? 1 : 1 - (lat - W) / T;
        const wt = Math.min(wa, wl);
        if (wt <= 0) continue;
        const want = h1 + (h2 - h1) * (Math.max(-Lh, Math.min(Lh, a)) + Lh) / (2 * Lh), k = j * N + i;
        if (lat > Wf && orig[k] - want > 2) continue;        // banken bredvid vägporten: rörs inte (höjdtråden har redan gjort porten)
        nh[k] += (want - nh[k]) * wt * wt * (3 - 2 * wt);
        changed = true;
      }
    }
    // Vägen under sänks så att den får fri höjd under brons raka däck: platt under bron, sedan cosinusramper
    // med högst UNDER_SLOPE lutning. Däcket räknas som fysiken och ritningen gör: rakt mellan marken vid
    // ändarna (bridgeExt, en bit in i marken) – på samma yta som bilen kör på (meshHeight, efter utjämningen).
    // I sidled aldrig ut till brons ändar: där ligger däcket på marken, som inte får sänkas.
    // Alla däck räknas innan något sänks (de får inte påverka varandra); varje ruta får det djupaste kravet
    for (const J of jobs) { J.gA = this.origHeight(J.E[0], J.E[1]); J.gB = this.origHeight(J.E[2], J.E[3]); }
    const rawEnds = [];
    for (const l of new Set(br.map((q) => q[5]))) rawEnds.push([o14.x + l[1] * sc, o14.z + l[2] * sc], [o14.x + l[l.length - 2] * sc, o14.z + l[l.length - 1] * sc]);
    const ends = rawEnds.concat(jobs.flatMap((J) => [[J.E[0], J.E[1]], [J.E[2], J.E[3]]])), mc = S / this.nearRes();
    const hl = jobs.length ? nh.slice() : null;
    for (const { cx, cz, ux, uz, Lh, W, T, h1, h2, c, E, gA, gB } of jobs) {
      yield;
      if (gA == null || gB == null) { d.needDeck = true; continue; }
      const EL = Math.hypot(E[2] - E[0], E[3] - E[1]) || 1, et = Math.max(0, Math.min(1, ((cx - E[0]) * (E[2] - E[0]) + (cz - E[1]) * (E[3] - E[1])) / (EL * EL)));
      const dd = (h1 + h2) / 2 + UNDER_CLEAR[c] + 0.6 - (gA + (gB - gA) * et);
      if (dd <= 0) continue;
      const Wr = Math.PI * dd / (2 * UNDER_SLOPE);
      // Smalare än alla broars ändar (OSM-ändarna, innanför de förlängda: oberoende av vad som hunnit laddas)
      // som ligger längs sänkningen – marken där bilen kör upp på bron sänks aldrig
      // Marginalen räknar med markens trianglar (S / nearRes, ~20 m): en sänkt punkt drar ner hela triangeln
      let Wt = W;
      for (const P of ends) {
        const px = P[0] - cx, pz = P[1] - cz;
        if (Math.abs(px * ux + pz * uz) < Lh + Wr + T + mc) Wt = Math.min(Wt, Math.abs(px * uz - pz * ux) - T - 2 - mc);
      }
      if (Wt <= 0) continue;
      const R = Lh + Wr + Wt + T;
      const i0 = Math.max(0, Math.floor((cx - R - o.x) / cell)), i1 = Math.min(N - 1, Math.ceil((cx + R - o.x) / cell));
      const j0 = Math.max(0, Math.floor((cz - R - o.z) / cell)), j1 = Math.min(N - 1, Math.ceil((cz + R - o.z) / cell));
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        const px = o.x + i * cell - cx, pz = o.z + j * cell - cz;
        const e = Math.abs(px * ux + pz * uz) - Lh, lat = Math.abs(px * uz - pz * ux);
        const f = e <= 0 ? 1 : e < Wr ? 0.5 + 0.5 * Math.cos(Math.PI * e / Wr) : 0, wd = lat <= Wt ? 1 : 1 - (lat - Wt) / T;
        if (f > 0 && wd > 0) { const k = j * N + i; nh[k] = Math.min(nh[k], hl[k] - dd * f * wd * wd * (3 - 2 * wd)); changed = true; }
      }
    }
    // U-form under broar på land: höjddatan har ofta en V-formad dal där bron togs bort. Under däcket blir
    // marken plan (dalens lägsta punkt, men minst UNDER_FREE under däcket), med mjuka väggar upp mot
    // landfästena. Ändarna (en marktriangel, mc · 1,5) rörs inte. Broar från grannrutorna räknas också.
    const p0 = 1.5 * mc;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const tx = (d.tx >> 1) + dx, ty = (d.ty >> 1) + dy, rr = this.roadData.get(tx + '/' + ty);
      if (!rr) continue;
      const oo = geo.tileOrigin(14, tx, ty);
      for (const l of rr) {
        if (!(l[0] & 0x200) || (l[0] & 15) === 7) continue;
        yield;
        const X = this.bridgeExt(l, oo.x, oo.z, sc);
        if (!X || !X.l || X.flat) continue;
        const L2 = X.l, m2 = L2.length;
        const ax = oo.x + L2[1] * sc, az = oo.z + L2[2] * sc, bx = oo.x + L2[m2 - 2] * sc, bz = oo.z + L2[m2 - 1] * sc;
        const L = Math.hypot(bx - ax, bz - az);
        if (L < 2 * p0 + 4 || L > 400) continue;
        const hw = bridgeHalfWidth(l[0]) + 3, T = 8, R = hw + T;
        if (Math.max(ax, bx) + R < o.x || Math.min(ax, bx) - R > o.x + S || Math.max(az, bz) + R < o.z || Math.min(az, bz) - R > o.z + S) continue;
        const ux = (bx - ax) / L, uz = (bz - az) / L;
        let wet = false, gmin = Infinity;
        for (let q = p0; q <= L - p0; q += 2) {
          const x = ax + ux * q, z = az + uz * q;
          if (this.waterAt(x, z)) { wet = true; break; }
          const g = this.origHeight(x, z);
          if (g != null) gmin = Math.min(gmin, g);
        }
        const hA = this.origHeight(ax, az), hB = this.origHeight(bx, bz);
        if (wet || !isFinite(gmin) || hA == null || hB == null) continue;
        const hb = Math.min(gmin, Math.min(hA, hB) - UNDER_FREE), wall = Math.max(6, (Math.max(hA, hB) - hb) / 0.6);
        const i0 = Math.max(0, Math.floor((Math.min(ax, bx) - R - o.x) / cell)), i1 = Math.min(N - 1, Math.ceil((Math.max(ax, bx) + R - o.x) / cell));
        const j0 = Math.max(0, Math.floor((Math.min(az, bz) - R - o.z) / cell)), j1 = Math.min(N - 1, Math.ceil((Math.max(az, bz) + R - o.z) / cell));
        for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
          const px = o.x + i * cell - ax, pz = o.z + j * cell - az, a = px * ux + pz * uz, t = Math.abs(px * uz - pz * ux);
          if (a <= p0 || a >= L - p0 || t >= R) continue;
          const wa = Math.min(1, (a - p0) / wall, (L - p0 - a) / wall), wl = t <= hw ? 1 : 1 - (t - hw) / T;
          const w0 = Math.min(wa, wl), w = w0 * w0 * (3 - 2 * w0), k = j * N + i;
          const want = orig[k] + (hb - orig[k]) * w;
          if (want < nh[k]) { nh[k] = want; changed = true; }
        }
      }
    }
    // Runt varje broände (där bilen kör upp på bron) gäller alltid den ursprungliga marken: alla hörn i
    // trianglarna där (mc · 1,5) – inga gropar eller trappsteg vid övergången
    if (changed) for (const P of ends) {
      const R = 1.5 * mc, i0 = Math.max(0, Math.floor((P[0] - R - o.x) / cell)), i1 = Math.min(N - 1, Math.ceil((P[0] + R - o.x) / cell));
      const j0 = Math.max(0, Math.floor((P[1] - R - o.z) / cell)), j1 = Math.min(N - 1, Math.ceil((P[1] + R - o.z) / cell));
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        const r = Math.hypot(o.x + i * cell - P[0], o.z + j * cell - P[1]);
        if (r >= R) continue;
        nh[j * N + i] = orig[j * N + i];
      }
    }
    if (d.h !== src || !d.leveled || this.data.get(d.key) !== d) return false;      // ny höjddata kom under tiden (rutan ligger i kön igen)
    if (changed || !first) d.h.set(nh);
    // Däcket okänt (broarnas vägrutor laddas): gör om om en stund (högst 10 gånger)
    if (d.needDeck && (d.deckTry = (d.deckTry || 0) + 1) <= 10) {
      setTimeout(() => { if (d.leveled && d.state === 'ok') this.queueLevel(d); }, 2000);
    }
    if (changed) {
      let mn = 1e9, mx = -1e9;
      for (const v of d.h) { if (v < mn) mn = v; if (v > mx) mx = v; }
      d.min = mn; d.max = mx; d.ver = (d.ver || 0) + 1;
    }
    return changed;
  }

  roadTile(rx, ry) {
    if (!this.roadCache) this.roadCache = new Map();
    const k = rx + '/' + ry;
    let p = this.roadCache.get(k);
    if (!p) {
      p = fetch('api/vagar/' + k + '.json?v=12').then((r) => (r.ok ? r.json() : null)).then((j) => {
        if (j) { this.passData.set(k, j.g || null); if (this.passData.size > 800) this.passData.delete(this.passData.keys().next().value); }
        if (j && j.t) { this.tunnelData.set(k, j.t); if (this.tunnelData.size > 800) this.tunnelData.delete(this.tunnelData.keys().next().value); }
        if (j && j.w) { this.waterData.set(k, j.w); if (this.waterData.size > 800) this.waterData.delete(this.waterData.keys().next().value); }
        // Filantalet hann inte hämtas: använd vägarna nu, men hämta om dem om en stund
        if (j && j.p) setTimeout(() => { if (this.roadCache.get(k) === p) this.roadCache.delete(k); }, 30000);
        return j ? j.r : null;
      }).catch(() => null);
      p.then((v) => {
        p.done = true;
        if (!v) { if (this.roadCache.get(k) === p) this.roadCache.delete(k); return; }   // fel: försök igen nästa gång
        this.storeRoads(k, v);
      });
      this.roadCache.set(k, p);
      if (this.roadCache.size > 800) this.roadCache.delete(this.roadCache.keys().next().value);
    } else {
      this.roadCache.delete(k); this.roadCache.set(k, p);   // LRU
      // Vägarna kan ha rensats ur roadData medan hämtningen ligger kvar här: lägg tillbaka dem
      if (!this.roadData.has(k)) p.then((v) => { if (v && !this.roadData.has(k)) this.storeRoads(k, v); });
    }
    return p;
  }

  // Flygbilder: en textur per imagery-tile (z ≤ 13), delas av flera chunks
  texKeyFor(z, tx, ty) {
    const iz = Math.min(z, IMAGERY_MAX_Z), sh = z - iz;
    return iz + '/' + (tx >> sh) + '/' + (ty >> sh);
  }

  getTexture(key) {
    let t = this.textures.get(key);
    if (t) return t;
    t = { tex: null, mat: null, state: 'loading', refs: 0, born: performance.now() };
    this.textures.set(key, t);
    const c0 = key.charAt(0);
    if (c0 === 'h' || c0 === 'm' || c0 === 'r') { this.loadHires(key, t); return t; }
    const img = new Image();
    img.onload = () => decoded(img).then(() => {
      if (this.textures.get(key) !== t) return;
      const tex = new THREE.Texture(img);
      tex.anisotropy = this.cfg.aniso;
      tex.generateMipmaps = true;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
      tex.needsUpdate = true;
      t.tex = tex;
      this.finishTexture(key, t, tex);
    });
    // Fel: släpp texturen efter en stund så att den hämtas på nytt (rutan använder färger/förälderns bild så länge)
    img.onerror = () => { t.state = 'err'; setTimeout(() => { if (this.textures.get(key) === t) { this.textures.delete(key); for (const ch of this.chunks.values()) if (ch.waitTex === key) ch.dirty = true; } }, 5000); };
    const p = key.split('/');
    img.src = 'tiles/sat/' + p[0] + '/' + p[1] + '/' + p[2] + '.jpg';
    return t;
  }
}

// Triangelinterpolation i rutnätet med upplösning res (samma triangulering som meshen)

// Tilen (z, x, y) som en textur täcker: "h2/15/x/y" (högupplöst) eller "13/x/y" (satellit)
function texTile(key) {
  const p = key.split('/');
  return isNaN(+p[0]) ? [+p[1], +p[2], +p[3]] : [+p[0], +p[1], +p[2]];
}
function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

// Enkelt värdebrus (för variation i gräs/skog/åker)
function hash2(x, y) {
  const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  return s - Math.floor(s);
}
function noise(x, y) {
  const xi = Math.floor(x), yi = Math.floor(y), xf = x - xi, yf = y - yi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
  const a = hash2(xi, yi), b = hash2(xi + 1, yi), c = hash2(xi, yi + 1), d = hash2(xi + 1, yi + 1);
  return (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
}

const COL = {
  water: [0.16, 0.36, 0.62], sand: [0.78, 0.72, 0.52], grass: [0.40, 0.60, 0.25],
  forest: [0.17, 0.36, 0.16], field: [0.68, 0.64, 0.36], rock: [0.48, 0.46, 0.43], snow: [0.95, 0.96, 0.98],
};
function mix(a, b, t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]; }

// Markfärg efter höjd, lutning och vatten. slope = 1 - normal.y (0 = plant)
function landColor(h, slope, water, gx, gz) {
  if (water) return COL.water;
  if (h < 2.5) return COL.sand;
  const nn = noise(gx / 450, gz / 450) * 0.7 + noise(gx / 120, gz / 120) * 0.3;
  let c = nn < 0.42 ? COL.forest : nn < 0.62 ? mix(COL.forest, COL.grass, (nn - 0.42) / 0.2) : nn < 0.72 ? COL.grass : COL.field;
  if (h > 1100) c = mix(c, COL.rock, clamp((h - 1100) / 500, 0, 1));
  if (slope > 0.25) c = mix(c, COL.rock, clamp((slope - 0.25) / 0.2, 0, 1));
  if (h > 1700) c = mix(c, COL.snow, clamp((h - 1700) / 300, 0, 1));
  return c;
}

// Avkoda bilden i bakgrunden (utanför huvudtråden) innan den ritas, så att drawImage/uppladdning inte
// behöver avkoda synkront mitt i en bildruta. Fel ignoreras – då avkodas den som vanligt.
// Avkodningen kan dröja (t.ex. i en bakgrundsflik) – vänta högst 1 s så att en nedladdningsplats aldrig låses
function decoded(img) {
  if (!img.decode) return Promise.resolve();
  return Promise.race([img.decode().catch(() => {}), new Promise((r) => setTimeout(r, 1000))]);
}
