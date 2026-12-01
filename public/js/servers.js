// Serverlistan (fliken "Servrar" i menyerna): huvudservern först, sedan andra som anmält sig dit.
// el: elementet listan ritas i, page: sidan som länkarna öppnar på servern ('/' eller '/tv?solo=1').
window.showServers = function (el, page) {
  el.textContent = 'Hämtar servrar…';
  fetch('api/servrar').then(function (r) { return r.json(); }).then(function (j) {
    el.textContent = '';
    var list = (j.main ? [{ url: j.main.url, name: 'Huvudserver', players: j.main.players, features: j.main.features }] : []).concat(j.servers || []);
    var here = location.href.replace(/[?#].*$/, '').replace(/\/(tv)?$/, '');
    list.forEach(function (s) {
      var a = document.createElement('a');
      a.className = 'srv';
      a.href = s.url + page;
      var name = document.createElement('b'); name.textContent = s.name;
      // Vad som är påslaget på servern (ikoner, med förklaring när man håller över)
      (s.features || []).forEach(function (f) {
        var ic = document.createElement('i');
        ic.className = 'srvIc'; ic.textContent = f.i; ic.title = f.n;
        name.appendChild(ic);
      });
      var info = document.createElement('span');
      info.textContent = (s.url.replace(/^https?:\/\//, '') === here.replace(/^https?:\/\//, '') ? 'du är här · ' : '') +
        (s.players == null ? '?' : s.players) + ' spelare';
      a.appendChild(name); a.appendChild(info);
      el.appendChild(a);
    });
    var p = document.createElement('p');
    p.className = 'srvNote';
    p.textContent = (j.error ? j.error + '. ' : '') + 'Vill du köra en egen server? Se ';
    var gh = document.createElement('a');
    gh.href = 'https://github.com/nattgud/flyg-och-kor'; gh.target = '_blank'; gh.rel = 'noopener';
    gh.textContent = 'github.com/nattgud/flyg-och-kor';
    p.appendChild(gh);
    el.appendChild(p);
    var st = document.createElement('div');
    el.appendChild(st);
    window.showStatus(st);
  }).catch(function () { el.textContent = 'Kunde inte hämta serverlistan.'; });
};

// Status för de externa tjänsterna (API:erna) på den här servern, för felsökning.
window.showStatus = function (el) {
  function ago(s) { return s == null ? '' : s < 60 ? s + ' s sedan' : s < 3600 ? Math.round(s / 60) + ' min sedan' : Math.round(s / 3600) + ' h sedan'; }
  var COL = { ok: '#4caf50', fel: '#f44336', pausad: '#ffb300', av: '#78909c', 'oanvänd': '#78909c' };
  if (!el.firstChild) el.textContent = 'Hämtar status…';
  fetch('api/status').then(function (r) { return r.json(); }).then(function (j) {
    el.textContent = '';
    var h = document.createElement('h3');
    h.className = 'stHead';
    h.textContent = 'Tjänster på den här servern';
    el.appendChild(h);
    j.apis.forEach(function (a) {
      var row = document.createElement('div');
      row.className = 'srv';
      row.title = a.ok + ' lyckade, ' + a.err + ' misslyckade anrop' + (a.lastMsg ? '\nSenaste fel (' + ago(a.lastErr) + '): ' + a.lastMsg : '');
      var name = document.createElement('b');
      var dot = document.createElement('i');
      dot.className = 'stDot'; dot.style.background = COL[a.state] || '#78909c';
      name.appendChild(dot); name.appendChild(document.createTextNode(a.name));
      var info = document.createElement('span');
      info.textContent = a.state === 'ok' ? 'ok · ' + ago(a.lastOk) + (a.count != null ? ' · ' + a.count + (a.name.indexOf('Fartyg') === 0 ? ' fartyg' : ' tåg') + ' kända' : '') + (a.err ? ' · ' + a.err + ' fel' : '')
        : a.state === 'oanvänd' ? 'inte använd än'
        : a.note + (a.lastErr != null && a.state !== 'av' ? ' · ' + ago(a.lastErr) : '');
      row.appendChild(name); row.appendChild(info);
      el.appendChild(row);
    });
    var p = document.createElement('p');
    p.className = 'srvNote';
    p.textContent = 'Uppdateras var 10:e sekund. Fartyg visas bara där AISStream har mottagare. Räknas sedan servern startade (' + ago(j.uptime).replace(' sedan', '') + '). Grön = fungerar, röd = senaste anropet misslyckades, gul = pausad för många anrop, grå = av eller inte använd.';
    el.appendChild(p);
  }).catch(function () { el.textContent = 'Kunde inte hämta status.'; }).then(function () {
    // Uppdatera så länge listan syns
    clearTimeout(el._stT);
    el._stT = setTimeout(function () { if (el.isConnected && el.offsetParent) window.showStatus(el); }, 10000);
  });
};
