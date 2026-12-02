// tredje-person – handkontrollen: kliv ur/in, skjut, byt vapen, hoppa, och till fots en styrspak och en yta
// att sikta med (dra åt sidan och upp/ner).
export default function (ctl) {
  ctl.addButton('🚪', { title: 'Kliv ur / in', down: () => ctl.send({ t: 'f' }) });
  const shootB = ctl.addButton('🔫', { title: 'Skjut', down: () => ctl.send({ t: 'shoot' }) });
  const weaponB = ctl.addButton('🔄', { title: 'Byt vapen', down: () => ctl.send({ t: 'weapon' }) });
  const jumpB = ctl.addButton('⤴', { title: 'Hoppa', down: () => ctl.send({ t: 'jump' }) });

  // Styrspak (vänster nere): upp = gå framåt, sidorna = sväng, långt ut = spring
  const pad = document.createElement('div'), knob = document.createElement('div');
  pad.style.cssText = 'position:fixed;left:18px;bottom:90px;width:140px;height:140px;border-radius:50%;background:rgba(255,255,255,.12);border:2px solid rgba(255,255,255,.35);z-index:50;touch-action:none;display:none';
  knob.style.cssText = 'position:absolute;left:45px;top:45px;width:50px;height:50px;border-radius:50%;background:rgba(255,255,255,.6);pointer-events:none';
  pad.appendChild(knob);
  ctl.addElement(pad);
  let id = null, x = 0, y = 0, sentT = 0, timer = null;
  const send = (force) => { const now = Date.now(); if (force || now - sentT > 60) { sentT = now; ctl.send({ t: 'j', x, y }); } };
  const move = (e) => {
    const r = pad.getBoundingClientRect(), R = r.width / 2;
    let dx = (e.clientX - r.left - R) / R, dy = (e.clientY - r.top - R) / R;
    const L = Math.hypot(dx, dy); if (L > 1) { dx /= L; dy /= L; }
    x = Math.round(dx * 100) / 100; y = Math.round(-dy * 100) / 100;
    knob.style.left = (45 + dx * 45) + 'px'; knob.style.top = (45 + dy * 45) + 'px';
    send(false);
  };
  pad.addEventListener('pointerdown', (e) => {
    id = e.pointerId; pad.setPointerCapture(id); move(e);
    clearInterval(timer); timer = setInterval(() => send(true), 500);       // håll vid liv medan spaken hålls
  });
  pad.addEventListener('pointermove', (e) => { if (e.pointerId === id) move(e); });
  const end = (e) => {
    if (e.pointerId !== id) return;
    id = null; x = 0; y = 0; knob.style.left = knob.style.top = '45px';
    clearInterval(timer); send(true);
  };
  pad.addEventListener('pointerup', end); pad.addEventListener('pointercancel', end);

  // Sikta (höger halva): dra med fingret för att vrida kameran åt sidan och upp/ner, som i mobilspel
  const look = document.createElement('div');
  look.style.cssText = 'position:fixed;right:0;top:25%;width:50%;bottom:80px;z-index:4;touch-action:none;display:none';
  ctl.addElement(look);
  let lid = null, lx = 0, ly = 0, ax = 0, ay = 0, lt = 0;
  const flush = () => { if (ax || ay) { ctl.send({ t: 'look', dx: Math.round(ax), dy: Math.round(ay) }); ax = ay = 0; lt = Date.now(); } };
  look.addEventListener('pointerdown', (e) => { lid = e.pointerId; look.setPointerCapture(lid); lx = e.clientX; ly = e.clientY; });
  look.addEventListener('pointermove', (e) => {
    if (e.pointerId !== lid) return;
    ax += e.clientX - lx; ay += e.clientY - ly; lx = e.clientX; ly = e.clientY;
    if (Date.now() - lt > 40) flush();
  });
  const lend = (e) => { if (e.pointerId === lid) { lid = null; flush(); } };
  look.addEventListener('pointerup', lend); look.addEventListener('pointercancel', lend);

  // Spaken, siktet och skott/hopp visas bara till fots
  const show = (on) => { pad.style.display = look.style.display = on ? 'block' : 'none'; for (const b of [shootB, weaponB, jumpB]) if (b) b.style.display = on ? '' : 'none'; };
  show(false);
  ctl.on('game', (d) => {
    if (!d) return;
    if (typeof d.foot === 'boolean') show(d.foot);
    if (typeof d.icon === 'string' && shootB) shootB.textContent = d.icon;      // skjutknappen visar vapnet
  });
  return { stop() { clearInterval(timer); } };
}
