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
    this.onGround = false; this.stall = false;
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

  // inp: { pitch -1..1 (+ = nosen ned), roll -1..1 (+ = höger), throttle 0..1 }
  // world: { groundAt(x,z), buildingAt(x,z,y), waterAt(x,z) }
  step(dt, inp, world) {
    const m = this.mode;
    this.throttle = Math.max(0, Math.min(1, inp.throttle));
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
    const yr = -beta * 2.0 * auth;                            // vindflöjelstabilitet
    if (this.onGround) {
      const att = this.attitude();
      rr = -att.roll * 3;                                     // på marken: vingarna rätas upp
      if (att.pitch < 0) pr += -att.pitch * 3;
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
    const aLift = clamp(qd * CL, -m.maxG * G, m.maxG * G);
    this.gforce = aLift / G;
    const aDrag = qd * (CD0 + KI * CL * CL);
    const aThrust = this.throttle * kL * m.vmax * m.vmax * CD0 * 1.1;
    const aSide = clamp(qd * 0.6 * beta, -m.maxG * G, m.maxG * G);

    acc.set(0, -G, 0);
    acc.addScaledVector(fwd, aThrust);
    // Lyft vinkelrätt mot farten, i planet som spänns av fart och flygplanets "upp"
    tmp.copy(up).addScaledVector(vdir, -up.dot(vdir));
    if (tmp.lengthSq() > 1e-6) acc.addScaledVector(tmp.normalize(), aLift);
    acc.addScaledVector(vdir, -aDrag);
    tmp.copy(right).addScaledVector(vdir, -right.dot(vdir));
    if (tmp.lengthSq() > 1e-6) acc.addScaledVector(tmp.normalize(), -aSide);

    // Markfriktion och hjulbroms (när gasen är nere)
    if (this.onGround) {
      const hv = Math.hypot(this.vel.x, this.vel.z);
      if (hv > 0.1) {
        const dec = 0.03 * G + (this.throttle < 0.05 ? 3 : 0);
        acc.x -= this.vel.x / hv * dec; acc.z -= this.vel.z / hv * dec;
      }
    }

    this.vel.addScaledVector(acc, dt);
    if (this.onGround && Math.hypot(this.vel.x, this.vel.z) < 0.2 && this.throttle < 0.05) { this.vel.x = 0; this.vel.z = 0; }
    this.pos.addScaledVector(this.vel, dt);

    // --- Kollision ---
    const bh = world.buildingAt(this.pos.x, this.pos.z, this.pos.y);
    if (bh != null && this.pos.y < bh + 0.5) return this.crash('Flög in i en byggnad');
    const gh = world.groundAt(this.pos.x, this.pos.z);
    if (gh != null && this.pos.y < gh + GEAR) {
      const att = this.attitude();
      const sp = this.vel.length();
      if (world.waterAt(this.pos.x, this.pos.z)) return this.crash('Landade i vattnet');
      if (this.vel.y < -6) return this.crash('För hårt nedslag');
      if (Math.abs(att.roll) > 0.45) return this.crash('Vingen tog i marken');
      if (att.pitch < -0.17) return this.crash('Nosen före i marken');
      if (sp > m.land) return this.crash('För hög fart vid landning');
      this.pos.y = gh + GEAR;
      if (this.vel.y < 0) this.vel.y = 0;
      this.onGround = true;
    } else if (gh == null || this.pos.y > gh + GEAR + 0.3) {
      this.onGround = false;
    }
    return null;
  }

  crash(reason) { this.crashReason = reason; return 'crash'; }
}

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
