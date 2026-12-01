/*
 * kontroll.js – Mobilen som handkontroll.
 *
 * Läser gyroskopet (DeviceOrientationEvent), räknar om till pitch/roll för en mobil som hålls
 * liggande, kalibrerar, lägger på dödzon/känslighet/utjämning och skickar styrdata till TV:n
 * via WebSocket 50 gånger per sekund.
 */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var BASE = location.pathname.replace(/[^/]*$/, '');   // t.ex. "/vehicle/"
  var TV_URL = location.origin + BASE + 'tv';
  var SEND_HZ = 50;
  var MAX_ANGLE = 30;            // grader lutning för fullt utslag vid känslighet 1.0

  // ---------------------------------------------------------------------------
  // Inställningar (sparas lokalt i mobilen)
  // ---------------------------------------------------------------------------
  var local = { sens: 1.0, dead: 0.05, smooth: 0.45, invert: '0', cal: null, voice: '1', vad: -45, stt: '0', level: '1' };
  try { Object.assign(local, JSON.parse(localStorage.getItem('kontroll') || '{}')); } catch (e) { }
  function saveLocal() { try { localStorage.setItem('kontroll', JSON.stringify(local)); } catch (e) { } }

  // Spelets inställningar (styrs från mobilen men lagras på TV:n). TV:n skickar sitt läge vid anslutning.
  var game = { vehicle: 'plane', planeMode: 'jet', quality: 'high', view: '10', trees: '1', roadLayer: '0', time: 'cycle', name: '', sound: '1', minimap: '1', mapZoom: '1', look: 'photo', fps: '0', debug: '0', start: null };
  // Senast kända läge från TV:n, så att rätt reglage (fordon) visas direkt från start
  try { Object.assign(game, JSON.parse(localStorage.getItem('kontrollGame') || '{}')); } catch (e) { }
  function saveGame() { try { localStorage.setItem('kontrollGame', JSON.stringify(game)); } catch (e) { } }

  // ---------------------------------------------------------------------------
  // Hjälp: förhindra scroll, zoom och dubbeltryck-zoom
  // ---------------------------------------------------------------------------
  document.addEventListener('touchmove', function (e) {
    if (!e.target.closest('#menu, #map, #results, input[type=range]')) e.preventDefault();
  }, { passive: false });
  document.addEventListener('gesturestart', function (e) { e.preventDefault(); });
  document.addEventListener('dblclick', function (e) { e.preventDefault(); });
  document.addEventListener('contextmenu', function (e) { e.preventDefault(); });

  // ---------------------------------------------------------------------------
  // WebSocket med automatisk återanslutning
  // ---------------------------------------------------------------------------
  var ws = null, room = '', wsOk = false, tvOn = false, retry = 500, retryTimer = 0;

  function setStatus(text, cls) {
    $('status').textContent = text;
    $('dot').className = cls || '';
  }

  function connect() {
    clearTimeout(retryTimer);
    if (ws) { try { ws.onclose = null; ws.close(); } catch (e) { } }
    var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    setStatus('Ansluter till rum ' + room + '…', 'wait');
    // 6-siffriga rum skapas av mobilen själv (vid castning), så servern får skapa dem om de saknas
    ws = new WebSocket(proto + '//' + location.host + BASE + 'ws?role=ctl&room=' + room + (room.length === 6 ? '&create=1' : ''));
    ws.onopen = function () { wsOk = true; retry = 500; };
    ws.onmessage = function (ev) {
      var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      onMessage(m);
    };
    ws.onclose = function (ev) {
      wsOk = false; tvOn = false; tvAlive = false;
      if (ev.code === 4003) { setStatus(ev.reason || 'Servern har kopplat bort dig.', ''); return; }
      if (ev.code === 4004) setStatus('Rum ' + room + ' finns inte – försöker igen… (kolla koden på TV:n eller starta på TV igen)', '');
      else setStatus('Anslutningen bröts – återansluter…', '');
      retryTimer = setTimeout(connect, retry);
      retry = Math.min(retry * 1.6, 5000);
    };
    ws.onerror = function () { /* onclose kommer efteråt */ };
  }

  function sendObj(o) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); }

  // ---------------------------------------------------------------------------
  // GPS-läge: telefonens position skickas till spelet, som flyttar bilen dit
  // ---------------------------------------------------------------------------
  var gpsWatch = null;
  function updateGps() {
    var want = game.vehicle === 'gps' && !!navigator.geolocation;
    if (want && gpsWatch === null) {
      gpsWatch = navigator.geolocation.watchPosition(function (p) {
        var c = p.coords;
        var o = { t: 'gps', lat: c.latitude, lon: c.longitude, acc: c.accuracy, spd: c.speed, hdg: c.heading };
        var fw = document.body.classList.contains('solo') && $('gameFrame').contentWindow;
        if (fw) fw.postMessage(o, location.origin); else sendObj(o);
      }, function (e) {
        setStatus(e.code === 1 ? 'GPS:en är nekad – tillåt plats för sidan i webbläsarens inställningar' : 'GPS-fel: ' + e.message, '');
      }, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
    } else if (!want && gpsWatch !== null) {
      navigator.geolocation.clearWatch(gpsWatch);
      gpsWatch = null;
    }
  }
  $('pname').addEventListener('change', function () { setGame('name', $('pname').value.trim().slice(0, 20)); });
  $('pname').addEventListener('keydown', function (e) { if (e.key === 'Enter') $('pname').blur(); });
  function setGame(k, v) { game[k] = v; saveGame(); sendObj({ t: 'set', k: k, v: v }); updateUi(); }

  function onMessage(m) {
    if (m.t === 'joined') { tvOn = m.tv; tvAlive = false; deadShown = false; tvSince = lastPong = performance.now(); updateConnStatus(); }
    else if (m.t === 'tv') { tvOn = m.on; tvAlive = false; deadShown = false; tvSince = lastPong = performance.now(); updateConnStatus(); }
    else if (m.t === 'pong') {
      lastPong = performance.now();
      if (!tvAlive) { tvAlive = true; deadShown = false; updateConnStatus(); }
      var rtt = performance.now() - m.ts;
      lastRtt = lastRtt ? lastRtt * 0.7 + rtt * 0.3 : rtt;
      $('lat').textContent = 'fördröjning ~' + Math.round(lastRtt / 2) + ' ms';
    }
    else if (m.t === 'state') { Object.assign(game, m.s); locked = m.lock || []; saveGame(); updateUi(); if (document.activeElement !== $('pname')) $('pname').value = game.name || ''; }
    else if (m.t === 'hud') { $('hudMini').textContent = m.txt || ''; }
    else if (m.t === 'modc') modEmit(m.m, 'game', m.d);
    else if (m.t === 'modsChanged') loadMods();
    else if (m.t === 'ev') {
      if (m.e === 'crash' && navigator.vibrate) navigator.vibrate([200, 80, 200]);
      if (m.e === 'bump' && navigator.vibrate) navigator.vibrate(Math.min(220, 40 + (m.s || 0) * 10));
    }
  }

  function updateConnStatus() {
    if (!wsOk) return;
    if (tvOn && tvAlive) setStatus('Ansluten till TV · rum ' + room, 'ok');
    else if (tvOn) setStatus('Kontaktar TV:n… (rum ' + room + ')', 'wait');
    else setStatus('Ansluten till servern · väntar på TV (rum ' + room + ')', 'wait');
  }

  // Mät fördröjning (tur och retur mobil → TV → mobil) varje sekund
  // "Ansluten till TV" visas bara när TV:n faktiskt svarar på pingen (servern kan tro att en död
  // anslutning lever en stund, t.ex. när Chromecasten stängts av eller laddat om sidan).
  var lastRtt = 0, lastPong = 0, tvSince = 0, tvAlive = false, deadShown = false;
  setInterval(function () {
    if (tvOn) sendObj({ t: 'ping', ts: performance.now(), rtt: Math.round(lastRtt) });
    if (!tvOn || !wsOk || performance.now() - lastPong <= 3500) return;
    tvAlive = false;
    if (!deadShown && performance.now() - tvSince > 3500) {
      deadShown = true;
      setStatus('TV:n svarar inte (rum ' + room + '). Är spelet öppet på TV:n? Öppna menyn ☰ och tryck 📺 Starta på TV igen.', '');
    }
  }, 1000);

  // ---------------------------------------------------------------------------
  // Sensorer
  // ---------------------------------------------------------------------------
  var raw = { pitch: 0, roll: 0, tilt: 0, has: false, events: 0 };

  // Skärmens rotation i grader (0, 90, -90/270, 180)
  function screenAngle() {
    if (screen.orientation && typeof screen.orientation.angle === 'number') return screen.orientation.angle;
    return window.orientation || 0;
  }

  // Räkna fram "upp"-vektorn (motsatt tyngdkraften) i mobilens koordinater från Euler-vinklarna,
  // vrid den till skärmens koordinater och ta ut pitch/roll. Detta fungerar oavsett hur mycket
  // mobilen lutas bakåt och undviker problemen med gamma-vinkelns ±90°-gräns.
  function onOrientation(e) {
    if (e.beta == null || e.gamma == null) return;
    var d2r = Math.PI / 180;
    var b = e.beta * d2r, g = e.gamma * d2r;
    var ux = -Math.cos(b) * Math.sin(g);
    var uy = Math.sin(b);
    var uz = Math.cos(b) * Math.cos(g);
    var a = screenAngle() * d2r;
    var sx = ux * Math.cos(a) - uy * Math.sin(a);   // skärmens högerriktning
    var sy = ux * Math.sin(a) + uy * Math.cos(a);   // skärmens uppåtriktning
    // Roll: hur mycket "upp" pekar åt sidan i skärmplanet (som att vrida en ratt)
    raw.roll = Math.asin(Math.max(-1, Math.min(1, -sx))) / d2r;
    // Pitch: lutning framåt/bakåt runt skärmens horisontella axel
    raw.pitch = Math.atan2(uz, sy) / d2r;
    // Skärmens lutning mot horisonten (radianer, + = medurs) för att hålla bilden plan i solo-läget.
    // Ligger mobilen nästan platt är vinkeln osäker, så den tonas då mot 0.
    var h = Math.sqrt(sx * sx + sy * sy);
    raw.tilt = Math.atan2(-sx, sy) * Math.max(0, Math.min(1, (h - 0.2) / 0.3));
    raw.has = true;
    raw.events++;
  }

  function calibrate() {
    if (!raw.has) return;
    local.cal = { pitch: raw.pitch, roll: raw.roll };
    saveLocal();
    filt.pitch = 0; filt.roll = 0;
    $('info').textContent = 'Nollställd – nuvarande läge är neutralt';
    if (navigator.vibrate) navigator.vibrate(40);
  }

  function wrap180(a) { while (a > 180) a -= 360; while (a < -180) a += 360; return a; }

  // Dödzon med mjuk övergång: värden innanför zonen blir 0, resten skalas om till 0..1
  function deadzone(v, dz) {
    var s = v < 0 ? -1 : 1, a = Math.abs(v);
    if (a <= dz) return 0;
    return s * Math.min(1, (a - dz) / (1 - dz));
  }

  var filt = { pitch: 0, roll: 0 };
  function processInput() {
    var cal = local.cal || { pitch: 45, roll: 0 };
    var maxA = MAX_ANGLE / local.sens;
    var p = wrap180(raw.pitch - cal.pitch) / maxA;
    var r = wrap180(raw.roll - cal.roll) / maxA;
    p = Math.max(-1, Math.min(1, p));
    r = Math.max(-1, Math.min(1, r));
    p = deadzone(p, local.dead);
    r = deadzone(r, local.dead);
    if (local.invert === '1') p = -p;
    // Lågpassfilter (exponentiell utjämning)
    var k = 1 - local.smooth;
    filt.pitch += (p - filt.pitch) * k;
    filt.roll += (r - filt.roll) * k;
  }

  // ---------------------------------------------------------------------------
  // Gasreglage (touch-slider). Flygplan: 0..1 och stannar kvar. Bil: -1..1 och fjädrar tillbaka.
  // ---------------------------------------------------------------------------
  var throttle = 0, thTouch = null, brake = 0;
  var thEl = $('throttle');
  function thFromEvent(e) {
    var r = thEl.getBoundingClientRect();
    var f = 1 - (e.clientY - r.top) / r.height;      // 0 nederst, 1 överst
    f = Math.max(0, Math.min(1, f));
    if (!centeredTh() && f < 0.08) f = 0;              // flygplan: nedersta biten = gasen helt av
    throttle = centeredTh() ? (f * 2 - 1) : f;
    drawThrottle();
  }
  thEl.addEventListener('pointerdown', function (e) { thTouch = e.pointerId; thEl.setPointerCapture(e.pointerId); thFromEvent(e); });
  thEl.addEventListener('pointermove', function (e) { if (e.pointerId === thTouch) thFromEvent(e); });
  function thEnd(e) {
    if (e.pointerId !== thTouch) return;
    thTouch = null;
    if (centeredTh()) { throttle = 0; drawThrottle(); }
  }
  thEl.addEventListener('pointerup', thEnd);
  thEl.addEventListener('pointercancel', thEnd);

  // Bil och helikopter: spaken har mitten som viloläge och fjädrar tillbaka dit
  function centeredTh() { return game.vehicle === 'car' || game.vehicle === 'heli'; }
  function drawThrottle() {
    var fill = $('thFill');
    if (centeredTh()) {
      var t = throttle;
      if (t >= 0) { fill.style.bottom = '50%'; fill.style.height = (t * 50) + '%'; fill.className = ''; }
      else { fill.style.bottom = (50 + t * 50) + '%'; fill.style.height = (-t * 50) + '%'; fill.className = 'neg'; }
      $('thLabel').textContent = game.vehicle === 'heli' ? (t > 0.05 ? '↑ ' + Math.round(t * 100) + '%' : t < -0.05 ? '↓ ' + Math.round(-t * 100) + '%' : 'Sväva')
        : t >= 0 ? Math.round(t * 100) + '%' : 'B ' + Math.round(-t * 100) + '%';
    } else {
      fill.style.bottom = '0'; fill.style.height = (throttle * 100) + '%'; fill.className = '';
      $('thLabel').textContent = Math.round(throttle * 100) + '%';
    }
  }

  // Sidled (helikopter): vågrätt reglage, −1 = vänster, +1 = höger, fjädrar tillbaka till mitten
  var yaw = 0, yawTouch = null, yawEl = $('yaw');
  function yawFromEvent(e) {
    var r = yawEl.getBoundingClientRect();
    yaw = Math.max(-1, Math.min(1, ((e.clientX - r.left) / r.width) * 2 - 1));
    if (Math.abs(yaw) < 0.08) yaw = 0;
    drawYaw();
  }
  function drawYaw() {
    var f = $('yawFill');
    if (yaw >= 0) { f.style.left = '50%'; f.style.width = (yaw * 50) + '%'; }
    else { f.style.left = (50 + yaw * 50) + '%'; f.style.width = (-yaw * 50) + '%'; }
    $('yawLabel').textContent = yaw > 0 ? 'Sidled ▶ ' + Math.round(yaw * 100) + '%' : yaw < 0 ? Math.round(-yaw * 100) + '% ◀ Sidled' : '◀ Sidled ▶';
  }
  yawEl.addEventListener('pointerdown', function (e) { yawTouch = e.pointerId; try { yawEl.setPointerCapture(e.pointerId); } catch (x) { } yawFromEvent(e); });
  yawEl.addEventListener('pointermove', function (e) { if (e.pointerId === yawTouch) yawFromEvent(e); });
  function yawEnd(e) { if (e.pointerId !== yawTouch) return; yawTouch = null; yaw = 0; drawYaw(); }
  yawEl.addEventListener('pointerup', yawEnd);
  yawEl.addEventListener('pointercancel', yawEnd);

  var brakeBtn = $('brakeBtn');
  brakeBtn.addEventListener('pointerdown', function (e) { brake = 1; brakeBtn.classList.add('on'); brakeBtn.setPointerCapture(e.pointerId); });
  function brakeOff() { brake = 0; brakeBtn.classList.remove('on'); }
  brakeBtn.addEventListener('pointerup', brakeOff);
  brakeBtn.addEventListener('pointercancel', brakeOff);

  // ---------------------------------------------------------------------------
  // Sändningsloop: 50 Hz. Kompakt format: [1, pitch, roll, gas, broms, sekvensnr, gir]
  // ---------------------------------------------------------------------------
  var seq = 0, tiltF = 0;
  function r3(v) { return Math.round(v * 1000) / 1000; }
  function tick() {
    processInput();
    var msg = [1, r3(filt.pitch), r3(filt.roll), r3(throttle), brake, seq++ & 0xffff, game.vehicle === 'heli' ? r3(yaw) : 0];
    // Utan TV: spelet ligger i en iframe på samma sida – skicka direkt dit i stället för via servern
    var fw = document.body.classList.contains('solo') && $('gameFrame').contentWindow;
    if (fw) {
      // Lutningen behövs bara när spelet visas i mobilen: kameran vrids mot den så horisonten ser plan ut
      var dt = wrap180((raw.tilt - tiltF) / (Math.PI / 180)) * Math.PI / 180;
      tiltF += dt * 0.6;
      msg.push(r3(local.level === '0' ? 0 : tiltF));
      fw.postMessage(msg, location.origin); return;
    }
    if (ws && ws.readyState === 1 && ws.bufferedAmount < 1024) ws.send(JSON.stringify(msg));
  }

  // Visuell indikator (ritas med skärmens uppdatering, inte i sändningsloopen)
  function drawGyro() {
    var box = $('gyroBox'), dot = $('gyroDot');
    var w = box.clientWidth / 2 - 13;
    dot.style.transform = 'translate(' + (filt.roll * w) + 'px,' + (-filt.pitch * w) + 'px)';
    var dz = $('dz'); dz.style.width = dz.style.height = (local.dead * box.clientWidth) + 'px';
    requestAnimationFrame(drawGyro);
  }

  // ---------------------------------------------------------------------------
  // Start: behörigheter, helskärm, skärmlås
  // ---------------------------------------------------------------------------
  var wakeLock = null;
  function requestWakeLock() {
    if (!('wakeLock' in navigator)) return;
    navigator.wakeLock.request('screen').then(function (l) { wakeLock = l; }).catch(function () { });
  }
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && document.body.classList.contains('running')) requestWakeLock();
  });

  // Helskärm + låst liggande läge (fungerar på Android, ignoreras på iOS). Kräver ett knapptryck,
  // så om det inte gick (t.ex. efter Cast-dialogen) görs ett nytt försök vid nästa tryck på skärmen.
  function goFullscreen() {
    var de = document.documentElement;
    var fs = de.requestFullscreen || de.webkitRequestFullscreen;
    if (!fs || document.fullscreenElement || document.webkitFullscreenElement) return;
    try {
      var p = fs.call(de);
      if (p && p.then) p.then(function () {
        if (screen.orientation && screen.orientation.lock) screen.orientation.lock('landscape').catch(function () { });
      }).catch(function () { });
    } catch (e) { }
  }
  document.addEventListener('pointerup', function () {
    if (document.body.classList.contains('running')) goFullscreen();
  });

  function showSensorError(msg) {
    var el = $('sensorErr');
    el.textContent = msg;
    el.classList.remove('hidden');
  }

  // Sensorbehörighet (iOS 13+ m.fl.) måste begäras direkt i ett knapptryck. Ger ett löfte med 'granted' eller 'denied'.
  function askSensorPermission() {
    if (window.DeviceOrientationEvent && typeof DeviceOrientationEvent.requestPermission === 'function') {
      return DeviceOrientationEvent.requestPermission().catch(function (err) { return 'error: ' + err.message; });
    }
    return Promise.resolve('granted');
  }

  // perm: ett löfte från askSensorPermission() som redan startats i knapptrycket
  function start(code, perm) {
    if (code.length !== 4 && code.length !== 6) { $('startErr').textContent = 'Ange koden som visas på TV:n.'; return; }
    $('startErr').textContent = '';
    room = code;
    try { localStorage.setItem('rum', room); } catch (e) { }
    if (cap && local.voice === '1') cap.prepare();     // ljudet måste startas i knapptrycket

    var begin = function () {
      window.removeEventListener('deviceorientation', onOrientation);
      window.addEventListener('deviceorientation', onOrientation);
      document.body.classList.add('running');
      $('start').classList.add('hidden');
      requestWakeLock();
      goFullscreen();
      connect();
      startVoice();
      startStt();
      // Kontrollera att sensorn faktiskt levererar data
      setTimeout(function () {
        if (!raw.has) {
          var why = !window.isSecureContext ? 'Sidan är inte öppnad via HTTPS – sensorer kräver HTTPS.'
            : !('DeviceOrientationEvent' in window) ? 'Webbläsaren saknar stöd för rörelsesensorer.'
            : 'Inga sensordata tas emot. Kontrollera att rörelsesensorer är tillåtna för webbplatsen (iOS: Inställningar › Safari › Rörelse och orientering) och ladda om sidan.';
          showSensorError('⚠ Gyroskopet fungerar inte. ' + why);
        } else if (!local.cal) {
          calibrate();
        }
      }, 1500);
    };

    (perm || askSensorPermission()).then(function (state) {
      if (state !== 'granted') {
        exitSolo();
        $('startErr').textContent = state.indexOf('error') === 0
          ? 'Kunde inte få tillgång till sensorerna (' + state.slice(7) + ').'
          : 'Tillgång till rörelsesensorerna nekades. På iPhone: stäng fliken, öppna sidan igen och tryck Tillåt. (En dator saknar gyroskop.)';
        return;
      }
      begin();
    });
  }

  // ---------------------------------------------------------------------------
  // Casta TV-sidan till en Chromecast. Samma metod som i Metalparty: Googles Cast SDK startar
  // DashCast-mottagaren på Chromecasten och skickar adressen tv?rum=KOD till den. Chromecasten
  // laddar då sidan själv (inget strömmas från mobilen) och mobilen ansluter till samma rum.
  // Fungerar i Chrome på Android och dator, inte på iPhone.
  // ---------------------------------------------------------------------------
  // Cast Application Framework (CAF) håller reda på sessionen åt oss: om Chromecasten stängs av eller
  // någon annan tar över den märks det, och "Byt Chromecast" avslutar sessionen innan listan öppnas
  // (annars skickades spelet alltid till samma enhet igen).
  var DASHCAST_APP = '84912283';
  var DASHCAST_NS = 'urn:x-cast:com.madmod.dashcast';
  var castReady = false, castChecked = false, castCtx = null, castWatch = 0;

  window.__onGCastApiAvailable = function (ok) {
    var fw = window.cast && window.cast.framework;
    if (ok && fw && window.chrome && window.chrome.cast) {
      try {
        castCtx = fw.CastContext.getInstance();
        castCtx.setOptions({ receiverApplicationId: DASHCAST_APP, autoJoinPolicy: chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED });
        castCtx.addEventListener(fw.CastContextEventType.SESSION_STATE_CHANGED, function () { setCastUi(); });
        castReady = true;
      } catch (e) { castCtx = null; }
    }
    castChecked = true; setCastUi();
  };
  (function () {
    var sc = document.createElement('script');
    sc.src = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';
    sc.async = true;
    sc.onerror = function () { castChecked = true; setCastUi(); };
    document.head.appendChild(sc);
    // Utan Chrome (t.ex. iPhone) anropas aldrig __onGCastApiAvailable
    setTimeout(function () { if (!castChecked) { castChecked = true; setCastUi(); } }, 4000);
  })();

  function castSession() { return castCtx ? castCtx.getCurrentSession() : null; }
  function castDeviceName() {
    var s = castSession(), d = s && s.getCastDevice && s.getCastDevice();
    return d && d.friendlyName || '';
  }

  function newRoomCode() {
    var a = new Uint32Array(1);
    window.crypto.getRandomValues(a);
    return String(100000 + a[0] % 900000);
  }

  function castError(txt) {
    $('startErr').textContent = txt;
    if (document.body.classList.contains('running')) setStatus(txt, '');
  }

  // pickNew: avsluta en pågående session först så att listan med enheter visas (byta Chromecast)
  function castToTv(pickNew) {
    if (!castReady) { $('startErr').textContent = 'Castning fungerar bara i Chrome på Android eller dator.'; return; }
    $('startErr').textContent = '';
    var code = newRoomCode();
    // Sensorbehörigheten måste begäras direkt i knapptrycket, samtidigt som Cast-dialogen öppnas
    var perm = askSensorPermission();
    var msg = { url: TV_URL + '?rum=' + code, force: false, reload: false, reload_time: 0 };
    var deliver = function (sess, fresh) {
      sess.sendMessage(DASHCAST_NS, msg).then(function () {
        $('code').value = code;
        $('castNote').textContent = 'TV:n laddar spelet 📺';
        start(code, perm);
        watchTv(sess, msg);
      }, function () {
        // En gammal session kan vara död utan att det märkts – avsluta den så att nästa tryck öppnar listan
        if (!fresh) { try { castCtx.endCurrentSession(true); } catch (e) { } }
        castError(fresh ? 'Kunde inte skicka spelet till TV:n. Försök igen.'
          : 'Kontakten med Chromecasten var bruten. Tryck på 📺 Starta på TV igen och välj enheten.');
      });
    };
    var cur = castSession();
    if (cur && !pickNew) return deliver(cur, false);
    if (cur) { try { castCtx.endCurrentSession(true); } catch (e) { } }
    // Måste anropas direkt i klicket – öppnar listan med Chromecast-enheter
    castCtx.requestSession().then(function () {
      var s = castSession();
      if (s) deliver(s, true); else castError('Ingen Chromecast blev vald. Försök igen.');
    }, function (e) {
      if (e === 'cancel') return;
      castError(pickNew && cur ? 'Den gamla castningen avslutades. Tryck igen för att välja en ny Chromecast.'
        : 'Castningen misslyckades (' + (e || 'okänt fel') + '). Försök igen.');
    });
  }

  // Ansluter inte TV:n till rummet inom en stund skickas adressen en gång till (DashCast kan missa
  // den första medan mottagaren startar). Hjälper inte det får man ett tydligt besked.
  function watchTv(sess, msg) {
    clearTimeout(castWatch);
    var tries = 0;
    var check = function () {
      if (tvAlive || castSession() !== sess) return;
      if (++tries === 1) {
        var m2 = Object.assign({}, msg, { url: msg.url + '&f=' + Date.now() % 1000 });
        sess.sendMessage(DASHCAST_NS, m2).catch(function () { });
        castWatch = setTimeout(check, 15000);
      } else {
        setStatus('TV:n har inte startat spelet. Öppna menyn ☰ och tryck 📺 Starta på TV igen eller 🔁 Byt Chromecast.', '');
      }
    };
    castWatch = setTimeout(check, 12000);
  }

  // ---------------------------------------------------------------------------
  // Spela utan TV. I mobilen laddas TV-sidan i en iframe under styrningen och båda ansluter till
  // samma (nya) rum – resten fungerar precis som med en TV. En dator saknar gyroskop, så där
  // öppnas spelet direkt och styrs med tangentbordet.
  // ---------------------------------------------------------------------------
  function playSolo() {
    var touch = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
    if (!touch) { location.href = TV_URL + '?solo=1'; return; }
    $('startErr').textContent = '';
    var code = newRoomCode();
    var perm = askSensorPermission();           // måste begäras direkt i knapptrycket (iOS)
    $('gameFrame').src = TV_URL + '?rum=' + code + '&solo=1';
    document.body.classList.add('solo');
    $('code').value = code;
    start(code, perm);
  }
  function exitSolo() {
    if (!document.body.classList.contains('solo')) return;
    document.body.classList.remove('solo');
    $('gameFrame').src = 'about:blank';
  }

  function setCastUi() {
    $('tvHint').textContent = 'Öppna ' + location.host + BASE + 'tv på TV:n (t.ex. med DashCast) och skriv in koden som visas.';
    var btn = $('castBtn');
    btn.disabled = !castReady;
    btn.style.opacity = castReady ? '' : '0.45';
    $('castAgain').classList.toggle('hidden', !castReady);
    $('castSwitch2').classList.toggle('hidden', !castReady);
    var name = castDeviceName();
    $('castSwitch').classList.toggle('hidden', !name);
    $('castNote').textContent = castReady
      ? (name ? 'Castar till ' + name + '. Tryck 📺 för att starta spelet där, eller välj en annan Chromecast.'
        : 'Välj din Chromecast i listan. Spelet startar på TV:n och mobilen blir styrspaken.')
      : castChecked
        ? 'Den här webbläsaren kan inte casta. Använd Chrome på Android eller dator, eller öppna TV-sidan själv (till höger).'
        : 'Förbereder castning…';
  }

  // ---------------------------------------------------------------------------
  // Meny och inställningar
  // ---------------------------------------------------------------------------
  function bindRange(id, key, fmt) {
    var el = $(id), out = $(id + 'V');
    el.value = local[key];
    out.textContent = fmt(local[key]);
    el.addEventListener('input', function () {
      local[key] = parseFloat(el.value);
      out.textContent = fmt(local[key]);
      saveLocal();
    });
  }
  bindRange('sens', 'sens', function (v) { return v.toFixed(2) + '×'; });
  bindRange('dead', 'dead', function (v) { return Math.round(v * 100) + '%'; });
  bindRange('smooth', 'smooth', function (v) { return Math.round(v * 100) + '%'; });
  bindRange('vad', 'vad', function (v) { return v + ' dB'; });

  // ---------------------------------------------------------------------------
  // Röstchatt: mikrofonen alltid på med brytpunkt (skickar bara när man pratar)
  // ---------------------------------------------------------------------------
  var cap = window.Voice ? new window.Voice.VoiceCapture({
    onPacket: function (b) { if (ws && ws.readyState === 1 && ws.bufferedAmount < 32768) ws.send(b); },
    onLevel: function (db, open) {
      var pct = function (d) { return Math.max(0, Math.min(100, (d + 70) / 60 * 100)); };
      $('vadBar').style.width = pct(db) + '%';
      $('vadBar').classList.toggle('open', open);
      $('vadMark').style.left = pct(local.vad) + '%';
      $('micBtn').classList.toggle('live', open);
    },
    threshold: function () { return local.vad; },
  }) : null;
  function voiceUi() {
    $('micBtn').classList.toggle('off', local.voice !== '1' || !cap || !cap.on);
    $('vadMark').style.left = Math.max(0, Math.min(100, (local.vad + 70) / 60 * 100)) + '%';
  }
  function startVoice() {
    if (!cap || local.voice !== '1' || !document.body.classList.contains('running')) { voiceUi(); return; }
    $('voiceErr').textContent = '';
    cap.start().then(voiceUi, function () { $('voiceErr').textContent = cap.error; voiceUi(); });
    voiceUi();
  }
  function stopVoice() { if (cap) cap.stop(); voiceUi(); }
  $('micBtn').onclick = function () {
    local.voice = local.voice === '1' ? '0' : '1'; saveLocal(); updateUi();
    if (local.voice === '1') { if (cap) cap.prepare(); startVoice(); } else stopVoice();
  };

  // ---------------------------------------------------------------------------
  // Tal till text: det man säger skickas som text och visas i en pratbubbla ovanför fordonet
  // ---------------------------------------------------------------------------
  var SR = window.SpeechRecognition || window.webkitSpeechRecognition, rec = null, recOn = false;
  function startStt() {
    if (!SR || local.stt !== '1' || recOn || !document.body.classList.contains('running')) return;
    try {
      rec = new SR();
      rec.lang = 'sv-SE'; rec.continuous = true; rec.interimResults = false;
      rec.onresult = function (e) {
        for (var i = e.resultIndex; i < e.results.length; i++) {
          if (!e.results[i].isFinal) continue;
          var text = e.results[i][0].transcript.trim();
          if (text) sendObj({ t: 'say', text: text.slice(0, 140) });
        }
      };
      rec.onerror = function (e) { if (e.error === 'not-allowed' || e.error === 'service-not-allowed') { local.stt = '0'; saveLocal(); updateUi(); } };
      rec.onend = function () { recOn = false; if (local.stt === '1') setTimeout(startStt, 400); };
      rec.start();
      recOn = true;
    } catch (e) { recOn = false; }
  }
  function stopStt() { if (rec) { try { rec.onend = null; rec.stop(); } catch (e) { } } recOn = false; }

  // Segmentknappar: data-key = spelinställning (skickas till TV), data-local = lokal inställning
  Array.prototype.forEach.call(document.querySelectorAll('.seg'), function (seg) {
    seg.addEventListener('click', function (e) {
      var b = e.target.closest('button'); if (!b) return;
      if (seg.dataset.key) setGame(seg.dataset.key, b.dataset.v);
      else {
        local[seg.dataset.local] = b.dataset.v; saveLocal(); updateUi();
        if (seg.dataset.local === 'voice') { if (b.dataset.v === '1') { if (cap) cap.prepare(); startVoice(); } else stopVoice(); }
        if (seg.dataset.local === 'stt') { if (b.dataset.v === '1') startStt(); else stopStt(); }
      }
    });
  });

  var locked = [];   // inställningar som en modd på servern har låst (t.ex. fordonet)
  function updateUi() {
    Array.prototype.forEach.call(document.querySelectorAll('.seg'), function (seg) {
      var lk = !!seg.dataset.key && locked.indexOf(seg.dataset.key) >= 0;
      seg.style.opacity = lk ? '0.45' : ''; seg.style.pointerEvents = lk ? 'none' : '';
      var v = seg.dataset.key ? String(game[seg.dataset.key]) : String(local[seg.dataset.local]);
      Array.prototype.forEach.call(seg.children, function (b) { b.classList.toggle('sel', b.dataset.v === v); });
      if (seg.classList.contains('sw')) seg.classList.toggle('on', v === '1');
    });
    var plane = game.vehicle === 'plane', heli = game.vehicle === 'heli', gps = game.vehicle === 'gps', train = game.vehicle === 'train', car = !plane && !heli && !gps && !train;
    updateGps();
    $('planeModeRow').classList.toggle('hidden', !plane);
    $('brakeBtn').classList.toggle('hidden', !car && !plane);     // flygplan: hjulbroms vid landning
    // GPS-läge: bilen följer mobilens position – inga reglage för gas, broms eller styrning
    document.body.classList.toggle('gpsMode', gps || train);
    if (gps) $('info').textContent = '📍 GPS-läge: bilen följer din position';
    else if (train) $('info').textContent = '🚆 Tågläge: du åker med ett riktigt tåg (Byt kamera = utifrån)';
    else if (/GPS-läge|Tågläge/.test($('info').textContent)) $('info').textContent = 'Håll mobilen liggande som en ratt';
    $('yawWrap').classList.toggle('hidden', !heli);
    if (!heli && yawTouch === null) { yaw = 0; drawYaw(); }
    $('thMid').classList.toggle('hidden', plane);
    $('thHint').textContent = heli ? 'Stig / sjunk' : car ? 'Gas / back' : 'Gas';
    if (!plane && thTouch === null) throttle = 0;
    if (plane && throttle < 0) throttle = 0;
    drawThrottle();
    $('startTxt').textContent = game.start ? game.start.lat.toFixed(4) + ', ' + game.start.lon.toFixed(4) : '';
  }

  // Menyns flikar (vald flik sparas)
  function showTab(id) {
    Array.prototype.forEach.call(document.querySelectorAll('#mTabs button'), function (b) { b.classList.toggle('on', b.dataset.tab === id); });
    Array.prototype.forEach.call(document.querySelectorAll('#menuBody .tab'), function (t) { t.classList.toggle('hidden', t.dataset.tab !== id); });
    try { localStorage.setItem('menuTab', id); } catch (e) { }
    if (id === 'srv') window.showServers($('srvList'), '/');
  }
  $('mTabs').addEventListener('click', function (e) { var b = e.target.closest('button'); if (b) showTab(b.dataset.tab); });
  try { if (document.querySelector('#mTabs [data-tab="' + localStorage.getItem('menuTab') + '"]')) showTab(localStorage.getItem('menuTab')); } catch (e) { }
  $('menuBtn').onclick = function () { $('menu').classList.remove('hidden'); };
  $('closeMenu').onclick = function () { $('menu').classList.add('hidden'); };
  $('calBtn').onclick = calibrate;
  $('resetBtn').onclick = function () { sendObj({ t: 'cmd', c: 'reset' }); };
  $('camBtn').onclick = function () { sendObj({ t: 'cmd', c: 'camera' }); };
  $('bigMapBtn').onclick = function () { sendObj({ t: 'cmd', c: 'map' }); };
  $('changeRoom').onclick = function () {
    exitSolo();
    $('menu').classList.add('hidden');
    $('start').classList.remove('hidden');
    document.body.classList.remove('running');
    stopVoice(); stopStt();
  };
  function startWithCode() { exitSolo(); start($('code').value.replace(/\D/g, '')); }
  $('startBtn').onclick = startWithCode;
  $('code').addEventListener('keydown', function (e) { if (e.key === 'Enter') startWithCode(); });
  $('castBtn').onclick = function () { exitSolo(); castToTv(false); };
  $('castSwitch').onclick = function () { exitSolo(); castToTv(true); };
  $('castSwitch2').onclick = function () { $('menu').classList.add('hidden'); exitSolo(); castToTv(true); };
  $('soloBtn').onclick = playSolo;
  $('castAgain').onclick = function () { $('menu').classList.add('hidden'); exitSolo(); castToTv(false); };

  // ---------------------------------------------------------------------------
  // Karta för startplats (Leaflet + OpenStreetMap)
  // ---------------------------------------------------------------------------
  var map = null, marker = null, pick = null;
  $('mapBtn').onclick = function () {
    $('mapView').classList.remove('hidden');
    var s = game.start || { lat: 56.158066, lon: 13.764002 };   // Hässleholm C
    pick = { lat: s.lat, lon: s.lon };
    if (!map) {
      map = L.map('map', { zoomControl: true }).setView([s.lat, s.lon], 11);
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 18, attribution: '© OpenStreetMap-bidragsgivare',
      }).addTo(map);
      marker = L.marker([s.lat, s.lon]).addTo(map);
      map.on('click', function (e) { pick = { lat: e.latlng.lat, lon: e.latlng.lng }; marker.setLatLng(e.latlng); });
    } else {
      map.setView([s.lat, s.lon], map.getZoom());
      marker.setLatLng([s.lat, s.lon]);
    }
    setTimeout(function () { map.invalidateSize(); }, 50);
  };
  $('mapCancel').onclick = function () { $('mapView').classList.add('hidden'); $('results').classList.add('hidden'); };
  $('mapOk').onclick = function () {
    if (pick) setGame('start', pick);
    $('mapView').classList.add('hidden');
    $('results').classList.add('hidden');
    $('menu').classList.add('hidden');
  };
  function doSearch() {
    var q = $('search').value.trim(); if (!q) return;
    var res = $('results');
    res.innerHTML = '<div>Söker…</div>'; res.classList.remove('hidden');
    fetch('api/sok?q=' + encodeURIComponent(q)).then(function (r) { return r.json(); }).then(function (list) {
      res.innerHTML = '';
      if (!list.length) { res.innerHTML = '<div>Inga träffar</div>'; return; }
      list.forEach(function (p) {
        var d = document.createElement('div');
        d.textContent = p.name;
        d.onclick = function () {
          pick = { lat: p.lat, lon: p.lon };
          marker.setLatLng([p.lat, p.lon]); map.setView([p.lat, p.lon], 13);
          res.classList.add('hidden');
        };
        res.appendChild(d);
      });
    }).catch(function () { res.innerHTML = '<div>Sökningen misslyckades</div>'; });
  }
  $('searchBtn').onclick = doSearch;
  $('search').addEventListener('keydown', function (e) { if (e.key === 'Enter') doSearch(); });

  // ---------------------------------------------------------------------------
  // Init
  // ---------------------------------------------------------------------------
  var qs = new URLSearchParams(location.search);
  var preset = (qs.get('rum') || '').replace(/\D/g, '');
  var saved = ''; try { saved = localStorage.getItem('rum') || ''; } catch (e) { }
  $('code').value = preset || saved;
  if (!window.isSecureContext) {
    $('startMsg').textContent = 'Obs: sidan är inte öppnad via HTTPS. Rörelsesensorerna fungerar bara över HTTPS (eller localhost).';
  }
  setCastUi();
  updateUi();
  setInterval(tick, 1000 / SEND_HZ);
  requestAnimationFrame(drawGyro);

  // ---------------------------------------------------------------------------
  // Moddar: serverns påslagna moddar kan ha en del för handkontrollen (mods/<id>/kontroll.js):
  //   export default function (ctl) { ctl.addButton('💣', { down: () => ctl.send('kasta') }); return { stop() {} }; }
  // Se mods/README.md.
  // ---------------------------------------------------------------------------
  var modList = {}, modVer = 0;
  function modBar() {
    var b = $('modBtns');
    if (!b) { b = document.createElement('div'); b.id = 'modBtns'; document.body.appendChild(b); }
    return b;
  }
  function modEmit(id, ev, d) {
    var L = modList[id], hs = L && L.hooks[ev];
    if (!hs) return;
    hs.forEach(function (f) { try { f(d); } catch (e) { console.warn('Modden ' + id + ':', e); } });
  }
  function modSend(o) {
    var fw = document.body.classList.contains('solo') && $('gameFrame').contentWindow;
    if (fw) fw.postMessage(o, location.origin); else sendObj(o);
  }
  function unloadMods() {
    Object.keys(modList).forEach(function (id) {
      var L = modList[id];
      try { if (L.inst && L.inst.stop) L.inst.stop(); } catch (e) { console.warn('Modden ' + id + ':', e); }
      L.els.forEach(function (el) { el.remove(); });
    });
    modList = {};
  }
  function loadMods() {
    var ver = ++modVer;
    fetch(BASE + 'api/moddar', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (j) {
      if (ver !== modVer) return;
      unloadMods();
      (j.moddar || []).forEach(function (m) {
        if (!m.kontroll) return;
        import(BASE + 'mods/' + m.id + '/' + m.kontroll + '?v=' + encodeURIComponent(m.version) + '-' + Date.now().toString(36)).then(function (mod) {
          if (ver !== modVer || typeof mod.default !== 'function') return;
          var L = { hooks: {}, els: [], inst: null };
          modList[m.id] = L;
          var ctl = {
            id: m.id, manifest: m, url: BASE + 'mods/' + m.id + '/',
            get solo() { return document.body.classList.contains('solo'); },
            get vehicle() { return game.vehicle; },
            on: function (ev, f) { (L.hooks[ev] = L.hooks[ev] || []).push(f); },
            // Till moddens del i spelet
            send: function (d) { modSend({ t: 'mod', m: m.id, d: d, f: 'ctl' }); },
            // Knapp i moddraden. opts: down, up, click (funktioner), title
            addButton: function (label, opts) {
              opts = opts || {};
              var b = document.createElement('button');
              b.className = 'modBtn'; b.textContent = label; if (opts.title) b.title = opts.title;
              b.addEventListener('pointerdown', function (e) { e.preventDefault(); b.classList.add('on'); if (opts.down) opts.down(); });
              var up = function () { if (!b.classList.contains('on')) return; b.classList.remove('on'); if (opts.up) opts.up(); };
              b.addEventListener('pointerup', up); b.addEventListener('pointercancel', up); b.addEventListener('pointerleave', up);
              if (opts.click) b.addEventListener('click', opts.click);
              modBar().appendChild(b); L.els.push(b);
              return b;
            },
            // Eget element (t.ex. en joystick) som tas bort när modden stängs av
            addElement: function (el) { document.body.appendChild(el); L.els.push(el); return el; },
          };
          try { L.inst = mod.default(ctl) || null; } catch (e) { console.warn('Modden ' + m.id + ':', e); }
        }).catch(function (e) { console.warn('Modden ' + m.id + ' kunde inte laddas:', e); });
      });
    }).catch(function () { });
  }
  // Från spelet i iframen (utan TV)
  window.addEventListener('message', function (ev) {
    if (ev.origin !== location.origin || ev.source !== $('gameFrame').contentWindow) return;
    var d = ev.data;
    if (d && d.t === 'modc') modEmit(d.m, 'game', d.d);
    else if (d && d.t === 'modsChanged') loadMods();
  });
  loadMods();
})();
