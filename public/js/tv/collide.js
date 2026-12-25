/*
 * collide.js – Krockar mellan spelare, med parkerade fordon (game.setSolids, modden fordon)
 * och med riktiga tåg och fartyg (live.solids).
 *
 * Varje TV räknar bara på sitt eget fordon: den andra spelarens läge (senaste paketet + farten sedan
 * dess) jämförs med det egna. Den andra spelarens TV ser samma krock och räknar på sitt fordon, så båda
 * studsar utan att något extra skickas över nätet.
 *
 * - Krocklådor som följer modellerna (models.js): varje fordon är en eller flera lådor som vrids med
 *   fordonets kurs (lutning ignoreras). Bil: karossen. Helikopter: kabin och stjärtbom.
 *   Flygplan: kropp, vingar och stjärt. Lådorna testas med separerande axlar (SAT) i planet plus
 *   överlapp i höjdled; minsta överlappet ger krockytans normal (även uppifrån, t.ex. landa på en bil).
 *   En träff utanför mitten får bilen att snurra.
 * - Stöten: impuls med studsfaktor 0,25 och massorna (bil 1 350 kg, helikopter 2 500 kg, flygplan 1 100 kg).
 *   Hälften av överlappet trycks isär av vardera sidan.
 * - Skador: fartändringen i krocken (Δv). Bilen tål mer än en riktig bil: först vid Δv ≈ 21 m/s
 *   (t.ex. frontalkrock i 60 + 60 km/h) går den sönder på en gång. Mindre smällar ger skador som
 *   minskar motorkraften lite. Flygplan och helikoptrar är ömtåligare.
 */
import * as THREE from '../../lib/three/three.module.js';
import { geo } from './geo.js';

const CAR_HW = 0.86, CAR_HL = 2.05;
const MASS = { car: 1350, heli: 2500, plane: 1100, jet: 45000 };
// Lådor i fordonets lokala mått (framåt = −z): [halvbredd, halvlängd, mitt i z, underkant y, överkant y]
const BOXES = {
  car: [[CAR_HW, CAR_HL, 0, 0, 1.5]],
  heli: [[0.9, 2.1, -0.7, 0, 2.7],          // kabin, medar till motorkåpa
    [0.35, 2.4, 3.8, 1.4, 3.0]],            // stjärtbom med fena (rotorn har ingen kollisionslåda)
  plane: [[0.65, 4.75, 1.2, -0.7, 1.1],     // kropp med cockpit
    [5.7, 0.95, 0.2, -0.35, 0.05],          // vingar
    [1.9, 0.55, 5.4, 0, 1.9]],              // höjdroder och fena
  // (stora passagerarplan står bara parkerade: kropp, motorer och hjul, vingar, stjärt)
  jet: [[2, 19, 0.2, -2.05, 2.05], [6.8, 2.3, -4.3, -3.15, -1.1], [3, 0.8, 1, -3.7, -2], [9, 3.5, -1, -1.3, -0.2], [6.4, 1.3, 14.5, 1, 1.8]],
};
const KIND_NAME = ['plane', 'car', 'heli'];
const E = 0.25;                 // studsfaktor
const COOLDOWN = 350;           // ms: samma spelare ger bara en stöt per krock (fördröjda farter)
// Skada per krock: (Δv − tröskel) × faktor procent. 100 % = fordonet går sönder.
const DAMAGE = { car: [4, 6], heli: [2.5, 14], plane: [1.5, 25] };

const _f = new THREE.Vector3();

export class PlayerCollisions {
  constructor() {
    this.damage = 0;            // 0..100 %
    this.lastHit = new Map();   // id -> tid
    this.hitT = 0;              // senaste krocken (för "KROCK!" på skärmen)
    this.grace = 0;             // ingen krock förrän (efter start/omstart)
  }

  reset(now) { this.damage = 0; this.lastHit.clear(); this.grace = now + 3000; }

  // self: { kind, pos, vel {x,y,z} (läses och ändras), yaw (= rotation.y) }
  // Returnerar null, 'hit' eller 'crash'.
  // others: spelarna (multiplayer.js) eller fasta fordon { solid, id, name, x, y, z, yaw, vel }. Ett fast fordon
  // (eller tåg/fartyg: egna lådor i boxes, r = hur långt bort de når, h = höjd)
  // har ingen egen TV som räknar: då görs hela isärtrycket här, och solid(dvx, dvz, snurr) får stöten.
  step(self, others, now) {
    if (now < this.grace) return null;
    let res = null;
    for (const p of others.values()) {
      // En spelare som nyss kraschat räknas en kort stund till: den andra TV:n kan ha hunnit känna av
      // krocken och gå sönder innan vår TV gjorde det, och då ska krocken ändå märkas här.
      if (p.fresh || p.kind < 0 || (p.hidden && now - (p.hiddenT || 0) > 400)) continue;
      const kind = p.solid ? p.kind : KIND_NAME[p.kind] || 'car';
      // Den andra spelarens läge just nu: senaste paketet + farten sedan dess
      const age = Math.min(0.5, (now - p.t) / 1000);
      const ox = p.solid ? p.x : (p.X - geo.X0) * geo.M + p.vel.x * age, oy = p.solid ? p.y : p.alt + p.vel.y * age, oz = p.solid ? p.z : (p.Y - geo.Y0) * geo.M + p.vel.z * age;
      const dx = self.pos.x - ox, dy = self.pos.y - oy, dz = self.pos.z - oz;
      const R = p.r || (kind === 'jet' ? 50 : 25);
      if (dx * dx + dz * dz > R * R || Math.abs(dy) > (p.h || 8)) continue;            // långt ifrån: snabbt ut

      // Kurs (rotation.y) för båda: egen från fordonet, den andras ur kvaternionen (framåt är −z)
      if (!p.solid) _f.set(0, 0, -1).applyQuaternion(p.q);
      const oyaw = p.solid ? p.yaw : Math.atan2(-_f.x, -_f.z), syaw = self.yaw;
      const afx = -Math.sin(syaw), afz = -Math.cos(syaw), arx = -afz, arz = afx;
      const bfx = -Math.sin(oyaw), bfz = -Math.cos(oyaw), brx = -bfz, brz = bfx;
      const axes = [[afx, afz], [arx, arz], [bfx, bfz], [brx, brz]];
      // Djupaste överlappet bland alla lådpar
      let nx = 0, ny = 0, nz = 0, pen = 0, rx = 0, rz = 0;
      for (const A of BOXES[self.kind]) for (const B of p.boxes || BOXES[kind]) {
        const ay0 = self.pos.y + A[3], ay1 = self.pos.y + A[4], by0 = oy + B[3], by1 = oy + B[4];
        const oyv = Math.min(ay1, by1) - Math.max(ay0, by0);
        if (oyv <= 0) continue;
        // Bil på en bro strax ovanför ett tåg eller fartyg: ingen krock
        if (p.boxes && self.kind === 'car' && ay0 > by1 - 1) continue;
        const acx = self.pos.x + afx * -A[2], acz = self.pos.z + afz * -A[2];        // lådans mitt (z framåt = −)
        const bcx = ox + bfx * -B[2], bcz = oz + bfz * -B[2];
        const ex = acx - bcx, ez = acz - bcz;
        let o = Infinity, hx = 0, hz = 0;
        for (const [ax, az] of axes) {
          const d = ex * ax + ez * az;
          const ra = A[1] * Math.abs(afx * ax + afz * az) + A[0] * Math.abs(arx * ax + arz * az);
          const rb = B[1] * Math.abs(bfx * ax + bfz * az) + B[0] * Math.abs(brx * ax + brz * az);
          const oo = ra + rb - Math.abs(d);
          if (oo <= 0) { o = 0; break; }
          if (oo < o) { o = oo; const sg = d < 0 ? -1 : 1; hx = ax * sg; hz = az * sg; }
        }
        if (!o) continue;
        // Uppifrån/underifrån om höjdöverlappet är minst (inte bil mot bil)
        const vert = oyv < o && !(self.kind === 'car' && (kind === 'car' || p.boxes));
        const pp = vert ? oyv : o;
        if (pp <= pen) continue;
        pen = pp;
        if (vert) { nx = 0; nz = 0; ny = (ay0 + ay1) > (by0 + by1) ? 1 : -1; }
        else { nx = hx; nz = hz; ny = 0; }
        // Träffpunkt: punkten på den egna lådan närmast den andra lådans mitt (för snurren)
        const lf = Math.max(-A[1], Math.min(A[1], -ex * afx - ez * afz));
        const lr = Math.max(-A[0], Math.min(A[0], -ex * arx - ez * arz));
        rx = afx * lf + arx * lr - afx * A[2]; rz = afz * lf + arz * lr - afz * A[2];
      }
      if (!pen) continue;
      // En bil kan inte tryckas upp/ned: krock uppifrån tas av den andra (helikoptern/planet)
      const carVert = self.kind === 'car' && ny !== 0;

      // Tryck isär (hälften var – den andra spelaren gör samma sak på sin TV)
      const push = p.solid ? Math.min(pen + 0.02, 2.5) : Math.min(pen * 0.5 + 0.02, 1.5);
      if (!carVert) { self.pos.x += nx * push; self.pos.z += nz * push; self.pos.y += ny * push; }

      // Stöt: bara om fordonen rör sig mot varandra och inte nyss studsat mot samma spelare
      const vn = (self.vel.x - p.vel.x) * nx + (self.vel.y - p.vel.y) * ny + (self.vel.z - p.vel.z) * nz;
      if (vn >= 0 || now - (this.lastHit.get(p.id) || 0) < COOLDOWN) continue;
      this.lastHit.set(p.id, now);
      const m1 = MASS[self.kind], m2 = p.fixed ? 1e7 : p.mass || MASS[kind];
      const dv = -(1 + E) * vn * m2 / (m1 + m2);        // fartändring för det egna fordonet
      if (!carVert) { self.vel.x += dv * nx; self.vel.y += dv * ny; self.vel.z += dv * nz; }
      // Lite friktion längs krockytan
      const tx = (self.vel.x - p.vel.x) - ((self.vel.x - p.vel.x) * nx + (self.vel.z - p.vel.z) * nz) * nx;
      const tz = (self.vel.z - p.vel.z) - ((self.vel.x - p.vel.x) * nx + (self.vel.z - p.vel.z) * nz) * nz;
      const fr = Math.min(0.25, dv * 0.03);
      self.vel.x -= tx * fr; self.vel.z -= tz * fr;
      // Snurr av en träff utanför mitten (bara bil): vridimpuls r × J genom tröghetsmomentet
      if (self.kind === 'car' && !carVert) {
        const I = m1 * (4 * CAR_HL * CAR_HL + 4 * CAR_HW * CAR_HW) / 12;
        const w = (rz * dv * nx - rx * dv * nz) * m1 / I;           // positiv = moturs sett ovanifrån
        self.spin = (self.spin || 0) + Math.max(-3, Math.min(3, w));
      }
      if (p.solid) {
        // Det andra fordonet: motsatt stöt, och snurr av en träff utanför dess mitt
        const d2 = dv * m1 / m2, qx = self.pos.x + rx - ox, qz = self.pos.z + rz - oz;
        p.solid(-nx * d2, -nz * d2, Math.max(-3, Math.min(3, (qz * -nx - qx * -nz) * d2 * 0.5)));
      }
      const [thr, k] = DAMAGE[self.kind];
      this.damage = Math.min(100, this.damage + Math.max(0, dv - thr) * k);
      this.hitT = now;
      this.lastDv = dv;
      this.lastId = p.id; this.lastName = p.solid ? p.name : null;
      res = this.damage >= 100 ? 'crash' : (res || 'hit');
      if (res === 'crash') break;
    }
    return res;
  }
}
