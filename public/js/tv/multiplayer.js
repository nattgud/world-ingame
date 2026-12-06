/*
 * multiplayer.js – Andra spelare i närheten.
 *
 * Skickar: eget läge binärt (28 byte) ~12 ggr/s när fordonet rör sig, 1 gång/s när det står still.
 * Tar emot: servern skickar bara spelare i närheten (~2,5–5 km) och bara när de ändrats.
 * Ritar: varje annan spelare som ett eget fordon med namnskylt. Rörelsen "räknas fram" med farten
 * (dead reckoning) och jämnas ut, så att en kompis bredvid en rör sig mjukt trots 12 uppdateringar/s.
 */
import * as THREE from '../../lib/three/three.module.js';
import { geo } from './geo.js';
import { makePlane, makeCar, makeHeli } from './models.js';

const LEN = 28;
const KIND = { plane: 0, car: 1, heli: 2 };
const MAKE = [makePlane, makeCar, makeHeli];
const MESH_RANGE = 200;        // andra spelares fordon ritas inom så här många meter, längre bort en prick
const DOT_RANGE = 100000;      // prickar syns inom 10 mil
const TIMEOUT = 4000;          // ms utan uppdatering → spelaren tas bort (utanför området)
const _q = new THREE.Quaternion(), _v = new THREE.Vector3();

// Namnskylt: mörk ruta med kant i spelarens färg och en pil nedåt mot fordonet
function labelTexture(text, rgb) {
  const cv = document.createElement('canvas');
  cv.width = 256; cv.height = 64;
  const g = cv.getContext('2d');
  g.font = 'bold 28px system-ui, sans-serif';
  const w = Math.min(244, g.measureText(text).width + 30);
  const col = rgb ? 'rgb(' + rgb.map((c) => Math.round(Math.min(1, c * 1.15) * 255)).join(',') + ')' : '#fff';
  const x = (256 - w) / 2;
  g.beginPath();
  if (g.roundRect) g.roundRect(x, 3, w, 40, 12); else g.rect(x, 3, w, 40);
  g.fillStyle = 'rgba(10,20,35,0.78)';
  g.fill();
  g.lineWidth = 4; g.strokeStyle = col; g.stroke();
  g.beginPath(); g.moveTo(116, 44); g.lineTo(140, 44); g.lineTo(128, 62); g.closePath();
  g.fillStyle = col; g.fill();
  g.fillStyle = '#fff';
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(text, 128, 24, 230);
  const t = new THREE.CanvasTexture(cv);
  t.generateMipmaps = false; t.minFilter = THREE.LinearFilter;
  return t;
}

export class Multiplayer {
  constructor(scene) {
    this.scene = scene;
    this.rangeMul = 1;          // den automatiska kvaliteten: fordonen ritas på kortare avstånd vid lagg
    this.id = 0;
    this.online = 0;
    this.others = new Map();     // id -> spelare
    this.names = new Map();      // id -> namn (kommer som JSON)
    this.buf = new ArrayBuffer(LEN);
    this.dv = new DataView(this.buf);
    this.lastSend = 0;
    this.lastSig = '';
    this.tint = new THREE.Color(1, 1, 1);
    this.speakingFn = null;    // (id) => pratar spelaren just nu? (röstchatt)
    this.selfP = { id: 'self', disp: new THREE.Vector3(), chat: null, kind: 1 };
    // Prickar för spelare längre bort än MESH_RANGE (de nära från den täta uppdateringen, de långt borta
    // från serverns översikt över alla spelare, mpAll, var 2:a sekund)
    const MAXD = 320, dg = new THREE.BufferGeometry();
    this.dotPos = new Float32Array(MAXD * 3); this.dotCol = new Float32Array(MAXD * 3); this.maxDots = MAXD;
    dg.setAttribute('position', new THREE.BufferAttribute(this.dotPos, 3));
    dg.setAttribute('color', new THREE.BufferAttribute(this.dotCol, 3));
    this.dots = new THREE.Points(dg, new THREE.PointsMaterial({ size: 6, sizeAttenuation: false, vertexColors: true, fog: false, depthWrite: false, transparent: true }));
    this.dots.frustumCulled = false;
    this.dots.renderOrder = 5;
    scene.add(this.dots);
  }

  // Prick nr n vid världspunkten (x, y, z); bortom far-planet dras den in längs siktlinjen
  addDot(n, camera, x, y, z, rgb) {
    const c = camera.position, dx = x - c.x, dy = y - c.y, dz = z - c.z, d = Math.hypot(dx, dy, dz) || 1;
    const lim = camera.far * 0.9, k = d > lim ? lim / d : 1, i = n * 3;
    this.dotPos[i] = c.x + dx * k; this.dotPos[i + 1] = c.y + dy * k; this.dotPos[i + 2] = c.z + dz * k;
    this.dotCol[i] = rgb[0]; this.dotCol[i + 1] = rgb[1]; this.dotCol[i + 2] = rgb[2];
  }

  displayName(id) { return this.names.get(id) || 'Spelare ' + id; }

  // ---------------------------------------------------------------------------
  // Skicka eget läge
  // ---------------------------------------------------------------------------
  tick(ws, now, kind, hidden, pos, q, vel) {
    if (!ws || ws.readyState !== 1) return;
    const moving = vel.lengthSq() > 0.04;
    const interval = moving ? 80 : 1000;
    if (now - this.lastSend < interval) return;
    const dv = this.dv;
    const X = geo.X0 + pos.x / geo.M, Y = geo.Y0 + pos.z / geo.M;
    dv.setUint8(0, 1);
    dv.setUint8(1, (KIND[kind] || 0) | (hidden ? 128 : 0));
    dv.setUint32(2, Math.max(0, Math.min(4294967295, Math.round(X * 4294967296))), true);
    dv.setUint32(6, Math.max(0, Math.min(4294967295, Math.round(Y * 4294967296))), true);
    dv.setFloat32(10, pos.y, true);
    dv.setInt16(14, Math.round(q.x * 32767), true);
    dv.setInt16(16, Math.round(q.y * 32767), true);
    dv.setInt16(18, Math.round(q.z * 32767), true);
    dv.setInt16(20, Math.round(q.w * 32767), true);
    const cl = (v) => Math.max(-32767, Math.min(32767, Math.round(v * 10)));
    dv.setInt16(22, cl(vel.x), true);
    dv.setInt16(24, cl(vel.y), true);
    dv.setInt16(26, cl(vel.z), true);
    // Står helt still och inget ändrats: bara hjärtslag (1 gång/s)
    this.lastSend = now;
    ws.send(this.buf);
  }

  // ---------------------------------------------------------------------------
  // Ta emot
  // ---------------------------------------------------------------------------
  onBinary(ab) {
    const dv = new DataView(ab);
    if (dv.getUint8(0) !== 2) return false;
    const n = dv.getUint16(1, true), now = performance.now();
    let o = 3;
    for (let i = 0; i < n; i++, o += LEN + 1) {
      const id = dv.getUint16(o, true);
      const b = o + 2;                // = byte 1 i originalpaketet
      const kb = dv.getUint8(b);
      let p = this.others.get(id);
      if (!p) {
        p = { id, kind: -1, mesh: null, label: null, labelName: '', X: 0, Y: 0, alt: 0, q: new THREE.Quaternion(),
          vel: new THREE.Vector3(), t: 0, disp: new THREE.Vector3(), dq: new THREE.Quaternion(), fresh: true, hidden: false, chat: null };
        this.others.set(id, p);
      }
      const kind = kb & 127;
      if (kind !== p.kind) this.setKind(p, kind);
      const hid = (kb & 128) !== 0;
      if (hid && !p.hidden) p.hiddenT = performance.now();     // nyss kraschad (för krockarna)
      p.hidden = hid;
      p.X = dv.getUint32(b + 1, true) / 4294967296;
      p.Y = dv.getUint32(b + 5, true) / 4294967296;
      p.alt = dv.getFloat32(b + 9, true);
      p.q.set(dv.getInt16(b + 13, true), dv.getInt16(b + 15, true), dv.getInt16(b + 17, true), dv.getInt16(b + 19, true)).normalize();
      p.vel.set(dv.getInt16(b + 21, true) / 10, dv.getInt16(b + 23, true) / 10, dv.getInt16(b + 25, true) / 10);
      p.t = now;
    }
    return true;
  }

  onJson(m) {
    if (m.t === 'mpId') { this.id = m.id; return true; }
    if (m.t === 'mpCount') { this.online = m.n; return true; }
    if (m.t === 'mpAll') { this.all = Array.isArray(m.l) ? m.l : []; this.allT = performance.now(); return true; }
    if (m.t === 'mpMeta') {
      if (m.name) this.names.set(m.id, m.name); else this.names.delete(m.id);
      return true;
    }
    if (m.t === 'mpLeave') { this.remove(m.id); return true; }
    if (m.t === 'mpSay') { this.showChat(m.id, m.text); return true; }
    return false;
  }

  setKind(p, kind) {
    if (p.mesh) { this.scene.remove(p.mesh); disposeTree(p.mesh); }
    p.kind = kind;
    p.mesh = (MAKE[kind] || makeCar)();
    recolor(p.mesh, kind, p.id);
    p.mats = [];
    p.mesh.traverse((o) => { if (o.material && !o.material.transparent) p.mats.push(o.material); });
    for (const m of p.mats) m.color.copy(this.tint).lerp(WHITE, 0.4);
    this.scene.add(p.mesh);
    p.fresh = true;
  }

  remove(id) {
    const p = this.others.get(id);
    if (!p) return;
    if (p.mesh) { this.scene.remove(p.mesh); disposeTree(p.mesh); }
    if (p.label) { this.scene.remove(p.label); p.label.material.map.dispose(); p.label.material.dispose(); }
    if (p.chat) { this.scene.remove(p.chat.sprite); p.chat.sprite.material.map.dispose(); p.chat.sprite.material.dispose(); }
    this.others.delete(id);
  }

  clear() { for (const id of Array.from(this.others.keys())) this.remove(id); }

  setTint(c) {
    this.tint.copy(c);
    for (const p of this.others.values()) if (p.mats) for (const m of p.mats) m.color.copy(c).lerp(WHITE, 0.4);   // lite ljusare än omgivningen (syns även i mörker)
  }

  shift(dx, dz) { for (const p of this.others.values()) { p.disp.x -= dx; p.disp.z -= dz; } }

  // Världsposition för en annan spelare (för röst och minikarta)
  colorOf(id) { return 'rgb(' + PALETTE[id % PALETTE.length].map((c) => Math.round(c * 255)).join(',') + ')'; }

  positionOf(id) { const p = this.others.get(id); return p && !p.fresh ? p.disp : null; }

  // ---------------------------------------------------------------------------
  // Rita (varje bildruta)
  // ---------------------------------------------------------------------------
  update(dt, now, camera, selfPos, selfKind) {
    // Egen pratbubbla (det jag själv sa) ovanför eget fordon
    const sp = this.selfP;
    if (sp.chat && selfPos) {
      sp.disp.copy(selfPos);
      const d = camera.position.distanceTo(selfPos);
      this.updateChat(sp, now, d, (selfKind === 'car' ? 2.2 : 3.5) + 0.6, true);
    }
    const k = 1 - Math.exp(-dt * 10), kq = 1 - Math.exp(-dt * 12);
    let nd = 0;
    for (const p of Array.from(this.others.values())) {
      if (now - p.t > TIMEOUT) { this.remove(p.id); continue; }
      // Målet: senaste läget + farten × tiden sedan dess (högst 0,7 s framåt)
      const age = Math.min(0.7, (now - p.t) / 1000);
      _v.set((p.X - geo.X0) * geo.M + p.vel.x * age, p.alt + p.vel.y * age, (p.Y - geo.Y0) * geo.M + p.vel.z * age);
      if (p.fresh || p.disp.distanceToSquared(_v) > 60 * 60) { p.disp.copy(_v); p.dq.copy(p.q); p.fresh = false; }
      else { p.disp.lerp(_v, k); p.dq.slerp(p.q, kq); }
      const vis = !p.hidden;
      const near = camera.position.distanceTo(p.disp) < MESH_RANGE * this.rangeMul;
      p.mesh.visible = vis && near;
      if (vis && !near && nd < this.maxDots) this.addDot(nd++, camera, p.disp.x, p.disp.y, p.disp.z, PALETTE[p.id % PALETTE.length]);
      p.mesh.position.copy(p.disp);
      p.mesh.quaternion.copy(p.dq);
      if (p.kind === 0 && p.mesh.userData.prop) p.mesh.userData.prop.rotation.z += dt * 40;
      if (p.kind === 2 && p.mesh.userData.rotor) {
        p.mesh.userData.rotor.rotation.y += dt * 28;
        p.mesh.userData.tail.rotation.x += dt * 48;
      }
      // Namnskylt: konstant storlek på skärmen, syns upp till 5 km
      const name = this.displayName(p.id) + (this.speakingFn && this.speakingFn(p.id) ? ' 🔊' : '');
      if (p.labelName !== name) {
        if (!p.label) {
          p.label = new THREE.Sprite(new THREE.SpriteMaterial({ depthTest: false, depthWrite: false, transparent: true, fog: false }));
          p.label.renderOrder = 10;
          p.label.center.set(0.5, 0);
          this.scene.add(p.label);
        } else p.label.material.map.dispose();
        p.label.material.map = labelTexture(name, PALETTE[p.id % PALETTE.length]);
        p.label.material.needsUpdate = true;
        p.labelName = name;
      }
      const dist = camera.position.distanceTo(p.disp);
      // Långt bort ritas fordonet större (upp till 4×) så att det syns; nära är det i verklig storlek
      p.mesh.scale.setScalar(1);
      const up = p.kind === 1 ? 2.2 : 3.5;
      const s = Math.max(2, dist * 0.06);
      p.label.visible = vis && dist < 5000;
      p.label.position.set(p.disp.x, p.disp.y + up, p.disp.z);
      p.label.scale.set(s * 2, s * 0.5, 1);
      if (p.chat) this.updateChat(p, now, dist, up + s * 0.55, vis);
    }
    // Spelare utanför den täta uppdateringen: prick från översikten (högst ~2 s gammal)
    if (this.all && now - this.allT < 10000) {
      for (const e of this.all) {
        if (nd >= this.maxDots) break;
        if (this.others.has(e[0]) || e[3] >= 128) continue;
        const x = (e[1] / 1e7 - geo.X0) * geo.M, z = (e[2] / 1e7 - geo.Y0) * geo.M, y = isFinite(e[5]) ? e[5] : 0;
        if (Math.hypot(x - camera.position.x, z - camera.position.z) > DOT_RANGE) continue;
        this.addDot(nd++, camera, x, y, z, PALETTE[e[0] % PALETTE.length]);
      }
    }
    const g = this.dots.geometry;
    g.setDrawRange(0, nd);
    g.attributes.position.needsUpdate = true;
    g.attributes.color.needsUpdate = true;
  }

  // ---------------------------------------------------------------------------
  // Pratbubbla (tal till text)
  // ---------------------------------------------------------------------------
  showChat(id, text) {
    const p = id === 'self' ? this.selfP : this.others.get(id);
    if (!p) return;
    if (!p.chat) {
      const sp = new THREE.Sprite(new THREE.SpriteMaterial({ depthTest: false, depthWrite: false, transparent: true, fog: false }));
      sp.renderOrder = 11;
      sp.center.set(0.5, 0);
      this.scene.add(sp);
      p.chat = { sprite: sp, until: 0, aspect: 1 };
    } else if (p.chat.sprite.material.map) p.chat.sprite.material.map.dispose();
    const { tex, aspect } = bubbleTexture(text);
    p.chat.sprite.material.map = tex;
    p.chat.sprite.material.needsUpdate = true;
    p.chat.aspect = aspect;
    p.chat.until = performance.now() + Math.min(12000, 4000 + text.length * 120);
  }

  updateChat(p, now, dist, lift, vis) {
    const c = p.chat;
    const show = vis && now < c.until && dist < 1000;
    c.sprite.visible = show;
    if (!show) return;
    const s = Math.max(2.2, dist * 0.07);
    c.sprite.position.set(p.disp.x, p.disp.y + lift, p.disp.z);
    c.sprite.scale.set(s * c.aspect, s, 1);
    c.sprite.material.opacity = Math.min(1, (c.until - now) / 600);
  }
}

const WHITE = new THREE.Color(1, 1, 1);

// Pratbubbla: radbruten text i en vit bubbla med en liten pil nedåt
export function bubbleTexture(text) {
  const cv = document.createElement('canvas');
  const g = cv.getContext('2d');
  const F = 28, maxW = 420;
  g.font = F + 'px system-ui, sans-serif';
  const words = text.split(/\s+/), lines = [];
  let line = '';
  for (const w of words) {
    const t = line ? line + ' ' + w : w;
    if (g.measureText(t).width > maxW && line) { lines.push(line); line = w; } else line = t;
    if (lines.length >= 4) break;
  }
  if (line && lines.length < 4) lines.push(line);
  let w = 0;
  for (const l of lines) w = Math.max(w, g.measureText(l).width);
  const W = Math.ceil(w + 36), H = lines.length * (F + 8) + 30 + 16;
  cv.width = W; cv.height = H;
  g.font = F + 'px system-ui, sans-serif';
  g.fillStyle = 'rgba(255,255,255,0.95)';
  g.beginPath();
  if (g.roundRect) g.roundRect(2, 2, W - 4, H - 20, 16); else g.rect(2, 2, W - 4, H - 20);
  g.moveTo(W / 2 - 12, H - 19); g.lineTo(W / 2, H - 2); g.lineTo(W / 2 + 12, H - 19);
  g.fill();
  g.fillStyle = '#111';
  g.textBaseline = 'top';
  lines.forEach((l, i) => g.fillText(l, 18, 14 + i * (F + 8)));
  const tex = new THREE.CanvasTexture(cv);
  tex.generateMipmaps = false; tex.minFilter = THREE.LinearFilter;
  return { tex, aspect: W / H };
}

// Egen färg per spelare (bilens kaross, helikopterns kropp, flygplanets vingspetsar/fena)
const PALETTE = [[0.85, 0.2, 0.15], [0.1, 0.65, 0.3], [0.95, 0.6, 0.1], [0.55, 0.25, 0.75], [0.9, 0.9, 0.92], [0.1, 0.6, 0.7], [0.95, 0.35, 0.6], [0.2, 0.85, 0.95]];
const BODY = [[0.85, 0.15, 0.12], [0.15, 0.4, 0.85], [0.92, 0.72, 0.1]];
function recolor(root, kind, id) {
  const from = BODY[kind], to = PALETTE[id % PALETTE.length];
  if (!from) return;
  root.traverse((o) => {
    const c = o.geometry && o.geometry.getAttribute('color');
    if (!c) return;
    for (let i = 0; i < c.count; i++) {
      // Färgerna är skuggade (färg × ljus): samma förhållande mellan kanalerna = samma grundfärg
      const sh = c.getX(i) / from[0];
      if (sh > 0.3 && sh < 1.05 && Math.abs(c.getY(i) - from[1] * sh) < 0.01 && Math.abs(c.getZ(i) - from[2] * sh) < 0.01) c.setXYZ(i, to[0] * sh, to[1] * sh, to[2] * sh);
    }
    c.needsUpdate = true;
  });
}

function disposeTree(o) {
  o.traverse((c) => {
    if (c.geometry) c.geometry.dispose();
    if (c.material) (Array.isArray(c.material) ? c.material : [c.material]).forEach((m) => m.dispose());
  });
}
