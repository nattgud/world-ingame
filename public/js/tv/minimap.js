/*
 * minimap.js – Liten rund karta (OpenStreetMap via serverns cache) med fordonet i mitten.
 *
 * - Norr är alltid uppåt, fordonet är en pil som pekar i färdriktningen.
 * - Zoomen följer farten (och höjden): ju snabbare, desto mer utzoomat. Zoomen glider mjukt.
 * - Kartbilderna ritas på en 2D-canvas, högst ~20 gånger per sekund (billigt även på svaga enheter).
 * - Saknas en kartbild ritas en förstorad del av en grövre nivå tills den finare har laddats.
 */
import { geo } from './geo.js';

const MAX_Z = 18, MIN_Z = 3;
const MAX_IMAGES = 160;
const MAX_LOADS = 4;

export class Minimap {
  // opts.round = rund minikarta (standard), opts.src = tile-källa ('map' = OSM, 'street' = Lantmäteriet/OSM)
  constructor(canvas, opts) {
    opts = opts || {};
    this.round = opts.round !== false;
    this.src = opts.src || 'map';
    this.maxLoads = opts.maxLoads || MAX_LOADS;
    this.cv = this.home = canvas;
    this.ctx = canvas.getContext('2d');
    this.homeRound = this.round;
    this.target = null;
    this.images = new Map();      // "z/x/y" -> { img, ok, used }
    this.loading = 0;
    this.span = 0;                // meter över kartans bredd (utjämnad)
    this.lastDraw = 0;
    this.enabled = true;
    this.zoom = 1;                // användarens modifierare: <1 = mer inzoomat, >1 = mer utzoomat
  }

  setEnabled(on) {
    this.enabled = on;
    this.home.style.display = on && !this.target ? 'block' : 'none';
  }

  // Rita kartan på en annan canvas (t.ex. bilens skärm i förarvyn, rektangulär) i stället för den
  // vanliga. Samma karta och samma kartbilder, så det kostar inget extra. null = tillbaka.
  setTarget(cv) {
    if (cv === this.target) return;
    this.target = cv;
    this.cv = cv || this.home;
    this.ctx = this.cv.getContext('2d');
    this.round = cv ? false : this.homeRound;
    this.lastDraw = 0;
    this.home.style.display = this.enabled && !cv ? 'block' : 'none';
  }

  // Hur många meter kartan ska visa: ~45 s färd tvärs över, minst 600 m, högt upp även höjden
  targetSpan(speed, agl) {
    return Math.min(400000, Math.max(600, speed * 45, agl * 4) * this.zoom);
  }

  update(pos, heading, speed, agl, now) {
    if (!this.enabled) return;
    const dtS = Math.min(0.5, (now - this.lastDraw) / 1000);
    if (dtS < 0.1) return;                      // 10 ggr/s räcker för kartan
    this.lastDraw = now;
    // Kartan måste ha rätt storlek i pixlar (CSS-storleken kan ändras)
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(this.cv.clientWidth * dpr), h = Math.round(this.cv.clientHeight * dpr);
    if (!w || !h) return;
    if (this.cv.width !== w || this.cv.height !== h) { this.cv.width = w; this.cv.height = h; }
    // Mjuk zoom i logaritmisk skala (utzoomning går lite snabbare än inzoomning)
    const target = this.targetSpan(speed, agl);
    if (!this.span) this.span = target;
    const k = 1 - Math.exp(-dtS * (target > this.span ? 1.5 : 0.8));
    this.span = Math.exp(Math.log(this.span) + (Math.log(target) - Math.log(this.span)) * k);
    this.draw(pos, heading, w, h, now);
  }

  draw(pos, heading, w, h, now) {
    const ctx = this.ctx, mpp = this.span / w;          // meter per pixel på canvasen
    // Zoomnivå där en kartpixel (256 per tile) är ungefär lika stor som en canvaspixel
    let z = Math.round(Math.log2(geo.tileSize(0) / (256 * mpp)));
    z = Math.max(MIN_Z, Math.min(MAX_Z, z));
    const ts = geo.tileSize(z), px = ts / mpp;           // tilens storlek i canvaspixlar
    const c = geo.worldToTile(z, pos.x, pos.z);
    const cx = w / 2 - c.u * px, cy = h / 2 - c.v * px;  // var mitt-tilens hörn hamnar
    const rx = Math.ceil(w / 2 / px) + 1, ry = Math.ceil(h / 2 / px) + 1, n = 1 << z;

    ctx.save();
    ctx.clearRect(0, 0, w, h);
    if (this.round) {
      ctx.beginPath();
      ctx.arc(w / 2, h / 2, w / 2, 0, Math.PI * 2);
      ctx.clip();
    }
    ctx.fillStyle = '#dfe6d8';
    ctx.fillRect(0, 0, w, h);
    for (let j = -ry; j <= ry; j++) {
      for (let i = -rx; i <= rx; i++) {
        const tx = c.tx + i, ty = c.ty + j;
        if (ty < 0 || ty >= n) continue;
        const x = cx + i * px, y = cy + j * px;
        if (x > w || y > h || x + px < 0 || y + px < 0) continue;
        this.drawTile(z, ((tx % n) + n) % n, ty, x, y, px, now);
      }
    }
    if (this.liveFn) this.drawLive(ctx, pos, w, h, mpp);
    if (this.others) this.drawOthers(ctx, pos, w, h, mpp);
    ctx.restore();

    // Fordonet: pil i mitten som pekar i färdriktningen (heading: 0 = norr, medurs)
    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.rotate(heading);
    const s = this.round ? w / 22 : Math.min(w, h) / (this.target ? 11 : 40);   // bilens skärm är liten
    ctx.beginPath();
    ctx.moveTo(0, -s * 1.3); ctx.lineTo(s * 0.85, s); ctx.lineTo(0, s * 0.45); ctx.lineTo(-s * 0.85, s);
    ctx.closePath();
    ctx.fillStyle = '#e8322a'; ctx.strokeStyle = '#fff'; ctx.lineWidth = Math.max(1.5, s / 5);
    ctx.fill(); ctx.stroke();
    ctx.restore();

    if (!this.round) { if (!this.target) this.drawScale(ctx, w, h, mpp); if (this.images.size > MAX_IMAGES) this.prune(); return; }
    // Ram och skalstock
    ctx.beginPath();
    ctx.arc(w / 2, w / 2, w / 2 - 1, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255,255,255,0.85)'; ctx.lineWidth = Math.max(2, w / 70);
    ctx.stroke();
    const km = this.span / 1000;
    const label = km >= 10 ? Math.round(km) + ' km' : km >= 1 ? km.toFixed(1) + ' km' : Math.round(this.span / 10) * 10 + ' m';
    ctx.font = '600 ' + Math.round(w / 13) + 'px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.lineWidth = Math.max(2, w / 60); ctx.strokeStyle = 'rgba(0,0,0,0.6)'; ctx.fillStyle = '#fff';
    ctx.strokeText(label, w / 2, w * 0.93); ctx.fillText(label, w / 2, w * 0.93);
    ctx.strokeText('N', w / 2, w * 0.12); ctx.fillText('N', w / 2, w * 0.12);

    if (this.images.size > MAX_IMAGES) this.prune();
  }

  // Riktiga flygplan, fartyg och tåg: små symboler som pekar i färdriktningen (bara de som syns på kartan)
  drawLive(ctx, pos, w, h, mpp) {
    const items = this.liveFn();
    if (!items.length) return;
    const cx = w / 2, cy = h / 2, R2 = this.round ? (cx * cx) : 0;
    const s = Math.max(3.5, Math.min(w, h) / (this.round ? 34 : this.target ? 40 : 90));
    const COL = ['#f4f6f8', '#1d5fa8', '#3b3f46'];
    ctx.lineWidth = Math.max(1, s / 3.5); ctx.lineJoin = 'round';
    for (const [x, z, k, a] of items) {
      const ex = (x - pos.x) / mpp, ey = (z - pos.z) / mpp;
      if (this.round ? ex * ex + ey * ey > R2 : Math.abs(ex) > cx || Math.abs(ey) > cy) continue;
      ctx.save();
      ctx.translate(cx + ex, cy + ey); ctx.rotate(a);
      ctx.beginPath();
      if (k === 0) {         // flygplan: kropp, vingar och stjärt
        ctx.moveTo(0, -s * 1.3); ctx.lineTo(s * 0.25, -s * 0.4); ctx.lineTo(s * 1.3, s * 0.15); ctx.lineTo(s * 1.3, s * 0.45); ctx.lineTo(s * 0.25, s * 0.2);
        ctx.lineTo(s * 0.2, s * 0.85); ctx.lineTo(s * 0.6, s * 1.15); ctx.lineTo(-s * 0.6, s * 1.15); ctx.lineTo(-s * 0.2, s * 0.85);
        ctx.lineTo(-s * 0.25, s * 0.2); ctx.lineTo(-s * 1.3, s * 0.45); ctx.lineTo(-s * 1.3, s * 0.15); ctx.lineTo(-s * 0.25, -s * 0.4);
        ctx.strokeStyle = '#333';
      } else if (k === 1) {  // fartyg: spetsig för
        ctx.moveTo(0, -s * 1.3); ctx.lineTo(s * 0.55, -s * 0.4); ctx.lineTo(s * 0.55, s * 1.1); ctx.lineTo(-s * 0.55, s * 1.1); ctx.lineTo(-s * 0.55, -s * 0.4);
        ctx.strokeStyle = '#fff';
      } else {               // tåg: lång rektangel
        ctx.rect(-s * 0.45, -s * 1.5, s * 0.9, s * 3);
        ctx.strokeStyle = '#ffd34d';
      }
      ctx.closePath();
      ctx.fillStyle = COL[k];
      ctx.fill(); ctx.stroke();
      ctx.restore();
    }
  }

  // Andra spelare: prick i spelarens färg när de syns på kartan, annars en pil vid kanten som pekar
  // mot dem. Minikartan visar pilar bara för spelare strax utanför (inom 4 kartradier); stora kartan
  // visar alla, med namn vid prickarna och avstånd vid pilarna.
  drawOthers(ctx, pos, w, h, mpp) {
    const big = !this.round && !this.target;
    const r = Math.max(4, Math.min(w, h) / (this.round ? 26 : big ? 55 : 30));
    const cx = w / 2, cy = h / 2;
    const fs = Math.round(Math.max(11, Math.min(w, h) / 45));
    const pad = big ? fs * 3.2 : 0;           // stora kartan: fritt från rubrikraden och skalstocken
    const labels = [];
    ctx.lineJoin = 'round';
    for (const o of this.others) {
      const ex = (o.x - pos.x) / mpp, ey = (o.z - pos.z) / mpp;
      let k;                                   // >1 = utanför kartan (hur många gånger för långt)
      if (this.round) k = Math.hypot(ex, ey) / (cx - r * 1.5);
      else k = Math.max(Math.abs(ex) / (cx - r * 1.5 - pad), Math.abs(ey) / (cy - r * 1.5 - pad));
      ctx.fillStyle = o.c || '#1f6fe0';
      ctx.strokeStyle = '#fff'; ctx.lineWidth = Math.max(1.5, r / 2.5);
      if (k <= 1) {
        ctx.beginPath(); ctx.arc(cx + ex, cy + ey, r, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        if (big && o.name) labels.push([o.name, cx + ex + r * 1.6, cy + ey]);
        continue;
      }
      if (!big && k > 4) continue;
      // Pil vid kanten
      const x = cx + ex / k, y = cy + ey / k, a = Math.atan2(ey, ex), s = r * 1.5;
      ctx.save();
      ctx.translate(x, y); ctx.rotate(a);
      ctx.beginPath();
      ctx.moveTo(s, 0); ctx.lineTo(-s * 0.8, s * 0.75); ctx.lineTo(-s * 0.4, 0); ctx.lineTo(-s * 0.8, -s * 0.75);
      ctx.closePath();
      ctx.fill(); ctx.stroke();
      ctx.restore();
      if (big) {
        const m = Math.hypot(ex, ey) * mpp;
        const dist = m >= 10000 ? Math.round(m / 1000) + ' km' : m >= 1000 ? (m / 1000).toFixed(1) + ' km' : Math.round(m / 10) * 10 + ' m';
        // Texten innanför pilen, åt kartans mitt till
        const tx = x - Math.cos(a) * s * 2.2, ty = y - Math.sin(a) * s * 2.2;
        labels.push([(o.name ? o.name + ' · ' : '') + dist, tx, ty, Math.cos(a) > 0.3 ? 'right' : Math.cos(a) < -0.3 ? 'left' : 'center']);
      }
    }
    if (!labels.length) return;
    ctx.font = '600 ' + fs + 'px system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = Math.max(2.5, fs / 4); ctx.strokeStyle = 'rgba(255,255,255,0.9)'; ctx.fillStyle = '#123';
    for (const [t, x, y, al] of labels) {
      ctx.textAlign = al || 'left';
      ctx.strokeText(t, x, y); ctx.fillText(t, x, y);
    }
  }

  // Skalstock (för den stora kartan): en "jämn" längd som är ungefär 1/5 av bredden
  drawScale(ctx, w, h, mpp) {
    const target = w / 5 * mpp, p10 = Math.pow(10, Math.floor(Math.log10(target)));
    const m = [1, 2, 5, 10].map((f) => f * p10).filter((v) => v <= target).pop() || p10;
    const len = m / mpp, u = Math.min(w, h) / 60, x0 = u * 2, y0 = h - u * 2;
    ctx.fillStyle = 'rgba(255,255,255,0.8)';
    ctx.fillRect(x0 - u * 0.6, y0 - u * 2.6, len + u * 1.2, u * 3.2);
    ctx.fillStyle = '#222';
    ctx.fillRect(x0, y0 - u * 0.25, len, u * 0.5);
    ctx.fillRect(x0, y0 - u, u * 0.25, u);
    ctx.fillRect(x0 + len - u * 0.25, y0 - u, u * 0.25, u);
    ctx.font = '600 ' + Math.round(u * 1.2) + 'px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(m >= 1000 ? m / 1000 + ' km' : m + ' m', x0 + len / 2, y0 - u * 0.9);
  }

  // Rita tilen, eller en förstorad bit av en grövre tile som redan finns
  drawTile(z, tx, ty, x, y, px, now) {
    const t = this.get(z, tx, ty, now, true);
    if (t && t.ok) { this.ctx.drawImage(t.img, x, y, px + 0.5, px + 0.5); return; }
    for (let up = 1; up <= 4 && z - up >= MIN_Z; up++) {
      const p = this.get(z - up, tx >> up, ty >> up, now, false);
      if (!p || !p.ok) continue;
      const f = 1 << up, sz = 256 / f;
      const sx = (tx & (f - 1)) * sz, sy = (ty & (f - 1)) * sz;
      this.ctx.drawImage(p.img, sx, sy, sz, sz, x, y, px + 0.5, px + 0.5);
      return;
    }
  }

  get(z, tx, ty, now, load) {
    const key = z + '/' + tx + '/' + ty;
    let t = this.images.get(key);
    if (t) { t.used = now; return t; }
    if (!load || this.loading >= this.maxLoads) return null;
    t = { img: new Image(), ok: false, used: now };
    this.images.set(key, t);
    this.loading++;
    t.img.onload = () => { this.loading--; t.ok = true; };
    t.img.onerror = () => { this.loading--; setTimeout(() => { if (this.images.get(key) === t) this.images.delete(key); }, 10000); };
    t.img.src = 'tiles/' + this.src + '/' + key + '.png';
    return t;
  }

  prune() {
    const arr = Array.from(this.images.entries()).filter((e) => e[1].ok).sort((a, b) => a[1].used - b[1].used);
    for (let i = 0; i < arr.length && this.images.size > MAX_IMAGES * 0.75; i++) this.images.delete(arr[i][0]);
  }
}

// Helskärmskarta (tangent M): rektangulär, fordonet i mitten, zoomas av spelaren (+/−, scrollhjul)
export class BigMap extends Minimap {
  constructor(canvas) {
    super(canvas, { round: false, src: 'street', maxLoads: 10 });
    this.enabled = false;
    this.span = 4000;          // meter över kartans bredd
  }
  setEnabled(on) { this.enabled = on; this.lastDraw = 0; }
  zoomBy(f) { this.span = Math.min(3000000, Math.max(120, this.span * f)); this.lastDraw = 0; }
  update(pos, heading, now) {
    if (!this.enabled || now - this.lastDraw < 100) return;
    this.lastDraw = now;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(this.cv.clientWidth * dpr), h = Math.round(this.cv.clientHeight * dpr);
    if (!w || !h) return;
    if (this.cv.width !== w || this.cv.height !== h) { this.cv.width = w; this.cv.height = h; }
    this.draw(pos, heading, w, h, now);
  }
}
