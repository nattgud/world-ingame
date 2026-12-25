/*
 * car.js – Halvrealistisk bilfysik.
 *
 * - Styrning: lutningen ger rattvinkel → girhastighet (cykelmodell: v · tan(ratt) / hjulbas).
 * - Däckgrepp med friktionscirkel: om svängen eller bromsen kräver mer grepp än däcken har,
 *   kapas sidkraften och bilen sladdar.
 * - Motor med begränsad effekt, luftmotstånd, rullmotstånd, bromsar och backväxel.
 * - Gravitation längs backar. Bilen lämnar marken på krön (hopp) och landar igen.
 * - Stötdämpare: karossen hänger i en fjäder och dämpare över hjulen (höjd, nick och krängning). Den niger när
 *   man bromsar, lutar utåt i kurvor och fjädrar ner vid gupp och landningar. Hjulen följer marken.
 * - Krasch: byggnad, för brant uppförskant (stor vinkelförändring) eller för hård/sned landning.
 */
import * as THREE from '../../lib/three/three.module.js';

const G = 9.81;
const MASS = 1350;           // kg
const WHEELBASE = 2.6;       // m
export const POWER = 120000;        // W (≈160 hk)
export const FMAX = 7000;           // N, max dragkraft
export const DRAG = 0.42;           // 0.5 · ρ · Cd · A
const CRASH_V = 19.5;          // m/s (70 km/h): långsammare än så studsar bilen i stället för att krascha
const WALL_CRASH = 17;        // m/s (≈60 km/h) rakt in i en vägg: krasch. Snett in räknas bara farten mot väggen
const ROLL = 0.015;          // rullmotstånd
const MU = 1.0;              // däckfriktion (torr asfalt)
const BRAKE = 9.5;           // m/s² vid full broms
const REV_MAX = 14;          // m/s backfart
const SUSPENSION = 0.7;      // m/s: så mycket snabbare än fritt fall marken kan falla undan (sammanlagt) innan bilen lyfter

// Fjädringen: egenfrekvens (rad/s) och dämpning (andel av kritisk) för höjd, nick och krängning
const HEAVE = [9.4, 0.35], PITCH = [10.5, 0.38], ROLLS = [12, 0.42];
const TRAVEL = 0.13;         // m: så långt fjädrar karossen åt varje håll
const DIVE = 0.0036, LEAN = 0.0055;   // rad per m/s²: nick vid gas/broms, krängning i kurva

export class Car {
  constructor() {
    this.type = 'car';
    this.pos = new THREE.Vector3();
    this.vx = 0; this.vz = 0; this.vy = 0;
    this.heading = 0;           // 0 = norr, positiv = vänster (som Three.js rotation.y)
    this.yawRate = 0;
    this.airborne = false;
    this.airTime = 0;
    this.sliding = 0;           // 0..1 hur mycket bilen sladdar
    this.slip = 0;              // sidledsfart i m/s
    this.pitch = 0; this.roll = 0;   // visuell lutning
    this.heave = 0; this.heaveV = 0; this.pitchV = 0; this.rollV = 0;   // fjädringen: karossens höjd över viloläget
    this.gPitch = 0; this.gRoll = 0;    // markens lutning under hjulen
    this.ax = 0; this.wheelSpin = 0; this.steerA = 0;
    this.slope = 0;             // markens lutning i färdriktningen
    this.throttle = 0;
    this.braking = false;
    this.crashReason = '';
    this.spinVel = 0;           // snurr efter en krock (rad/s, positiv = vänster), dämpas av däcken
    this.damage = 0;            // 0..100 % skador – minskar motorkraften
    this.power = POWER; this.fmax = FMAX; this.drag = DRAG;   // kan ändras per bil (setCarSpec)
  }

  reset(x, y, z, heading) {
    this.pos.set(x, y, z);
    this.vx = this.vz = this.vy = 0;
    this.heading = -heading;
    this.yawRate = 0; this.airborne = false; this.sliding = 0;
    this.pitch = this.roll = 0; this.slope = 0;
    this.heave = this.heaveV = this.pitchV = this.rollV = this.gPitch = this.gRoll = this.ax = 0; this.lastY = null;
    this.spinVel = 0; this.damage = 0;
    this.ghost = true;
  }

  speed() { return Math.hypot(this.vx, this.vz, this.vy); }
  forwardSpeed() { return this.vx * -Math.sin(this.heading) + this.vz * -Math.cos(this.heading); }
  headingCompass() { return -this.heading; }
  attitude() { return { pitch: this.pitch, roll: this.roll }; }

  // inp: { roll -1..1 (styrning, + = höger), throttle -1..1 (negativ = broms/back), brake 0/1 }
  step(dt, inp, world) {
    const oHead = this.heading;                                        // för studsen mot en vägg
    const fx = -Math.sin(this.heading), fz = -Math.cos(this.heading);   // framåt
    const rx = Math.cos(this.heading), rz = -Math.sin(this.heading);    // höger
    let vf = this.vx * fx + this.vz * fz;
    let vl = this.vx * rx + this.vz * rz;
    const v = Math.hypot(vf, vl);
    this.throttle = inp.throttle;
    const vf0 = vf;
    this.steerA += (clamp(inp.roll, -1, 1) * 0.6 / (1 + Math.abs(vf) / 15) - this.steerA) * Math.min(1, dt * 12);   // framhjulens utslag
    this.wheelSpin = (this.wheelSpin + vf * dt / 0.31) % (Math.PI * 2);

    if (!this.airborne) {
      // --- Styrning: mindre rattutslag i hög fart, girhastighet från cykelmodellen ---
      const steer = clamp(inp.roll, -1, 1) * 0.6 / (1 + Math.abs(vf) / 15);
      let target = vf * Math.tan(steer) / WHEELBASE;
      if (this.sliding > 0.3) target *= 1 + this.sliding * 0.35;        // överstyrning i sladd
      this.yawRate += (target - this.yawRate) * Math.min(1, dt * 10);
      this.heading -= this.yawRate * dt;
      // Snurr efter en krock: däcken bromsar upp den (snabbare vid låg fart)
      if (this.spinVel) {
        this.heading += this.spinVel * dt;
        this.spinVel *= Math.exp(-dt * (1.2 + 6 / (1 + v)));
        if (Math.abs(this.spinVel) > 0.4) this.sliding = 1;
        if (Math.abs(this.spinVel) < 0.02) this.spinVel = 0;
      }

      // --- Längsled: gas, broms, back ---
      const t = inp.throttle;
      let engine = 0, brake = inp.brake ? 1 : 0;
      if (t > 0.02) {
        if (vf < -0.5) brake = Math.max(brake, t);                       // gas medan bilen backar = broms
        else engine = t * Math.min(this.fmax, this.power / Math.max(Math.abs(vf), 1)) * (1 - this.damage * 0.004);   // skadad bil: upp till 40 % svagare
      } else if (t < -0.02) {
        if (vf > 0.5) brake = Math.max(brake, -t);                       // dra ned = broms
        else if (vf > -REV_MAX) engine = t * 3500;                       // stillastående: back
      }
      this.braking = brake > 0.05;
      // Motorbroms när man släpper gasen (annars rullar bilen hundratals meter efter en smäll)
      const coast = Math.abs(t) < 0.02 ? 0.45 : 0;
      let aLong = engine / MASS - Math.sign(vf) * (this.drag * vf * vf / MASS + ROLL * G + coast);

      // --- Sidled: däcken försöker ta bort sidfarten ---
      let aLat = -vl * 14;
      // Friktionscirkel: totalt grepp μ·g delas mellan broms/gas och sväng
      const grip = MU * G;
      let aBrake = brake * BRAKE;
      const demandLong = Math.abs(engine / MASS) + aBrake;
      const total = Math.hypot(demandLong, aLat);
      if (total > grip) {
        const k = grip / total;
        aLat *= k; aBrake *= k;
        if (engine) aLong = (engine / MASS) * k - Math.sign(vf) * (this.drag * vf * vf / MASS + ROLL * G);
        this.sliding = Math.min(1, this.sliding + dt * 4);
      } else {
        this.sliding = Math.max(0, this.sliding - dt * 2.5);
      }
      vf += aLong * dt;
      // Bromsen kan bara stoppa bilen, inte backa den
      if (aBrake > 0) {
        const dv = aBrake * dt;
        vf = Math.abs(vf) <= dv ? 0 : vf - Math.sign(vf) * dv;
      }
      if (Math.abs(vf) < 0.05 && Math.abs(t) < 0.02) vf = 0;
      vl += aLat * dt;
      if (Math.abs(vl) < 0.02) vl = 0;
      this.ax += (clamp((vf - vf0) / dt, -12, 8) - this.ax) * Math.min(1, dt * 20);     // m/s² från däcken
      this.slip = Math.abs(vl);                                          // sidledsfart (m/s) – för sladdvarningen

      this.vx = vf * fx + vl * rx;
      this.vz = vf * fz + vl * rz;

      // --- Gravitation längs backen ---
      // Stillastående utan gas: friktionen håller bilen kvar (om backen inte är för brant)
      const n = world.normalAt(this.pos.x, this.pos.z);
      const holding = Math.abs(t) < 0.02 && Math.hypot(this.vx, this.vz) < 0.6 && n && n.y > 0.8;
      if (holding) { this.vx = 0; this.vz = 0; }
      else if (n) { this.vx += G * n.x * n.y * dt; this.vz += G * n.z * n.y * dt; }
    } else {
      this.yawRate *= 0.995;
      this.heading -= this.yawRate * dt;
      this.sliding = 0;
    }

    // --- Förflyttning och markkontakt ---
    const ox = this.pos.x, oz = this.pos.z, oyPrev = this.pos.y, wasAir = this.airborne;
    const nx = ox + this.vx * dt, nz = oz + this.vz * dt;
    const gh = world.groundAt(nx, nz);
    if (gh == null) {                       // terrängen inte laddad: stå still
      this.vx = this.vz = this.vy = 0;
      return null;
    }
    this.pos.x = nx; this.pos.z = nz;
    const hdist = Math.hypot(nx - ox, nz - oz);

    if (!this.airborne) {
      // Markens lutning mäts över hjulbasen (framhjul mot bakhjul), inte mellan två bildrutor: små
      // språng i höjddatan (skarvar, slutet på vägens utjämning vid broar) blir då en mjuk gupp som
      // fjädringen tar, i stället för en vertikalfart på 10 m/s som kastar upp bilen i luften.
      // (Byts höjddatan under bilen märks det inte heller – samma mark används fram och bak.)
      const g0 = world.groundAt(ox, oz);
      const oy = g0 != null ? g0 : oyPrev;
      let vg = (gh - oy) / dt;
      if (hdist > 0.01) {
        const ux = (nx - ox) / hdist, uz = (nz - oz) / hdist;
        const hF = world.groundAt(nx + ux * 1.4, nz + uz * 1.4), hB = world.groundAt(nx - ux * 1.4, nz - uz * 1.4);
        if (hF != null && hB != null) vg = (hF - hB) / 2.8 * hdist / dt;
      }
      // Lyfter bilen? Marken faller undan snabbare än fritt fall (krön i fart: v²·krökning > g). Underskottet
      // samlas över stegen – fjädringen tar upp de första SUSPENSION m/s – så att även mjuka krön kastar
      // bilen i luften i hög fart, inte bara tvära kanter.
      const fall = this.vy - G * dt - vg;
      this.lift = fall > 0 ? (this.lift || 0) + fall : 0;
      if (this.lift > SUSPENSION && v > 4) {
        this.lift = 0;
        // Marken faller bort snabbare än tyngdkraften drar ned bilen → hopp!
        this.airborne = true; this.airTime = 0;
        this.vy -= G * dt;
        this.pos.y = Math.max(gh, oyPrev + this.vy * dt);
        if (this.pos.y <= gh + 0.01) this.pos.y = gh + 0.02;           // ovanför marken, annars landar den direkt
        this.pitch = Math.atan2(this.vy, Math.max(1, hdist / dt));
      } else {
        // Vinkelförändring i färdriktningen
        const newSlope = hdist > 0.01 ? Math.atan2(vg * dt, hdist) : this.slope;
        const dSlope = newSlope - this.slope;
        // Stötdämparna tar upp det mesta: bara en riktig vägg i hög fart kraschar, annars en duns som tar fart
        if (hdist > 0.01 && dSlope > 1.1 && v > CRASH_V) return this.crash('Körde in i en brant kant');
        if (hdist > 0.01 && dSlope > 0.6) { const k = 1 - Math.min(0.3, (dSlope - 0.6) * 0.5); this.vx *= k; this.vz *= k; }
        if (newSlope > 0.95 && hdist > 0.01) {
          if (v > CRASH_V) return this.crash('För brant – bilen voltade');
          this.pos.x = ox; this.pos.z = oz; this.vx = this.vz = 0;      // långsamt: kommer inte upp
        } else {
          // Små språng i marken (< 0,6 m) glider bilen över på några bildrutor i stället för att rycka
          const pred = oyPrev + vg * dt, err = gh - pred;
          this.pos.y = Math.abs(err) < 0.6 ? pred + err * Math.min(1, dt * 14) : gh;
          this.vy = clamp(vg, -40, 40);
          if (hdist > 0.01) this.slope = newSlope;
        }
      }
    } else {
      this.airTime += dt;
      this.vy -= G * dt;
      this.pos.y += this.vy * dt;
      this.pitch += (Math.atan2(this.vy, Math.max(1, Math.hypot(this.vx, this.vz))) - this.pitch) * dt * 0.8;
      if (this.pos.y <= gh) {
        // Landning: kontrollera stöt och vinkel mot marken
        const n = world.normalAt(nx, nz) || { x: 0, y: 1, z: 0 };
        const vn = -(this.vx * n.x + this.vy * n.y + this.vz * n.z);
        const groundPitch = Math.atan2(-(n.x * fx + n.z * fz), n.y);
        const angErr = Math.abs(this.pitch - groundPitch) + Math.abs(this.roll) * 0.5;
        if (vn > 18) return this.crash('För hård landning');
        if (angErr > 1.05 && this.airTime > 0.35) return this.crash('Landade i fel vinkel');
        this.airborne = false;
        this.pos.y = gh;
        this.vy = 0;
        const loss = 1 - Math.min(0.4, vn * 0.015);                       // stöten tar lite fart
        this.vx *= loss; this.vz *= loss;
        this.slope = Math.atan2(-(n.x * fx + n.z * fz), n.y);
      }
    }

    // --- Vatten: kör eller landar bilen i vattnet går den sönder ---
    // (Står bilen redan i vattnet – start eller vattenmask som ändrats – kan den köra upp på land.)
    if (world.waterAt && !this.airborne) {
      if (wasAir) { if (world.waterAt(nx, nz)) return this.crash('Landade i vattnet'); }
      else if (!world.waterAt(ox, oz)) {
        const hv = Math.hypot(this.vx, this.vz);
        // Fronten kör ut i vattnet: bilen går sönder (ingen studs mot stranden)
        if (hv > 0.5 && world.waterAt(nx + this.vx / hv * 2.2, nz + this.vz / hv * 2.2)) {
          if (!world.bridgeAt || world.bridgeAt(ox, oz) == null) return this.crash('Körde ner i vattnet');
          // På en bro: räcket tar emot bilen (som en vägg) – den glider längs kanten i stället för att köra ner.
          // Räckets normal: mot det torra runt bilen (inget torrt = rakt bakåt)
          let ex = 0, ez = 0;
          for (let i = 0; i < 8; i++) {
            const a = i * Math.PI / 4, dx = Math.cos(a), dz = Math.sin(a);
            if (!world.waterAt(ox + dx * 2.5, oz + dz * 2.5)) { ex += dx; ez += dz; }
          }
          const el = Math.hypot(ex, ez);
          if (el > 0.01) { ex /= el; ez /= el; } else { ex = -this.vx / hv; ez = -this.vz / hv; }
          const into = -(this.vx * ex + this.vz * ez);
          if (into > 0) {
            this.vx += ex * into * 1.3; this.vz += ez * into * 1.3; this.wallHit = Math.max(this.wallHit || 0, into);
            this.heading = Math.atan2(-this.vx, -this.vz); this.yawRate = 0;      // bilen vrids längs räcket
          }
          this.pos.x = ox + this.vx * dt; this.pos.z = oz + this.vz * dt;
          if (world.waterAt(this.pos.x, this.pos.z)) { this.pos.x = ox; this.pos.z = oz; }
        }
      }
    }

    // --- Byggnader: testa bilens fyra hörn och mitten ---
    // (Startar bilen inuti ett hus är den ett "spöke" tills den kommit ut, annars blir det kraschloop)
    const corners = [[0, 0], [-0.8, -1.85], [0.8, -1.85], [-0.8, 1.85], [0.8, 1.85]];
    let inside = false;
    for (const c of corners) {
      const px = this.pos.x + c[0] * rx + c[1] * -fx, pz = this.pos.z + c[0] * rz + c[1] * -fz;
      const top = world.buildingAt(px, pz, this.pos.y);
      if (top != null && this.pos.y < top) {
        inside = true;
        if (this.ghost) continue;
        // Väggens normal vid hörnet: bara farten rakt in i väggen räknas som smäll – snuddar bilen
        // väggen glider den längs med den (skrapar och tappar lite fart)
        let n = world.wallNormal ? world.wallNormal(px, pz, this.pos.y) : null;
        const hv = Math.hypot(this.vx, this.vz);
        if (!n) n = hv > 0.01 ? { x: -this.vx / hv, z: -this.vz / hv } : { x: -fx, z: -fz };
        const vn = -(this.vx * n.x + this.vz * n.z);                     // fart in i väggen
        if (vn > WALL_CRASH) return this.crash('Krockade med en byggnad');
        // Tillbaka till förra läget (även riktningen: annars sitter ett hörn kvar i väggen när bilen svängt
        // in mot den), en bit ut från väggen
        this.pos.x = ox + n.x * 0.05; this.pos.z = oz + n.z * 0.05; this.heading = oHead; this.yawRate = 0;
        if (vn > 0) {
          const tx = this.vx + vn * n.x, tz = this.vz + vn * n.z;        // farten längs väggen
          const keep = 1 - Math.min(0.6, vn * 0.05);                      // skrap: hårdare smäll, mer tapp
          this.vx = tx * keep + n.x * vn * 0.2; this.vz = tz * keep + n.z * vn * 0.2;   // lite studs
          // Snurr av en träff vid ett hörn (vridimpuls kring bilens mitt)
          const cx = px - this.pos.x, cz = pz - this.pos.z;
          this.spinVel = clamp(this.spinVel + (cz * n.x - cx * n.z) * vn * 0.06, -2.5, 2.5);
          this.wallHit = Math.max(this.wallHit || 0, vn);                // main.js: skador och vibration
        }
        inside = false;
        break;
      }
    }
    if (!inside) this.ghost = false;

    // --- Visuell lutning efter marken ---
    if (!this.airborne) {
      const hf = world.groundAt(this.pos.x + fx * 1.4, this.pos.z + fz * 1.4);
      const hb = world.groundAt(this.pos.x - fx * 1.4, this.pos.z - fz * 1.4);
      const hr = world.groundAt(this.pos.x + rx * 0.9, this.pos.z + rz * 0.9);
      const hl = world.groundAt(this.pos.x - rx * 0.9, this.pos.z - rz * 0.9);
      if (hf != null && hb != null && hr != null && hl != null) {
        const k = Math.min(1, dt * 25);
        this.gPitch += (Math.atan2(hf - hb, 2.8) - this.gPitch) * k;
        this.gRoll += (Math.atan2(hr - hl, 1.8) - this.gRoll) * k;
      }
      const tp = this.gPitch + this.ax * DIVE, tr = this.gRoll + clamp(this.yawRate * vf, -11, 11) * LEAN;
      this.pitchV += (PITCH[0] * PITCH[0] * (tp - this.pitch) - 2 * PITCH[1] * PITCH[0] * this.pitchV) * dt;
      this.rollV += (ROLLS[0] * ROLLS[0] * (tr - this.roll) - 2 * ROLLS[1] * ROLLS[0] * this.rollV) * dt;
      this.pitch += this.pitchV * dt; this.roll += this.rollV * dt;
    } else { this.pitchV = this.rollV = this.ax = 0; this.gPitch = this.pitch; this.gRoll = this.roll; }
    // Höjden: markens (hjulens) fartändring trycker ihop eller drar ut fjädern
    const vy = this.lastY == null || Math.abs(this.pos.y - this.lastY) > 2 ? null : (this.pos.y - this.lastY) / dt;
    this.lastY = this.pos.y;
    if (vy != null) {
      if (this.lastVy != null && !(this.airborne && wasAir)) this.heaveV -= clamp(vy - this.lastVy, -8, 8);
      this.lastVy = vy;
      const rest = this.airborne ? TRAVEL * 0.7 : 0;                     // i luften hänger hjulen ner
      this.heaveV += (HEAVE[0] * HEAVE[0] * (rest - this.heave) - 2 * HEAVE[1] * HEAVE[0] * this.heaveV) * dt;
      this.heave += this.heaveV * dt;
      if (this.heave < -TRAVEL) { this.heave = -TRAVEL; this.heaveV = Math.max(0, -this.heaveV * 0.15); }     // slår i botten
      else if (this.heave > TRAVEL) { this.heave = TRAVEL; this.heaveV = Math.min(0, this.heaveV); }
    } else this.lastVy = null;
    return null;
  }

  crash(reason) { this.crashReason = reason; return 'crash'; }
}

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
