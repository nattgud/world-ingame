/*
 * heli.js – Helikopter med "assisterad" styrning (lätt att flyga, ser ändå rätt ut).
 *
 * Styrning:
 *  - Luta framåt/bakåt (pitch): fart framåt/bakåt. Helikoptern tippar nosen ned när den accelererar.
 *  - Luta åt sidan (roll, cyklisk): glider rakt åt sidan och lutar sig åt det hållet. I fart framåt
 *    blir det i stället allt mer en krängande sväng (som en riktig helikopter i fart).
 *  - Gir (yaw, pedalerna): vrider nosen åt vänster/höger, även på stället.
 *  - Spaken (throttle -1..1, mitten = släppt): stig / sjunk. Släppt = håller höjden (svävar).
 * Landa: sjunk långsamt mot marken eller ett platt tak. För hårt nedslag, för hög fart mot marken,
 * vatten eller att flyga in i en husvägg ger krasch.
 */
import * as THREE from '../../lib/three/three.module.js';

const VMAX = 72;          // m/s framåt (≈260 km/h)
const VBACK = 12;         // m/s bakåt
const ACC = 6.5;          // m/s² största acceleration i sidled/framåt
const CLIMB = 22;         // m/s stighastighet vid full spak
const SINK = 16;          // m/s sjunkhastighet vid full spak nedåt
const YAW = 1.25;         // rad/s girhastighet med pedalerna (sväva)
const VSIDE = 20;         // m/s största fart rakt åt sidan (≈72 km/h)
const TURN = 0.7;         // rad/s sväng av full sidlutning i full fart (krängande sväng)
const CEIL = 6000;        // m, max höjd
const HELI_WALL = 8;      // m/s (≈30 km/h) rakt in i en vägg: krasch, långsammare ger en stöt

const _e = new THREE.Euler();
const fwd = new THREE.Vector3();

export class Heli {
  constructor() {
    this.type = 'heli';
    this.pos = new THREE.Vector3();
    this.vel = new THREE.Vector3();
    this.q = new THREE.Quaternion();
    this.yaw = 0;             // Three.js rotation.y (0 = norr, positiv = vänster)
    this.yawRate = 0;
    this.pitch = 0; this.roll = 0;
    this.collective = 0;
    this.throttle = 0;
    this.onGround = false;
    this.rotor = 0;           // rotorbladens vinkel (för animering)
    this.crashReason = '';
  }

  reset(x, y, z, heading) {
    this.pos.set(x, y, z);
    this.vel.set(0, 0, 0);
    this.yaw = -heading; this.yawRate = 0;
    this.pitch = this.roll = 0;
    this.onGround = false;
    this.updateQ();
  }

  updateQ() { this.q.setFromEuler(_e.set(this.pitch, this.yaw, this.roll, 'YXZ')); }
  speed() { return this.vel.length(); }
  heading() { return -this.yaw; }
  attitude() { return { pitch: this.pitch, roll: this.roll }; }

  // inp: { pitch -1..1 (+ = framåt), roll -1..1 (+ = höger), yaw -1..1 (+ = nosen åt höger), throttle -1..1 (+ = stig) }
  step(dt, inp, world) {
    let fx = -Math.sin(this.yaw), fz = -Math.cos(this.yaw);     // framåt
    let rx = Math.cos(this.yaw), rz = -Math.sin(this.yaw);      // höger
    let vf = this.vel.x * fx + this.vel.z * fz;
    let vl = this.vel.x * rx + this.vel.z * rz;
    const cp = clamp(inp.pitch, -1, 1), cr = clamp(inp.roll, -1, 1);
    this.collective = clamp(inp.throttle, -1, 1);
    this.throttle = this.collective;

    // --- Gir: pedalerna vrider nosen. I fart framåt ger sidlutningen dessutom en krängande sväng ---
    const cy = clamp(inp.yaw || 0, -1, 1);
    const spdK = Math.min(1, Math.abs(vf) / VMAX);
    const bank = clamp((vf - 8) / 22, 0, 1);            // 0 i sväv/låg fart, 1 från ~30 m/s (108 km/h)
    const targetYaw = -cy * YAW * (1 - 0.45 * spdK) - cr * TURN * bank;
    this.yawRate += (targetYaw - this.yawRate) * Math.min(1, dt * 4);
    const dyaw = this.yawRate * dt;
    this.yaw += dyaw;
    // I fart följer farten med nosen (stjärten "vindflöjlar"); i sväv vrider man sig på stället
    const follow = clamp((Math.abs(vf) - 5) / 20, 0, 1);
    if (follow) {
      const a = dyaw * follow, c = Math.cos(a), sn = Math.sin(a), x = this.vel.x, z = this.vel.z;
      this.vel.x = x * c + z * sn; this.vel.z = -x * sn + z * c;
    }
    fx = -Math.sin(this.yaw); fz = -Math.cos(this.yaw); rx = Math.cos(this.yaw); rz = -Math.sin(this.yaw);
    vf = this.vel.x * fx + this.vel.z * fz;
    vl = this.vel.x * rx + this.vel.z * rz;

    // --- Fart framåt/bakåt mot ett mål, begränsad acceleration ---
    const targetF = cp >= 0 ? cp * VMAX : cp * VBACK;
    const aF = clamp((targetF - vf) * 0.7, -ACC, ACC);
    vf += aF * dt;
    // Sidled: sidlutningen ger fart rakt åt sidan (mindre ju mer det är en sväng i fart)
    const targetL = cr * VSIDE * (1 - 0.85 * bank);
    const aL = clamp((targetL - vl) * (cr ? 0.8 : 1.5), -ACC, ACC);
    vl += aL * dt;

    // --- Höjd: släppt spak = håll höjden ---
    // Nära marken/taket bromsas sjunkfarten automatiskt, så att full spak nedåt ger en mjuk landning
    let below = world.groundAt(this.pos.x, this.pos.z);
    const bt = world.buildingAt(this.pos.x, this.pos.z, this.pos.y);
    if (below != null && bt != null && bt > below && bt <= this.pos.y + 0.5) below = bt;
    const agl = below == null ? 1e9 : this.pos.y - below;
    const sinkMax = Math.min(SINK, 1.2 + agl * 0.35);
    const targetV = this.collective >= 0 ? this.collective * CLIMB : this.collective * sinkMax;
    let vy = this.vel.y + clamp((targetV - this.vel.y) * 2.6, -20, 16) * dt;
    if (this.pos.y > CEIL && vy > 0) vy *= 0.9;

    // Mark: står helikoptern på marken och spaken inte dras uppåt så står den still
    if (this.onGround) {
      vf *= Math.exp(-dt * 5); vl *= Math.exp(-dt * 5);
      if (this.collective < 0.05) { vy = Math.max(0, vy); vf = 0; vl = 0; }
    }

    this.vel.set(vf * fx + vl * rx, vy, vf * fz + vl * rz);

    // --- Visuell lutning: nosen ned vid acceleration/fart, krängning i svängar ---
    const tp = -(aF * 0.035 + (vf / VMAX) * 0.22);
    // Krängning: åt det håll helikoptern accelererar/glider i sidled, plus krängning i svängar
    // (negativ roll = höger sida ned). Sväng: lutning som i en koordinerad sväng, tan φ = v·ω/g.
    const turnBank = Math.atan(this.yawRate * Math.max(0, vf) / 9.81) * 0.8;
    const tr = clamp(turnBank - aL * 0.035 - (vl / VSIDE) * 0.12, -0.55, 0.55);
    const k = Math.min(1, dt * 4);
    this.pitch += (tp - this.pitch) * k;
    this.roll += (tr - this.roll) * k;
    if (this.onGround) { this.pitch *= 1 - k; this.roll *= 1 - k; }
    this.rotor += dt * 28;

    // --- Förflyttning ---
    const ox = this.pos.x, oy = this.pos.y, oz = this.pos.z;
    const nx = ox + this.vel.x * dt, ny = oy + this.vel.y * dt, nz = oz + this.vel.z * dt;
    const gh = world.groundAt(nx, nz);
    if (gh == null) { this.vel.set(0, 0, 0); return null; }      // terrängen inte laddad: sväva kvar
    this.pos.set(nx, ny, nz);
    const hs = Math.hypot(this.vel.x, this.vel.z);

    // --- Byggnader: landa på taket uppifrån, annars krasch ---
    const top = world.buildingAt(nx, nz, ny);
    let floor = gh, roof = false;
    if (top != null && top > gh) {
      if (ny < top) {
        if (oy >= top - 0.3) { floor = top; roof = true; }
        else {
          // Mot en vägg i sidled: långsamt = en stöt bort från väggen (skador), snabbt = krasch
          let n = world.wallNormal ? world.wallNormal(nx, nz, ny) : null;
          if (!n) n = hs > 0.01 ? { x: -this.vel.x / hs, z: -this.vel.z / hs } : { x: 1, z: 0 };
          const vn = -(this.vel.x * n.x + this.vel.z * n.z);
          if (vn > HELI_WALL) return this.crash('Flög in i en byggnad');
          this.pos.set(ox + n.x * 0.1, ny, oz + n.z * 0.1);
          if (vn > 0) {
            this.vel.x += vn * n.x * 1.3; this.vel.z += vn * n.z * 1.3;    // bort från väggen, lite studs
            this.vel.x *= 0.7; this.vel.z *= 0.7;
            this.wallHit = Math.max(this.wallHit || 0, vn);
          }
          this.updateQ();
          return null;
        }
      } else if (ny < top + 0.5) { floor = top; roof = true; }
    }

    if (this.pos.y <= floor) {
      if (!roof && world.waterAt(nx, nz)) return this.crash('Landade i vattnet');
      if (this.vel.y < -6) return this.crash('För hårt nedslag');
      if (hs > 14) return this.crash('Rotorn tog i ' + (roof ? 'taket' : 'marken'));
      this.pos.y = floor;
      if (this.vel.y < 0) this.vel.y = 0;
      this.onGround = true;
    } else if (this.pos.y > floor + 0.3) {
      this.onGround = false;
    }
    this.updateQ();
    return null;
  }

  crash(reason) { this.crashReason = reason; return 'crash'; }
}

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
