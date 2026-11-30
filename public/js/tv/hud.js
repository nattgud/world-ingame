/*
 * hud.js – HUD på TV:n: fart, höjd, kurs, gas, konstgjord horisont och adress.
 * Uppdateras 10 gånger per sekund (inte varje bildruta) för att spara CPU på Chromecast.
 */
const $ = (id) => document.getElementById(id);
const DIRS = ['N', 'NO', 'O', 'SO', 'S', 'SV', 'V', 'NV'];

export class Hud {
  constructor() {
    this.el = {
      speed: $('hSpeed'), speedSub: $('hSpeedSub'), alt: $('hAlt'), altSub: $('hAltSub'),
      hdg: $('hHdg'), thr: $('hThr'), thrBar: $('hThrBar'), mode: $('hMode'), warn: $('hWarn'), addr: $('hAddr'),
    };
    this.canvas = $('horizon');
    this.ctx = this.canvas.getContext('2d');
    this.last = {};
  }

  // Skriv bara om text som ändrats (DOM-ändringar är dyra på svag hårdvara)
  set(key, text) {
    if (this.last[key] === text) return;
    this.last[key] = text;
    this.el[key].textContent = text;
  }

  update(d) {
    // Vilka delar som visas beror på fordonet (stilmallen i tv.html): horisonten bara i luften,
    // gas/broms inte i GPS-läget
    if (document.body.dataset.veh !== d.vehicle) document.body.dataset.veh = d.vehicle;
    const kmh = d.speed * 3.6;
    this.set('speed', Math.round(kmh) + '');
    this.set('speedSub', d.speed > 250 ? 'km/h · Mach ' + (d.speed / 340).toFixed(2) : 'km/h');
    if (d.vehicle === 'plane' || d.vehicle === 'heli') {
      this.set('alt', Math.round(d.alt) + '');
      this.set('altSub', 'm ö.h. · ' + Math.round(d.agl) + ' m över mark');
    } else {
      this.set('alt', Math.round(d.alt) + '');
      this.set('altSub', d.airborne ? 'm ö.h. · HOPP ' + d.agl.toFixed(1) + ' m' : 'm ö.h.');
    }
    let hd = ((d.heading * 180 / Math.PI) % 360 + 360) % 360;
    this.set('hdg', DIRS[Math.round(hd / 45) % 8] + ' ' + String(Math.round(hd) % 360).padStart(3, '0') + '°');
    if (d.vehicle === 'heli') {
      const t = d.throttle;
      this.set('thr', t > 0.05 ? 'Stig ' + Math.round(t * 100) + '%' : t < -0.05 ? 'Sjunk ' + Math.round(-t * 100) + '%' : 'Sväva');
      this.el.thrBar.style.width = Math.round(Math.abs(t) * 100) + '%';
      this.el.thrBar.style.background = t < 0 ? '#ffb347' : '#3fd27a';
    } else if (d.vehicle === 'plane') {
      this.set('thr', 'Gas ' + Math.round(d.throttle * 100) + '%');
      this.el.thrBar.style.width = Math.round(d.throttle * 100) + '%';
      this.el.thrBar.style.background = '#3fd27a';
    } else if (d.vehicle === 'car') {
      const t = d.throttle;
      this.set('thr', t < -0.02 ? (d.reverse ? 'Back' : 'Broms') + ' ' + Math.round(-t * 100) + '%' : 'Gas ' + Math.round(t * 100) + '%');
      this.el.thrBar.style.width = Math.round(Math.abs(t) * 100) + '%';
      this.el.thrBar.style.background = t < 0 ? '#ff5c5c' : '#3fd27a';
    }
    this.set('mode', d.modeName);
    this.set('warn', d.warn || '');
    this.set('addr', d.address || '');
    if (d.vehicle === 'plane' || d.vehicle === 'heli') this.drawHorizon(d.pitch, d.roll);
  }

  // Konstgjord horisont: himmel/mark roteras med rollen och flyttas med pitchen
  drawHorizon(pitch, roll) {
    const c = this.ctx, w = this.canvas.width, h = this.canvas.height, r = w / 2;
    const pxPerRad = r * 2.2;
    c.save();
    c.clearRect(0, 0, w, h);
    c.beginPath(); c.arc(r, r, r - 2, 0, Math.PI * 2); c.clip();
    c.translate(r, r);
    c.rotate(-roll);
    c.translate(0, pitch * pxPerRad);
    c.fillStyle = '#3d8fd6'; c.fillRect(-w * 2, -h * 4, w * 4, h * 4);
    c.fillStyle = '#7a5530'; c.fillRect(-w * 2, 0, w * 4, h * 4);
    c.strokeStyle = '#fff'; c.lineWidth = 2;
    c.beginPath(); c.moveTo(-w, 0); c.lineTo(w, 0); c.stroke();
    c.lineWidth = 1; c.font = '10px sans-serif'; c.fillStyle = '#fff';
    for (let a = -60; a <= 60; a += 10) {
      if (!a) continue;
      const y = -a * Math.PI / 180 * pxPerRad, l = a % 20 ? 10 : 20;
      c.beginPath(); c.moveTo(-l, y); c.lineTo(l, y); c.stroke();
      if (!(a % 20)) c.fillText(String(Math.abs(a)), l + 3, y + 3);
    }
    c.restore();
    // Fast flygplanssymbol
    c.strokeStyle = '#ffd400'; c.lineWidth = 3;
    c.beginPath(); c.moveTo(r - 34, r); c.lineTo(r - 10, r); c.lineTo(r, r + 8); c.lineTo(r + 10, r); c.lineTo(r + 34, r); c.stroke();
    c.beginPath(); c.arc(r, r, r - 2, 0, Math.PI * 2); c.strokeStyle = '#ffffffaa'; c.lineWidth = 2; c.stroke();
  }
}
