/*
 * main.js – TV-sidan: spelloop, kamera, nätverk, tangentbord och inställningar.
 *
 * Prestanda (Chromecast/TV-boxar): full upplösning (högst 1080p), pixelRatio 1, inget antialias,
 * inga skuggor/ljus (belysning bakad i vertexfärger), enkel linjär dimma,
 * MeshBasicMaterial överallt, få draw calls (terräng-chunks + 1 byggnadsmesh + fordon).
 */
import { headlightUniforms } from './headlight.js';
import { Clouds } from './clouds.js';
import { LiveTraffic } from './live.js';
import * as THREE from '../../lib/three/three.module.js';
import { geo } from './geo.js';
import { Terrain } from './terrain.js';
import { Buildings } from './buildings.js';
import { Trees } from './trees.js';
import { FarForest } from './farforest.js';
import { Minimap, BigMap } from './minimap.js';
import { Plane, PLANE_MODES } from './plane.js';
import { Car, POWER as CAR_POWER, FMAX as CAR_FMAX, DRAG as CAR_DRAG } from './car.js';
import { Heli } from './heli.js';
import { makePlane, makeCar, makeHeli, makeBlob, makeBoom, makeAirliner } from './models.js';
import { Hud } from './hud.js';
import { DayNight, StreetLights, FarLights, glowWindows } from './daynight.js';
import { Multiplayer } from './multiplayer.js';
import { VoicePlayer } from './voiceplay.js';
import { PlayerCollisions } from './collide.js';
import { work } from './work.js';
import { RoadSnap } from './roadsnap.js';
import { Cockpit, aimHorizon } from './cockpit.js';
import { Sound } from './sound.js';
import { SpeedSigns } from './signs.js';
import { LightSignals } from './lightsignals.js';
import { Tunnels } from './tunnels.js';
import { ModHost } from './modhost.js';
import { Craters } from './craters.js';

const $ = (id) => document.getElementById(id);
const STEP = 1 / 120;                 // fast fysiksteg (s)
const SKY = 0x9cc4e8;
// Standard: strax utanför Hässleholm (väster om staden)
const DEFAULT_START = { lat: 56.158066, lon: 13.764002 };   // Hässleholm C, framför stationshuset
// Mappen sidan ligger i, t.ex. "/" lokalt eller "/vehicle/" på VPS:en bakom nginx
const BASE = location.pathname.replace(/[^/]*$/, '');

// lods = rutnätsupplösning för de minsta chunksen (z15) på 0, 1, 2+ tiles avstånd, farRes = rutnät
// för större chunks längre bort, split = hur långt ut detaljerna räcker (quadtree), tex/farTex =
// flygbildsnivå nära resp. längre bort (nivå L = 2^L × 2^L bildtiles per chunk, alltså 256·2^L pixel),
// aniso = anisotropisk filtrering (håller marken skarp när man ser den snett, t.ex. från bilen).
const QUALITY = {
  low:    { w: 1920, h: 1080,  lods: [16, 8, 4],   farRes: 4,  split: 1.5, tex: null,      farTex: 0, aniso: 1,  bBudget: 500,   bRadius: 350,  tBudget: 0,     tRadius: 0 },
  medium: { w: 1920, h: 1080, lods: [16, 8, 8],   farRes: 8,  split: 2,   tex: [2, 1, 0], farTex: 0, aniso: 4,  bBudget: 1500,  bRadius: 700,  tBudget: 25000, tRadius: 450 },
  // För TV-boxar/datorer med marginal: tätare terräng, skarpare flygbilder, fler byggnader
  high:   { w: 1920, h: 1080, lods: [32, 16, 16], farRes: 16, split: 2.5, tex: [4, 2, 1], farTex: 1, aniso: 16, bBudget: 20000, bRadius: 1800, tBudget: 160000, tRadius: 1100, fineGrid: 129 },
};
// Siktavstånd (km) som kan väljas i mobilen
const VIEW_KM = ['3', '6', '10', '20', '40'];
// Minikartans zoommodifierare (gånger kartans normala bredd)
const MAP_ZOOM = [['0.4', 'Nära'], ['0.7', 'Lite nära'], ['1', 'Normal'], ['1.5', 'Lite ut'], ['2.5', 'Långt ut']];

// ---------------------------------------------------------------------------
// Inställningar (sparas i TV:ns webbläsare, styrs från mobilen)
// ---------------------------------------------------------------------------
// Spela utan TV (?solo): i mobilen (inbäddad under mobilens styrning) eller på en dator med tangentbord.
// Egna sparade inställningar, och en mobil får lägre standardkvalitet än en TV.
const SOLO = new URLSearchParams(location.search).has('solo');
const EMBEDDED = window.self !== window.top;
const SETTINGS_KEY = SOLO ? 'soloSettings' : 'tvSettings';
if (SOLO) document.body.classList.add('solo');
if (EMBEDDED) document.body.classList.add('embedded');
const settings = { vehicle: 'plane', planeMode: 'jet', quality: 'high', autoq: '1', view: '10', far: '1', trees: '1', live: '1', roadLayer: '0', time: 'cycle', weather: 'real', name: '', pcVoice: '0', pcStt: '0', sound: '1', minimap: '1', mapZoom: '1', look: 'photo', fps: '0', debug: '0', start: DEFAULT_START };
if (SOLO && EMBEDDED) { settings.quality = 'medium'; settings.view = '6'; }
// Smart-TV/TV-boxar (webbläsaren i TV:n): börja på Medel – den automatiska kvaliteten höjer om det finns marginal
const TV_BOX = /SmartTV|SMART-TV|Tizen|Web0S|webOS|CrKey|AFT|BRAVIA|Android TV|GoogleTV|HbbTV|NetCast|Viera|Roku|PhilipsTV|VIDAA/i.test(navigator.userAgent);
if (TV_BOX && !SOLO) settings.quality = 'medium';
// Mobiler, plattor och TV-boxar: gatubelysning, fasader (fönster, dörrar) och skyltar sparas in först
const LOWDEV = TV_BOX || EMBEDDED || /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));
try { Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}')); } catch (e) { /* ignorera */ }
document.body.dataset.veh = settings.vehicle;      // rätt HUD för fordonet redan från start (hud.js håller den aktuell)
// Tidigare standardstartpunkter byts mot den nya – egna val behålls
if (settings.start && ((settings.start.lat === 56.164 && settings.start.lon === 13.73) ||
    (settings.start.lat === 56.157853 && settings.start.lon === 13.763581))) settings.start = DEFAULT_START;
if (location.search.includes('fps')) settings.fps = '1';
if (!QUALITY[settings.quality]) settings.quality = 'high';
if (!['0', '1', '30'].includes(settings.autoq)) settings.autoq = '1';
// autoq: '1' = full fps (skärmens takt), '30' = minst 30 bilder/s och snyggare bild, '0' = av
const autoOn = () => settings.autoq !== '0';

// ---------------------------------------------------------------------------
// Automatisk kvalitet: när bildrutorna blir för långa sänks kvaliteten ett steg i taget, och när det
// finns marginal en längre stund höjs den igen (aldrig över den valda kvalitetsnivån). Stegen är
// ordnade så att det som kostar mest och syns minst sparas först:
//   1  ljusen långt bort glesare och kortare, kortare övertoningar mellan kartrutor
//      (mobil/TV-box: även gatubelysning, fasadernas fönster och dörrar samt skyltar – de börjar här)
//   2  träd på kortare avstånd, släta fasader, inga skyltar
//   3  extremsikten högt upp halverad, enklare texturfiltrering
//   4  byggnader på kortare avstånd           5  ingen gatubelysning
//   6  siktavstånd 70 %                       7  inga ljus långt bort, inga träd, inga övertoningar
//   8  grövre terräng, byggnader på halva avståndet
//   9  siktavstånd 60 %, byggnader 40 %       10 siktavstånd 50 %, ingen anisotropisk filtrering, upplösning 85 %
//  11  terräng som Låg, siktavstånd 40 %, byggnader 30 %, upplösning 70 %
//  12  siktavstånd 35 %, byggnader 20 %, upplösning 55 %
//  13  siktavstånd 30 %, byggnader 15 %, upplösning 40 %  (svaga TV-apparater)
// Upplösningen (högst 1920×1080) sänks alltså sist, när allt annat redan sparats in.
// Dessutom: steg 2 tar bort den extra täta terrängen närmast (Hög), steg 4 laddar skarpa flygbilder
// på kortare försprång framför fordonet, steg 7 ritar kyrkor (m.fl. typer) som vanliga hus.
// Tidsbudgeten för bakgrundsjobb (work.js) följer också med: mindre när det är trångt, mer när det finns tid.
// ---------------------------------------------------------------------------
const AUTO_MAX = 13;
const auto = { level: 0, buf: [], cpu: [], lastEval: 0, settleUntil: 0, upWait: 10000, goodSince: 0, raisedAt: 0, playSince: 0, base: 1000 / 60, minMed: 1e9 };
function autoMods(L) {
  const m = { far: 1, keep: 1, fade: 1, tree: 1, ext: 1, aniso: 16, bld: 1, res: 1, view: 1, lods: false, treeOff: false, water: true, fine: true, lead: 1, bdetail: true, lamps: true, facade: true, signs: true };
  // Dyrt men syns lite: på svaga enheter borta redan i steg 1, annars fasader/skyltar i steg 2 och lyktor i steg 5
  if (L >= (LOWDEV ? 1 : 2)) { m.facade = false; m.signs = false; }
  if (L >= (LOWDEV ? 1 : 5)) m.lamps = false;
  if (L >= 1) { m.far = 0.6; m.keep = 0.6; m.fade = 0.4; }
  if (L >= 2) { m.tree = 0.6; m.fine = false; }
  if (L >= 3) { m.ext = 0.5; m.aniso = 4; }
  if (L >= 4) { m.bld = 0.7; m.lead = 0.5; }
  if (L >= 6) m.view = 0.7;
  // Lyktstolpar, tåg, flyg, fartyg och andra spelares fordon: kortare räckvidd vid lagg
  m.near = L >= 9 ? 0.35 : L >= 6 ? 0.5 : L >= 3 ? 0.7 : 1;
  if (L >= 7) { m.far = 0; m.treeOff = true; m.fade = 0; m.water = false; m.bdetail = false; }   // vattenytan: flygbilden visar ändå sjön
  if (L >= 8) { m.lods = true; m.bld = 0.5; }
  // Upplösningen sänks sist (först kortare sikt, färre byggnader, inga träd)
  if (L >= 9) { m.view = 0.6; m.bld = 0.4; }
  if (L >= 10) { m.view = 0.5; m.aniso = 1; m.res = 0.85; }
  if (L >= 11) { m.lods = 2; m.view = 0.4; m.bld = 0.3; m.res = 0.7; }
  if (L >= 12) { m.view = 0.35; m.bld = 0.2; m.res = 0.55; }
  if (L >= 13) { m.view = 0.3; m.bld = 0.15; m.res = 0.4; }
  return m;
}
let autoM = autoMods(0);
// Terränginställningar som påverkas av den automatiska kvaliteten
function autoTerrain() {
  const q = QUALITY[settings.quality];
  return {
    view: +settings.view * 1000 * autoM.view, extMul: autoM.ext, fadeMul: autoM.fade,
    aniso: Math.min(q.aniso, autoM.aniso, LOWDEV ? 2 : 16, renderer.capabilities.getMaxAnisotropy()),   // TV-boxar: dyr per pixel i full upplösning
    fineRes: autoM.fine, leadMul: autoM.lead,
  };
}
function setAutoLevel(L, now) {
  if (!autoOn()) L = 0;
  L = Math.max(0, Math.min(AUTO_MAX, L));
  // Kom ihåg nivån till nästa gång (per kvalitet), så att en svag TV inte hackar i början varje gång
  try { localStorage.setItem(SETTINGS_KEY + 'Auto', JSON.stringify({ q: settings.quality, a: settings.autoq, L })); } catch (e) { /* ignorera */ }
  const old = autoM;
  auto.level = L; autoM = autoMods(L);
  if (L > 0 || !autoOn()) auto.bStep = 0;   // byggnadsökningen börjar om från noll
  auto.settleUntil = now + 1200;        // låt ändringen sätta sig innan nästa mätning räknas
  auto.buf.length = 0; auto.goodSince = 0;
  if (old.lods !== autoM.lods) { applyQuality(); auto.settleUntil = now + 4000; }   // terrängen byggs om (bara steg 8)
  else {
    if (old.res !== autoM.res) applySize();
    terrain.tune(autoTerrain());
    if (old.fine !== autoM.fine) auto.settleUntil = now + 3000;   // närmaste rutorna byggs om
  }
  farLights.setQuality(autoM.far, autoM.keep);
  buildings.setDetail(autoM.bdetail);
  buildings.wallMat.userData.uFacade.value = autoM.facade ? 1 : 0;
  buildings.signMat.visible = signs.group.visible = signals.group.visible = autoM.signs;
  lights.group.visible = autoM.lamps;
  cloudQuality();
  terrain.matWater.visible = autoM.water;
}
// Grafikkortets tid per bildruta (var 8:e mäts, där webbläsaren stöder det) och den egna beräkningstiden.
// Tar de tillsammans bara en bråkdel av bildrutan är det något annat som håller nere takten (täckt fönster,
// strömsparläge, skärmen) – då hjälper det inte att sänka kvaliteten.
const gpuT = { ext: undefined, gl: null, q: null, n: 0, ms: [] };
function renderTimed() {
  const g = gpuT;
  if (g.ext === undefined) { g.gl = renderer.getContext(); g.ext = g.gl.getExtension('EXT_disjoint_timer_query_webgl2') || null; }
  if (g.ext && g.q) {
    if (g.gl.getQueryParameter(g.q, g.gl.QUERY_RESULT_AVAILABLE)) {
      if (!g.gl.getParameter(g.ext.GPU_DISJOINT_EXT)) { g.ms.push(g.gl.getQueryParameter(g.q, g.gl.QUERY_RESULT) / 1e6); if (g.ms.length > 12) g.ms.shift(); }
      g.gl.deleteQuery(g.q); g.q = null;
    }
  }
  const on = g.ext && !g.q && ++g.n % 8 === 0;
  if (on) { g.q = g.gl.createQuery(); g.gl.beginQuery(g.ext.TIME_ELAPSED_EXT, g.q); }
  renderer.render(scene, camera);
  if (on) g.gl.endQuery(g.ext.TIME_ELAPSED_EXT);
}
const pct = (a, p) => a.slice().sort((x, y) => x - y)[Math.floor(a.length * p)], p90of = (a) => pct(a, 0.9);
// Anropas varje bildruta: interval = tid sedan förra, cpuMs = medel, cpuNow = den här bildrutans beräkningstid
function autoQuality(now, interval, cpuMs, cpuNow) {
  if (state !== 'play' || document.hidden) { auto.buf.length = auto.cpu.length = 0; auto.playSince = 0; return; }
  if (!auto.playSince) auto.playSince = now;
  if (now < auto.settleUntil || now - auto.playSince < 3000) { auto.buf.length = auto.cpu.length = 0; return; }
  if (interval > 250) return;                                // flik i bakgrunden e.d.
  auto.buf.push(interval); auto.cpu.push(cpuNow);
  if (now - auto.lastEval < 1000) return;
  auto.lastEval = now;
  const b = auto.buf.slice().sort((x, y) => x - y);
  const cpu90 = p90of(auto.cpu), cpu50 = pct(auto.cpu, 0.5);
  auto.buf.length = auto.cpu.length = 0;
  if (b.length < 10) return;
  if (gpuT.ext && gpuT.ms.length < 6) return;                // grafikkortet är inte uppmätt än
  const p90 = b[Math.floor(b.length * 0.9)], mean = b.reduce((x, y) => x + y, 0) / b.length;
  // Skärmens takt: 60 Hz (16,7 ms) eller 50 Hz (20 ms, vanligt på TV). Snabbaste medianen hittills avgör;
  // mer än 60 bilder/s eftersträvas aldrig, och under 50 räknas alltid som för långsamt.
  const med = b[b.length >> 1];
  auto.minMed = Math.min(auto.minMed, med);
  // Lägsta nivån och ändå runt 30 bilder/s: skärmen/webbläsaren visar bara 30 (vanligt i TV-apparater) –
  // då är 30 målet, och kvaliteten får höjas igen så länge 30 hålls
  if (auto.level >= AUTO_MAX && med > 24) auto.floorHit = true;
  const T = auto.base = settings.autoq === '30' ? 1000 / 30 : auto.minMed < 18.3 ? 1000 / 60 : auto.minMed < 24 || !auto.floorHit ? 20 : 1000 / 30;
  const busy = gpuT.ms.length > 5 ? cpu90 + p90of(gpuT.ms) : null;       // null: grafikkortets tid okänd
  auto.last = { p90: Math.round(p90 * 10) / 10, mean: Math.round(mean * 10) / 10, cpu: Math.round(cpuMs * 10) / 10, n: b.length, busy: busy == null ? null : Math.round(busy * 10) / 10 };
  (auto.log = auto.log || []).push([Math.round(now / 1000), auto.level, auto.last.p90, auto.last.mean]);
  if (auto.log.length > 60) auto.log.shift();
  const slow0 = p90 > T * 1.32 || mean > T * 1.11;          // tappar bilder eller återkommande hack
  // Takten hålls nere utifrån: arbetet tar bara en liten del av tiden mellan bilderna
  const outside = slow0 && busy != null && (busy < T * 0.5 || med > 2.5 * (cpu50 + pct(gpuT.ms, 0.5)));
  const slow = slow0 && !outside;
  const good = outside || p90 < T * 1.08 && mean < T * 1.045 && cpuMs < T * 0.55;
  // Bakgrundsjobbens budget: 2–6 ms
  workMs = slow ? 2 : good ? Math.min(6, workMs + 1) : 4;
  if (!autoOn()) return;
  if (slow) {
    // Byggnadsökningen (nedan) tas bort först, ett steg i taget
    if (auto.bStep > 0) {
      if (now - auto.bRaisedAt < 8000) auto.bWait = Math.min(180000, auto.bWait * 2);
      auto.bStep--; auto.settleUntil = now + 2500; auto.goodSince = 0;
      return;
    }
    // Nyss höjt och det blev för tungt: tillbaka, och vänta längre innan nästa försök
    if (now - auto.raisedAt < 6000) auto.upWait = Math.min(120000, auto.upWait * 2);
    setAutoLevel(auto.level + (p90 > 40 ? 2 : 1), now);
  } else if (good && auto.level > 0) {
    if (!auto.goodSince) auto.goodSince = now;
    if (now - auto.goodSince > (outside || (busy != null && busy < T * 0.4) ? Math.min(3000, auto.upWait) : auto.upWait)) { setAutoLevel(auto.level - 1, now); auto.raisedAt = now; }
  } else if (good && !outside && auto.bStep < B_BOOST.length - 1) {
    // Full kvalitet och ändå marginal: byggnader längre bort, ett steg i taget (upp till 5 gånger så långt)
    if (!auto.goodSince) auto.goodSince = now;
    if (now - auto.goodSince > auto.bWait) { auto.bStep++; auto.bRaisedAt = now; auto.goodSince = 0; auto.settleUntil = now + 2500; }
  } else auto.goodSince = 0;
}
// Byggnadsavståndets ökning vid hög fps: avstånd × B_BOOST[steg]. Budgeten (trianglar) växer med ytan,
// men småhus hoppas över långt bort, så den behöver inte växa lika mycket.
const B_BOOST = [1, 1.5, 2, 3, 4, 5];
auto.bStep = 0; auto.bWait = 6000; auto.bRaisedAt = 0;
const bBoost = () => (autoOn() && auto.level === 0 ? B_BOOST[auto.bStep] : 1);
if (!VIEW_KM.includes(settings.view)) settings.view = '10';
function saveSettings() { try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (e) { /* ignorera */ } }

// ---------------------------------------------------------------------------
// Three.js – minimal konfiguration
// ---------------------------------------------------------------------------
THREE.ColorManagement.enabled = false;            // inga färgrymdskonverteringar i shadern
const canvas = $('game');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, stencil: true, powerPreference: 'high-performance' });
renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
renderer.setPixelRatio(1);
renderer.setClearColor(SKY);
renderer.shadowMap.enabled = false;

const scene = new THREE.Scene();
scene.fog = new THREE.Fog(SKY, 1000, 6000);
scene.matrixWorldAutoUpdate = true;
const CAM_FOV = 65;
const camera = new THREE.PerspectiveCamera(CAM_FOV, 16 / 9, 0.5, 8000);
const cockpit = new Cockpit();

function applySize() {
  const q = QUALITY[settings.quality];
  const aspect = window.innerWidth / Math.max(1, window.innerHeight);
  let h = Math.min(q.h, window.innerHeight), w = Math.round(h * aspect);
  if (w > q.w) { w = q.w; h = Math.round(w / aspect); }
  // Automatisk kvalitet: lägre upplösning (bilden skalas upp till hela skärmen)
  w = Math.round(w * autoM.res); h = Math.round(h * autoM.res);
  renderer.setSize(w, h, false);             // false = CSS-storleken styrs av stilmallen (100%)
  camera.aspect = aspect;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', applySize);

const terrain = new Terrain(scene);
const craters = new Craters(terrain, geo);
const buildings = new Buildings(scene, terrain);
const trees = new Trees(scene, terrain);
const farForest = new FarForest(scene, terrain, trees);
const minimap = new Minimap($('minimap'));
const bigmap = new BigMap($('bigmap'));
// Helskärmskarta (M): fordonet i mitten, spelet fortsätter bakom
function toggleBigMap(show) {
  show = show == null ? !bigmap.enabled : show;
  bigmap.setEnabled(show);
  $('bigmapBox').classList.toggle('hidden', !show);
}
$('bigmapZoom').addEventListener('click', (e) => { e.stopPropagation(); const z = e.target.dataset.z; if (z) bigmap.zoomBy(+z); });
$('bigmapBox').addEventListener('wheel', (e) => { e.preventDefault(); bigmap.zoomBy(e.deltaY > 0 ? 1.25 : 0.8); }, { passive: false });
$('bigmapBox').addEventListener('click', () => toggleBigMap(false));
const hud = new Hud();

const plane = new Plane();
const car = new Car();
const heli = new Heli();
const heliMesh = makeHeli();
const planeMesh = makePlane();
const carMesh = makeCar(true);
const blob = makeBlob([1, 1]);
const boom = makeBoom();
scene.add(planeMesh, carMesh, heliMesh, blob, boom);

// Dygnsrytm: ljusets färg på alla material, tända fönster, gatlyktor och billyktor
const daynight = new DayNight();
const mp = new Multiplayer(scene);
const voice = new VoicePlayer();
mp.speakingFn = (id) => voice.speaking(id);
// Ljud får bara startas efter ett klick/knapptryck (castad TV och iframe med autoplay: direkt)
// Fordonsljuden delar ljudsammanhang med rösterna
const sound = new Sound();
const SOUND_VOL = { 0: 0, 1: 1, 2: 1.8 };
sound.setVolume(SOUND_VOL[settings.sound] ?? 1);
const startAudio = () => { voice.resume(); if (voice.ctx) sound.attach(voice.ctx); };
startAudio();
for (const ev of ['pointerdown', 'keydown', 'touchstart']) window.addEventListener(ev, () => { startAudio(); if (settings.pcVoice === '1') startPcVoice(); if (settings.pcStt === '1') startPcStt(); }, { passive: true });
// Pratbubblor från datorns mikrofon (tal till text i webbläsaren), som mobilens
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let pcRec = null, pcRecOn = false;
function startPcStt() {
  if (!SR || settings.pcStt !== '1' || pcRecOn || EMBEDDED) return;
  try {
    pcRec = new SR();
    pcRec.lang = 'sv-SE'; pcRec.continuous = true; pcRec.interimResults = false;
    pcRec.onresult = (e) => {
      for (let i = e.resultIndex; i < e.results.length; i++) {
        if (!e.results[i].isFinal) continue;
        const text = e.results[i][0].transcript.trim().slice(0, 140);
        if (text) { sendTv({ t: 'mpSay', text }); mp.showChat('self', text); }
      }
    };
    pcRec.onerror = (e) => { if (e.error === 'not-allowed' || e.error === 'service-not-allowed') { settings.pcStt = '0'; saveSettings(); } };
    pcRec.onend = () => { pcRecOn = false; if (settings.pcStt === '1') setTimeout(startPcStt, 400); };
    pcRec.start();
    pcRecOn = true;
  } catch (e) { pcRecOn = false; }
}
function stopPcStt() { if (pcRec) { try { pcRec.stop(); } catch (e) { /* redan stoppad */ } } pcRecOn = false; }
// Röstchatt från datorns mikrofon (spel utan mobil). Samma röstaktivering och format som mobilen.
let pcCap = null;
function startPcVoice() {
  if (!window.Voice || (pcCap && pcCap.on)) return;
  if (!pcCap) {
    pcCap = new window.Voice.VoiceCapture({
      onPacket: (b) => { if (ws && ws.readyState === 1 && ws.bufferedAmount < 32768) ws.send(b); },
      onLevel: () => {},
      threshold: () => -45,
    });
  }
  pcCap.start().catch(() => { settings.pcVoice = '0'; saveSettings(); });
}
const mpQ = new THREE.Quaternion(), mpE = new THREE.Euler(), mpV = new THREE.Vector3();
const lights = new StreetLights(scene, terrain);
const farLights = new FarLights(scene, terrain);
const signs = new SpeedSigns(scene, terrain);
const tunnels = new Tunnels(scene, terrain);
tunnels.wallMat = buildings.wallMat; tunnels.B = buildings;
// Golvet i tunneln om (x, z, y) är inne i en, annars marken
const floorOr = (x, z, y) => {
  let f = tunnels.floorAt(x, z, y);
  if (f != null) return f;
  const g = terrain.heightAt(x, z);
  f = g == null ? null : tunnels.openAt(x, z, g);
  return f != null ? f : g;
};
const signals = new LightSignals(scene, terrain);        // trafikljus och järnvägsbommar
const clouds = new Clouds(scene);
clouds.setMode(settings.weather);
const live = new LiveTraffic(scene, terrain);
live.setEnabled(settings.live !== '0' || settings.vehicle === 'train');
const cloudSky = new THREE.Color();
function cloudQuality() {
  // Låg: bara molntäcket. Medel/Hög: även molntussar (inte när den automatiska kvaliteten sänkts mycket)
  // Tussarna är bland det första som sparas när den automatiska kvaliteten sänks (steg 2: hälften, steg 4: inga)
  const qn = settings.quality, L = auto.level;
  clouds.setQuality(qn === 'low' || L >= 4 ? 1 : 2, qn === 'high' ? 10000 : 6000, (qn === 'high' ? 500 : 220) * (L >= 2 ? 0.5 : 1));
}
glowWindows(buildings.wallMat, daynight.uniforms);
const vehicleMats = [];
for (const m of [planeMesh, carMesh, heliMesh]) {
  m.traverse((o) => { if (o.material && !o.material.transparent && !vehicleMats.includes(o.material)) vehicleMats.push(o.material); });
}
let lastLight = 0;
function updateDayNight(now, p) {
  if (now - lastLight > 500) {
    lastLight = now;
    const ll = geo.toLatLon(p.x, p.z);
    if (clouds.tz) daynight.tz = clouds.tz;
    if (daynight.update(settings.time, Math.round(clouds.cover * 20) / 20, ll.lat, ll.lon)) {
      const c = daynight.tint;
      renderer.setClearColor(daynight.sky);
      scene.fog.color.copy(daynight.sky);
      terrain.setTint(c);
      buildings.wallMat.color.copy(c);
      buildings.signMat.color.copy(c).lerp(new THREE.Color(1, 1, 1), 0.3);   // skyltarna är belysta
      trees.mat.color.copy(c);
      lights.poleMat.color.copy(c);
      signs.setTint(c); signals.setTint(c); tunnels.setTint(c);
      live.setTint(c);
      for (const m of vehicleMats) m.color.copy(c).lerp(new THREE.Color(1, 1, 1), 0.25);   // fordonet lite ljusare (egen lyse)
      mp.setTint(c);
      blob.material.opacity = 0.35 * (1 - daynight.night * 0.6);
    }
  }
  lights.setRange(autoM.near); live.rangeMul = mp.rangeMul = autoM.near;
  if (autoM.lamps) lights.update(p, daynight.night, now);
  tunnels.update(p, now);
  if (autoM.signs) { signs.update(p, now); signals.update(p, now, live); }
  // Billyktor: lyser upp marken framför bilen (i markens shader, headlight.js)
  const hl = vehicle === car && daynight.night > 0.4 && state === 'play';
  headlightUniforms.uHead.value = hl ? Math.min(1, (daynight.night - 0.4) / 0.3) : 0;
  if (hl) {
    const yaw = car.heading;
    headlightUniforms.uHeadPos.value.set(car.pos.x - Math.sin(yaw) * 1.8, car.pos.y + 0.6, car.pos.z - Math.cos(yaw) * 1.8);
    headlightUniforms.uHeadDir.value.set(-Math.sin(yaw), -Math.cos(yaw));
  }
}

function applyQuality() {
  const q = QUALITY[settings.quality];
  applySize();
  // Marken: 'photo' = högupplösta flygbilder (Bing/Esri), 'map' = vanlig karta (Lantmäteriet/OSM), 'sentinel' = Sentinel-2 (10 m), 'colors' = färger
  const photo = settings.look !== 'colors' && !!q.tex;
  // Automatisk kvalitet, sista stegen: grövre terräng (som Medel) när Hög är vald
  const lq = autoM.lods === 2 ? QUALITY.low : autoM.lods && settings.quality === 'high' ? QUALITY.medium : q;
  terrain.configure({ lods: lq.lods, farRes: lq.farRes, split: lq.split, photo, ...autoTerrain(), texLevels: q.tex || [0], farTex: q.farTex, fineGrid: q.fineGrid || 65, maxTex: renderer.capabilities.maxTextureSize, roads: settings.roadLayer === '1', extreme: settings.far !== '0', source: settings.look === 'sentinel' ? 's2' : settings.look === 'map' ? 'street' : 'hires' });
  $('attrib').textContent = 'Höjddata: Mapterhorn (Lantmäteriet m.fl.), AWS Terrain Tiles · ' +
    (!photo ? '' : settings.look === 'map' ? 'Karta: © Lantmäteriet, © OpenStreetMap-bidragsgivare · ' : settings.look === 'sentinel'
      ? 'Flygbilder: Sentinel-2 cloudless – s2maps.eu av EOX IT Services GmbH (modifierade Copernicus Sentinel-data 2020) · '
      : 'Flygbilder: © Lantmäteriet, © Microsoft Bing, Esri, Maxar · ') +
    (settings.trees === '1' && q.tBudget ? 'Träd: Meta & World Resources Institute (CC BY 4.0), trädbilder CC0 (rubberduck, Poly Haven) · ' : '') +
    'Byggnader, vägar & adresser: © OpenStreetMap-bidragsgivare (OpenFreeMap) · Väder: MET Norway · Flygplan: adsb.fi (https://adsb.fi) · Fartyg: AISStream.io · Tåg: Trafikverket';
  buildings.dirty = true;
  cloudQuality();
}

// Världen som fordonen frågar om mark, byggnader och vatten
const world = {
  // Broar: fordonet kör på däcket om det är på dess höjd (annars under bron)
  groundAt: (x, z) => terrain.surfaceAt(x, z, vehicle.pos.y),
  buildingAt: (x, z, y) => {
    // Inne i en tunnel: husen ovanför finns inte, men väggarna gör det
    if (y != null && tunnels.wallAt(x, z, y)) return 1e4;
    if (y != null && (tunnels.floorAt(x, z, y) != null || tunnels.passAt(x, z, y))) return null;
    return buildingsActive ? buildings.hit(x, z, y) : null;
  },
  // Närmaste plats utanför husen om (x, z) ligger i ett, annars null (för moddar: figuren till fots)
  freeSpot: (x, z, y, r) => freeSpot(x, z, y, r),
  // Vatten (inte under en bro man kör/står på). y: höjden att fråga för (standard: fordonets)
  // Väggens normal (ut från byggnaden) vid en punkt i eller vid en byggnad: riktningarna runt punkten som är fria
  wallNormal: (x, z, y) => {
    let nx = 0, nz = 0;
    for (let i = 0; i < 16; i++) {
      const a = i * Math.PI / 8, dx = Math.cos(a), dz = Math.sin(a);
      const t = world.buildingAt(x + dx * 1.5, z + dz * 1.5, y);
      if (t == null || y >= t) { nx += dx; nz += dz; }
    }
    const L = Math.hypot(nx, nz);
    return L > 0.01 ? { x: nx / L, z: nz / L } : null;
  },
  waterAt: (x, z, y = vehicle.pos.y) => terrain.waterAt(x, z) && terrain.bridgeAt(x, z, y) == null && tunnels.floorAt(x, z, y) == null,
  bridgeAt: (x, z, y = vehicle.pos.y) => terrain.bridgeAt(x, z, y),
  normalAt(x, z) {
    const y = vehicle.pos.y, h0 = floorOr(x, z, y), hx = floorOr(x + 1.5, z, y), hz = floorOr(x, z + 1.5, y);
    if (h0 == null || hx == null || hz == null) return null;
    const nx = -(hx - h0) / 1.5, nz = -(hz - h0) / 1.5, l = Math.sqrt(nx * nx + 1 + nz * nz);
    return { x: nx / l, y: 1 / l, z: nz / l };
  },
};
let buildingsActive = false;

// ---------------------------------------------------------------------------
// Speltillstånd: loading → play → crash → loading ...
// ---------------------------------------------------------------------------
let state = 'loading';
// 'car', 'gps' och 'train' kör bilen (i 'train' är den osynlig och följer ett riktigt tåg)
const pickVehicle = () => settings.vehicle === 'plane' ? plane : settings.vehicle === 'heli' ? heli : car;
let vehicle = pickVehicle();
let crashTimer = 0;
let camMode = 0;
const spawnPos = new THREE.Vector3();

function setOrigin() {
  geo.setOrigin(settings.start.lat, settings.start.lon);
  terrain.clear();
  signals.clear();
  tunnels.clear();
  buildings.clear();
  craters.reset();
  trees.clear(); farForest.clear();
}

// Spår: var fordonet har varit (en punkt per sekund, i lat/lon så att flytande origo inte stör).
// Efter en krasch återuppstår man där man var ~3 s innan – nära kraschen men inte inne i huset.
const trail = [];
let spawnTun = null;          // höjden i tunneln man ska återuppstå i
let spawnHdg = 0, spawnAlt = null, spawnVel = null, spawnGround = false, lastTrailT = 0;
// En modd (t.ex. tredje-person) kan flytta världens mittpunkt från fordonet (terräng, kartor, origo)
let focusPos = null, focusHdg = 0;
function recordTrail(now) {
  if (state !== 'play' || now - lastTrailT < 1000) return;
  if (vehicle === car && car.airborne) return;
  lastTrailT = now;
  const ll = geo.toLatLon(vehicle.pos.x, vehicle.pos.z);
  trail.push({ lat: ll.lat, lon: ll.lon, hdg: vehicle === car ? car.headingCompass() : vehicle.heading(), t: now, tun: tunnels.floorAt(vehicle.pos.x, vehicle.pos.z, vehicle.pos.y) != null ? vehicle.pos.y : null });
  if (trail.length > 12) trail.shift();
}

// here = återuppstå nära där man var (efter krasch); annars vid startplatsen
function respawn(here) {
  wrecked = false;
  const now = performance.now();
  let at = null;
  showPicker(false);
  if (here === true && ['car', 'plane', 'heli'].includes(settings.vehicle)) {
    // Senaste punkten som är minst ~1,2 s före kraschen (2,6 s kraschtid) och minst 15 m från kraschplatsen
    for (let i = trail.length - 1; i >= 0; i--) {
      const w = geo.toWorld(trail[i].lat, trail[i].lon);
      if (now - trail[i].t > 2600 + 1200 && Math.hypot(w.x - boom.position.x, w.z - boom.position.z) > 15) { at = trail[i]; break; }
    }
    if (!at && trail.length) at = trail[0];
  }
  trail.length = 0;
  vehicle = pickVehicle();
  gps.fix = null;
  plane.setMode(settings.planeMode);
  const w = here && here.x != null ? here : at ? geo.toWorld(at.lat, at.lon) : geo.toWorld(settings.start.lat, settings.start.lon);
  spawnHdg = here && here.x != null ? here.hdg : at ? at.hdg : 0;
  spawnAlt = here && here.x != null ? here.y : null;
  spawnVel = here && here.vel || null;
  spawnGround = !!(here && here.ground);
  spawnTun = here && here.x != null ? (tunnels.floorAt(here.x, here.z, here.y) != null ? here.y : null) : at ? at.tun : null;
  spawnPos.set(w.x, 0, w.z);
  state = 'loading';
  showMsg('', 'Laddar terräng…');
  boom.visible = false;
  if (myHp.dead) sendTv({ t: 'mod', m: 'core', d: 'respawn' });     // servern avgör om man får leva igen
  modHost.emit('respawn');
}

// Servern har flyttat fordonet vidare medan spelet låg i bakgrunden: fortsätt därifrån
function onSelf(m) {
  // Till fots (en modd följer figuren) eller vraket ligger kvar: servern får inte flytta tillbaka spelaren till fordonet
  if (wrecked || focusPos || performance.now() - startT < 15000) return;      // (inte heller till förra platsen efter ett byte av startplats)
  if (state !== 'play' || !isFinite(m.X) || !isFinite(m.Y) || settings.vehicle === 'gps' || settings.vehicle === 'train') return;
  respawn({ x: (m.X - geo.X0) * geo.M, y: m.alt, z: (m.Y - geo.Y0) * geo.M, hdg: vehicle === car ? car.headingCompass() : vehicle.heading(), vel: Array.isArray(m.v) ? m.v : null });
}

// Fordon på marken ska aldrig stå i en byggnad: står (x, z) i ett hus ges närmaste fria plats, annars null.
// rad = hur långt ut från punkten som provas (husets exakta väggar): 0 = bara punkten (fordonen testar själva
// sina hörn mot väggarna), större vid start så att hela fordonet får plats.
const FOOT = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]];
function inBuilding(x, z, y, r) {
  for (const [dx, dz] of r > 0 ? FOOT : FOOT.slice(0, 1)) { const t = buildings.hit(x + dx * r, z + dz * r, y); if (t != null && y < t) return true; }
  return false;
}
function freeSpot(x, z, y, rad = 0) {
  if (y != null && (tunnels.floorAt(x, z, y) != null || tunnels.passAt(x, z, y) || tunnels.wallAt(x, z, y))) return null;      // i en tunnel under huset
  const g = y != null ? y : terrain.heightAt(x, z);
  if (g == null || !inBuilding(x, z, g + 0.5, rad)) return null;
  for (let r = 1; r <= 240; r += r < 8 ? 1 : 4) {          // närmast först: en knuff ut ur väggen, inte ett hopp
    const n = Math.ceil(Math.PI * r / 2);
    for (let i = 0; i < n; i++) {
      const a = i / n * Math.PI * 2, px = x + Math.cos(a) * r, pz = z + Math.sin(a) * r, h = terrain.heightAt(px, pz);
      if (h != null && !terrain.waterAt(px, pz) && !inBuilding(px, pz, h + 0.5, Math.max(rad, 1))) return { x: px, z: pz };
    }
  }
  return null;
}
// Bilen inne i ett hus (husen kom efter att den placerades, eller den har tagit sig in): flytta ut den
let lastFree = 0;
function keepOutOfBuildings(now) {
  if (now - lastFree < 400 || vehicle !== car || car.airborne || state !== 'play') return;
  lastFree = now;
  const f = freeSpot(car.pos.x, car.pos.z, car.pos.y);
  if (!f) return;
  const h = terrain.surfaceAt(f.x, f.z, car.pos.y);
  if (h != null) car.reset(f.x, h, f.z, car.headingCompass());
}

// Placera fordonet när marken under startpunkten är laddad
function tryPlace() {
  if (!terrain.ready(spawnPos)) return;
  // I en tunnel: kvar i den, stående på golvet (även flygplan och helikopter)
  const tp = tunnels.place(spawnPos.x, spawnPos.z, spawnTun, 1.6);
  if (tp) {
    spawnTun = null; spawnPos.set(tp.x, 0, tp.z);
    vehicle.reset(tp.x, tp.y + (vehicle === plane ? 1.6 : vehicle === heli ? 0.3 : 0), tp.z, spawnHdg);
    if (vehicle === plane) plane.vel.set(0, 0, 0);
    if (vehicle === car && spawnVel) { car.vx = spawnVel[0]; car.vz = spawnVel[2]; }
    spawnVel = null;
    pcoll.reset(performance.now());
    state = 'play';
    showMsg('', '');
    return;
  }
  // På marken: aldrig inne i en byggnad
  if (vehicle === car || spawnGround) { const f = freeSpot(spawnPos.x, spawnPos.z, null, 2.6); if (f) spawnPos.set(f.x, 0, f.z); }
  const gh = terrain.heightAt(spawnPos.x, spawnPos.z);
  if (gh == null) return;
  // Byte av fordon i luften: samma höjd (flygplanet minst 200 m över marken så det hinner ta fart)
  const a = spawnAlt;
  if (spawnGround && vehicle !== car) {             // på marken (t.ex. ett parkerat flygplan man kliver in i)
    if (vehicle === plane) { plane.reset(spawnPos.x, gh + 1.6, spawnPos.z, spawnHdg); plane.vel.set(0, 0, 0); }
    else { heli.reset(spawnPos.x, gh + 0.3, spawnPos.z, spawnHdg); }
  }
  else if (vehicle === plane) plane.reset(spawnPos.x, a != null ? Math.max(a, gh + 200) : gh + 350, spawnPos.z, spawnHdg);
  else if (vehicle === heli) heli.reset(spawnPos.x, a != null ? Math.max(a, gh + 40) : gh + 40, spawnPos.z, spawnHdg);
  else car.reset(spawnPos.x, gh, spawnPos.z, spawnHdg);
  // Tillbaka från bakgrunden: fordonet behåller farten som servern räknat fram (rullar vidare)
  const sv = spawnVel; spawnVel = null;
  if (sv) {
    if (vehicle === car) { car.vx = sv[0]; car.vz = sv[2]; }
    else if (vehicle === heli) heli.vel.set(sv[0], sv[1], sv[2]);
    else if (Math.hypot(sv[0], sv[2]) > plane.vel.length() * 0.5) plane.vel.set(sv[0], sv[1], sv[2]);
  }
  pcoll.reset(performance.now());
  state = 'play';
  showMsg('', '');
}

// Kraschat eller dött: välj fordon (och flygplanets fart) till nästa start (klick eller 1–6). Inget val = samma fordon igen.
const PICK = [['car', '', '🚗', 'Bil'], ['plane', 'slow', '🛩️', 'Sportplan'], ['plane', 'jet', '✈️', 'Jet'], ['plane', 'super', '🚀', 'Överljud'], ['plane', 'extreme', '☄️', 'Extrem'], ['heli', '', '🚁', 'Helikopter']];
let pickEl = null;
function showPicker(on) {
  if (!on) { if (pickEl) pickEl.style.display = 'none'; return; }
  if (!pickEl) {
    pickEl = document.createElement('div');
    pickEl.style.cssText = 'position:absolute;left:50%;top:60%;transform:translateX(-50%);display:flex;gap:10px;flex-wrap:wrap;justify-content:center;z-index:30;width:min(92vw,640px)';
    PICK.forEach((p, i) => {
      const b = document.createElement('button');
      b.textContent = (i + 1) + '  ' + p[2] + ' ' + p[3];
      b.style.cssText = 'font:600 16px system-ui,sans-serif;padding:10px 16px;border-radius:12px;border:0;background:rgba(18,22,30,.85);color:#fff;cursor:pointer';
      b.onclick = () => chooseVehicle(i);
      pickEl.appendChild(b);
    });
    document.body.appendChild(pickEl);
  }
  PICK.forEach((p, i) => { pickEl.children[i].style.outline = p[0] === settings.vehicle && (!p[1] || p[1] === settings.planeMode) ? '2px solid #fff' : 'none'; });
  pickEl.style.display = 'flex';
}
function chooseVehicle(i) {
  const p = PICK[i];
  if (!p || state !== 'crash') return;
  if (p[1] && settings.planeMode !== p[1]) setSetting('planeMode', p[1], true);   // förbi låset (tredje-person): vid död får man välja
  if (settings.vehicle !== p[0]) setSetting('vehicle', p[0], true);         // startar om vid kraschplatsen
  else respawn(true);
}

let wrecked = false;       // fordonet har kraschat utan förare (en modd har hoppat ur): det ligger kvar som vrak
function crash(reason) {
  // En modd kan ta hand om kraschen (t.ex. tredje-person när spelaren redan har hoppat ur): då blir fordonet
  // ett vrak som ligger kvar, och spelet fortsätter utan krasch-skärm och omstart
  if (modHost.any && modHost.emit('wreck', reason) === true) {
    wrecked = true;
    // Vraket står still (annars tror servern att det flyger vidare och flyttar tillbaka spelaren dit)
    if (vehicle === car) { car.vx = car.vz = car.vy = 0; } else vehicle.vel.set(0, 0, 0);
    showBoom({ x: vehicle.pos.x, y: vehicle.pos.y, z: vehicle.pos.z, r: vehicle === plane ? 14 : vehicle === heli ? 10 : 7 });
    return;
  }
  state = 'crash';
  crashTimer = 2.6;
  boom.position.copy(vehicle.pos);
  boom.visible = true;
  sound.boom(vehicle === plane ? 1.3 : 1);
  showMsg('KRASCH!', reason || '');
  showPicker(true);
  sendTv({ t: 'ev', e: 'crash' });
  modHost.emit('crash', reason);
}

// ---------------------------------------------------------------------------
// Krockar med andra spelare (se collide.js)
// ---------------------------------------------------------------------------
const pcoll = new PlayerCollisions();
const pcSelf = { kind: 'car', pos: null, vel: null, yaw: 0, spin: 0 }, pcCarVel = { x: 0, y: 0, z: 0 };
let solids = null;                                  // modd: solids(x, z) → fasta fordon i närheten (se collide.js)
const solidMap = { list: null, values() { return this.list; } };
function collidePlayers(now) {
  solidMap.list = solids ? solids(vehicle.pos.x, vehicle.pos.z) : null;
  const big = live.solids(vehicle.pos.x, vehicle.pos.z);      // riktiga tåg och fartyg
  if (big.length) solidMap.list = solidMap.list ? solidMap.list.concat(big) : big;
  if (solidMap.list && !solidMap.list.length) solidMap.list = null;
  if (!mp.others.size && !solidMap.list) return;
  const isCar = vehicle === car;
  pcSelf.kind = vehicle === plane ? 'plane' : vehicle === heli ? 'heli' : 'car';
  pcSelf.pos = vehicle.pos;
  pcSelf.spin = 0;
  if (isCar) { pcSelf.vel = pcCarVel; pcCarVel.x = car.vx; pcCarVel.y = 0; pcCarVel.z = car.vz; pcSelf.yaw = car.heading; }
  else {
    pcSelf.vel = vehicle.vel;           // flygplan/helikopter: farten ändras direkt
    pcSelf.yaw = vehicle === heli ? heli.yaw : -plane.heading();
  }
  let r = pcoll.step(pcSelf, mp.others, now);
  if (solidMap.list && r !== 'crash') r = pcoll.step(pcSelf, solidMap, now) || r;
  if (!r) return;
  if (isCar) {
    car.vx = pcSelf.vel.x; car.vz = pcSelf.vel.z;
    car.spinVel += pcSelf.spin;
    car.damage = pcoll.damage;
  }
  if (r === 'crash') crash('Krockade med ' + (pcoll.lastName || mp.displayName(pcoll.lastId)));
  else sendTv({ t: 'ev', e: 'bump', s: Math.round(pcoll.lastDv) });
}

// Stora meddelanden (KRASCH!) i mitten; korta notiser i en diskret rad upptill som tonar bort efter
// några sekunder (pågående "Laddar …" ligger kvar tills de töms)
let noteT = 0;
function showMsg(big, small) {
  $('msgBig').textContent = big;
  $('msgSmall').textContent = big ? small : '';
  const n = $('note'), text = big ? '' : small || '';
  clearTimeout(noteT);
  if (text) { n.textContent = text; n.classList.add('on'); }
  else n.classList.remove('on');
  if (text && !text.endsWith('…')) noteT = setTimeout(() => n.classList.remove('on'), 3000);
}

// Flytande origo: håll fordonet nära (0,0) så att flyttalsprecisionen räcker
function rebase() {
  const p = focusPos || vehicle.pos;
  if (Math.abs(p.x) < 4000 && Math.abs(p.z) < 4000) return;
  const dx = Math.round(p.x), dz = Math.round(p.z);
  geo.shift(dx, dz);
  terrain.shift(dx, dz);
  craters.shift(dx, dz);
  buildings.shift(dx, dz);
  trees.shift(dx, dz); farForest.shift(dx, dz);
  lights.shift(dx, dz); farLights.shift(dx, dz); signs.shift(dx, dz); signals.shift(dx, dz); tunnels.shift(dx, dz);
  mp.shift(dx, dz);
  for (const b of booms) { b.position.x -= dx; b.position.z -= dz; }
  modHost.emit('rebase', dx, dz);
  for (const v of [plane.pos, car.pos, heli.pos, camera.position, boom.position, spawnPos]) { v.x -= dx; v.z -= dz; }
  lastAddrPos.x -= dx; lastAddrPos.z -= dz;
  lastPfPos.x -= dx; lastPfPos.z -= dz;
}

// ---------------------------------------------------------------------------
// Styrning: mobil (WebSocket) eller tangentbord
// ---------------------------------------------------------------------------
const remote = { pitch: 0, roll: 0, yaw: 0, tilt: 0, throttle: 0, brake: 0, t: 0, seq: -1, lost: 0, count: 0, rate: 0, rtt: 0 };
const keys = new Set();
const kb = { pitch: 0, roll: 0, throttle: 0.6, car: 0, coll: 0, yaw: 0, side: 0, last: 0 };
const input = { pitch: 0, roll: 0, yaw: 0, throttle: 0, brake: 0 };

// ---------------------------------------------------------------------------
// Helskärm: alla webbläsarens snabbkommandon (Ctrl+D, Ctrl+W, Ctrl+T, F5 …) stängs av. Kvar finns
// bara Esc = spelets meny och att lämna helskärmen (håll in Esc, F11 eller knappen i menyn).
// Keyboard Lock (Chrome/Edge) fångar även Ctrl+W/Ctrl+T, men bara i helskärm som sidan själv startat –
// därför görs F11 om till sidans egen helskärm.
// ---------------------------------------------------------------------------
const isFull = () => !!(document.fullscreenElement || document.webkitFullscreenElement);
const browserFull = () => !isFull() && Math.abs(innerHeight - screen.height) < 2 && Math.abs(innerWidth - screen.width) < 2;
function enterFull() {
  const de = document.documentElement, fs = de.requestFullscreen || de.webkitRequestFullscreen;
  if (!fs || isFull()) return;
  try { const p = fs.call(de, { navigationUI: 'hide' }); if (p && p.catch) p.catch(() => { }); } catch (err) { /* ignorera */ }
}
function exitFull() {
  const ex = document.exitFullscreen || document.webkitExitFullscreen;
  if (ex && isFull()) try { const p = ex.call(document); if (p && p.catch) p.catch(() => { }); } catch (err) { /* ignorera */ }
}
function onFullChange() {
  const kl = navigator.keyboard;
  if (kl && kl.lock) {
    if (isFull()) kl.lock().catch(() => { });
    else kl.unlock();
  }
  const b = $('mFull'); if (b) b.textContent = isFull() ? '⛶ Lämna helskärm' : '⛶ Helskärm';
}
document.addEventListener('fullscreenchange', onFullChange);
document.addEventListener('webkitfullscreenchange', onFullChange);
// Redigeringskommandon som får fungera i menyns sökfält
const EDIT_KEYS = new Set(['KeyA', 'KeyC', 'KeyV', 'KeyX', 'KeyZ', 'KeyY']);
function blockShortcut(e) {
  if (e.code === 'F11') {
    e.preventDefault();
    if (isFull()) exitFull(); else enterFull();
    return true;
  }
  if (!isFull() && !browserFull()) return false;
  // Helskärm via webbläsarens F11 → byt till sidans egen (krävs för Keyboard Lock). Knapptrycket räcker som användargest.
  if (browserFull()) enterFull();
  const inInput = e.target && e.target.tagName === 'INPUT';
  const mod = e.ctrlKey || e.metaKey || e.altKey;
  if (inInput && (!mod || (e.ctrlKey && EDIT_KEYS.has(e.code)))) return false;      // vanligt skrivande i sökfältet
  if (mod || /^F\d+$/.test(e.code) || e.code === 'Tab' || e.code === 'BrowserBack' || e.code === 'BrowserForward' ||
      e.code === 'Backspace' || e.code === 'ContextMenu' || e.code === 'MetaLeft' || e.code === 'MetaRight') e.preventDefault();
  return false;
}
window.addEventListener('wheel', (e) => { if (e.ctrlKey && isFull()) e.preventDefault(); }, { passive: false });
window.addEventListener('contextmenu', (e) => { if (isFull()) e.preventDefault(); });

window.addEventListener('keydown', (e) => {
  if (blockShortcut(e)) return;
  if (e.target && e.target.tagName === 'INPUT') return;          // skriver i menyns sökfält
  if (modHost.any && modHost.emit('key', e)) return;              // en modd tog hand om tangenten
  if (e.code === 'Escape' && bigmap.enabled) { toggleBigMap(false); return; }
  if (e.code === 'Escape' && SOLO && !EMBEDDED) { if (!e.repeat) toggleMenu(); return; }
  keys.add(e.code);
  kb.last = performance.now();
  if (e.repeat) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;                 // Ctrl+R osv. byter inget i spelet
  if (state === 'crash' && pickEl && pickEl.style.display !== 'none' && /^Digit[1-6]$/.test(e.code)) { chooseVehicle(+e.code.slice(5) - 1); return; }
  switch (e.code) {
    case 'Digit1': setSetting('vehicle', 'plane'); break;
    case 'Digit2': setSetting('vehicle', 'car'); break;
    case 'Digit3': setSetting('vehicle', 'gps'); break;
    case 'Digit4': setSetting('vehicle', 'heli'); break;
    case 'Digit5': setSetting('vehicle', 'train'); break;
    case 'KeyT': if (settings.vehicle === 'train') nextTrain(); break;
    case 'KeyM': toggleBigMap(); break;
    case 'KeyH': {
      const ks = Object.keys(PLANE_MODES);
      setSetting('planeMode', ks[(ks.indexOf(settings.planeMode) + 1) % ks.length]); break;
    }
    case 'KeyC': camMode = (camMode + 1) % 3; break;
    case 'KeyR': respawn(); break;
    case 'KeyF': setSetting('fps', settings.fps === '1' ? '0' : '1'); break;
    case 'KeyN': setSetting('minimap', settings.minimap === '1' ? '0' : '1'); break;
    case 'Minus': case 'NumpadSubtract': case 'Equal': case 'NumpadAdd': {
      if (bigmap.enabled) { bigmap.zoomBy(e.code === 'Minus' || e.code === 'NumpadSubtract' ? 1.5 : 1 / 1.5); break; }
      // + zoomar in kartan, - zoomar ut
      const i = MAP_ZOOM.findIndex((z) => z[0] === settings.mapZoom), d = e.code === 'Minus' || e.code === 'NumpadSubtract' ? 1 : -1;
      setSetting('mapZoom', MAP_ZOOM[Math.max(0, Math.min(MAP_ZOOM.length - 1, (i < 0 ? 2 : i) + d))][0]); break;
    }
    case 'KeyG': setSetting('debug', settings.debug === '1' ? '0' : '1'); break;
    case 'KeyL': setSetting('look', { photo: 'map', map: 'sentinel', sentinel: 'colors', colors: 'photo' }[settings.look] || 'photo'); break;
    case 'KeyK': setSetting('quality', { low: 'medium', medium: 'high', high: 'low' }[settings.quality]); break;
    case 'KeyV': setSetting('view', VIEW_KM[(VIEW_KM.indexOf(settings.view) + 1) % VIEW_KM.length]); break;
    case 'KeyP': pairHidden = !pairHidden; updatePair(); break;
  }
  if (e.code.startsWith('Arrow') || e.code === 'Space') e.preventDefault();
});
window.addEventListener('keyup', (e) => { keys.delete(e.code); if (modHost.any) modHost.emit('keyup', e); });
window.addEventListener('blur', () => keys.clear());

function key(...codes) { for (const c of codes) if (keys.has(c)) return true; return false; }

// Tangentbordsaxel som känns analog: ett kort tryck ger ett litet utslag, att hålla in ger fullt utslag
// efter ~0,4 s (kvadratisk kurva, så att de första tiondelarna blir fina korrigeringar). Släpp och
// riktningsbyte går snabbt tillbaka mot noll. Shift = snabbt: nästan direkt fullt utslag.
const AXIS_FULL = 0.4, AXIS_FULL_FAST = 0.08;    // s till fullt utslag (normalt / med Shift)
const held = {};                      // axel -> { dir, t, v }
function axis(name, dir, dt) {
  const h = held[name] || (held[name] = { dir: 0, t: 0, v: 0 });
  if (dir !== h.dir) { h.dir = dir; h.t = 0; }
  else if (dir) h.t += dt;
  const fast = key('ShiftLeft', 'ShiftRight');
  const f = Math.min(1, h.t / (fast ? AXIS_FULL_FAST : AXIS_FULL));
  const target = dir * Math.min(1, 0.2 + 0.8 * f * f);
  // Mot noll (släppt eller bytt riktning) snabbare än ut
  const rate = fast ? 30 : Math.abs(target) < Math.abs(h.v) || target * h.v < 0 ? 16 : 22;
  h.v += (target - h.v) * Math.min(1, dt * rate);
  return h.v;
}

function readInput(dt) {
  const now = performance.now();
  const kp = (key('ArrowUp', 'KeyW') ? 1 : 0) - (key('ArrowDown', 'KeyS') ? 1 : 0);
  const kr = (key('ArrowRight', 'KeyD') ? 1 : 0) - (key('ArrowLeft', 'KeyA') ? 1 : 0);
  kb.pitch = axis('pitch', kp, dt);
  kb.roll = axis('roll', kr, dt);
  const tr = key('ShiftLeft', 'ShiftRight') ? 2 : 0.6;          // Shift: snabbare gas också
  if (key('KeyE')) kb.throttle = Math.min(1, kb.throttle + dt * tr);
  if (key('KeyQ', 'ControlLeft', 'ControlRight')) kb.throttle = Math.max(0, kb.throttle - dt * tr);
  kb.car = axis('car', kp, dt);
  // Helikopter: E/Mellanslag = stig, Q/Ctrl = sjunk, inget = håll höjden
  const kc = (key('KeyE', 'Space') ? 1 : 0) - (key('KeyQ', 'ControlLeft', 'ControlRight') ? 1 : 0);
  kb.coll = axis('coll', kc, dt);
  // Helikopter: A/D = rakt åt sidan, ←/→ (eller Z/X) = gir
  const ks = (key('KeyD') ? 1 : 0) - (key('KeyA') ? 1 : 0);
  const ky = (key('ArrowRight', 'KeyX') ? 1 : 0) - (key('ArrowLeft', 'KeyZ') ? 1 : 0);
  kb.side = axis('side', ks, dt);
  kb.yaw = axis('yaw', ky, dt);

  const useKb = now - kb.last < 1500 || now - remote.t > 1500;
  if (useKb) {
    input.roll = kb.roll; input.yaw = 0;
    if (vehicle === heli) { input.roll = kb.side; input.yaw = kb.yaw; }
    if (vehicle === plane) { input.pitch = kb.pitch; input.throttle = kb.throttle; input.brake = key('Space') ? 1 : 0; }
    else if (vehicle === heli) { input.pitch = kb.pitch; input.throttle = kb.coll; input.brake = 0; }
    else { input.pitch = 0; input.throttle = kb.car; input.brake = key('Space') ? 1 : 0; }
  } else {
    // Säkerhet: om mobilen tystnat > 0,3 s, släpp spakarna (men behåll gasen för flygplanet)
    const stale = now - remote.t > 300;
    input.pitch = stale ? 0 : remote.pitch;
    input.roll = stale ? 0 : remote.roll;
    input.throttle = vehicle === plane ? Math.max(0, remote.throttle) : (stale ? 0 : remote.throttle);
    input.brake = stale ? 0 : remote.brake;
    input.yaw = stale ? 0 : remote.yaw;
    // Helikoptern med mobilen: luta som en ratt = sväng, det vågräta reglaget = förflyttning i sidled
    if (vehicle === heli) { const r = input.roll; input.roll = input.yaw; input.yaw = r; }
  }
}

// ---------------------------------------------------------------------------
// WebSocket till servern (med automatisk återanslutning)
// ---------------------------------------------------------------------------
let ws = null, room = '', ctlCount = 0, retry = 500, pairHidden = SOLO;   // utan TV behövs ingen ihopparning
if (!SOLO) try { room = localStorage.getItem('tvRoom') || ''; } catch (e) { /* ignorera */ }
// Castad från mobilen: tv?rum=KOD – gå med i mobilens rum
const urlRoom = (new URLSearchParams(location.search).get('rum') || '').replace(/\D/g, '');
if (urlRoom.length === 4 || urlRoom.length === 6) room = urlRoom;

function connect() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(proto + '//' + location.host + BASE + 'ws?role=tv&room=' + room);
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => { retry = 500; $('conn').textContent = 'Väntar på mobil…'; sendName(); };
  ws.onmessage = (ev) => {
    const s = ev.data;
    if (typeof s !== 'string') {
      if (new Uint8Array(s, 0, 1)[0] === 4) voice.onPacket(s); else mp.onBinary(s);
      return;
    }
    if (s.charCodeAt(0) === 91) {            // '[' = styrdata, snabbaste vägen
      const a = JSON.parse(s);
      if (a[0] === 1) onRemoteInput(a);
      return;
    }
    let m; try { m = JSON.parse(s); } catch (e) { return; }
    if (m.t === 'mpSelf') { onSelf(m); return; }
    if (typeof m.t === 'string' && m.t.startsWith('mp') && mp.onJson(m)) return;
    if (m.t === 'mod') return modHost.emitTo(m.m, m.f === 'ctl' ? 'control' : 'server', m.d);
    if (m.t === 'boom') { if (m.crater) craters.addOne(m.crater); showBoom(m); return; }
    if (m.t === 'craters') { craters.setAll(m.list || []); return; }
    if (m.t === 'uncrater') { craters.removeOne(m.id); return; }
    if (m.t === 'hp') { onHp(m); return; }
    if (m.t === 'modsChanged') { modHost.reload(); if (SOLO && EMBEDDED) window.parent.postMessage({ t: 'modsChanged' }, location.origin); return; }
    if (m.t === 'room') {
      room = m.code;
      if (!SOLO) try { localStorage.setItem('tvRoom', room); } catch (e) { /* ignorera */ }
      ctlCount = m.ctls || 0;
      updatePair();
    } else if (m.t === 'ctl') {
      ctlCount = m.n;
      updatePair();
      if (ctlCount > 0) sendState();
    } else if (m.t === 'ping') {
      remote.rtt = m.rtt || 0;
      sendTv({ t: 'pong', ts: m.ts });
    } else if (m.t === 'gps') {
      onGps(m);
    } else if (m.t === 'say') {
      // Tal till text från mobilen: pratbubbla över eget fordon + till spelare i närheten
      const text = String(m.text || '').slice(0, 140);
      if (text) { sendTv({ t: 'mpSay', text }); mp.showChat('self', text); }
    } else if (m.t === 'set') {
      setSetting(m.k, m.v);
    } else if (m.t === 'cmd') {
      if (m.c === 'reset') respawn();
      else if (m.c === 'camera') camMode = (camMode + 1) % 3;
      else if (m.c === 'map') toggleBigMap();
      else if (m.c === 'zoom' && bigmap.enabled) bigmap.zoomBy(m.f > 1 ? 1.5 : 1 / 1.5);
    }
  };
  ws.onclose = (ev) => {
    if (ev.code === 4003) {
      // Kickad eller blockerad av serverns admin – återanslut inte
      $('conn').textContent = ev.reason || 'Servern har kopplat bort dig.';
      ctlCount = 0; updatePair();
      const box = document.createElement('div');
      box.style.cssText = 'position:fixed;inset:0;z-index:99;display:flex;align-items:center;justify-content:center;background:rgba(8,16,24,.88);color:#fff;font:600 3vh system-ui,sans-serif;text-align:center;padding:4vh';
      box.textContent = $('conn').textContent;
      document.body.appendChild(box);
      return;
    }
    if (ev.code === 4001) {
      // En annan skärm har öppnat spelet i samma rum och tagit över mobilen – återanslut inte (annars
      // skulle de två skärmarna knuffa ut varandra om och om igen)
      $('conn').textContent = 'Spelet har öppnats på en annan skärm. Ladda om sidan för att spela här.';
      ctlCount = 0; updatePair();
      return;
    }
    $('conn').textContent = 'Tappade anslutningen till servern – återansluter…';
    ctlCount = 0; updatePair();
    setTimeout(connect, retry);
    retry = Math.min(retry * 1.6, 5000);
  };
}

// Utan TV: mobilsidan som bäddar in spelet skickar styrdata direkt (samma ursprung), utan omväg via servern
if (SOLO) window.addEventListener('message', (ev) => {
  if (ev.origin !== location.origin || ev.source !== window.parent) return;
  const a = ev.data;
  if (Array.isArray(a) && a[0] === 1) onRemoteInput(a);
  else if (a && a.t === 'gps') onGps(a);
  else if (a && a.t === 'mod') modHost.emitTo(a.m, 'control', a.d);
});

// ---------------------------------------------------------------------------
// Meny när man spelar utan TV på datorn (i mobilen ligger mobilsidans meny ovanpå spelet)
// ---------------------------------------------------------------------------
// Flikar med rader [inställning, etikett, alternativ]. Av/på-inställningar ritas som reglage.
const ONOFF = [['1', 'På'], ['0', 'Av']];
const MENU_TABS = [
  ['play', 'Spel', [
    ['vehicle', 'Fordon', [['plane', '✈ Flyg'], ['car', '🚗 Bil'], ['heli', '🚁 Heli'], ['gps', '📍 GPS'], ['train', '🚆 Tåg']]],
    ['planeMode', 'Flyghastighet', [['slow', 'Sportplan'], ['jet', 'Jet'], ['super', 'Överljud'], ['extreme', 'Extrem']]],
    ['time', 'Tid på dygnet', [['cycle', 'Dygnsrytm'], ['real', 'Klockan'], ['day', 'Dag'], ['night', 'Natt']]],
    ['weather', 'Väder', [['real', 'Verkligt'], ['sun', 'Soligt'], ['cloudy', 'Molnigt'], ['rain', 'Regnigt']]],
    ['live', 'Riktiga plan, fartyg, tåg', ONOFF],
  ]],
  ['gfx', 'Grafik', [
    ['quality', 'Kvalitet', [['low', 'Låg'], ['medium', 'Medel'], ['high', 'Hög']]],
    ['view', 'Siktavstånd', VIEW_KM.map((v) => [v, v + ' km'])],
    ['look', 'Marken', [['photo', 'Flygbilder'], ['sentinel', 'Satellit'], ['map', 'Karta'], ['colors', 'Färger']]],
    ['roadLayer', 'Ritade vägar', ONOFF],
    ['trees', 'Träd', ONOFF],
    ['far', 'Extrem sikt högt upp', ONOFF],
    ['autoq', 'Bildflyt', [['1', 'Full FPS'], ['30', 'Minst 30 FPS, snyggare'], ['0', 'Av']]],
  ]],
  ['sound', 'Ljud & chatt', [
    ['sound', 'Motorljud', [['0', 'Av'], ['1', 'Normalt'], ['2', 'Högt']]],
    ['pcVoice', 'Röstchatt (mikrofon)', ONOFF],
    ['pcStt', 'Pratbubblor', ONOFF],
  ]],
  ['view', 'Visning', [
    ['minimap', 'Minikarta', ONOFF],
    ['mapZoom', 'Kartans zoom', MAP_ZOOM.map((z) => [z[0], z[1]])],
    ['fps', 'FPS-mätare', ONOFF],
  ]],
  ['srv', 'Servrar & status', []],
  ['help', 'Tangenter', []],
];
let menuTab = 'play';
try { menuTab = localStorage.getItem('menuTab') || 'play'; } catch (e) { /* ignorera */ }
function toggleMenu(show) {
  const m = $('menu');
  show = show == null ? m.classList.contains('hidden') : show;
  m.classList.toggle('hidden', !show);
  keys.clear();
  if (show) drawMenu();
}
function drawMenu() {
  if (!MENU_TABS.some((t) => t[0] === menuTab)) menuTab = 'play';
  const tabs = $('mTabs');
  tabs.innerHTML = '';
  for (const [id, label] of MENU_TABS) {
    const b = document.createElement('button');
    b.textContent = label;
    if (id === menuTab) b.className = 'on';
    b.onclick = () => { menuTab = id; try { localStorage.setItem('menuTab', id); } catch (e) { /* ignorera */ } drawMenu(); };
    tabs.appendChild(b);
  }
  const box = $('mRows');
  box.innerHTML = '';
  const rows = MENU_TABS.find((t) => t[0] === menuTab)[2];
  for (const [k, label, opts] of rows) {
    if (k === 'planeMode' && settings.vehicle !== 'plane') continue;     // bara för flygplanet
    const row = document.createElement('div'); row.className = 'mrow';
    const l = document.createElement('label'); l.textContent = label; row.appendChild(l);
    const lockWhy = lockedSettings.get(k);
    if (lockWhy) { row.title = lockWhy; row.style.opacity = '0.45'; row.style.pointerEvents = 'none'; l.textContent = label + ' 🔒'; }
    if (opts === ONOFF) {
      const on = String(settings[k]) === '1';
      const b = document.createElement('button');
      b.className = 'sw' + (on ? ' on' : '');
      b.setAttribute('role', 'switch'); b.setAttribute('aria-checked', String(on)); b.setAttribute('aria-label', label);
      b.onclick = () => { setSetting(k, on ? '0' : '1'); drawMenu(); };
      row.appendChild(b);
    } else {
      const seg = document.createElement('div'); seg.className = 'mseg';
      for (const [v, txt] of opts) {
        const b = document.createElement('button');
        b.textContent = txt;
        if (String(settings[k]) === v) b.className = 'on';
        b.onclick = () => { setSetting(k, v); drawMenu(); };
        seg.appendChild(b);
      }
      row.appendChild(seg);
    }
    box.appendChild(row);
  }
  $('mPlay').classList.toggle('hidden', menuTab !== 'play');
  $('mHelp').classList.toggle('hidden', menuTab !== 'help');
  $('mSrv').classList.toggle('hidden', menuTab !== 'srv');
  if (menuTab === 'srv') window.showServers($('mSrv'), '/tv?solo=1');
}
function searchPlace() {
  const q = $('mSearch').value.trim();
  const res = $('mResults');
  if (!q) return;
  res.textContent = 'Söker…';
  fetch('api/sok?q=' + encodeURIComponent(q)).then((r) => r.json()).then((list) => {
    res.innerHTML = '';
    if (!list.length) { res.textContent = 'Inga träffar'; return; }
    for (const p of list) {
      const d = document.createElement('div');
      d.textContent = p.name;
      d.onclick = () => { setSetting('start', { lat: p.lat, lon: p.lon }); res.innerHTML = ''; toggleMenu(false); };
      res.appendChild(d);
    }
  }).catch(() => { res.textContent = 'Sökningen misslyckades'; });
}
if (SOLO && !EMBEDDED) {
  $('menuBtn').onclick = () => toggleMenu();
  $('mClose').onclick = () => toggleMenu(false);
  // Låst startplats (modd): "Starta om" börjar om där man är, inte vid startplatsen
  $('mReset').onclick = () => { respawn(lockedSettings.has('start') ? true : undefined); toggleMenu(false); };
  $('mCam').onclick = () => { camMode = (camMode + 1) % 3; };
  $('mFull').onclick = () => { if (isFull()) exitFull(); else { enterFull(); toggleMenu(false); } };
  $('mSearchBtn').onclick = searchPlace;
  $('mName').value = settings.name || '';
  $('mName').addEventListener('change', () => setSetting('name', $('mName').value));
  $('mName').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('mName').blur(); });
  $('mSearch').addEventListener('keydown', (e) => { if (e.key === 'Enter') searchPlace(); if (e.key === 'Escape') toggleMenu(false); });
}

function sendTv(o) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); }
function sendState() { sendTv({ t: 'state', s: settings, lock: [...lockedSettings.keys()] }); }
function sendName() { sendTv({ t: 'mp', name: settings.name || '' }); }

function onRemoteInput(a) {
  remote.pitch = a[1]; remote.roll = a[2]; remote.throttle = a[3]; remote.brake = a[4]; remote.yaw = a[6] || 0; remote.tilt = a[7] || 0;
  const seq = a[5];
  if (remote.seq >= 0) {
    const gap = (seq - remote.seq + 65536) & 0xffff;
    if (gap > 1 && gap < 1000) remote.lost += gap - 1;
  }
  remote.seq = seq;
  remote.t = performance.now();
  remote.count++;
}

// En TV-sida utan mobil och utan tangentbord/mus i 20 minuter kopplar ner sig från servern.
// Chromecasten är ofta strömsatt fast TV:n är avstängd, och då ska mobilen inte tro att TV:n är på.
// En knapp/klick på skärmen eller en ny castning (ny sida) startar igen.
const IDLE_MS = 20 * 60 * 1000;
let lastActive = performance.now(), idleOff = false;
const wake = () => {
  lastActive = performance.now();
  if (idleOff) { idleOff = false; retry = 500; connect(); }
};
for (const ev of ['keydown', 'pointerdown', 'touchstart']) window.addEventListener(ev, wake, { passive: true });
if (!SOLO) setInterval(() => {
  if (ctlCount > 0) { lastActive = performance.now(); return; }
  if (idleOff || performance.now() - lastActive < IDLE_MS || !ws || ws.readyState !== 1) return;
  idleOff = true;
  ws.onclose = null;
  try { ws.close(1000, 'inaktiv'); } catch (e) { /* ignorera */ }
  $('conn').textContent = 'Pausad efter 20 minuter utan mobil. Tryck på en knapp eller casta igen från mobilen.';
  ctlCount = 0; updatePair();
}, 30000);

function updatePair() {
  const url = location.origin + BASE + '?rum=' + room;
  $('pairUrl').textContent = location.host + BASE;
  $('pairCode').textContent = room || '····';
  const src = 'qr.svg?text=' + encodeURIComponent(url);
  if (room && $('qr').getAttribute('src') !== src) $('qr').src = src;
  const show = ctlCount === 0 && !pairHidden;
  $('pair').classList.toggle('hidden', !show);
  $('pairSmall').classList.toggle('on', !show && !!room);
  $('pairSmall').textContent = 'Rum ' + room + (ctlCount ? ' · mobil ansluten' : ' · ingen mobil');
  if (ws && ws.readyState === 1) $('conn').textContent = ctlCount ? 'Mobil ansluten' : 'Väntar på mobil…';
}

// ---------------------------------------------------------------------------
// GPS-läge: bilen följer telefonens GPS i stället för fysiken.
// Positionen kommer från mobilsidan ({t:'gps', lat, lon, acc, spd, hdg}) – via servern till TV:n,
// eller direkt till spelet i mobilen. Spelar man direkt i en webbläsare (dator/mobil utan
// mobilsida) läses GPS:en här. Mellan GPS-punkterna (~1 per sekund) gissas positionen fram
// med farten och riktningen, så att bilen glider jämnt i stället för att hoppa.
// Mätpunkterna vägs ihop med ett enkelt Kalmanfilter: en punkt med dålig noggrannhet (stort ±) flyttar
// bilen lite, en exakt punkt mycket. Sedan läggs bilen på närmaste väg (roadsnap.js).
// ---------------------------------------------------------------------------
const gps = { fix: null, est: null, vx: 0, vz: 0, watch: null, err: '' };
const roadSnap = new RoadSnap(terrain);

function onGps(m) {
  if (!isFinite(m.lat) || !isFinite(m.lon)) return;
  const now = performance.now();
  const w = geo.toWorld(m.lat, m.lon);
  const prev = gps.fix;
  // Fart och riktning: från GPS:en om den anger dem, annars från förflyttningen sedan förra punkten
  if (m.spd != null && m.spd >= 0 && m.hdg != null && isFinite(m.hdg)) {
    const h = m.hdg * Math.PI / 180;
    gps.vx = Math.sin(h) * m.spd; gps.vz = -Math.cos(h) * m.spd;
  } else if (prev) {
    const pw = geo.toWorld(prev.lat, prev.lon), dt = (now - prev.t) / 1000;
    if (dt > 0.2 && dt < 10) { gps.vx = (w.x - pw.x) / dt; gps.vz = (w.z - pw.z) / dt; }
  } else { gps.vx = gps.vz = 0; }
  if (m.spd != null && m.spd < 0.5) { gps.vx = gps.vz = 0; }    // står still: GPS-brus ska inte flytta bilen
  gps.fix = { lat: m.lat, lon: m.lon, acc: m.acc || 0, t: now };
  gps.err = '';
  // Kalmanfilter (läge): förutsägelse med farten, osäkerheten växer ~3 m/s; mätningen vägs efter ±
  const accVar = Math.max(3, m.acc || 15) ** 2, e = gps.est;
  if (!e || now - e.t > 10000 || !prev) gps.est = { lat: m.lat, lon: m.lon, v: accVar, t: now, vx: gps.vx, vz: gps.vz };
  else {
    const dt = (now - e.t) / 1000, ew = geo.toWorld(e.lat, e.lon);
    const px = ew.x + e.vx * dt, pz = ew.z + e.vz * dt, pv = e.v + (3 * dt) ** 2;
    const K = pv / (pv + accVar);
    const ll = geo.toLatLon(px + K * (w.x - px), pz + K * (w.z - pz));
    gps.est = { lat: ll.lat, lon: ll.lon, v: (1 - K) * pv, t: now, vx: gps.vx, vz: gps.vz };
  }
  if (settings.vehicle !== 'gps') return;
  // Första punkten eller långt bort (> 3 km): flytta världen dit och ladda om marken där
  if (!prev || Math.hypot(w.x - car.pos.x, w.z - car.pos.z) > 3000) {
    geo.setOrigin(m.lat, m.lon);
    terrain.clear(); buildings.clear(); trees.clear(); farForest.clear(); lights.clear(); farLights.clear(); signs.clear(); signals.clear(); tunnels.clear(); roadSnap.clear();
    spawnPos.set(0, 0, 0);
    car.pos.set(0, 0, 0);
    state = 'loading';
    showMsg('', 'Laddar terräng vid din position…');
  }
}

// Läs GPS:en i den här sidan (bara när ingen mobilsida skickar den)
function localGps() {
  const want = settings.vehicle === 'gps' && SOLO && !EMBEDDED && !!navigator.geolocation;
  if (want && gps.watch == null) {
    gps.watch = navigator.geolocation.watchPosition(
      (p) => onGps({ lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy, spd: p.coords.speed, hdg: p.coords.heading }),
      (e) => { gps.err = e.code === 1 ? 'GPS nekad' : 'GPS-fel'; },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
  } else if (!want && gps.watch != null) {
    navigator.geolocation.clearWatch(gps.watch);
    gps.watch = null;
  }
}

// Flytta bilen mot GPS-positionen (anropas varje bildruta i stället för bilens fysik)
function gpsStep(dt) {
  car.airborne = false; car.sliding = 0; car.slip = 0; car.vy = 0;
  if (!gps.fix) { car.vx = car.vz = 0; return; }
  const e = gps.est || { lat: gps.fix.lat, lon: gps.fix.lon, t: gps.fix.t };
  const age = Math.min(2, (performance.now() - e.t) / 1000);   // gissa högst 2 s framåt
  const w = geo.toWorld(e.lat, e.lon);
  let tx = w.x + gps.vx * age, tz = w.z + gps.vz * age;
  // Lägg bilen på vägen (sökradie efter GPS:ens noggrannhet)
  const sn = roadSnap.snap(tx, tz, gps.vx, gps.vz, Math.max(15, Math.min(40, (gps.fix.acc || 20) * 1.5)));
  gps.snapped = !!sn;
  if (sn) { tx = sn.x; tz = sn.z; }
  const d = Math.hypot(tx - car.pos.x, tz - car.pos.z);
  const k = d > 150 ? 1 : 1 - Math.exp(-dt * 4);
  car.pos.x += (tx - car.pos.x) * k;
  car.pos.z += (tz - car.pos.z) * k;
  const g = floorOr(car.pos.x, car.pos.z, car.pos.y);
  if (g != null) car.pos.y = g;
  car.vx = gps.vx; car.vz = gps.vz;
  // Riktning: vägens riktning (eller färdriktningen) när bilen rör sig – står den still behålls den
  if (Math.hypot(gps.vx, gps.vz) > 1) {
    const want = sn ? Math.atan2(-sn.dx, -sn.dz) : Math.atan2(-gps.vx, -gps.vz);
    let dh = want - car.heading;
    dh = Math.atan2(Math.sin(dh), Math.cos(dh));
    car.heading += dh * (1 - Math.exp(-dt * 3));
  }
  // Lutning efter marken i färdriktningen (bara utseende)
  const fx = -Math.sin(car.heading), fz = -Math.cos(car.heading);
  const ga = floorOr(car.pos.x + fx * 2, car.pos.z + fz * 2, car.pos.y), gb = floorOr(car.pos.x - fx * 2, car.pos.z - fz * 2, car.pos.y);
  car.pitch = ga != null && gb != null ? Math.atan2(ga - gb, 4) : 0;
  car.roll = 0; car.heave = 0; car.gPitch = car.pitch; car.gRoll = 0;
}

// ---------------------------------------------------------------------------
// Åk tåg: bilen (osynlig) sitter längst fram på loket i ett riktigt tåg (Trafikverkets tåglägen, se
// live.js) och kameran tittar framåt längs spåret. T byter till nästa tåg i närheten.
// ---------------------------------------------------------------------------
// gen: tågen väljs först när en hämtning gjord efter bytet av plats kommit (live.trainGen)
const ride = { key: null, gen: -1 };

// Ny plats (sök, start) eller nytt fordon: välj om tåget närmast platsen så fort tågen där hämtats
function rideReset() {
  ride.key = null;
  ride.gen = live.trainReq || 0;                           // hämtningar som redan pågår gäller gamla platsen
  live.lastTrain = -1e9;                                   // hämta direkt
}

// Tågen sorterade efter avstånd till bilen (T: de som står still sist)
function trainList(still = 30000) {
  const M = geo.M, out = [];
  for (const [k, o] of live.trains) {
    const x = (o.X - geo.X0) * M, z = (o.Y - geo.Y0) * M, d = Math.hypot(x - car.pos.x, z - car.pos.z);
    out.push({ k, o, x, z, s: d + (o.v < 1 ? still : 0) });
  }
  return out.sort((a, b) => a.s - b.s);
}

function nextTrain() {
  const l = trainList();
  if (!l.length) return;
  const i = l.findIndex(t => t.k === ride.key);
  ride.key = l[(i + 1) % l.length].k;
}

function trainStep(dt) {
  car.heave = 0; car.gPitch = car.pitch; car.gRoll = car.roll;
  car.airborne = false; car.sliding = 0; car.slip = 0; car.vy = 0; car.roll = 0;
  let o = ride.key && live.trains.get(ride.key);
  if (!o) {
    // Det tåg som är närmast platsen (även om det står still), när tågen där har hämtats
    if ((live.trainGen || 0) <= ride.gen) { car.vx = car.vz = 0; return; }
    const l = trainList(0);
    if (!l.length) { car.vx = car.vz = 0; return; }
    ride.key = l[0].k; o = l[0].o;
  }
  if (o.fresh) return;                                     // läget räknas fram vid nästa rapport
  const M = geo.M, x = (o.X - geo.X0) * M, z = (o.Y - geo.Y0) * M;
  // Långt bort (nytt tåg): flytta världen dit och ladda marken där
  if (Math.hypot(x - car.pos.x, z - car.pos.z) > 3000) {
    const ll = geo.toLatLon(x, z);
    geo.setOrigin(ll.lat, ll.lon);
    terrain.clear(); buildings.clear(); trees.clear(); farForest.clear(); lights.clear(); farLights.clear(); signs.clear(); signals.clear(); tunnels.clear(); roadSnap.clear();
    spawnPos.set(0, 0, 0); car.pos.set(0, 0, 0);
    state = 'loading';
    showMsg('', 'Laddar terräng vid tåget…');
    return;
  }
  const g = o.y != null ? o.y : terrain.heightAt(x, z);
  car.pos.set(x, g != null ? g : car.pos.y, z);
  car.vx = o.dir.x * o.v; car.vz = o.dir.z * o.v;
  let dh = Math.atan2(-o.dir.x, -o.dir.z) - car.heading;
  dh = Math.atan2(Math.sin(dh), Math.cos(dh));
  car.heading += Math.abs(dh) > 2 ? dh : dh * (1 - Math.exp(-dt * 4));   // vänt: direkt
  const pt = o.mesh && o.shown ? o.mesh.rotation.x : 0;
  car.pitch += (pt - car.pitch) * (1 - Math.exp(-dt * 3));
}

function trainHud() {
  const o = ride.key && live.trains.get(ride.key);
  if (!o) return '🚆 ' + ((live.trainGen || 0) <= ride.gen ? 'letar efter tåg…' : live.trains.size ? 'väljer tåg…' : live.trainsFetched ? 'inga tåg här (bara Sverige)' : 'letar efter tåg…');
  return '🚆 ' + o.label + ' · ' + Math.round(o.v * 3.6) + ' km/h · T = nästa tåg';
}

// Inställningar som en modd har låst (t.ex. fordonet när tredje-person är på): nyckel -> skäl som visas
const lockedSettings = new Map();
// Bilens färg och motor (moddar kan ge olika bilar olika egenskaper)
const CAR_BASE = [0.15, 0.4, 0.85];
let carColor = CAR_BASE;
function setCarSpec(spec) {
  const sp = spec || {};
  const col = sp.color || CAR_BASE, c = carMesh.geometry && carMesh.geometry.getAttribute('color');
  if (c && col !== carColor) {
    const f = carColor;
    for (let i = 0; i < c.count; i++) {
      const sh = c.getX(i) / f[0];
      if (sh > 0.3 && sh < 1.05 && Math.abs(c.getY(i) - f[1] * sh) < 0.01 && Math.abs(c.getZ(i) - f[2] * sh) < 0.01) c.setXYZ(i, col[0] * sh, col[1] * sh, col[2] * sh);
    }
    c.needsUpdate = true;
    carColor = col;
  }
  car.power = sp.power || CAR_POWER; car.fmax = sp.fmax || CAR_FMAX; car.drag = sp.drag || CAR_DRAG;
}
function lockSetting(k, why) {
  if (why) lockedSettings.set(k, String(why)); else lockedSettings.delete(k);
  sendState();
  if (k === 'start') {
    // Startplatsen är ingen menyrad utan ett sökfält
    const on = !!why;
    for (const id of ['mSearch', 'mSearchBtn']) { const e = $(id); if (e) e.disabled = on; }
    const e = $('mSearch'); if (e) e.placeholder = on ? '🔒 ' + why : 'Sök plats, t.ex. Kiruna…';
  }
  if (!$('menu').classList.contains('hidden')) drawMenu();
}
let startT = -1e9;
function setSetting(k, v, force) {
  if (!(k in settings)) return;
  if (!force && lockedSettings.has(k)) { showMsg('', lockedSettings.get(k)); sendState(); return; }
  // En modd kan säga nej till en ändring (hooken 'setting' returnerar true), t.ex. en startplats för nära någon
  if (!force && modHost.any && modHost.emit('setting', k, v) === true) { sendState(); return; }
  if (k === 'start') {
    if (!v || !isFinite(v.lat) || !isFinite(v.lon)) return;
    settings.start = { lat: +v.lat, lon: +v.lon };
    saveSettings(); sendState();
    startT = performance.now();
    setOrigin(); respawn(); rideReset();
    return;
  }
  v = String(v);
  const old = settings[k];
  if (k === 'name') v = v.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 20);
  settings[k] = v;
  saveSettings();
  sendState();
  if (k === 'vehicle') {
    // Byte mellan flyg, bil och helikopter: det nya fordonet hamnar där man är, åt samma håll
    const free = (x) => x === 'plane' || x === 'car' || x === 'heli';
    const here = state === 'crash' && free(v) ? true : state === 'play' && free(old) && free(v)
      ? { x: vehicle.pos.x, y: vehicle.pos.y, z: vehicle.pos.z, hdg: vehicle === car ? car.headingCompass() : vehicle.heading() } : undefined;
    rideReset(); live.setEnabled(settings.live !== '0' || v === 'train'); respawn(here); localGps();
    modHost.emit('vehicle', v, old);
  }
  else if (k === 'planeMode') plane.setMode(v);
  else if (k === 'autoq') setAutoLevel(0, performance.now());
  else if (k === 'quality' || k === 'look' || k === 'view' || k === 'far' || k === 'trees' || k === 'roadLayer') applyQuality();
  else if (k === 'time') lastLight = 0;
  else if (k === 'weather') { clouds.setMode(v); lastLight = 0; }
  else if (k === 'live') live.setEnabled(v !== '0' || settings.vehicle === 'train');
  else if (k === 'name') sendName();
  else if (k === 'pcVoice') { if (v === '1') startPcVoice(); else if (pcCap) pcCap.stop(); }
  else if (k === 'pcStt') { if (v === '1') startPcStt(); else stopPcStt(); }
  else if (k === 'sound') sound.setVolume(SOUND_VOL[v] ?? 1);
  else if (k === 'minimap') minimap.setEnabled(v === '1');
  else if (k === 'mapZoom') minimap.zoom = +v || 1;
  else if (k === 'fps') $('fps').style.display = v === '1' ? 'block' : 'none';
  else if (k === 'debug') $('debug').style.display = v === '1' ? 'block' : 'none';
}

// ---------------------------------------------------------------------------
// Kamera
// ---------------------------------------------------------------------------
const qs = new THREE.Quaternion();
const tilt = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -0.08);
const qLevel = new THREE.Quaternion(), mLevel = new THREE.Matrix4(), ORIGIN = new THREE.Vector3();
const lvF = new THREE.Vector3(), lvU = new THREE.Vector3(), lvP = new THREE.Vector3();
// Kamerans vridning utan planets roll: samma kurs och stigning, men horisonten hålls plan så att det
// är planet som lutar i bild. Nära lodrätt (loop) glider "upp" över till planets egen uppåtriktning,
// annars skulle bilden slå runt ett halvt varv i toppen av loopen.
function levelQuat(q, out) {
  lvF.set(0, 0, -1).applyQuaternion(q);
  const k = Math.min(1, Math.max(0, (Math.abs(lvF.y) - 0.8) / 0.18));
  lvP.set(0, 1, 0).applyQuaternion(q);
  lvU.set(0, 1, 0).multiplyScalar(1 - k * k * (3 - 2 * k)).addScaledVector(lvP, k * k * (3 - 2 * k)).normalize();
  return out.setFromRotationMatrix(mLevel.lookAt(ORIGIN, lvF, lvU));
}
const tmpV = new THREE.Vector3(), tmpV2 = new THREE.Vector3();
let camHeading = 0;

function updateCamera(dt) {
  if (vehicle === heli) {
    // Följer helikopterns riktning men inte dess lutningar (lugn bild)
    let d = heli.yaw - camHeading;
    d = Math.atan2(Math.sin(d), Math.cos(d));
    camHeading += d * (1 - Math.exp(-dt * 3));
    const fx = -Math.sin(camHeading), fz = -Math.cos(camHeading);
    if (camMode === 2) {
      camera.position.copy(tmpV.set(0, 1.8, -1.6).applyQuaternion(heli.q).add(heli.pos));
      camera.quaternion.copy(heli.q);
    } else {
      const dist = camMode === 0 ? 17 : 45, hgt = camMode === 0 ? 6.5 : 20;
      tmpV.set(heli.pos.x - fx * dist, heli.pos.y + hgt, heli.pos.z - fz * dist);
      const g = terrain.heightAt(tmpV.x, tmpV.z);
      if (!tunnels.keep(heli.pos, tmpV) && g != null && tmpV.y < g + 2) tmpV.y = g + 2;
      camera.position.copy(tmpV);
      camera.lookAt(tmpV2.set(heli.pos.x + fx * 8, heli.pos.y + 2, heli.pos.z + fz * 8));
    }
  } else if (vehicle === plane) {
    qs.slerp(plane.q, 1 - Math.exp(-dt * 6));
    if (camMode === 2) {
      camera.position.copy(tmpV.set(0, 0.9, -1.6).applyQuaternion(plane.q).add(plane.pos));
      camera.quaternion.copy(plane.q);
    } else {
      // På TV:n lutar planet i bild och kameran håller horisonten plan. I mobilen följer kameran
      // planets roll (där vrids den i stället mot mobilens lutning, se nedan).
      const cq = EMBEDDED ? qs : levelQuat(qs, qLevel);
      const off = camMode === 0 ? tmpV.set(0, 3.2, 15) : tmpV.set(0, 9, 42);
      camera.position.copy(off.applyQuaternion(cq).add(plane.pos));
      camera.quaternion.copy(cq).multiply(tilt);
    }
  } else {
    // Mjuk följning av bilens riktning
    let d = car.heading - camHeading;
    d = Math.atan2(Math.sin(d), Math.cos(d));
    camHeading += d * (1 - Math.exp(-dt * 5));
    const fx = -Math.sin(camHeading), fz = -Math.cos(camHeading);
    if (settings.vehicle === 'train') {
      if (camMode !== 1) {
        // Från loket: precis framför nosen i förarens höjd (bilen ligger i lokets främre ände)
        camera.position.set(car.pos.x + fx * 0.2, car.pos.y + 3.3, car.pos.z + fz * 0.2);
        camera.rotation.set(car.pitch, camHeading, 0, 'YXZ');
      } else {
        tmpV.set(car.pos.x - fx * 40, car.pos.y + 14, car.pos.z - fz * 40);
        const g = terrain.heightAt(tmpV.x, tmpV.z);
        if (!tunnels.keep(car.pos, tmpV) && g != null && tmpV.y < g + 3) tmpV.y = g + 3;
        camera.position.copy(tmpV);
        camera.lookAt(tmpV2.set(car.pos.x + fx * 20, car.pos.y + 2, car.pos.z + fz * 20));
      }
    } else if (camMode === 2) {
      // Förarplatsen: lite till vänster om mitten (rattens plats i interiörbilden)
      const sx = -Math.sin(car.heading), sz = -Math.cos(car.heading), side = cockpit.has('car') ? 0.35 : 0;
      camera.position.set(car.pos.x + sx * 0.3 + sz * side, car.pos.y + 1.25 + car.heave, car.pos.z + sz * 0.3 - sx * side);
      camera.rotation.set(car.pitch, car.heading, car.roll, 'YXZ');
    } else {
      const dist = camMode === 0 ? 8.5 : 20, hgt = camMode === 0 ? 3.2 : 8;
      tmpV.set(car.pos.x - fx * dist, car.pos.y + hgt, car.pos.z - fz * dist);
      const g = floorOr(tmpV.x, tmpV.z, Math.min(tmpV.y, car.pos.y + 3));
      if (!tunnels.keep(car.pos, tmpV) && g != null && tmpV.y < g + 1.5) tmpV.y = g + 1.5;
      camera.position.copy(tmpV);
      camera.lookAt(tmpV2.set(car.pos.x + fx * 4, car.pos.y + 1.2, car.pos.z + fz * 4));
    }
  }
  // Spelet i mobilen: när mobilen lutas för att styra vrids kameran lika mycket åt andra hållet,
  // så att horisonten ser plan ut för spelaren.
  if (EMBEDDED && remote.tilt) camera.rotateZ(-remote.tilt);
  // Förarvy i bilen: interiörbild ovanpå, horisonten uppe i vindrutan
  const inside = camMode === 2 && vehicle === car && settings.vehicle !== 'train' && state !== 'crash';
  const kmh = (car.vx * -Math.sin(car.heading) + car.vz * -Math.cos(car.heading)) * 3.6;
  cockpit.update('car', inside, input.roll, dt, EMBEDDED ? remote.tilt || 0 : 0, kmh, input.throttle || 0);
  aimHorizon(camera, CAM_FOV, inside ? cockpit.horizonY() : null);
  // Kartan på bilens skärm i stället för den runda (bara om minikartan är på)
  minimap.setTarget(cockpit.mapScreen(inside && minimap.enabled));
}

// ---------------------------------------------------------------------------
// Adress (omvänd geokodning via servern, max var 4:e sekund)
// ---------------------------------------------------------------------------
let address = '', lastAddrT = 0, addrBusy = false;
const lastAddrPos = { x: 1e9, z: 1e9 };
function updateAddress(now, agl) {
  if (addrBusy || now - lastAddrT < 4000 || state !== 'play') return;
  const p = vehicle.pos;
  const moved = Math.hypot(p.x - lastAddrPos.x, p.z - lastAddrPos.z);
  if (moved < (vehicle === car ? 120 : 800)) return;
  lastAddrT = now; addrBusy = true;
  lastAddrPos.x = p.x; lastAddrPos.z = p.z;
  const ll = geo.toLatLon(p.x, p.z);
  const zoom = vehicle === car ? 18 : agl < 1500 ? 16 : agl < 8000 ? 12 : 10;
  fetch('api/adress?lat=' + ll.lat.toFixed(4) + '&lon=' + ll.lon.toFixed(4) + '&zoom=' + zoom)
    .then((r) => r.json()).then((j) => { if (j.text) address = j.text; })
    .catch(() => { /* ignorera */ })
    .finally(() => { addrBusy = false; });
}

// Be servern förladda kartdata runt den punkt där fordonet är om ~10 s (ca 1 km radie),
// så att flygbilder, mark och byggnader redan ligger i serverns cache när vi kommer dit.
let lastPfT = 0;
const pfId = Math.random().toString(36).slice(2, 10);   // servern håller en förladdningskö per TV
const lastPfPos = { x: 1e9, z: 1e9 };
function updatePrefetch(now, agl) {
  if (now - lastPfT < 2000 || state !== 'play') return;
  const p = vehicle.pos;
  const vx = vehicle === car ? car.vx : vehicle.vel.x, vz = vehicle === car ? car.vz : vehicle.vel.z;
  const ax = p.x + vx * 10, az = p.z + vz * 10;
  if (Math.hypot(ax - lastPfPos.x, az - lastPfPos.z) < 150 && now - lastPfT < 30000) return;
  lastPfT = now; lastPfPos.x = ax; lastPfPos.z = az;
  const ll = geo.toLatLon(ax, az);
  const fine = vehicle === car || agl < 400 ? 1 : 0;  // z19 bara nära marken
  fetch('api/forladda?lat=' + ll.lat.toFixed(5) + '&lon=' + ll.lon.toFixed(5) + '&r=1000&fin=' + fine + '&sikt=' + Math.round(terrain.viewDistance()) + '&id=' + pfId).catch(() => {});
}

// ---------------------------------------------------------------------------
// Huvudloop
// ---------------------------------------------------------------------------
let last = performance.now(), acc = 0;
let workMs = 4;                 // tidsbudget (ms) per bildruta för bakgrundsjobb (sätts av den automatiska kvaliteten)
// ?timer: driv loopen med setTimeout (för test i dolda flikar där requestAnimationFrame pausas)
const raf = location.search.includes('timer') ? (cb) => setTimeout(() => cb(performance.now()), 16) : (cb) => requestAnimationFrame(cb);
let fpsFrames = 0, fpsT = last, fps = 0, frameMs = 0, lastHud = 0, lastPhoneHud = 0, lastDebug = 0;

function frame(now) {
  raf(frame);
  const t0 = performance.now();
  const interval = now - last;
  const dt = Math.min(0.1, interval / 1000);
  last = now;
  readInput(dt);
  if (modHost.any) modHost.emit('input', dt, input);

  if (state === 'play') {
    acc += dt;
    let steps = 0;
    if (settings.vehicle === 'gps') { gpsStep(dt); acc = 0; }
    else if (settings.vehicle === 'train') { trainStep(dt); acc = 0; }
    if (wrecked) acc = 0;
    while (acc >= STEP && steps < 12) {
      const r = vehicle.step(STEP, input, world);
      acc -= STEP; steps++;
      if (r === 'crash') { crash(vehicle.crashReason); break; }
    }
    // Smäll mot en vägg som inte kraschade: skador (samma mätare som krockar med andra spelare) och vibration
    if (state === 'play' && vehicle.wallHit) {
      const dv = vehicle.wallHit; vehicle.wallHit = 0;
      if (dv > 2) {
        pcoll.damage = Math.min(100, pcoll.damage + Math.max(0, dv - 3) * (vehicle === car ? 4 : 12));
        if (vehicle === car) car.damage = pcoll.damage;
        if (pcoll.damage >= 100) crash('Fordonet förstördes mot väggen');
        else sendTv({ t: 'ev', e: 'bump', s: Math.round(dv) });
      }
    }
    if (steps >= 12) acc = 0;              // för långsam dator: hoppa över istället för att spiralera
    if (state === 'play' && !wrecked && settings.vehicle !== 'gps' && settings.vehicle !== 'train') collidePlayers(now);
    if (settings.vehicle !== 'gps' && settings.vehicle !== 'train') keepOutOfBuildings(now);
    recordTrail(now);
  } else if (state === 'crash') {
    crashTimer -= dt;
    const t = 2.6 - crashTimer;
    boom.scale.setScalar(2 + t * (vehicle === plane ? 30 : vehicle === heli ? 16 : 10));
    boom.material.opacity = Math.max(0, 0.9 - t * 0.5);
    if (crashTimer <= (pickEl && pickEl.style.display !== 'none' ? -3.4 : 0)) respawn(true);   // med fordonsvalet: 6 s att välja
  } else if (state === 'loading') {
    vehicle.pos.copy(spawnPos);
    vehicle.pos.y = (terrain.heightAt(spawnPos.x, spawnPos.z) || 0) + (vehicle === plane ? 350 : vehicle === heli ? 40 : 2);
    tryPlace();
  }

  rebase();

  // Fordonets mesh
  const p = vehicle.pos;
  const gh = floorOr(p.x, p.z, p.y);
  const agl = gh == null ? p.y : p.y - gh;
  planeMesh.visible = vehicle === plane && state !== 'crash' && !(camMode === 2);
  carMesh.visible = vehicle === car && settings.vehicle !== 'train' && state !== 'crash' && !(camMode === 2);
  heliMesh.visible = vehicle === heli && state !== 'crash' && !(camMode === 2);
  if (vehicle === heli) {
    heliMesh.position.copy(heli.pos);
    heliMesh.quaternion.copy(heli.q);
    heliMesh.userData.rotor.rotation.y = heli.rotor;
    heliMesh.userData.tail.rotation.x = heli.rotor * 1.7;
  } else if (vehicle === plane) {
    planeMesh.position.copy(plane.pos);
    planeMesh.quaternion.copy(plane.q);
    planeMesh.userData.prop.rotation.z += dt * (12 + 60 * plane.throttle);   // propellern snurrar efter gasen
  } else {
    carMesh.position.copy(car.pos);
    carMesh.position.y += car.heave;
    carMesh.rotation.set(car.pitch, car.heading, car.roll, 'YXZ');
    // Hjulen står kvar på marken medan karossen fjädrar; framhjulen svänger
    for (const w of carMesh.userData.wheels) {
      const { x, z } = w.position;
      const dy = -car.heave - z * (car.gPitch - car.pitch) + x * (car.gRoll - car.roll);
      w.position.y = 0.313 + Math.max(-0.17, Math.min(0.17, dy));
      w.rotation.set(-car.wheelSpin, z < 0 ? -car.steerA : 0, 0);
    }
  }
  // "Skugga" under fordonet
  blob.visible = gh != null && agl < 80 && state === 'play';
  if (blob.visible) {
    const s = Math.max(0.3, 1 - agl / 80);
    if (vehicle === plane) blob.scale.set(10 * s, 1, 9 * s); else if (vehicle === heli) blob.scale.set(3 * s, 1, 6 * s); else blob.scale.set(2 * s, 1, 4.3 * s);
    blob.position.set(p.x, gh + 0.15, p.z);
    blob.rotation.y = vehicle === plane ? plane.heading() * -1 : vehicle === heli ? heli.yaw : car.heading;
  }

  if (state === 'loading' && vehicle === plane) qs.copy(plane.q);
  updateCamera(dt);
  if (modHost.any) modHost.emit('camera', dt);
  camera.updateMatrixWorld();

  // Terräng och byggnader. Tyngre jobb delas upp inom en tidsbudget per bildruta (work.js);
  // medan världen laddas (ingen spelar än) får de ta mer tid.
  work.ms = state === 'loading' ? 40 : workMs;
  work.begin();
  const speed = focusPos ? 0 : vehicle.speed();
  const F = focusPos || p, fgh = focusPos ? floorOr(F.x, F.z, F.y) : gh, fagl = fgh == null ? F.y : F.y - fgh;
  if (focusPos) terrain.setMotion(0, 0); else terrain.setMotion(vehicle === car ? car.vx : vehicle.vel.x, vehicle === car ? car.vz : vehicle.vel.z);
  terrain.update(F, camera, focusPos ? 'car' : settings.vehicle, Math.max(0, fagl), speed, now);
  const q = QUALITY[settings.quality];
  buildingsActive = vehicle === car || fagl < 400;
  // Hög fps: byggnader upp till 5 gånger längre bort (men aldrig bortom terrängens siktavstånd)
  const bNear = q.bRadius * autoM.bld, bb = bBoost();
  const bRad = bb > 1 ? Math.max(bNear, Math.min(bNear * bb, terrain.viewDistance() * 0.9)) : bNear;
  const bk = bRad / bNear;
  buildings.update(F, buildingsActive, bk > 1 ? q.bBudget * Math.max(1, bk * bk * 0.5) : q.bBudget, bRad, now, bNear);
  farLights.update(F, daynight.night, now, terrain.viewDistance(), buildingsActive ? bRad * 0.8 : 0, renderer.domElement.height / 1080);
  const hdgC = focusPos ? focusHdg : vehicle === car ? car.headingCompass() : vehicle.heading();
  minimap.update(F, hdgC, speed, Math.max(0, fagl), now);
  if (bigmap.enabled) { bigmap.update(F, hdgC, now); $('bigmapAddr').textContent = address; }
  updateDayNight(now, F);
  // Multiplayer: skicka eget läge, rita de andra
  {
    const kind = vehicle === plane ? 'plane' : vehicle === heli ? 'heli' : 'car';
    if (vehicle === car) { mpQ.setFromEuler(mpE.set(car.pitch, car.heading, car.roll, 'YXZ')); mpV.set(car.vx, 0, car.vz); }
    else { mpQ.copy(vehicle.q); mpV.copy(vehicle.vel); }
    mp.tick(ws, now, kind, state !== 'play', p, mpQ, mpV);
    mp.update(dt, now, camera, F, kind);
    voice.update(camera, (id) => mp.positionOf(id));
    // Riktiga flygplan (adsb.fi) och fartyg (AISStream) i realtid
    live.update(F, camera, now, dt, daynight.night, (state === 'play' || settings.vehicle === 'train') && !document.hidden);
    // Kartorna: alla spelare. De nära har exakt läge, de långt bort kommer från serverns lista (var 2:a s).
    const list = [];
    for (const o of mp.others.values()) if (!o.hidden && !o.fresh) list.push({ x: o.disp.x, z: o.disp.z, c: mp.colorOf(o.id), name: mp.displayName(o.id) });
    if (mp.all && now - mp.allT < 8000) {
      for (const e of mp.all) {
        if (e[3] & 128) continue;
        const o = mp.others.get(e[0]);
        if (o && !o.fresh) continue;
        list.push({ x: (e[1] / 1e7 - geo.X0) * geo.M, z: (e[2] / 1e7 - geo.Y0) * geo.M, c: mp.colorOf(e[0]), name: e[4] || 'Spelare ' + e[0] });
      }
    }
    minimap.others = bigmap.others = list.length ? list : null;
    if (!minimap.liveFn) minimap.liveFn = bigmap.liveFn = () => live.mapItems();
  }
  const tOn = settings.trees === '1' && !autoM.treeOff && (vehicle === car || agl < 1500) && q.tBudget > 0;
  const tRad = q.tRadius * autoM.tree;
  trees.update(p, tOn ? q.tBudget : 0, tRad, now);
  // Fjärrskog bortom de nära träden: 3 gånger så långt (hög kvalitet), mer vid hög fps (byggnadsökningen)
  const fRad = tOn ? Math.min(tRad * (settings.quality === 'high' ? 3 : 2) * Math.min(2, 1 + (bb - 1) * 0.25), terrain.viewDistance() * 0.9) : 0;
  farForest.update(p, fRad, Math.min(trees.cover, tRad), now);

  // Dimma och kamerans far-plan följer siktavståndet
  const vd = terrain.viewDistance();
  // (på natten även så långt som ljusen på långt håll når)
  const far = Math.max(vd + Math.max(0, agl), farLights.group.visible ? farLights.range / 1.5 : 0);
  if (Math.abs(camera.far - far * 1.5) > far * 0.05) {
    camera.far = far * 1.5;
    // Mycket lång sikt: flytta near-planet lite utåt (bättre djupprecision långt bort)
    camera.near = vehicle === plane && camMode !== 2 ? (far > 100000 ? 3 : 1) : 0.3;
    camera.updateProjectionMatrix();
  }
  scene.fog.near = vd * 0.4;
  scene.fog.far = (vd + Math.max(0, agl)) * 0.97;     // dimman följer marken, inte ljusen
  // Moln (verkligt väder); inne i ett moln blir det dimmigt
  clouds.update(camera.position, now, daynight.tint, daynight.sky, far);
  const inC = clouds.inside;
  cloudSky.copy(daynight.sky).lerp(clouds.color, inC);
  scene.fog.color.copy(cloudSky);
  if (inC > 0) {
    scene.fog.near *= 1 - inC;
    scene.fog.far = scene.fog.far * (1 - inC) + 60 * inC;
  }
  if (inC > 0 || clouds.wasInside) renderer.setClearColor(cloudSky);
  clouds.wasInside = inC > 0;

  if (booms.length) updateBooms(dt);
  craters.update(focusPos || vehicle.pos, now);
  if (modHost.any) modHost.emit('frame', dt);
  renderTimed();

  // Motorljud (uppdaterar själv högst ~30 ggr/s)
  if (sound.ctx) {
    const live = (state === 'play' || (state === 'loading' && vehicle === plane)) && settings.vehicle !== 'gps' && settings.vehicle !== 'train' && !document.hidden;
    sound.update(!live ? { kind: null } : vehicle === car ? {
      kind: 'car', rpm: cockpit.rpm, shift: cockpit.shift ?? 9, gas: input.throttle || 0, kmh: car.forwardSpeed() * 3.6, speed,
      slide: car.sliding * Math.min(1, car.slip / 3), air: car.airborne, inside: camMode === 2,
    } : vehicle === plane ? { kind: 'plane', mode: settings.planeMode, gas: plane.throttle, speed, ground: plane.onGround }
      : { kind: 'heli', gas: heli.collective, speed }, now, voice.anySpeaking());
  }

  // HUD 10 ggr/s
  if (now - lastHud > 100) {
    lastHud = now;
    const att = vehicle.attitude();
    let warn = '';
    if (vehicle === plane && plane.stall) warn = 'STALL';
    else if (vehicle === plane && agl < 60 && plane.vel.y < -8 && state === 'play') warn = 'MARKEN!';
    else if (vehicle === heli && !heli.onGround && agl < 25 && heli.vel.y < -5 && state === 'play') warn = 'SAKTA NER!';
    if (state === 'play' && now - pcoll.hitT < 900) warn = 'KROCK!';
    if (state === 'loading') warn = '';
    const vf = vehicle === car ? car.forwardSpeed() : 0;
    hud.update({
      vehicle: settings.vehicle, speed, alt: p.y, agl: Math.max(0, agl), airborne: car.airborne,
      heading: vehicle === car ? car.headingCompass() : vehicle.heading(),
      throttle: vehicle === plane ? plane.throttle : input.throttle, reverse: vf < -0.3,
      pitch: att.pitch, roll: att.roll, warn,
      address: (settings.time === 'day' ? address : (address ? address + ' · ' : '') + '🕗 ' + daynight.clock()) + (mp.online > 1 ? ' · 👥 ' + mp.online : ''),
      modeName: (vehicle === heli ? '🚁 Helikopter' + (heli.onGround ? ' · landad' : '')
        : vehicle === plane ? '✈ ' + plane.mode.name + (plane.gforce > 1.5 ? ' · ' + plane.gforce.toFixed(1) + ' G' : '')
        : settings.vehicle === 'gps' ? '📍 GPS · ' + (gps.fix ? '±' + Math.round(gps.fix.acc) + ' m' + (gps.snapped ? ' · på vägen' : '') + (performance.now() - gps.fix.t > 5000 ? ' · ingen signal' : '') : gps.err || 'väntar på position…')
        : settings.vehicle === 'train' ? trainHud()
        : '🚗 Bil') + (pcoll.damage >= 1 ? ' · skador ' + Math.round(pcoll.damage) + ' %' : ''),
    });
    updateAddress(now, agl);
    updatePrefetch(now, agl);
  }
  // Kort status till mobilen 2 ggr/s
  if (ctlCount && now - lastPhoneHud > 500) {
    lastPhoneHud = now;
    sendTv({ t: 'hud', txt: Math.round(speed * 3.6) + ' km/h · ' + Math.round(p.y) + ' m' });
  }

  // FPS-mätare
  fpsFrames++;
  const cpuNow = performance.now() - t0;
  frameMs = frameMs * 0.9 + cpuNow * 0.1;
  autoQuality(now, interval, frameMs, cpuNow);
  if (now - fpsT >= 500) {
    fps = fpsFrames * 1000 / (now - fpsT); fpsFrames = 0; fpsT = now;
    remote.rate = remote.count * 2; remote.count = 0;
    if (settings.fps === '1') {
      const info = renderer.info.render;
      $('fps').textContent = 'FPS ' + fps.toFixed(0) + '  (' + frameMs.toFixed(1) + ' ms CPU)\n' +
        'Draw calls ' + info.calls + '\nTrianglar ' + info.triangles + '\n' +
        'Chunks ' + terrain.stats.chunks + ' · z' + terrain.shownZ + '\nByggnader ' + buildings.tris + ' tri' + (bBoost() > 1 ? ' (×' + bBoost() + ')' : '') + ' · Träd ' + trees.count + ' + ' + farForest.count + '\n' +
        'Upplösning ' + canvas.width + '×' + canvas.height + ' · ' + settings.quality +
        (autoOn() ? ' · auto steg ' + auto.level + '/' + AUTO_MAX + (settings.autoq === '30' ? ' (30 fps)' : '') : '') + ' · budget ' + workMs + ' ms';
    }
  }
  // Testvy: gyrodata live
  if (settings.debug === '1' && now - lastDebug > 50) {
    lastDebug = now;
    const age = remote.t ? Math.round(now - remote.t) : '–';
    const bar = (v) => '<div class="bar"><i style="' + (v >= 0 ? 'left:50%;width:' + v * 50 + '%' : 'left:' + (50 + v * 50) + '%;width:' + (-v * 50) + '%') + '"></i></div>';
    $('debug').innerHTML =
      'Pitch ' + remote.pitch.toFixed(3) + bar(remote.pitch) +
      'Roll ' + remote.roll.toFixed(3) + bar(remote.roll) +
      'Gas ' + remote.throttle.toFixed(2) + bar(remote.throttle) +
      'Broms ' + remote.brake + '<br>' +
      'Meddelanden ' + remote.rate + '/s · senaste ' + age + ' ms sedan<br>' +
      'Tappade ' + remote.lost + ' · fördröjning ~' + (remote.rtt ? Math.round(remote.rtt / 2) + ' ms' : '–');
  }
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
$('fps').style.display = settings.fps === '1' ? 'block' : 'none';
minimap.setEnabled(settings.minimap !== '0');
minimap.zoom = +settings.mapZoom || 1;
$('debug').style.display = settings.debug === '1' ? 'block' : 'none';
// ---------------------------------------------------------------------------
// Moddar (se modhost.js och mods/README.md). Servern avgör skada och explosioner; spelet visar dem.
// ---------------------------------------------------------------------------
const myHp = { hp: 100, max: 100, dead: false };
const booms = [];
// Explosion som servern skickat (eller en modd visar själv): eldklot som växer och bleknar
function showBoom(e) {
  const w = e.lat != null ? geo.toWorld(e.lat, e.lon) : e;
  const m = makeBoom();
  m.position.set(w.x, e.alt != null && e.lat != null ? e.alt : (e.y || 0), w.z);
  m.visible = true;
  m.userData = { t: 0, r: Math.max(1, e.r || 8) };
  scene.add(m);
  booms.push(m);
  const d = Math.hypot(m.position.x - vehicle.pos.x, m.position.y - vehicle.pos.y, m.position.z - vehicle.pos.z);
  if (d < 1500) sound.boom(Math.max(0.2, Math.min(1.3, (m.userData.r / 10) * (1 - d / 1500))));
  if (modHost.any) modHost.emit('boom', e);
}
function updateBooms(dt) {
  for (let i = booms.length - 1; i >= 0; i--) {
    const m = booms[i], u = m.userData;
    u.t += dt;
    m.scale.setScalar(u.r * Math.min(1, 0.3 + u.t * 3));
    m.material.opacity = Math.max(0, 0.9 - u.t * 0.9);
    if (u.t > 1) { scene.remove(m); m.geometry.dispose(); m.material.dispose(); booms.splice(i, 1); }
  }
}
function onHp(m) {
  if (m.id === 'p:' + mp.id) {
    myHp.hp = m.hp; myHp.max = m.max;
    if (m.hp <= 0 && !myHp.dead) { myHp.dead = true; if (state === 'play') crash('Förstörd'); }
    else if (m.hp > 0) myHp.dead = false;
  }
  if (modHost.any) modHost.emit('hp', m);
}
const modHost = new ModHost(BASE, {
  sendServer: sendTv,
  // Till handkontrollen: i mobilen ligger spelet i en iframe på kontrollsidan, annars via servern
  sendControl: (o) => { if (SOLO && EMBEDDED) window.parent.postMessage(o, location.origin); else sendTv(o); },
  api: {
    THREE, scene, camera, renderer, terrain, buildings, geo, settings, input, world, solo: SOLO,
    models: { makeCar, makePlane, makeHeli, makeAirliner },
    get kind() { return settings.vehicle; },           // 'plane' | 'car' | 'heli' | 'gps' | 'train'
    get vehicle() { return vehicle; },                 // fordonet (har .pos m.m.)
    // Det egna fordonets riktning (kvaternion, som modellen ritas) och de andra spelarnas fordon som syns
    get vehicleQ() { return vehicle === plane ? planeMesh.quaternion : vehicle === heli ? heliMesh.quaternion : carMesh.quaternion; },
    vehicles() {
      const out = [];
      for (const [id, o] of mp.others) if (o.mesh && !o.hidden && !o.fresh && o.kind >= 0) out.push({ id, kind: ['plane', 'car', 'heli'][o.kind], pos: o.disp, q: o.dq });
      return out;
    },
    get state() { return state; },                     // 'loading' | 'play' | 'crash'
    get camMode() { return camMode; },
    get playerId() { return mp.id; },
    get hp() { return myHp; },
    get wrecked() { return wrecked; },
    // Fordonet förstörs (t.ex. sprängt): som en krasch – utan förare (modden har hoppat ur) blir det ett vrak
    wreckVehicle(reason) { if (state === 'play' && !wrecked) crash(reason || 'Fordonet förstördes'); },
    showMsg, showBoom,
    setSetting: (k, v) => setSetting(k, v, true),     // moddar får ändra även låsta inställningar
    lockSetting,                                       // lockSetting(nyckel, 'skäl') låser, lockSetting(nyckel) låser upp
    setCarSpec,                                        // setCarSpec({ color:[r,g,b], power, fmax, drag }) – bilens färg/motor, null = standard
    setSolids(fn) { solids = fn || null; },            // setSolids((x, z) => [fordon]) – fasta fordon som man krockar med (collide.js)
    // Andra spelare: [{ id, name, lat, lon }] (serverns lista över alla, annars de som syns i närheten)
    players() {
      const out = [];
      if (mp.all && performance.now() - mp.allT < 8000) {
        for (const e of mp.all) if (e[0] !== mp.id) out.push({ id: e[0], name: e[4] || '', lat: e[1] / 1e7, lon: e[2] / 1e7 });
      } else {
        for (const [id, o] of mp.others) { const ll = geo.toLatLon(o.disp.x, o.disp.z); out.push({ id, name: mp.displayName(id), lat: ll.lat, lon: ll.lon }); }
      }
      return out;
    },
    respawn: (here) => respawn(here && here.x != null ? here : undefined),
    live,
    setFocus(v, hdg) { focusPos = v || null; focusHdg = hdg || 0; },   // null = fordonet igen
    toWorld(lat, lon, alt) { const w = geo.toWorld(lat, lon); return new THREE.Vector3(w.x, alt || 0, w.z); },
    toLatLon(v) { const ll = geo.toLatLon(v.x, v.z); return { lat: ll.lat, lon: ll.lon, alt: v.y }; },
  },
});
modHost.reload();

// Sparad automatisk nivå från förra gången (ett steg lägre – den höjs igen om det finns marginal)
try {
  const sa = JSON.parse(localStorage.getItem(SETTINGS_KEY + 'Auto') || 'null');
  if (sa && sa.q === settings.quality && sa.a === settings.autoq && sa.L > 0) { auto.level = Math.max(0, Math.min(AUTO_MAX, sa.L - 1)); autoM = autoMods(auto.level); }
} catch (e) { /* ignorera */ }
if (LOWDEV && autoOn()) auto.level = Math.max(auto.level, 1);   // mobil/TV-box: börja utan lyktor, fasader och skyltar
applyQuality();
setAutoLevel(auto.level, performance.now());
setOrigin();
respawn();
localGps();
connect();
updatePair();
raf(frame);
// För felsökning i webbläsarens konsol
window.game = { modHost, roadSnap, craters, gps, onGps, auto, setSetting, renderer, scene, camera, terrain, buildings, trees, lights, farLights, signs, signals, tunnels, clouds, live, daynight, mp, voice, sound, cockpit, pcoll, trail, plane, car, heli, settings, remote, get state() { return state; }, get fps() { return fps; } };
