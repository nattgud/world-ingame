/*
 * cockpit.js – Förarvy med interiör som bild ovanpå spelet (kostar ingen ritning i 3D).
 *
 * - Interiören är ett foto med genomskinliga fönster. Det täcker hela skärmen (som "cover") och
 *   förankras i nederkanten, så att instrumentbrädan alltid syns.
 * - Ratten är en egen bild som vrids efter styrningen.
 * - Kamerans bild flyttas (view offset) så att horisonten hamnar uppe i vindrutan, där den ligger
 *   i fotot. Kameran pekar fortfarande rakt fram, så att hus inte lutar.
 * - Bilderna laddas först när förarvyn används första gången.
 */

// Per fordon (alla mått i bildens pixlar): bildens storlek W × H, utsnittet som ska fylla skärmen
// (crop: x0, y0, x1, y1 – fotot är taget mitt i bilen, föraren sitter till vänster och ser instrumenten
// rakt fram; sätena längst ned skärs bort), horisontens höjd hy, rattens mitt (wx, wy) och diameter wd,
// och rattens största vridning (radianer).
const SETS = {
  car: {
    dash: 'img/cockpit/bil-interior.png', wheel: 'img/cockpit/bil-ratt.png', W: 1376, H: 768,
    crop: [0, 0, 1040, 444], hy: 215, wx: 492, wy: 688, wd: 600, turn: 2.1,
    // Fotots display bakom ratten: täcks över och ersätts av egna mätare
    cluster: [374, 317, 610, 415],
    // Fotots navigationsskärm: där ritas spelets karta
    screen: [676, 319, 842, 396],
  },
};

export class Cockpit {
  constructor() {
    const box = this.box = document.createElement('div');
    box.id = 'cockpit';
    box.style.cssText = 'position:absolute;inset:0;overflow:hidden;pointer-events:none;display:none;';
    const inner = this.inner = document.createElement('div');
    inner.style.cssText = 'position:absolute;';
    const dash = this.dash = new Image();
    dash.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;';
    const wheel = this.wheel = new Image();
    wheel.style.cssText = 'position:absolute;will-change:transform;';
    const gauge = this.gauge = document.createElement('canvas');
    gauge.style.cssText = 'position:absolute;';
    this.gctx = gauge.getContext('2d');
    const screen = this.screen = document.createElement('canvas');
    screen.style.cssText = 'position:absolute;display:none;border-radius:0.6%/1.2%;';
    inner.append(dash, gauge, screen, wheel);
    this.gear = 1;
    this.rpm = 800;
    this.lastDraw = 0;
    this.drawn = '';
    box.append(inner);
    // Under HUD:en (som kommer efter spelets canvas)
    const game = document.getElementById('game');
    game.after(box);
    this.set = null;
    this.angle = 0;
    this.tilt = 0;
    this.lastLayout = '';
    this.ready = false;
    window.addEventListener('resize', () => { this.lastLayout = ''; });
  }

  // Finns det en interiör för fordonet?
  has(type) { return !!SETS[type]; }

  // show: förarvy med bild, steer: −1..1, tilt: hur mycket kameran vrids runt sin axel (mobilen)
  // kmh: fart framåt (negativ = back), throttle: −1..1
  update(type, show, steer, dt, tilt = 0, kmh = 0, throttle = 0) {
    const set = show ? SETS[type] : null;
    if (set !== this.set) {
      this.set = set;
      this.lastLayout = '';
      if (set) {
        this.ready = false;
        let n = 0;
        const done = () => { if (++n === 2) this.ready = true; };
        this.dash.onload = this.wheel.onload = done;
        this.dash.onerror = this.wheel.onerror = done;
        if (this.dash.getAttribute('src') !== set.dash) this.dash.src = set.dash; else done();
        if (this.wheel.getAttribute('src') !== set.wheel) this.wheel.src = set.wheel; else done();
      }
    }
    this.drive(kmh, throttle, dt);     // växel och varvtal räknas alltid (motorljudet använder dem)
    this.box.style.display = set && this.ready ? 'block' : 'none';
    if (!set) return;
    this.layout(set, tilt);
    // Ratten följer styrningen mjukt
    const target = Math.max(-1, Math.min(1, steer || 0)) * set.turn;
    this.angle += (target - this.angle) * Math.min(1, dt * 12);
    this.wheel.style.transform = `rotate(${this.angle.toFixed(3)}rad)`;
    if (set.cluster) this.instruments(kmh);
  }

  // Automatlåda (bilmodellen har inga växlar): varvtal från farten i aktuell växel, uppväxling
  // senare ju mer gas, nedväxling under ~1300 rpm. shift: sekunder sedan senaste växlingen (ljudet).
  drive(kmh, throttle, dt) {
    const v = Math.abs(kmh), gas = Math.max(0, throttle);
    let label;
    if (kmh < -1) { label = 'R'; this.gear = 1; }
    else if (v < 1 && gas < 0.05) { label = 'D'; this.gear = 1; }
    else {
      const up = 2400 + 3400 * gas;
      while (this.gear < 6 && v * RATIO[this.gear] > up) this.gear++;
      while (this.gear > 1 && v * RATIO[this.gear - 1] < 1300) this.gear--;
      label = 'D' + this.gear;
    }
    const target = Math.max(800 + gas * 1200 * (v < 5 ? 1 : 0), v * RATIO[kmh < -1 ? 1 : this.gear], 800);
    if (this.gear !== this.lastGear) { this.lastGear = this.gear; this.shift = 0; } else this.shift = (this.shift || 0) + dt;
    this.label = label;
    this.rpm += (Math.min(6900, target) - this.rpm) * Math.min(1, dt * 8);
  }

  // Mätarna ritas högst ~20 gånger per sekund
  instruments(kmh) {
    const v = Math.abs(kmh), label = this.label;
    const now = performance.now();
    const key = Math.round(v) + label + Math.round(this.rpm / 50);
    if (key === this.drawn || now - this.lastDraw < 50) return;
    this.drawn = key; this.lastDraw = now;
    drawCluster(this.gctx, this.gauge.width, this.gauge.height, v, this.rpm, label);
  }

  // Bildens ruta: täcker skärmen, nederkanten mot skärmens nederkant
  layout(set, tilt) {
    const vw = window.innerWidth, vh = window.innerHeight;
    const key = vw + 'x' + vh + ':' + tilt.toFixed(3);
    if (key === this.lastLayout) return;
    this.lastLayout = key;
    // I mobilen lutas bilden lika mycket som världen; lite större så att hörnen inte syns
    const extra = tilt ? 1 + Math.abs(Math.sin(tilt)) * 0.9 : 1;
    const [x0, y0, x1, y1] = set.crop, cw = x1 - x0, ch = y1 - y0;
    // Utsnittet täcker skärmen: mitten i sidled, nederkanten mot skärmens nederkant
    const k = Math.max(vw / cw, vh / ch) * extra;
    const left = vw / 2 - (x0 + cw / 2) * k, top = vh - y1 * k;
    const st = this.inner.style;
    st.width = set.W * k + 'px'; st.height = set.H * k + 'px';
    st.left = left + 'px'; st.top = top + 'px';
    st.transformOrigin = `${(x0 + cw / 2) * k}px ${y1 * k}px`;
    st.transform = tilt ? `rotate(${(-tilt).toFixed(4)}rad)` : '';
    const d = set.wd * k, ws = this.wheel.style;
    ws.width = ws.height = d + 'px';
    ws.left = set.wx * k - d / 2 + 'px'; ws.top = set.wy * k - d / 2 + 'px';
    this.hy = top + set.hy * k;
    if (set.cluster) {
      const [cx0, cy0, cx1, cy1] = set.cluster, gs = this.gauge.style, dpr = Math.min(2, window.devicePixelRatio || 1);
      gs.left = cx0 * k + 'px'; gs.top = cy0 * k + 'px';
      gs.width = (cx1 - cx0) * k + 'px'; gs.height = (cy1 - cy0) * k + 'px';
      this.gauge.width = Math.round((cx1 - cx0) * k * dpr); this.gauge.height = Math.round((cy1 - cy0) * k * dpr);
      this.drawn = '';
    }
    this.gauge.style.display = set.cluster ? 'block' : 'none';
    if (set.screen) {
      const [sx0, sy0, sx1, sy1] = set.screen, ss = this.screen.style;
      ss.left = sx0 * k + 'px'; ss.top = sy0 * k + 'px';
      ss.width = (sx1 - sx0) * k + 'px'; ss.height = (sy1 - sy0) * k + 'px';
    }
  }

  // Canvas för kartan på bilens skärm (visas av den som ritar på den), eller null
  mapScreen(on) {
    const ok = on && this.set && this.set.screen && this.ready;
    this.screen.style.display = ok ? 'block' : 'none';
    return ok ? this.screen : null;
  }

  // Var horisonten ska ligga på skärmen (andel uppifrån), eller null om ingen bild visas
  horizonY() {
    if (!this.set || !this.ready || this.hy == null) return null;
    return Math.max(0.05, Math.min(0.5, this.hy / window.innerHeight));
  }
}

// Varvtal per km/h i växel 1–6 (index 0 oanvänt)
const RATIO = [0, 140, 85, 58, 44, 35, 28];
const ORANGE = '#ff7a2e', DIM = 'rgba(255,255,255,0.16)';

// Instrumentdisplayen: fartmätare till vänster, varvräknare till höger, växeln i mitten
function drawCluster(g, W, H, kmh, rpm, gear) {
  g.clearRect(0, 0, W, H);
  // Svart glas med mjuk kant (täcker fotots visare)
  const r = H * 0.2;
  g.save();
  g.shadowColor = '#000'; g.shadowBlur = H * 0.08;
  g.fillStyle = '#060709';
  g.beginPath();
  g.roundRect(H * 0.05, H * 0.05, W - H * 0.1, H - H * 0.1, r);
  g.fill();
  g.restore();
  const R = H * 0.36, cy = H * 0.53;
  dial(g, W * 0.24, cy, R, kmh / 260, [0, 260, 20], Math.round(kmh).toString(), 'km/h', null);
  dial(g, W * 0.76, cy, R, rpm / 7000, [0, 7, 1], (rpm / 1000).toFixed(1), '×1000 rpm', 6 / 7);
  // Växel
  g.fillStyle = '#fff';
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.font = `700 ${H * 0.3}px system-ui, sans-serif`;
  g.fillText(gear, W * 0.5, H * 0.48);
  g.fillStyle = 'rgba(255,255,255,0.45)';
  g.font = `500 ${H * 0.085}px system-ui, sans-serif`;
  g.fillText('P R N D', W * 0.5, H * 0.75);
}

// Rund mätare på 240°: spår, orange båge upp till värdet, streck med siffror, rött fält, siffra i mitten
function dial(g, x, y, R, frac, [v0, v1, step], big, unit, red) {
  const a0 = Math.PI * 0.833, span = Math.PI * 1.333, f = Math.max(0, Math.min(1, frac));
  g.lineCap = 'round';
  g.lineWidth = R * 0.09;
  g.strokeStyle = DIM;
  g.beginPath(); g.arc(x, y, R, a0, a0 + span); g.stroke();
  if (red != null) {
    g.strokeStyle = 'rgba(255,40,30,0.75)';
    g.beginPath(); g.arc(x, y, R, a0 + span * red, a0 + span); g.stroke();
  }
  g.strokeStyle = ORANGE;
  g.shadowColor = ORANGE; g.shadowBlur = R * 0.15;
  g.beginPath(); g.arc(x, y, R, a0, a0 + span * f + 0.0001); g.stroke();
  g.shadowBlur = 0;
  // Streck och siffror
  g.fillStyle = 'rgba(255,255,255,0.6)';
  g.font = `500 ${R * 0.16}px system-ui, sans-serif`;
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.lineWidth = R * 0.03; g.strokeStyle = 'rgba(255,255,255,0.5)';
  const n = Math.round((v1 - v0) / step), every = n > 8 ? 2 : 1;
  for (let i = 0; i <= n; i++) {
    const a = a0 + span * i / n, c = Math.cos(a), s = Math.sin(a);
    g.beginPath(); g.moveTo(x + c * R * 0.8, y + s * R * 0.8); g.lineTo(x + c * R * 0.88, y + s * R * 0.88); g.stroke();
    if (i % every === 0) g.fillText(String(v0 + i * step), x + c * R * 0.66, y + s * R * 0.66);
  }
  // Visare
  const a = a0 + span * f;
  g.strokeStyle = '#fff'; g.lineWidth = R * 0.05;
  g.beginPath(); g.moveTo(x + Math.cos(a) * R * 0.45, y + Math.sin(a) * R * 0.45); g.lineTo(x + Math.cos(a) * R * 1.02, y + Math.sin(a) * R * 1.02); g.stroke();
  // Värdet i mitten
  g.fillStyle = '#fff';
  g.font = `700 ${R * 0.42}px system-ui, sans-serif`;
  g.fillText(big, x, y + R * 0.05);
  g.fillStyle = 'rgba(255,255,255,0.55)';
  g.font = `500 ${R * 0.14}px system-ui, sans-serif`;
  g.fillText(unit, x, y + R * 0.38);
}

// Flytta kamerans bild så att horisonten hamnar på höjden yh (andel uppifrån) med samma zoom.
// yh = null återställer kameran.
export function aimHorizon(camera, baseFov, yh) {
  if (yh == null || Math.abs(yh - 0.5) < 0.005) {
    if (camera.view && camera.view.enabled) { camera.fov = baseFov; camera.clearViewOffset(); }
    return;
  }
  const t = Math.tan(baseFov * Math.PI / 360);
  const top = 2 * t * yh, bot = 2 * t * (1 - yh), T = Math.max(top, bot);
  const H = 1000, fullH = H * T / t, offY = (T - top) / (2 * T) * fullH;
  const fov = 2 * Math.atan(T) * 180 / Math.PI;
  const v = camera.view, a = camera.aspect;
  if (v && v.enabled && Math.abs(v.offsetY - offY) < 0.5 && Math.abs(camera.fov - fov) < 0.01 &&
      Math.abs(v.fullWidth / v.fullHeight - a) < 1e-4) return;
  camera.fov = fov;
  // Den fulla bilden är T/t gånger större åt båda hållen; vi visar en lika stor del som förut.
  // (setViewOffset sätter kamerans aspect = fullWidth / fullHeight, så bredden måste följa skärmens format.)
  camera.setViewOffset(fullH * a, fullH, (fullH - H) * a / 2, offY, H * a, H);
}
