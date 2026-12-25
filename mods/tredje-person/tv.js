/*
 * tredje-person – kliv ur fordonet och gå, kliv in i parkerade fordon (modden fordon), hoppa på tåg
 * som står still eller kör långsamt, och skjut (servern avgör träffarna).
 *
 * Till fots (som moderna tredjepersonsspel): musen styr kameran (pekaren fångas när man kliver ur med F,
 * annars genom att klicka i spelet; Esc släpper den), figuren vänder sig dit kameran tittar, hårkorset i mitten är siktet. W/S framåt/bakåt,
 * A/D i sidled, Shift springa, Mellanslag hoppa, vänsterklick (eller G) skjuta. ←/→ vrider kameran utan mus.
 * Vapen: 1 pistol, 2 bazooka, 3 granat (Q eller mushjulet byter). Raketer och granater spränger hus och fordon.
 * F kliver ur och in (i fordonet eller ett parkerat fordon, eller på/av ett tåg).
 * Mobilen: styrspak och knappar (kontroll.js).
 */
export default function (game) {
  const { THREE, scene, camera, terrain, renderer } = game;
  const WALK = 1.8, RUN = 5.5, BACK = 1.6, STRAFE = 1.7, TURN = 2.2, SENS = 0.0022, JUMP = 4.6, G = 9.81;
  // Fallskärm: fritt fall högst ~200 km/h, under skärmen sjunker man 5 m/s och glider framåt (W fortare, S långsammare)
  const FALL_MAX = 55, CHUTE_VY = 5, GLIDE = 6, CHUTE_MIN = 8;
  const TRAIN_MAX = 2.8;                 // m/s: på och av tåget bara under ~10 km/h
  const fordon = () => game.mod('fordon');

  // --- Figuren: lådor med inbakat ljus (som spelets modeller), lemmar som pendlar ---------------
  const SUN = new THREE.Vector3(0.35, 0.85, 0.4).normalize();
  function box(w, h, d, col, y0) {
    const g = new THREE.BoxGeometry(w, h, d).toNonIndexed();
    g.translate(0, y0, 0);
    const n = g.attributes.normal, c = new Float32Array(n.count * 3);
    for (let i = 0; i < n.count; i++) {
      const s = 0.42 + 0.48 * Math.max(0, n.getX(i) * SUN.x + n.getY(i) * SUN.y + n.getZ(i) * SUN.z) + 0.1 * (0.5 + 0.5 * n.getY(i));
      c[i * 3] = col[0] * s; c[i * 3 + 1] = col[1] * s; c[i * 3 + 2] = col[2] * s;
    }
    g.setAttribute('color', new THREE.BufferAttribute(c, 3));
    g.deleteAttribute('normal'); g.deleteAttribute('uv');
    return g;
  }
  const mat = new THREE.MeshBasicMaterial({ vertexColors: true });
  const SHIRTS = [[0.8, 0.2, 0.15], [0.15, 0.5, 0.3], [0.2, 0.35, 0.8], [0.9, 0.65, 0.1], [0.55, 0.25, 0.7], [0.1, 0.6, 0.7], [0.9, 0.9, 0.9]];
  const SKIN = [0.93, 0.76, 0.62], PANTS = [0.18, 0.2, 0.28], SHOE = [0.08, 0.08, 0.08], HAIR = [0.25, 0.17, 0.1], GUN = [0.1, 0.1, 0.11];
  const OLIVE = [0.3, 0.34, 0.2], NADE_C = [0.22, 0.3, 0.16];
  // Vilket vapen som syns: gun = 1 pistol, 2 bazooka, 3 granat (true från äldre versioner = pistol)
  const showWeapon = (u, gun) => { u.gun.visible = !!gun; const n = gun === true ? 1 : gun | 0; if (u.wpn) u.wpn.forEach((w, i) => { w.visible = i + 1 === n; }); };
  // Fallskärmen: en välvd kupol i två färger med linor ned till axlarna
  function makeChute() {
    const g = new THREE.Group();
    const cols = [0xe8452c, 0xf2f2f2];
    for (let i = 0; i < 8; i++) {
      const geo = new THREE.SphereGeometry(3.4, 4, 6, i * Math.PI / 4, Math.PI / 4, 0, Math.PI / 2.4);
      const m = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ color: cols[i % 2], emissive: cols[i % 2], emissiveIntensity: 0.3, side: THREE.DoubleSide }));
      g.add(m);
    }
    g.children.forEach((m) => { m.scale.y = 0.5; m.position.y = 4.2; });
    const pts = [], R = 3.4 * Math.sin(Math.PI / 2.4), Y = 4.2 + 3.4 * Math.cos(Math.PI / 2.4) * 0.5;
    for (let i = 0; i < 8; i++) {
      const a = i * Math.PI / 4;
      pts.push(new THREE.Vector3(Math.sin(a) * R, Y, Math.cos(a) * R), new THREE.Vector3((i < 4 ? 0.22 : -0.22), 1.55, 0));
    }
    g.add(new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: 0x333333 })));
    g.visible = false;
    return g;
  }
  function chuteOf(ch) { if (!ch.userData.chute) { ch.userData.chute = makeChute(); ch.add(ch.userData.chute); } return ch.userData.chute; }

  function makeChar(colorIdx) {
    const shirt = SHIRTS[colorIdx % SHIRTS.length];
    const root = new THREE.Group(), fig = new THREE.Group();
    root.add(fig);
    const part = (geo, x, y, z) => { const m = new THREE.Mesh(geo, mat); m.position.set(x, y, z); fig.add(m); return m; };
    const leg = () => { const g = box(0.17, 0.8, 0.2, PANTS, -0.4); const s = box(0.18, 0.1, 0.27, SHOE, -0.82); s.translate(0, 0, -0.03); return mergeTwo(g, s); };
    const legs = [part(leg(), -0.11, 0.9, 0), part(leg(), 0.11, 0.9, 0)];
    part(box(0.46, 0.62, 0.26, shirt, 0.31), 0, 0.9, 0);                          // bål
    part(mergeTwo(box(0.24, 0.26, 0.24, SKIN, 0.13), box(0.25, 0.08, 0.25, HAIR, 0.27)), 0, 1.55, 0);   // huvud
    const arm = () => mergeTwo(box(0.12, 0.5, 0.13, shirt, -0.25), box(0.1, 0.12, 0.11, SKIN, -0.56));
    const arms = [part(arm(), -0.3, 1.48, 0), part(arm(), 0.3, 1.48, 0)];
    // Vapnen i handen (ett syns åt gången): pistol, bazooka (rör över axeln), granat
    const gun = new THREE.Group();
    const wpn = [
      new THREE.Mesh(mergeTwo(box(0.06, 0.1, 0.38, GUN, 0), box(0.05, 0.14, 0.06, GUN, -0.1)), mat),
      new THREE.Mesh(mergeTwo(box(0.15, 0.15, 1.15, OLIVE, 0.12), box(0.06, 0.16, 0.08, GUN, -0.06)), mat),
      new THREE.Mesh(box(0.1, 0.12, 0.1, NADE_C, 0), mat),
    ];
    wpn[1].position.z = 0.1;
    for (const w of wpn) gun.add(w);
    gun.position.set(0, -0.6, -0.12); gun.rotation.x = Math.PI / 2;
    arms[1].add(gun);
    root.userData = { legs, arms, gun, wpn, phase: 0, fig, colorIdx };
    root.traverse((o) => { o.frustumCulled = false; });
    if (human) upgrade(root); else waiting.add(root);
    return root;
  }

  // --- Animerad figur ("Animated Human" av Quaternius, CC0) -----------------------------------------
  // Laddas i bakgrunden; lådgubben ovan syns tills den är klar (eller om den inte går att ladda).
  let human = null;
  const waiting = new Set();
  const SHIRT_SRC = [115 / 255, 167 / 255, 196 / 255];
  if (game.addon) (async () => {
    try {
      const [{ GLTFLoader }, SU] = await Promise.all([game.addon('loaders/GLTFLoader.js'), game.addon('utils/SkeletonUtils.js')]);
      const g = await new GLTFLoader().loadAsync(game.url + 'human.glb');
      human = { g, SU };
      for (const r of waiting) upgrade(r);
      waiting.clear();
    } catch (e) { console.warn('tredje-person: figuren kunde inte laddas', e); }
  })();
  const _q = new THREE.Quaternion(), _q2 = new THREE.Quaternion(), _cv = new THREE.Vector3(), _d = new THREE.Vector3(), UP = new THREE.Vector3(0, 1, 0);
  function upgrade(root) {
    const u = root.userData, shirt = SHIRTS[u.colorIdx % SHIRTS.length];
    const m = human.SU.clone(human.g.scene);
    m.updateMatrixWorld(true);
    const nm = new THREE.Matrix3();
    m.traverse((o) => {
      o.frustumCulled = false;
      if (!o.isMesh) return;
      // Egen färgkopia: tröjan i spelarens färg, ljuset inbakat som i spelets övriga modeller
      o.geometry = o.geometry.clone();
      const c = o.geometry.attributes.color, n = o.geometry.attributes.normal;
      nm.getNormalMatrix(o.matrixWorld);
      for (let i = 0; i < c.count; i++) {
        let r = c.getX(i), gg = c.getY(i), b = c.getZ(i);
        if (Math.abs(r - SHIRT_SRC[0]) + Math.abs(gg - SHIRT_SRC[1]) + Math.abs(b - SHIRT_SRC[2]) < 0.03) [r, gg, b] = shirt;
        _cv.fromBufferAttribute(n, i).applyMatrix3(nm).normalize();
        const sh = 0.5 + 0.42 * Math.max(0, _cv.dot(SUN)) + 0.08 * (0.5 + 0.5 * _cv.y);
        c.setXYZ(i, r * sh, gg * sh, b * sh);
      }
      o.material = mat;
    });
    m.scale.setScalar(0.01); m.rotation.y = Math.PI;   // modellen är i cm och tittar åt +z
    const mixer = new THREE.AnimationMixer(m), acts = {};
    for (const a of human.g.animations) acts[a.name] = mixer.clipAction(a);
    if (acts.jump) { acts.jump.setLoop(THREE.LoopOnce); acts.jump.clampWhenFinished = true; }
    u.fig.visible = false;
    root.add(m);
    root.add(u.gun);
    u.anim = { mixer, acts, cur: null, arm: m.getObjectByName('RightArm'), fore: m.getObjectByName('RightForeArm'), hand: m.getObjectByName('RightHand') };
  }
  function play(A, name, ts) {
    const a = A.acts[name];
    if (!a) return;
    a.timeScale = ts;
    if (A.cur === a) return;
    a.reset().play();
    if (A.cur) a.crossFadeFrom(A.cur, 0.2, false);
    A.cur = a;
  }
  function mergeTwo(a, b) {
    const g = new THREE.BufferGeometry();
    for (const n of ['position', 'color']) {
      const A = a.attributes[n].array, B = b.attributes[n].array, arr = new Float32Array(A.length + B.length);
      arr.set(A); arr.set(B, A.length);
      g.setAttribute(n, new THREE.BufferAttribute(arr, 3));
    }
    return g;
  }
  // Gång: benen och armarna pendlar efter farten; i luften böjda ben; med vapen pekar höger arm framåt
  function animate(ch, speed, dt, air, gun, pitch) {
    if (ch.userData.anim) return animateModel(ch, speed, dt, air, gun, pitch || 0);
    const u = ch.userData, a = Math.min(1, Math.abs(speed) / 2) * (Math.abs(speed) > 3 ? 0.9 : 0.55);
    u.phase += dt * (2 + Math.abs(speed) * 1.6) * Math.sign(speed || 1);
    const s = Math.sin(u.phase) * a;
    u.legs[0].rotation.x = air ? -0.6 : s; u.legs[1].rotation.x = air ? 0.3 : -s;
    u.arms[0].rotation.x = -s * 0.8;
    u.arms[1].rotation.x = gun ? -Math.PI / 2 + 0.1 - (pitch || 0) : s * 0.8;
    showWeapon(u, gun);
  }

  // Animerad figur: stå, gå (även baklänges), spring, hopp; med vapen pekar höger arm dit man siktar
  function animateModel(ch, speed, dt, air, gun, pitch) {
    const u = ch.userData, A = u.anim, sp = Math.abs(speed);
    if (air) play(A, 'jump', 1.2);
    else if (sp < 0.3) play(A, 'idle', 1);
    else if (sp < 3.2) play(A, 'walk', Math.max(0.5, sp / 1.6) * Math.sign(speed));
    else play(A, 'run', sp / 5.5);
    A.mixer.update(dt);
    showWeapon(u, gun);
    if (!gun || !A.arm) return;
    ch.updateMatrixWorld(true);
    // Armen rakt mot siktet: riktningen framåt (−z) lutad med pitch, i världen
    _d.set(0, Math.sin(pitch), -Math.cos(pitch)).applyQuaternion(ch.getWorldQuaternion(_q2)).normalize();
    A.arm.parent.getWorldQuaternion(_q).invert();
    A.arm.quaternion.setFromUnitVectors(UP, _d).premultiply(_q);
    if (A.fore) A.fore.quaternion.identity();
    if (A.hand) A.hand.quaternion.identity();
    A.arm.updateMatrixWorld(true);
    // Vapnet i handen
    (A.hand || A.arm).getWorldPosition(_cv);
    ch.worldToLocal(_cv);
    u.gun.position.copy(_cv);
    u.gun.rotation.set(pitch, 0, 0);
  }

  // --- Eget läge -----------------------------------------------------------------------------------
  const me = { on: false, pos: new THREE.Vector3(), yaw: 0, v: 0, vy: 0, fx: 0, fz: 0, hurtT: 0, air: false, train: null, gun: 1, sentT: 0, camYaw: 0, pitch: 0, wx: 0, wz: 0, chute: false };
  const myColor = () => Math.abs(game.playerId | 0);
  let body = null, quiet = false;
  const keys = new Set();
  let joy = { x: 0, y: 0, t: 0 }, jumpReq = false;
  const fwdOf = (yaw) => ({ x: -Math.sin(yaw), z: -Math.cos(yaw) });
  const vehYaw = () => {
    const v = game.vehicle;
    if (game.kind === 'car') return v.heading;                            // bilens heading = yaw
    if (game.kind === 'heli') return v.yaw;
    const f = new THREE.Vector3(0, 0, -1).applyQuaternion(v.q); return Math.atan2(-f.x, -f.z);
  };
  const vehSpeed = () => { const v = game.vehicle; return v.speed ? v.speed() : 0; };
  const vehVel = () => {
    const v = game.vehicle;
    if (game.kind === 'car') return { x: v.vx || 0, y: v.vy || 0, z: v.vz || 0 };
    return v.vel ? { x: v.vel.x, y: v.vel.y, z: v.vel.z } : { x: 0, y: 0, z: 0 };
  };

  // Fallskada: hur hårt man tar i marken (eller en vägg). Lodrät fart räknas fullt, vågrät till 70 %
  // (man rullar). Under ~7 m/s klarar man sig, sedan ökar skadan snabbt: 5 m fall ≈ 20, 100 km/h ur en
  // bil ≈ 90, 25 m fall eller 120 km/h dödar. Servern drar av hälsan (och avgör om man dör).
  function impact(vy, vh) {
    const I = Math.hypot(vy, 0.7 * vh);
    if (I < 7) return;
    const n = Math.min(100, Math.round((I - 7) * 7.5));
    if (n < 1) return;
    game.send({ t: 'fall', n });
    game.showMsg('', n >= 60 ? 'Aj! Det där gjorde riktigt ont' : 'Aj!');
    me.hurtT = 0.6;
  }

  function exitVehicle() {
    if (game.state !== 'play' || !['car', 'plane', 'heli'].includes(game.kind)) return;
    if (game.wrecked) return;
    const v = game.vehicle;
    // Man kan hoppa ur i vilken fart som helst – man får fordonets fart med sig och tar skada när man landar
    const yaw = vehYaw(), side = game.kind === 'plane' ? 7 : game.kind === 'heli' ? 3 : 1.9, vel = vehVel();
    // vänster sida (förarsidan): höger = (cos yaw, −sin yaw)
    me.pos.set(v.pos.x + Math.cos(yaw) * side * -1, 0, v.pos.z - Math.sin(yaw) * side * -1);
    const g = groundAt(me.pos.x, me.pos.z, v.pos.y + 2);
    me.pos.y = Math.max(g ?? -1e9, v.pos.y + (game.kind === 'car' ? 0 : 0.3));
    if (g == null) me.pos.y = v.pos.y;
    me.yaw = yaw; me.camYaw = yaw; me.pitch = -0.1; me.v = 0; me.wx = me.wz = 0; me.train = null;
    me.fx = vel.x; me.fz = vel.z; me.vy = vel.y;
    me.air = g == null || me.pos.y > g + 0.6 || Math.hypot(vel.x, vel.z) > 3;
    me.chute = false;
    if (g != null && me.pos.y - g > 30) game.showMsg('', 'Hoppade ut! Mellanslag = fallskärm');
    else if (vehSpeed() > 3) game.showMsg('', 'Hoppade ut!');
    setOn(true);
  }

  function setOn(on) {
    me.on = on;
    if (on) {
      if (!body) { body = makeChar(myColor()); scene.add(body); }
      body.visible = true;
      game.setFocus(me.pos, -me.yaw);
    } else {
      if (body) body.visible = false;
      game.setFocus(null);
      game.send({ t: 'off' });
    }
    game.sendControl({ foot: on, weapon: me.gun, icon: WEAPONS[me.gun - 1].icon });
    updateHud();
    if (!on) { mouseHold = false; clearInterval(fireTimer); if (locked()) document.exitPointerLock(); }
    onLock();
  }

  // Kliv in: det egna fordonet, ett parkerat fordon eller ett tåg som står (nästan) still
  function enter() {
    const v = game.vehicle, P = me.pos;
    if (me.train) { leaveTrain(); return; }
    // Det fordon man står närmast (avstånd i förhållande till fordonets storlek) – det egna eller ett parkerat
    const reach = { car: 4, heli: 6, plane: 10 }[game.kind] || 4;
    const dOwn = Math.hypot(v.pos.x - P.x, v.pos.z - P.z) / (reach + 1.5);
    const own = !game.wrecked && vehSpeed() < 3 && dOwn < 1 && Math.abs(v.pos.y - P.y) < 4;
    const F = fordon();
    let best = null, bd = own ? dOwn : Infinity;
    if (F) {
      for (const o of F.parkedNear(P.x, P.z, 14)) {
        const r = o.kind === 'car' ? 4 : o.kind === 'heli' ? 6 : o.kind === 'plane' ? 8 : 14;
        const d = Math.hypot(o.x - P.x, o.z - P.z) / r;
        if (d < 1 && d < bd) { bd = d; best = o; }
      }
    }
    if (own && !best) { setOn(false); return; }
    if (F) {
      if (best) {
        // Det gamla fordonet blir parkerat där det står, det nya tas från parkeringen
        if (!game.wrecked) F.park(game.kind === 'plane' ? (game.settings.planeMode === 'slow' ? 'plane' : 'jet') : game.kind, v.pos.x, v.pos.z, vehYaw(), game.kind === 'car' ? F.playerCar : 0);
        F.take(best.id);
        if (best.kind === 'car' && F.drive) F.drive(best.variant);
        quiet = true;
        const kind = best.kind === 'jet' ? 'plane' : best.kind;
        if (best.kind === 'jet' && game.settings.planeMode === 'slow') game.setSetting('planeMode', 'jet');
        if (best.kind === 'plane') game.setSetting('planeMode', 'slow');
        if (kind !== game.kind) game.setSetting('vehicle', kind);
        game.respawn({ x: best.x, y: best.y, z: best.z, hdg: -best.yaw, ground: true });
        quiet = false;
        setOn(false);
        return;
      }
    }
    if (boardTrain()) return;
    game.showMsg('', 'Inget fordon här');
  }

  // --- Tåg -------------------------------------------------------------------------------------
  const _v = new THREE.Vector3();
  function boardTrain() {
    const live = game.live;
    if (!live || !live.trains) return false;
    for (const o of live.trains.values()) {
      if (!o.shown || !o.group || (o.v || 0) > TRAIN_MAX) continue;
      for (const m of o.group.children) {
        m.updateMatrixWorld();
        _v.copy(me.pos); m.worldToLocal(_v);
        if (Math.abs(_v.x) < 3.2 && Math.abs(_v.z) < 12.5 && _v.y > -2 && _v.y < 4) {
          me.train = { o, m, local: new THREE.Vector3(Math.max(-0.8, Math.min(0.8, _v.x)), 1.1, Math.max(-10, Math.min(10, _v.z))), dyaw: me.yaw - m.rotation.y };
          game.showMsg('', 'På tåget – F för att kliva av');
          return true;
        }
      }
    }
    return false;
  }
  function leaveTrain() {
    const t = me.train;
    if ((t.o.v || 0) > TRAIN_MAX) { game.showMsg('', 'Vänta tills tåget stannar'); return; }
    const m = t.m, side = t.local.x >= 0 ? 1 : -1;
    _v.set(side * 3.4, 0, t.local.z); m.localToWorld(_v);
    me.pos.set(_v.x, groundAt(_v.x, _v.z, _v.y + 1) ?? _v.y, _v.z);
    me.train = null; me.v = 0; me.vy = 0; me.fx = me.fz = 0;
  }

  // --- Mark och hus ----------------------------------------------------------------------------
  function groundAt(x, z, y) {
    let g = terrain.surfaceAt ? terrain.surfaceAt(x, z, y) : terrain.heightAt(x, z);
    const b = game.world && game.world.buildingAt ? game.world.buildingAt(x, z, y) : null;
    if (b != null && b <= y + 0.7 && (g == null || b > g)) g = b;       // på ett tak
    return g;
  }

  function step(dt) {
    // Kameran: ←/→ vrider den (utan mus), musen vrider den när pekaren är fångad (se nedan)
    const turnK = (has('ArrowRight') ? 1 : 0) - (has('ArrowLeft') ? 1 : 0);
    me.camYaw -= turnK * TURN * dt;
    if (me.train) {
      const t = me.train;
      if (!t.o.shown || !t.m.parent) { me.train = null; }
      else {
        t.m.updateMatrixWorld();
        _v.copy(t.local); t.m.localToWorld(_v);
        me.pos.copy(_v); me.yaw = me.camYaw; me.v = 0; me.wx = me.wz = 0; me.air = false;
        return;
      }
    }
    // Rörelse i förhållande till kameran: W/S framåt/bakåt, A/D i sidled. Figuren tittar dit kameran tittar.
    // Mobilens spak: framåt/bakåt och sväng (där finns ingen mus för kameran).
    let fw = (has('KeyW', 'ArrowUp') ? 1 : 0) - (has('KeyS', 'ArrowDown') ? 1 : 0);
    let sd = (has('KeyD') ? 1 : 0) - (has('KeyA') ? 1 : 0);
    if (!fw && !sd && (joy.x || joy.y)) { fw = joy.y; me.camYaw -= joy.x * TURN * dt; }
    const run = has('ShiftLeft', 'ShiftRight') || Math.hypot(joy.x, joy.y) > 0.85;
    let d = me.camYaw - me.yaw; d = Math.atan2(Math.sin(d), Math.cos(d));
    me.yaw += d * Math.min(1, dt * 14);
    const water = terrain.isWaterAt && terrain.isWaterAt(me.pos.x, me.pos.z);
    const f = fwdOf(me.camYaw), rx = -f.z, rz = f.x;                       // höger = (−fz, fx)
    let sp = fw > 0 ? (run ? RUN : WALK) : fw < 0 ? BACK : (run ? Math.max(STRAFE, RUN * 0.7) : STRAFE);
    if (water) sp *= 0.4;
    let tx = f.x * fw + rx * sd, tz = f.z * fw + rz * sd;
    const tl = Math.hypot(tx, tz);
    if (tl > 1) { tx /= tl; tz /= tl; }
    tx *= sp; tz *= sp;
    // Fart från fordonet man hoppat ur: luftmotstånd i luften, man rullar/glider av på marken
    let fh = Math.hypot(me.fx, me.fz);
    if (fh > 0) {
      const dec = me.chute ? Math.min(fh, (2 + fh * 1.5) * dt) : me.air ? Math.min(fh, 0.004 * fh * fh * dt) : Math.min(fh, (fh > 6 ? 14 : 9) * dt);
      const k = fh > 0.05 ? (fh - dec) / fh : 0;
      me.fx *= k; me.fz *= k; fh *= k;
      if (fh < 0.3) { me.fx = me.fz = 0; fh = 0; }
    }
    if (!me.air && fh < 1.5) {
      const a = 16 * dt;
      me.wx += Math.max(-a, Math.min(a, tx - me.wx)); me.wz += Math.max(-a, Math.min(a, tz - me.wz));
    } else if (me.chute) {
      // Under skärmen: glider dit kameran tittar, W fortare, S nästan stilla, A/D i sidled
      const gl = fw > 0 ? GLIDE * 1.6 : fw < 0 ? GLIDE * 0.3 : GLIDE, a = 4 * dt;
      const gx = f.x * gl + rx * sd * 3, gz = f.z * gl + rz * sd * 3;
      me.wx += Math.max(-a, Math.min(a, gx - me.wx)); me.wz += Math.max(-a, Math.min(a, gz - me.wz));
    }
    // Animationens fart: framåt positiv, bakåt negativ (benen går baklänges)
    const fy = fwdOf(me.yaw);
    me.v = Math.hypot(me.wx, me.wz) * (me.wx * fy.x + me.wz * fy.z < -0.3 ? -1 : 1);
    // Inne i ett hus (kom ur ett fordon där, eller husen laddades runt en): ut till närmaste fria plats
    const now = performance.now();
    if (game.world && game.world.freeSpot && now - freeT > 400) {
      freeT = now;
      const f = game.world.freeSpot(me.pos.x, me.pos.z, me.pos.y);
      if (f) { me.pos.x = f.x; me.pos.z = f.z; me.fx = me.fz = 0; const g0 = groundAt(f.x, f.z, me.pos.y + 2); if (g0 != null) me.pos.y = g0; }
    }
    const nx = me.pos.x + (me.wx + me.fx) * dt, nz = me.pos.z + (me.wz + me.fz) * dt;
    // Hus: väggen stoppar (taket går att stå på om man kommer åt det). I hög fart in i en vägg gör ont.
    const b = game.world && game.world.buildingAt ? game.world.buildingAt(nx, nz, me.pos.y) : null;
    // Vatten: stranden stoppar (står man redan i vattnet går det att ta sig upp på land)
    const wet = game.world && game.world.waterAt ? (x, z) => game.world.waterAt(x, z, me.pos.y + 0.7) : () => false;
    if (b != null && b > me.pos.y + 0.7) { if (fh > 3) impact(0, fh / 0.7); me.wx = me.wz = 0; me.fx = me.fz = 0; }
    else if (wet(nx, nz) && !wet(me.pos.x, me.pos.z)) { me.wx = me.wz = 0; me.fx = me.fz = 0; }
    else { me.pos.x = nx; me.pos.z = nz; }
    const g = groundAt(me.pos.x, me.pos.z, me.pos.y + 0.7);
    if (jumpReq && !me.air) { me.vy = JUMP; me.air = true; }
    else if (jumpReq && me.air && !me.chute) {
      // Mellanslag i luften: fallskärmen (inte för nära marken)
      if (g == null || me.pos.y - g > CHUTE_MIN) { me.chute = true; game.showMsg('', 'Fallskärmen ute – W/S glid, A/D sidled'); }
      else game.showMsg('', 'För lågt för fallskärmen!');
    }
    jumpReq = false;
    if (g == null) return;
    if (me.air || me.pos.y > g + 0.6) {
      me.air = true;
      if (me.chute) me.vy += (-CHUTE_VY - me.vy) * Math.min(1, dt * 2.2);   // skärmen bromsar fallet
      else me.vy = Math.max(-FALL_MAX, me.vy - G * dt);                    // luftmotståndet: högst ~200 km/h
      me.pos.y += me.vy * dt;
      if (me.pos.y <= g) {
        // Under skärmen landar man mjukt (om man inte fortfarande har fart från fordonet)
        if (!me.chute || me.vy < -9 || fh > 10) impact(me.vy, fh);
        me.pos.y = g; me.vy = 0; me.air = false; me.chute = false;
        me.wx *= 0.3; me.wz *= 0.3;
      }
    } else { me.pos.y = g; me.chute = false; }                           // steg upp/ned till marken
  }
  const has = (...c) => c.some((k) => keys.has(k));
  let freeT = 0;

  // --- Skott -----------------------------------------------------------------------------------
  let shotT = 0;
  const _ray = new THREE.Raycaster(), _ndc = new THREE.Vector2();
  // Strålen från kameran genom hårkorset, mot andra figurer, hus och mark (≤ 250 m)
  // Fordonens träffytor: lådor i modellens egna mått (models.js: framåt = −z, y från modellens origo) som
  // följer formen – kaross, vingar, stjärt, medar. Rotorer och propellrar har ingen träffyta.
  // [x0, x1, y0, y1, z0, z1]; LIFT = hur högt över marken origo sitter på ett parkerat fordon.
  const HB = {
    car: [[-0.86, 0.86, 0, 1.41, -2.14, 2.09]],
    plane: [[-0.72, 0.72, -0.7, 1.0, -3.6, 1.2], [-0.45, 0.45, -0.3, 0.7, 1.2, 6.0], [-5.25, 5.25, -0.55, 0, -0.9, 1.3],
      [-1.95, 1.95, 0.2, 0.45, 4.6, 5.8], [-0.12, 0.12, 0.2, 2.0, 4.3, 6.0], [-1.45, 1.45, -1.6, -0.6, -2.9, 0.45]],
    heli: [[-0.88, 0.88, 0.5, 2.6, -2.85, 1.5], [-0.55, 0.55, 2.2, 2.95, -0.7, 2.0], [-0.36, 0.36, 1.55, 2.35, 1.3, 6.0],
      [-0.12, 0.12, 1.2, 3.2, 5.1, 6.1], [-0.85, 0.85, 1.88, 2.02, 4.95, 5.6], [-0.96, 0.96, 0, 0.9, -2.0, 1.4]],
    jet: [[-2.05, 2.05, -2.0, 2.05, -18.8, 19.2], [-6, 6, -1.3, 0.2, -3.2, 4.0], [-17, 17, -1.2, 0.2, -0.2, 6.2],
      [-6.7, -4.9, -3.2, -1.0, -6.6, -2], [4.9, 6.7, -3.2, -1.0, -6.6, -2], [-6.4, 6.4, 1.0, 1.6, 12.6, 17.2], [-0.45, 0.45, 1.5, 8.6, 10.8, 19.2]],
  };
  const LIFT = { car: 0, plane: 1.6, heli: 0, jet: 3.7 };
  const _qi = new THREE.Quaternion(), _lo = new THREE.Vector3(), _ld = new THREE.Vector3(), _Y = new THREE.Vector3(0, 1, 0);
  // Fordonets rotation: kvaternion, eller en vinkel (parkerade fordon står plant)
  const invRot = (rot) => (typeof rot === 'number' ? _qi.setFromAxisAngle(_Y, rot) : _qi.copy(rot)).invert();
  // Strålen O + D·t mot fordonet med origo P: avståndet t till första träffen (≤ maxT), annars null
  function rayVehicle(kind, P, rot, O, D, maxT) {
    const boxes = HB[kind];
    if (!boxes) return null;
    // Grov sållning: ett klot runt hela fordonet
    const R = kind === 'jet' ? 24 : kind === 'plane' ? 7 : kind === 'heli' ? 6.5 : 2.5;
    _v.set(P.x - O.x, P.y - O.y, P.z - O.z);
    const tc = _v.dot(D);
    if (tc < -R || tc > maxT + R || _v.lengthSq() - tc * tc > R * R) return null;
    invRot(rot);
    _lo.set(O.x - P.x, O.y - P.y, O.z - P.z).applyQuaternion(_qi);
    _ld.copy(D).applyQuaternion(_qi);
    let best = null;
    for (const b of boxes) {
      let t0 = 0, t1 = maxT;
      for (let a = 0; a < 3 && t0 <= t1; a++) {
        const o = a === 0 ? _lo.x : a === 1 ? _lo.y : _lo.z, d = a === 0 ? _ld.x : a === 1 ? _ld.y : _ld.z;
        const lo = b[a * 2], hi = b[a * 2 + 1];
        if (Math.abs(d) < 1e-9) { if (o < lo || o > hi) t0 = Infinity; continue; }
        let ta = (lo - o) / d, tb = (hi - o) / d;
        if (ta > tb) { const s = ta; ta = tb; tb = s; }
        if (ta > t0) t0 = ta;
        if (tb < t1) t1 = tb;
      }
      if (t0 <= t1 && (best == null || t0 < best)) best = t0;
    }
    return best;
  }
  // Ligger punkten (med marginal pad) i fordonet?
  function inVehicle(kind, P, rot, x, y, z, pad) {
    const boxes = HB[kind];
    if (!boxes || Math.hypot(x - P.x, z - P.z) > (kind === 'jet' ? 24 : 8)) return false;
    _lo.set(x - P.x, y - P.y, z - P.z).applyQuaternion(invRot(rot));
    for (const b of boxes) if (_lo.x > b[0] - pad && _lo.x < b[1] + pad && _lo.y > b[2] - pad && _lo.y < b[3] + pad && _lo.z > b[4] - pad && _lo.z < b[5] + pad) return true;
    return false;
  }
  const _pp = new THREE.Vector3();
  const parkedOrigin = (c) => _pp.set(c.x, (c.y || 0) + (LIFT[c.kind] || 0), c.z);
  // Parkerade fordon längs en stråle O + D·t
  function carOnRay(O, D, maxT) {
    const F = F_();
    let best = { t: maxT, car: null };
    if (!F) return best;
    for (const c of F.parkedNear(O.x, O.z, maxT + 25)) {
      const t = rayVehicle(c.kind, parkedOrigin(c), c.yaw || 0, O, D, best.t);
      if (t != null && t > 0.3 && t < best.t) best = { t, car: c };
    }
    return best;
  }
  // Ett parkerat fordon i punkten (x, y, z)?
  function parkedAt(x, y, z, pad) {
    const F = F_();
    if (!F) return null;
    for (const c of F.parkedNear(x, z, 24)) if (inVehicle(c.kind, parkedOrigin(c), c.yaw || 0, x, y, z, pad)) return c;
    return null;
  }
  // Andra spelares fordon längs strålen (för siktet)
  function playerVehicleOnRay(O, D, maxT) {
    let best = maxT;
    if (game.vehicles) for (const o of game.vehicles()) { const t = rayVehicle(o.kind, o.pos, o.q, O, D, best); if (t != null && t > 0.3 && t < best) best = t; }
    // Det egna fordonet man klivit ur
    if (me.on && game.vehicle && game.vehicleQ) { const t = rayVehicle(game.kind, game.vehicle.pos, game.vehicleQ, O, D, best); if (t != null && t > 0.3 && t < best) best = t; }
    return best;
  }
  // Var tar ett skott från o i riktning dir stopp: hus, mark eller parkerat fordon
  function shotStop(o, dir) {
    const c = carOnRay(o, dir, 250);
    let t = c.t;
    for (let s = 0.5; s < t; s += s < 30 ? 0.5 : 2) {
      const x = o.x + dir.x * s, y = o.y + dir.y * s, z = o.z + dir.z * s;
      const g = groundAt(x, z, y), b = game.world && game.world.buildingAt ? game.world.buildingAt(x, z, y) : null;
      if ((g != null && y <= g) || (b != null && y <= b)) return { t: s, car: null };
    }
    return c;
  }
  // Pistolskott i ett parkerat fordon: gnistor, och efter några träffar brinner det
  const carHits = new Map();
  function shotCar(o, dir, st) {
    if (!st.car) return;
    const x = o.x + dir.x * st.t, y = o.y + dir.y * st.t, z = o.z + dir.z * st.t;
    puff(x, y, z, 0.35, 0.5);
    const n = (carHits.get(st.car.id) || 0) + 1;
    if (n < CAR_SHOTS) { carHits.set(st.car.id, n); return; }
    carHits.delete(st.car.id);
    const F = F_();
    if (F && F.blast) F.blast(st.car.x, st.car.z, 1, 1);
  }
  // Punkten i hårkorset (mitt på skärmen)
  function aimPoint() {
    _ndc.set(0, 0);
    _ray.setFromCamera(_ndc, camera);
    const O = _ray.ray.origin, D = _ray.ray.direction;
    let best = 250;
    for (const o of others.values()) {                                  // figurer: ett klot runt bålen
      _v.set(o.pos.x - O.x, o.pos.y + 1.1 - O.y, o.pos.z - O.z);
      const t = _v.dot(D);
      if (t > 0 && t < best && _v.lengthSq() - t * t < 0.7 * 0.7) best = t;
    }
    best = Math.min(best, carOnRay(O, D, best).t, playerVehicleOnRay(O, D, best));
    // Mark och hus: stega längs strålen (grovt långt bort, finare nära)
    for (let t = 1; t < best; t += t < 30 ? 0.5 : 2) {
      const x = O.x + D.x * t, y = O.y + D.y * t, z = O.z + D.z * t;
      const g = groundAt(x, z, y);
      const b = game.world && game.world.buildingAt ? game.world.buildingAt(x, z, y) : null;
      if ((g != null && y <= g) || (b != null && y <= b)) { best = t; break; }
    }
    return O.clone().addScaledVector(D, best);
  }
  function shoot(target) {
    const now = performance.now();
    if (!me.on || now - shotT < 220) return;
    shotT = now;
    const o = new THREE.Vector3(me.pos.x, me.pos.y + 1.4, me.pos.z), f = fwdOf(me.yaw);
    const dir = new THREE.Vector3(f.x, 0, f.z);
    if (target) {
      // Rakt från vapnet mot punkten i hårkorset
      dir.copy(target).sub(o);
      if (dir.lengthSq() < 0.01) return;
      dir.normalize();
      const st = shotStop(o, dir), ll = game.toLatLon(o);
      game.send({ t: 'shoot', lat: ll.lat, lon: ll.lon, alt: o.y, dx: dir.x, dy: dir.y, dz: dir.z, max: st.t });
      shotCar(o, dir, st);
      return;
    }
    // Siktet: närmaste figur inom 12° framåt (höjden och sidan rättas mot den)
    let best = null, bc = Math.cos(12 * Math.PI / 180);
    for (const r of others.values()) {
      _v.set(r.pos.x - o.x, r.pos.y + 1.1 - o.y, r.pos.z - o.z);
      const L = _v.length();
      if (L > 200 || L < 0.5) continue;
      const c = (_v.x * f.x + _v.z * f.z) / Math.hypot(_v.x, _v.z);
      if (c > bc) { bc = c; best = _v.clone().divideScalar(L); }
    }
    if (best) dir.copy(best);
    const st = shotStop(o, dir), ll = game.toLatLon(o);
    game.send({ t: 'shoot', lat: ll.lat, lon: ll.lon, alt: o.y, dx: dir.x, dy: dir.y, dz: dir.z, max: st.t });
    shotCar(o, dir, st);
  }
  const tracers = [];
  const trMat = [new THREE.LineBasicMaterial({ color: 0xffe08a, transparent: true, opacity: 0.9 }), new THREE.LineBasicMaterial({ color: 0xff4030, transparent: true, opacity: 0.9 })];
  function showShot(d) {
    const p = game.toWorld(d.lat, d.lon, d.alt), len = Math.max(1, d.len || 250);
    const g = new THREE.BufferGeometry().setFromPoints([p, p.clone().add(new THREE.Vector3(d.dx, d.dy, d.dz).multiplyScalar(len))]);
    const l = new THREE.Line(g, trMat[d.hit ? 1 : 0]);
    l.frustumCulled = false;
    scene.add(l);
    tracers.push({ l, t: performance.now() });
    const r = others.get(d.id);
    if (r) r.fireT = performance.now();
    if (d.id === game.playerId && d.hit) game.showMsg('', 'Träff!');
  }

  // --- Vapen: pistol, bazooka och granat --------------------------------------------------------
  // Bazookans raket och granaten flygs i spelet (marken och husen finns bara här). Den som sköt säger till
  // servern var de small; servern kollar att det stämmer med avfyrningen och avgör skadan. Hus och
  // parkerade fordon i närheten sprängs (för alla).
  const WEAPONS = [
    { name: 'Pistol', icon: '🔫' },
    { name: 'Bazooka', icon: '🚀', reload: 1400 },
    { name: 'Granat', icon: '💣', reload: 900 },
  ];
  const ROCKET_V = 75, NADE_V = 17, ROCKET_LIFE = 6, FUSE = 2.6;
  const CAR_SHOTS = 8;                    // pistolskott innan en parkerad bil brinner
  const BLAST = { rocket: { r: 9, house: 1 }, nade: { r: 7, house: 0.5 } };
  let launchT = 0, seq = 0;
  const projectiles = [];               // { own, id, n, kind, pos, vel, t, mesh }
  const rocketGeo = mergeTwo(box(0.13, 0.13, 0.75, OLIVE, 0), box(0.09, 0.09, 0.12, [1, 0.55, 0.1], 0));
  rocketGeo.translate(0, 0, 0);
  const projMesh = (kind) => {
    const m = new THREE.Mesh(kind === 'rocket' ? rocketGeo : box(0.12, 0.14, 0.12, NADE_C, 0), mat);
    m.frustumCulled = false;
    scene.add(m);
    return m;
  };
  // Rökpuffar bakom raketen (och efter smällar): delat material, växer och försvinner
  const puffMat = new THREE.MeshBasicMaterial({ color: 0x9a9a98, transparent: true, opacity: 0.42, depthWrite: false });
  const puffGeo = new THREE.SphereGeometry(0.5, 6, 4);
  const puffs = [];
  function puff(x, y, z, size, life) {
    if (puffs.length > 160) { const o = puffs.shift(); scene.remove(o.m); }
    const m = new THREE.Mesh(puffGeo, puffMat);
    m.position.set(x, y, z); m.scale.setScalar(size * 0.4); m.frustumCulled = false;
    scene.add(m);
    puffs.push({ m, t: 0, life, size });
  }
  // Vapnet som syns och texten nere i mitten
  const wHud = document.createElement('div');
  wHud.style.cssText = 'position:fixed;left:50%;top:64px;transform:translateX(-50%);pointer-events:none;z-index:20;display:none;color:#fff;font:600 15px system-ui,sans-serif;text-shadow:0 0 3px #000,0 0 3px #000;white-space:nowrap';
  document.body.appendChild(wHud);
  const touch = 'ontouchstart' in window && !matchMedia('(pointer: fine)').matches;
  function updateHud() {
    wHud.style.display = me.on ? 'block' : 'none';
    wHud.textContent = WEAPONS.map((w, i) => (i + 1 === me.gun ? '[' + w.icon + ' ' + w.name + ']' : w.icon)).join('  ') + (touch ? '' : '   · 1 2 3 eller Q byter');
  }
  function setWeapon(n) {
    me.gun = ((n - 1 + WEAPONS.length) % WEAPONS.length) + 1;
    updateHud();
    game.sendControl({ weapon: me.gun, icon: WEAPONS[me.gun - 1].icon });
  }
  // Avfyra det vapen man har framme. target = punkten i hårkorset (mus), annars rakt fram (mobilen)
  function fire(target) {
    if (me.gun === 1) return shoot(target);
    const now = performance.now(), W = WEAPONS[me.gun - 1];
    if (!me.on || now - launchT < W.reload) return;
    launchT = now;
    const kind = me.gun === 2 ? 'rocket' : 'nade';
    const f = fwdOf(me.camYaw), cp = Math.cos(me.pitch);
    const o = new THREE.Vector3(me.pos.x + f.x * 0.6, me.pos.y + 1.5, me.pos.z + f.z * 0.6);
    const dir = target ? target.clone().sub(o) : new THREE.Vector3(f.x * cp, Math.sin(me.pitch) + 0.05, f.z * cp);
    if (dir.lengthSq() < 0.01) dir.set(f.x, 0, f.z);
    dir.normalize();
    let vel;
    if (kind === 'rocket') vel = dir.multiplyScalar(ROCKET_V);
    else if (target && Math.hypot(target.x - o.x, target.z - o.z) < 40) {
      // Kastbåge som landar där man siktar (högst ~40 m bort)
      const D = Math.hypot(target.x - o.x, target.z - o.z), T = Math.min(1.8, Math.max(0.4, D / 13));
      vel = new THREE.Vector3((target.x - o.x) / T, (target.y - o.y) / T + 4.905 * T, (target.z - o.z) / T);
    } else vel = dir.multiplyScalar(NADE_V).add(new THREE.Vector3(me.wx + me.fx, 3.5, me.wz + me.fz));
    const n = ++seq;
    projectiles.push({ own: true, id: game.playerId, n, kind, pos: o, vel, t: 0, mesh: projMesh(kind), start: o.clone() });
    const ll = game.toLatLon(o);
    game.send({ t: 'fire', n, w: kind, lat: ll.lat, lon: ll.lon, alt: o.y, vx: vel.x, vy: vel.y, vz: vel.z });
  }
  // En sträcka a → b: träffar den marken, ett hus, en figur eller ett fordon? Ger andelen (0..1) eller null.
  const F_ = () => fordon();
  function hitAlong(p, a, b) {
    const L = a.distanceTo(b), steps = Math.max(1, Math.ceil(L / 1.5));
    for (let i = 1; i <= steps; i++) {
      const k = i / steps, x = a.x + (b.x - a.x) * k, y = a.y + (b.y - a.y) * k, z = a.z + (b.z - a.z) * k;
      const g = groundAt(x, z, y);
      if (g != null && y <= g) return { k, what: 'ground', g };
      const bt = game.world && game.world.buildingAt ? game.world.buildingAt(x, z, y) : null;
      if (bt != null && y <= bt) return { k, what: 'house' };
      if (p.kind !== 'rocket') {                                         // granaten studsar mot bilar
        if (parkedAt(x, y, z, 0.1)) return { k, what: 'house' };
        continue;
      }
      // Figurer och spelarnas fordon (inte den egna figuren)
      if (me.on && p.id !== game.playerId && Math.hypot(x - me.pos.x, z - me.pos.z) < 0.7 && y > me.pos.y && y < me.pos.y + 1.9) return { k, what: 'body' };
      for (const r of others.values()) if (Math.hypot(x - r.pos.x, z - r.pos.z) < 0.7 && y > r.pos.y && y < r.pos.y + 1.9 && !(r === others.get(p.id) && p.t < 0.3)) return { k, what: 'body' };
      // Raketen träffar fordonets form (lite marginal för raketen själv)
      const v = game.vehicle;
      if (v && (me.on || p.id !== game.playerId) && game.vehicleQ && inVehicle(game.kind, v.pos, game.vehicleQ, x, y, z, 0.15)) {
        // Står man intill fordonet när man skjuter: inte en träff förrän raketen kommit ut ur det
        if (p.t < 0.4 && p.start && inVehicle(game.kind, v.pos, game.vehicleQ, p.start.x, p.start.y, p.start.z, 1.5)) continue;
        return { k, what: 'vehicle' };
      }
      for (const q of plist) if (inVehicle(q.kind, q.pos, q.q, x, y, z, 0.15)) return { k, what: 'vehicle' };
      if (!(p.t < 0.4 && p.start && parkedAt(p.start.x, p.start.y, p.start.z, 1.5)) && parkedAt(x, y, z, 0.15)) return { k, what: 'vehicle' };
    }
    return null;
  }
  let plist = [];
  function stepProjectiles(dt) {
    plist = [];
    if (projectiles.some((p) => p.kind === 'rocket')) {
      if (game.vehicles) plist = game.vehicles();
    }
    for (let i = projectiles.length - 1; i >= 0; i--) {
      const p = projectiles[i];
      p.t += dt;
      const a = p.pos.clone();
      if (p.kind === 'rocket') p.vel.y -= 1.2 * dt;
      else p.vel.y -= 9.81 * dt;
      p.pos.addScaledVector(p.vel, dt);
      let boom = false;
      const h = hitAlong(p, a, p.pos);
      if (h) {
        p.pos.lerpVectors(a, p.pos, h.k);
        if (p.kind === 'rocket') boom = true;
        else if (h.what === 'ground') {                                   // granaten studsar
          p.pos.y = h.g + 0.08; p.vel.y = Math.abs(p.vel.y) * 0.3; p.vel.x *= 0.55; p.vel.z *= 0.55;
          if (p.vel.y < 1) p.vel.y = 0;
        } else { p.pos.copy(a); p.vel.x *= -0.35; p.vel.z *= -0.35; p.vel.y *= 0.5; }
      }
      if (p.kind === 'rocket' ? p.t > ROCKET_LIFE : p.t > FUSE) boom = true;
      p.mesh.position.copy(p.pos);
      if (p.kind === 'rocket') {
        p.mesh.lookAt(p.pos.x + p.vel.x, p.pos.y + p.vel.y, p.pos.z + p.vel.z);
        if ((p.puffT = (p.puffT || 0) + dt) > 0.035) { p.puffT = 0; puff(p.pos.x - p.vel.x * 0.012, p.pos.y - p.vel.y * 0.012, p.pos.z - p.vel.z * 0.012, 0.6, 1.1); }
      } else p.mesh.rotation.x += dt * 9;
      if (boom || p.t > 10) {
        scene.remove(p.mesh);
        projectiles.splice(i, 1);
        if (boom && p.own) detonate(p);
      }
    }
    for (let i = puffs.length - 1; i >= 0; i--) {
      const q = puffs[i];
      q.t += dt;
      if (q.t > q.life) { scene.remove(q.m); puffs.splice(i, 1); continue; }
      q.m.scale.setScalar(q.size * (0.4 + q.t / q.life * 1.6));
      q.m.position.y += dt * 0.8;
    }
  }
  // Egen raket/granat small: hus och parkerade fordon i närheten, och servern avgör skadan
  function detonate(p) {
    const B = BLAST[p.kind], x = p.pos.x, y = p.pos.y, z = p.pos.z;
    const ll = game.toLatLon(p.pos);
    const houses = [];
    if (game.buildings && game.buildings.blastNear) {
      for (const h of game.buildings.blastNear(x, z, y, B.r * 0.6, 3)) {
        // Större hus tål fler träffar: ett vanligt hus 1 raket, ett stort upp till 4
        const need = Math.max(1, Math.min(4, Math.ceil(h.vol / 20000)));
        const hl = game.toLatLon(new THREE.Vector3(h.x, 0, h.z));
        houses.push([h.id, need, hl.lat, hl.lon, Math.round(h.top * 10) / 10, h.d < B.r * 0.3 ? 1 : 0.5]);
      }
    }
    const F = F_();
    if (F && F.blast) F.blast(x, z, B.r * 0.55, 6);
    game.send({ t: 'boom', n: p.n, lat: ll.lat, lon: ll.lon, alt: y, houses });
    for (let k = 0; k < 6; k++) puff(x + (Math.random() - 0.5) * 3, y + Math.random() * 2, z + (Math.random() - 0.5) * 3, 2.2, 2.5);
  }

  // --- Andra spelare till fots ----------------------------------------------------------------
  const others = new Map();   // id -> { ch, pos, to, yaw, s, g, t }
  game.on('server', (d) => {
    if (!d || typeof d !== 'object') return;
    if (d.t === 'p') {
      if (d.id === game.playerId) return;
      let r = others.get(d.id);
      const to = game.toWorld(d.lat, d.lon, d.alt);
      if (!r) { r = { ch: makeChar(Math.abs(d.id | 0)), pos: to.clone(), to, yaw: d.yaw }; scene.add(r.ch); others.set(d.id, r); }
      r.to = to; r.yawTo = d.yaw; r.s = d.s; r.g = d.g; r.c = d.c; r.t = performance.now();
    } else if (d.t === 'off') {
      const r = others.get(d.id);
      if (r) { scene.remove(r.ch); waiting.delete(r.ch); others.delete(d.id); }
    } else if (d.t === 'shot') showShot(d);
    else if (d.t === 'house') game.showMsg('', 'Huset skadat ' + Math.round(d.got / d.need * 100) + ' %');
    else if (d.t === 'fire') {                                          // någon annans raket/granat (syns bara)
      if (d.id === game.playerId || projectiles.length > 40) return;
      const pos = game.toWorld(d.lat, d.lon, d.alt);
      projectiles.push({ own: false, id: d.id, n: d.n, kind: d.w === 'rocket' ? 'rocket' : 'nade', pos, start: pos.clone(), vel: new THREE.Vector3(d.vx, d.vy, d.vz), t: 0, mesh: projMesh(d.w === 'rocket' ? 'rocket' : 'nade') });
    } else if (d.t === 'end') {                                         // den small (servern)
      const i = projectiles.findIndex((p) => p.id === d.id && p.n === d.n);
      if (i >= 0) { scene.remove(projectiles[i].mesh); projectiles.splice(i, 1); }
    } else if (d.t === 'ruin' || d.t === 'ruins') {
      if (game.buildings && game.buildings.setRuin) for (const id of d.ids || []) game.buildings.setRuin(id, true);
    } else if (d.t === 'unruin') { if (game.buildings && game.buildings.setRuin) game.buildings.setRuin(d.id, false); }
  });
  game.send({ t: 'hello' });

  // --- Mus: klick i spelet fångar pekaren (pointer lock), musen styr kameran, vänsterklick skjuter ------
  let mouseHold = false, fireTimer = null;
  const canvas = renderer.domElement;
  const locked = () => document.pointerLockElement === canvas;
  const uiTarget = (e) => e.target && e.target.closest && e.target.closest('button,input,select,textarea,a,label,[role=button],.menu,#menu,#bigmapBox');
  const fireOnce = () => { if (me.on && mouseHold && locked()) fire(aimPoint()); };
  // Fånga pekaren (kräver en användarhandling: klick eller tangenttryck)
  const grab = () => {
    if (locked() || !canvas.requestPointerLock) return;
    try { const r = canvas.requestPointerLock(); if (r && r.catch) r.catch(() => {}); } catch (err) { /* ej tillåtet */ }
  };
  const onDown = (e) => {
    if (!me.on || e.pointerType === 'touch') return;
    if (!locked()) { if (!uiTarget(e)) grab(); return; }
    if (e.button === 0) { mouseHold = true; fireOnce(); clearInterval(fireTimer); fireTimer = setInterval(fireOnce, 230); }
  };
  const onMove = (e) => {
    if (!me.on || !locked()) return;
    me.camYaw -= (e.movementX || 0) * SENS;
    me.pitch = Math.max(-1.2, Math.min(0.9, me.pitch - (e.movementY || 0) * SENS));
  };
  const onUp = (e) => { if (e.button === 0) { mouseHold = false; clearInterval(fireTimer); } };
  const onWheel = (e) => { if (me.on && locked() && Math.abs(e.deltaY) > 0) setWeapon(me.gun + (e.deltaY > 0 ? 1 : -1)); };
  window.addEventListener('wheel', onWheel, { passive: true });
  const onLock = () => { cross.style.display = me.on ? 'block' : 'none'; hint.style.display = me.on && !locked() ? 'block' : 'none'; };
  window.addEventListener('pointerdown', onDown);
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  document.addEventListener('pointerlockchange', onLock);
  // Hårkors i mitten och en rad om att klicka för att styra med musen
  const cross = document.createElement('div');
  cross.style.cssText = 'position:fixed;left:50%;top:50%;width:22px;height:22px;margin:-11px 0 0 -11px;pointer-events:none;z-index:20;display:none;' +
    'background:radial-gradient(circle,#fff 0 1.5px,transparent 2px),linear-gradient(#fff,#fff) 50% 0/2px 6px no-repeat,linear-gradient(#fff,#fff) 50% 100%/2px 6px no-repeat,' +
    'linear-gradient(#fff,#fff) 0 50%/6px 2px no-repeat,linear-gradient(#fff,#fff) 100% 50%/6px 2px no-repeat;filter:drop-shadow(0 0 1px #000) drop-shadow(0 0 1px #000)';
  const hint = document.createElement('div');
  hint.textContent = 'Klicka för att styra med musen · Esc släpper';
  hint.style.cssText = 'position:fixed;left:50%;top:calc(50% + 28px);transform:translateX(-50%);pointer-events:none;z-index:20;display:none;color:#fff;font:600 14px system-ui,sans-serif;text-shadow:0 0 3px #000,0 0 3px #000';
  document.body.appendChild(cross); document.body.appendChild(hint);

  // Fordonet byts bara genom att gå till ett annat (inte i inställningarna) – annars vore modden meningslös
  const LOCK = 'Med tredje person byter du fordon genom att kliva ur och gå till ett annat (F)';
  if (game.lockSetting) { game.lockSetting('vehicle', LOCK); game.lockSetting('planeMode', LOCK); }
  // Startplatsen: fri att välja innan man kommit iväg (< FREE_R m från där man startade) och efter att man
  // dött eller kraschat. Sedan låst – ingen teleportering mitt i spelet. Aldrig närmare än SPAWN_GAP m
  // från en annan spelare.
  const FREE_R = 100, SPAWN_GAP = 200;
  const START_LOCK = 'Startplatsen går bara att byta innan du kommit iväg, eller efter att du dött';
  let spawnAt = null, startFree = true;
  const setStartFree = (on) => {
    if (on === startFree) return;
    startFree = on;
    if (game.lockSetting) game.lockSetting('start', on ? null : START_LOCK);
  };
  game.on('setting', (k, v) => {
    if (k !== 'start' || !v || !isFinite(v.lat)) return false;
    const R = 6371000, la = v.lat * Math.PI / 180;
    for (const o of (game.players ? game.players() : [])) {
      const dx = (o.lon - v.lon) * Math.PI / 180 * Math.cos(la) * R, dz = (o.lat - v.lat) * Math.PI / 180 * R;
      if (Math.hypot(dx, dz) < SPAWN_GAP) {
        game.showMsg('', 'För nära ' + (o.name || 'en annan spelare') + ' – välj en plats minst ' + SPAWN_GAP + ' m bort');
        return true;
      }
    }
    return false;
  });

  // GPS- och tågläget går inte att lämna när valet är låst: börja i en bil i stället (på tåg kliver man på till fots)
  if (!['car', 'plane', 'heli'].includes(game.settings.vehicle)) game.setSetting('vehicle', 'car');

  // --- Hooks ---------------------------------------------------------------------------------
  game.on('key', (e) => {
    if (e.code === 'KeyF') {
      if (!e.repeat) {
        if (me.on) enter();
        else { exitVehicle(); if (me.on) grab(); }      // tangenttrycket räknas som användarhandling: fånga musen direkt
      }
      return true;
    }
    if (!me.on) return false;
    if (e.code === 'KeyG') { fire(game.renderer && !('ontouchstart' in window) ? aimPoint() : undefined); return true; }
    if (/^Digit[1-3]$/.test(e.code)) { setWeapon(+e.code.slice(5)); return true; }
    if (e.code === 'KeyQ') { if (!e.repeat) setWeapon(me.gun + 1); return true; }
    if (e.code === 'Space') { if (!e.repeat) jumpReq = true; e.preventDefault(); return true; }
    if (/^(Key[WASD]|Arrow|Shift)/.test(e.code)) { keys.add(e.code); e.preventDefault(); return true; }
    return false;
  });
  game.on('keyup', (e) => { keys.delete(e.code); });
  game.on('control', (d) => {
    if (!d || typeof d !== 'object') return;
    if (d.t === 'j') joy = { x: Math.max(-1, Math.min(1, +d.x || 0)), y: Math.max(-1, Math.min(1, +d.y || 0)), t: performance.now() };
    else if (d.t === 'f') { if (me.on) enter(); else exitVehicle(); }
    else if (d.t === 'look' && me.on) {                       // mobilens siktesyta: pixlar fingret dragits
      me.camYaw -= (+d.dx || 0) * 0.006;
      me.pitch = Math.max(-1.2, Math.min(0.9, me.pitch - (+d.dy || 0) * 0.006));
    }
    else if (d.t === 'shoot') fire(game.renderer ? aimPoint() : undefined);   // mot hårkorset, även uppåt/nedåt
    else if (d.t === 'weapon') setWeapon(me.gun + 1);
    else if (d.t === 'jump') jumpReq = true;
  });
  // Till fots: fordonet får ingen styrning (står kvar där det är)
  game.on('input', (dt, input) => {
    if (!me.on) return;
    // Ingen förare: noll gas. Står fordonet nästan still bromsar det (så det inte rullar iväg).
    input.pitch = 0; input.roll = 0; input.yaw = 0; input.throttle = 0; input.brake = vehSpeed() < 1 ? 1 : 0;
    if (performance.now() - joy.t > 1500) joy = { x: 0, y: 0, t: 0 };
    step(Math.min(dt, 0.1));
    game.setFocus(me.pos, -me.camYaw);
    body.position.copy(me.pos); body.rotation.y = me.yaw;
    animate(body, me.v, dt, me.air, me.gun, me.pitch);
    // Efter en hård landning, eller medan man rullar av farten, ligger gubben ned en stund
    if (me.hurtT > 0) me.hurtT -= dt;
    // Fritt fall: magen mot marken
    body.rotation.x = me.hurtT > 0 || (!me.air && Math.hypot(me.fx, me.fz) > 4) || (me.air && !me.chute && me.vy < -15) ? -1.3 : 0;
    if (me.chute || body.userData.chute) chuteOf(body).visible = me.chute;
    const now = performance.now();
    if (now - me.sentT > 120) {
      me.sentT = now;
      const ll = game.toLatLon(me.pos);
      game.send({ t: 'p', lat: ll.lat, lon: ll.lon, alt: me.pos.y, yaw: me.yaw, s: me.v, g: me.gun, c: me.chute ? 1 : 0 });
    }
  });
  // Kameran bakom och lite ovanför figuren
  let camK = 0;
  game.on('camera', () => {
    if (!me.on) return;
    // Över axeln: kameran bakom och lite till höger om figuren, tittar dit musen styr (yaw + pitch)
    const cp = Math.cos(me.pitch), f = fwdOf(me.camYaw);
    const dx = f.x * cp, dy = Math.sin(me.pitch), dz = f.z * cp, rx = -f.z, rz = f.x;
    // Under fallskärmen: kameran nära figuren och under skärmen, så att skärmen inte skymmer sikten
    camK += ((me.chute ? 1 : 0) - camK) * 0.06;
    const hx = me.pos.x + rx * 0.55, hy = me.pos.y + 1.65 - camK * 0.3, hz = me.pos.z + rz * 0.55;
    let D = 4.2 + camK * 0.6;
    // Kameran får inte hamna under marken eller inne i ett hus: korta avståndet
    for (let t = 0.5; t <= D; t += 0.4) {
      const x = hx - dx * t, y = hy - dy * t, z = hz - dz * t;
      const g = terrain.surfaceAt ? terrain.surfaceAt(x, z, y) : terrain.heightAt(x, z), b = game.world && game.world.buildingAt ? game.world.buildingAt(x, z, y) : null;
      if ((g != null && y < g + 0.3) || (b != null && y < b)) { D = Math.max(0.4, t - 0.4); break; }
    }
    camera.position.set(hx - dx * D, hy - dy * D, hz - dz * D);
    camera.up.set(0, 1, 0);
    camera.lookAt(camera.position.x + dx, camera.position.y + dy, camera.position.z + dz);
  });
  game.on('frame', (dt) => {
    const now = performance.now();
    // Startplatsen låses när man kommit iväg från där man startade
    if (game.state === 'play') {
      const P = me.on ? me.pos : game.vehicle.pos;
      if (!spawnAt) spawnAt = game.toLatLon(P);
      else if (startFree) {
        const w = game.toWorld(spawnAt.lat, spawnAt.lon, 0);
        if (Math.hypot(w.x - P.x, w.z - P.z) > FREE_R) setStartFree(false);
      }
    }
    for (const [id, r] of others) {
      if (now - r.t > 6000) { scene.remove(r.ch); others.delete(id); continue; }
      const k = Math.min(1, dt * 8);
      const moved = Math.hypot(r.to.x - r.pos.x, r.to.z - r.pos.z);
      if (moved > 50) r.pos.copy(r.to); else r.pos.lerp(r.to, k);
      let dy = r.yawTo - r.yaw; dy = Math.atan2(Math.sin(dy), Math.cos(dy)); r.yaw += dy * k;
      r.ch.position.copy(r.pos); r.ch.rotation.y = r.yaw;
      animate(r.ch, r.s || 0, dt, false, r.g);
      if (r.c || r.ch.userData.chute) chuteOf(r.ch).visible = !!r.c;
    }
    stepProjectiles(Math.min(dt, 0.1));
    for (let i = tracers.length - 1; i >= 0; i--) {
      if (now - tracers[i].t > 90) { scene.remove(tracers[i].l); tracers[i].l.geometry.dispose(); tracers.splice(i, 1); }
    }
  });
  game.on('rebase', (dx, dz) => {
    if (!me.on) { /* me.pos används inte */ } else { me.pos.x -= dx; me.pos.z -= dz; }
    for (const r of others.values()) { r.pos.x -= dx; r.pos.z -= dz; r.to.x -= dx; r.to.z -= dz; }
    for (const t of tracers) { t.l.position.x -= dx; t.l.position.z -= dz; }
    for (const p of projectiles) { p.pos.x -= dx; p.pos.z -= dz; }
    for (const q of puffs) { q.m.position.x -= dx; q.m.position.z -= dz; }
  });
  // En smäll (från servern) intill det egna fordonet medan man går till fots: det sprängs till ett vrak
  game.on('boom', (e) => {
    if (!me.on || game.wrecked || !game.wreckVehicle || !e || !(e.kind === 'rocket' || e.kind === 'nade')) return;
    const w = e.lat != null ? game.toWorld(e.lat, e.lon, e.alt || 0) : e, v = game.vehicle.pos;
    if (Math.hypot(w.x - v.x, w.z - v.z) < (e.r || 8) * 0.6 && Math.abs((e.alt ?? w.y) - v.y) < 6) game.wreckVehicle('Sprängd');
  });
  // Kraschar fordonet, eller dör man (hälsan 0), eller startar om: tillbaka i fordonet
  // Fordonet kraschar efter att man hoppat ur: det blir ett vrak, man fortsätter till fots (men inte om man själv dog)
  game.on('wreck', () => me.on && !(game.hp && game.hp.dead));
  game.on('crash', () => { if (me.on) setOn(false); setStartFree(true); spawnAt = null; });
  game.on('respawn', () => { if (me.on && !quiet) setOn(false); if (!quiet) spawnAt = null; });

  return {
    api: { get onFoot() { return me.on; }, get pos() { return me.on ? me.pos : null; } },
    stop() {
      if (me.on) setOn(false);
      if (game.lockSetting) { game.lockSetting('vehicle'); game.lockSetting('planeMode'); game.lockSetting('start'); }
      window.removeEventListener('pointerdown', onDown);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('wheel', onWheel);
      document.removeEventListener('pointerlockchange', onLock);
      clearInterval(fireTimer); cross.remove(); hint.remove();
      if (locked()) document.exitPointerLock();
      if (body) scene.remove(body);
      for (const r of others.values()) scene.remove(r.ch);
      for (const t of tracers) scene.remove(t.l);
      for (const p of projectiles) scene.remove(p.mesh);
      for (const q of puffs) scene.remove(q.m);
      wHud.remove();
    },
  };
}
