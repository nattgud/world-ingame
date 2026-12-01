/*
 * modhost.js – Laddar serverns påslagna moddar i spelet och ger dem ett game-objekt.
 *
 * En modds spelfil (t.ex. mods/<id>/tv.js) är en ES-modul:
 *   export default function (game) { ...; return { stop() { ... } }; }
 * Allt som registreras med game.on() tas bort automatiskt när modden stängs av. Det modden själv
 * lägger i scenen ska den ta bort i stop(). Se mods/README.md.
 */
export class ModHost {
  constructor(base, core) {
    this.base = base;
    this.core = core;        // det main.js delar med sig av (se main.js)
    this.mods = new Map();   // id -> { game, inst, hooks: Map(ev -> Set) }
    this.ver = 0;
  }

  // Hämta listan och ladda om alla moddar (vid start och när admin ändrat moddarna)
  async reload() {
    const ver = ++this.ver;
    let list = [];
    try {
      const r = await fetch(this.base + 'api/moddar', { cache: 'no-store' });
      list = (await r.json()).moddar || [];
    } catch (e) { return; }
    if (ver !== this.ver) return;
    for (const id of [...this.mods.keys()]) this.unload(id);
    for (const m of list) {
      if (!m.spel) continue;
      try {
        const mod = await import(this.base + 'mods/' + m.id + '/' + m.spel + '?v=' + encodeURIComponent(m.version) + '-' + Date.now().toString(36));
        if (ver !== this.ver) return;
        this.start(m, mod.default);
      } catch (e) { console.warn('Modden ' + m.id + ' kunde inte laddas:', e); }
    }
  }

  start(m, fn) {
    if (typeof fn !== 'function') return;
    const L = { id: m.id, hooks: new Map(), inst: null };
    this.mods.set(m.id, L);
    const core = this.core;
    const game = Object.assign(Object.create(core.api), {
      id: m.id,
      manifest: m,
      url: this.base + 'mods/' + m.id + '/',         // för modellfiler, ljud m.m. i moddens mapp
      addon: (p) => import(this.base + 'lib/three-addons/' + p),   // three.js tillägg, t.ex. 'loaders/GLTFLoader.js'
      on(ev, f) {
        if (!L.hooks.has(ev)) L.hooks.set(ev, new Set());
        L.hooks.get(ev).add(f);
        return () => L.hooks.get(ev) && L.hooks.get(ev).delete(f);
      },
      send(data) { core.sendServer({ t: 'mod', m: m.id, d: data }); },          // till moddens serverdel
      sendControl(data) { core.sendControl({ t: 'modc', m: m.id, d: data }); }, // till moddens del i handkontrollen
      mod: (id) => { const o = this.mods.get(id); return o && o.inst && o.inst.api || null; },   // en annan modds api
    });
    L.game = game;
    try { L.inst = fn(game) || null; } catch (e) { console.warn('Modden ' + m.id + ':', e); }
  }

  unload(id) {
    const L = this.mods.get(id);
    if (!L) return;
    try { if (L.inst && L.inst.stop) L.inst.stop(); } catch (e) { console.warn('Modden ' + id + ':', e); }
    this.mods.delete(id);
  }

  // Händelse till alla moddar. Returnerar true om någon hook returnerade true ("hanterat").
  emit(ev, a, b) {
    let used = false;
    for (const L of this.mods.values()) {
      const hs = L.hooks.get(ev);
      if (!hs) continue;
      for (const f of hs) {
        try { if (f(a, b) === true) used = true; } catch (e) { console.warn('Modden ' + L.id + ' (' + ev + '):', e); }
      }
    }
    return used;
  }

  // Händelse till en modd (meddelanden från dess server- eller kontrolldel)
  emitTo(id, ev, a) {
    const L = this.mods.get(id);
    const hs = L && L.hooks.get(ev);
    if (!hs) return;
    for (const f of hs) { try { f(a); } catch (e) { console.warn('Modden ' + id + ' (' + ev + '):', e); } }
  }

  get any() { return this.mods.size > 0; }
}
