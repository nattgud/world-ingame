/*
 * plane.js – Halvrealistisk men förlåtande flygfysik.
 *
 * Krafter: dragkraft, lyftkraft (beror på fart² och anfallsvinkel), luftmotstånd
 * (grundmotstånd + inducerat), sidkraft och gravitation. Stall när anfallsvinkeln blir för stor
 * (vilket händer vid låg fart). En "G-begränsare" hindrar att nosen vrids snabbare än
 * flygplanet orkar svänga – annars blir det omöjligt att flyga i extrem fart.
 * Körs i fast tidssteg (se main.js), oberoende av bildfrekvensen.
 */
import * as THREE from '../../lib/three/three.module.js';

// vmax = toppfart (m/s) i planflykt, vs = stallfart (m/s), land = högsta fart för landning
export const PLANE_MODES = {
  slow:    { name: 'Sportplan', vmax: 75,   vs: 25, maxG: 5,  pitch: 1.3, roll: 2.4, land: 55 },
  jet:     { name: 'Jet',       vmax: 320,  vs: 55, maxG: 9,  pitch: 1.6, roll: 3.6, land: 95 },
  super:   { name: 'Överljud',  vmax: 900,  vs: 70, maxG: 12, pitch: 1.7, roll: 4.0, land: 110 },
  extreme: { name: 'Extrem',    vmax: 4000, vs: 80, maxG: 40, pitch: 1.9, roll: 4.5, land: 120 },
};

const G = 9.81;
const CLA = 5.0;             // lyftkraftskoefficient per radian
const A0 = 0.035;            // vingens inbyggda anfallsvinkel (ger lyft vid 0°)
const ASTALL = 0.26;         // stallvinkel ~15°
const CLMAX = CLA * (ASTALL + A0);
const CD0 = 0.02;            // grundmotstånd
const KI = 0.05;             // inducerat motstånd
const GEAR = 1.6;            // höjd över marken när hjulen nuddar
const BRAKE = 20;            // m/s²: hjulbroms (Mellanslag / Broms), automatiskt 6 när gasen är nere
const AIRBRAKE = 14;         // m/s²: luftbromsar i luften (Mellanslag / Broms), mer i hög fart
const IDLE = 0.1;            // på marken räknas gas under 10 % som tomgång (ingen dragkraft)
const STEER = 0.7;           // rad/s: noshjulsstyrning i låg fart (avtar med farten)

const _q = new THREE.Quaternion(), _qi = new THREE.Quaternion(), _e = new THREE.Euler();
const fwd = new THREE.Vector3(), up = new THREE.Vector3(), right = new THREE.Vector3();
const vdir = new THREE.Vector3(), vb = new THREE.Vector3(), tmp = new THREE.Vector3(), acc = new THREE.Vector3();

export class Plane {
  constructor() {
    this.type = 'plane';
    this.pos = new THREE.Vector3();
    this.vel = new THREE.Vector3();
    this.q = new THREE.Quaternion();
    this.mode = PLANE_MODES.jet;
    this.onGround = false;
    this.gh = null;            // markens höjd under planet förra steget (för att följa marken)
    this.stall = false;
    this.alpha = 0;
    this.gforce = 1;
    this.throttle = 0;
    this.crashReason = '';
  }

  setMode(key) { this.mode = PLANE_MODES[key] || PLANE_MODES.jet; }

  reset(x, y, z, heading) {
    this.pos.set(x, y, z);
    this.q.setFromEuler(_e.set(0, -heading, 0, 'YXZ'));
    const v0 = Math.min(this.mode.vmax * 0.35, Math.max(this.mode.vs * 2, 60));
    this.vel.set(0, 0, -1).applyQuaternion(this.q).multiplyScalar(v0);
    this.onGround = false; this.stall = false; this.gh = null;
  }

  speed() { return this.vel.length(); }
  heading() { fwd.set(0, 0, -1).applyQuaternion(this.q); return Math.atan2(fwd.x, -fwd.z); }
  // Lutningar för HUD (radianer)
  attitude() {
    fwd.set(0, 0, -1).applyQuaternion(this.q);
    right.set(1, 0, 0).applyQuaternion(this.q);
    up.set(0, 1, 0).applyQuaternion(this.q);
    return { pitch: Math.asin(Math.max(-1, Math.min(1, fwd.y))), roll: Math.atan2(-right.y, up.y) };
  }

  // Markens lutning framåt (radianer, + = uppför) där planet står
  groundSlope(world) {
    fwd.set(0, 0, -1).applyQuaternion(this.q);
    const h = Math.hypot(fwd.x, fwd.z) || 1, dx = fwd.x / h * 6, dz = fwd.z / h * 6;
    const a = world.groundAt(this.pos.x - dx, this.pos.z - dz), b = world.groundAt(this.pos.x + dx, this.pos.z + dz);
    return a == null || b == null ? 0 : Math.atan2(b - a, 12);
  }

  // inp: { pitch -1..1 (+ = nosen ned), roll -1..1 (+ = höger), throttle 0..1, brake 0..1 }
  // world: { groundAt(x,z), buildingAt(x,z,y), waterAt(x,z) }
  step(dt, inp, world) {
    const m = this.mode;
    this.throttle = Math.max(0, Math.min(1, inp.throttle));
    // På marken: lite kvarglömd gas eller bromsen nedtryckt = tomgång, så att planet alltid kan stanna
    // (i Extrem är 3 % gas annars mer dragkraft än bromsarna orkar)
    // Bromsen tar alltid bort gasen, i luften och på marken
    const brk = Math.max(0, Math.min(1, inp.brake || 0)), braking = brk > 0.1;
    if (braking || (this.onGround && this.throttle < IDLE)) this.throttle = 0;
    const kL = G / (m.vs * m.vs * CLMAX);                    // lyft per (fart² · CL), per kg
    const rho = Math.exp(-Math.max(0, this.pos.y) / 8500);   // tunnare luft högre upp

    fwd.set(0, 0, -1).applyQuaternion(this.q);
    up.set(0, 1, 0).applyQuaternion(this.q);
    right.set(1, 0, 0).applyQuaternion(this.q);
    const v = this.vel.length();
    if (v > 0.1) vdir.copy(this.vel).multiplyScalar(1 / v); else vdir.copy(fwd);

    // Hastighet i flygplanets koordinater → anfallsvinkel (alpha) och glidvinkel (beta)
    _qi.copy(this.q).invert();
    vb.copy(this.vel).applyQuaternion(_qi);
    const alpha = v > 1 ? Math.atan2(-vb.y, -vb.z) : 0;
    const beta = v > 1 ? Math.atan2(vb.x, -vb.z) : 0;
    this.alpha = alpha;

    // --- Rotation (styrning) ---
    const auth = clamp((v - 3) / (m.vs * 1.3), 0.12, 1);     // rodren tar sämre vid låg fart
    const gLimit = m.maxG * G / Math.max(v, 1) * 1.25 + 0.15; // max vridhastighet som vingen orkar
    let pr = -inp.pitch * Math.min(m.pitch * auth, gLimit);
    let rr = -inp.roll * m.roll * auth;
    pr -= alpha * 0.8 * auth;                                 // stabilitet: nosen vill följa farten
    this.stall = alpha > ASTALL && !this.onGround;
    if (this.stall) pr -= (alpha - ASTALL) * 3;               // stall: nosen faller
    let yr = -beta * 2.0 * auth;                              // vindflöjelstabilitet
    // Rotation vid start: dra spaken bakåt i tillräcklig fart
    const rotate = inp.pitch < -0.2 && v > m.vs * 0.85;
    if (this.onGround) {
      const att = this.attitude();
      rr = att.roll * 3;                                      // på marken: vingarna rätas upp (+rr = vänster)
      // Noshjulet: nosen sjunker ned till markens lutning (utom när man roterar för att lyfta)
      const slope = this.groundSlope(world);
      if (!rotate) pr = (slope - att.pitch) * 5;
      else if (att.pitch < slope) pr = Math.max(pr, (slope - att.pitch) * 5);
      // Noshjulsstyrning: vänster/höger svänger på marken, mindre i hög fart
      yr = -inp.roll * STEER * clamp(1 - v / (m.vs * 2.2), 0.08, 1);
    }
    _q.setFromEuler(_e.set(pr * dt, yr * dt, rr * dt, 'XYZ'));
    this.q.multiply(_q).normalize();

    // --- Krafter (som accelerationer, m/s²) ---
    fwd.set(0, 0, -1).applyQuaternion(this.q);
    up.set(0, 1, 0).applyQuaternion(this.q);
    right.set(1, 0, 0).applyQuaternion(this.q);
    let CL;
    const aa = Math.abs(alpha);
    if (aa <= ASTALL) CL = CLA * (alpha + A0);
    else CL = Math.sign(alpha) * CLMAX * Math.max(0.25, 1 - (aa - ASTALL) * 2.5);
    const qd = kL * rho * v * v;
    let aLift = clamp(qd * CL, -m.maxG * G, m.maxG * G);
    if (this.onGround && !rotate) {
      // På marken lyfter planet bara när man roterar; gas av = luftbromsar (lyftet bort, mer motstånd)
      aLift = Math.min(aLift, G * 0.95);
      if (this.throttle < 0.3) aLift *= 0.3;
    }
    this.gforce = aLift / G;
    const aDrag = qd * (CD0 + KI * CL * CL) * (this.onGround && this.throttle < 0.3 ? 2.5 : 1);
    const aThrust = this.throttle * kL * m.vmax * m.vmax * CD0 * 1.1;
    const aSide = clamp(qd * 0.6 * beta, -m.maxG * G, m.maxG * G);

    acc.set(0, -G, 0);
    acc.addScaledVector(fwd, aThrust);
    // Lyft vinkelrätt mot farten, i planet som spänns av fart och flygplanets "upp"
    tmp.copy(up).addScaledVector(vdir, -up.dot(vdir));
    if (tmp.lengthSq() > 1e-6) acc.addScaledVector(tmp.normalize(), aLift);
    acc.addScaledVector(vdir, -aDrag);
    // Luftbromsar: kraftig inbromsning åt alla typer (jet i 1000 km/h tappar ~55 m/s varje sekund)
    if (!this.onGround && braking && v > 1) acc.addScaledVector(vdir, -brk * Math.min(v, AIRBRAKE + v * 0.15));
    tmp.copy(right).addScaledVector(vdir, -right.dot(vdir));
    if (tmp.lengthSq() > 1e-6) acc.addScaledVector(tmp.normalize(), -aSide);

    // Markfriktion, hjulbroms (Mellanslag, eller automatiskt när gasen är nere) och hjulens sidgrepp
    if (this.onGround) {
      const hv = Math.hypot(this.vel.x, this.vel.z);
      if (hv > 0.1) {
        const dec = 0.03 * G + Math.max(this.throttle === 0 ? 6 : 0, brk * BRAKE);
        acc.x -= this.vel.x / hv * dec; acc.z -= this.vel.z / hv * dec;
      }
    }

    this.vel.addScaledVector(acc, dt);
    if (this.onGround) {
      // Hjulen glider inte i sidled: farten vrids efter nosen (och behåller sin storlek)
      const hv = Math.hypot(this.vel.x, this.vel.z), fh = Math.hypot(fwd.x, fwd.z);
      if (hv > 0.1 && fh > 0.1) {
        const sgn = this.vel.x * fwd.x + this.vel.z * fwd.z >= 0 ? 1 : -1, k = Math.min(1, 8 * dt);
        let nx = this.vel.x / hv + (sgn * fwd.x / fh - this.vel.x / hv) * k, nz = this.vel.z / hv + (sgn * fwd.z / fh - this.vel.z / hv) * k;
        const n = Math.hypot(nx, nz) || 1;
        this.vel.x = nx / n * hv; this.vel.z = nz / n * hv;
      }
    }
    if (this.onGround && Math.hypot(this.vel.x, this.vel.z) < 0.6 && this.throttle === 0) { this.vel.x = 0; this.vel.z = 0; }
    this.pos.addScaledVector(this.vel, dt);

    // --- Kollision ---
    const bh = world.buildingAt(this.pos.x, this.pos.z, this.pos.y);
    if (bh != null && this.pos.y < bh + 0.5) {
      // Taxar långsamt in i ett hus: stannar (en stöt), annars krasch
      if (!this.onGround || this.vel.length() > 8) return this.crash('Flög in i en byggnad');
      this.wallHit = Math.max(this.wallHit || 0, this.vel.length());
      this.pos.addScaledVector(this.vel, -dt * 1.5); this.vel.set(0, 0, 0);
      return null;
    }
    const gh = world.groundAt(this.pos.x, this.pos.z);
    const gVy = gh != null && this.gh != null ? clamp((gh - this.gh) / dt, -30, 30) : 0;   // markens stigning under planet
    this.gh = gh;
    if (gh == null) { this.onGround = false; return null; }
    // Rullar man redan: följ marken över gupp och krön (lyfter bara när man roterar och vingen bär)
    const glued = this.onGround && this.pos.y < gh + GEAR + 1.5 && !(rotate && aLift > G);
    if (this.pos.y < gh + GEAR || glued) {
      if (world.waterAt(this.pos.x, this.pos.z)) return this.crash('Landade i vattnet');
      if (!this.onGround) {
        // Sättningen: sjunkfarten räknas mot marken (uppför/nedför), lutningar mot markens lutning
        const att = this.attitude(), slope = this.groundSlope(world);
        if (this.vel.y < -7 || this.vel.y - gVy < -12) return this.crash('För hårt nedslag');
        if (Math.abs(att.roll) > 0.5) return this.crash('Vingen tog i marken');
        if (att.pitch - slope < -0.22) return this.crash('Nosen före i marken');
        if (this.vel.length() > m.land) return this.crash('För hög fart vid landning');
      }
      this.pos.y = gh + GEAR;
      this.vel.y = gVy;
      this.onGround = true;
    } else if (this.pos.y > gh + GEAR + 0.3) {
      this.onGround = false;
    }
    return null;
  }

  crash(reason) { this.crashReason = reason; return 'crash'; }
}

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
