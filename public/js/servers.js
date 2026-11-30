// Serverlistan (fliken "Servrar" i menyerna): huvudservern först, sedan andra som anmält sig dit.
// el: elementet listan ritas i, page: sidan som länkarna öppnar på servern ('/' eller '/tv?solo=1').
window.showServers = function (el, page) {
  el.textContent = 'Hämtar servrar…';
  fetch('api/servrar').then(function (r) { return r.json(); }).then(function (j) {
    el.textContent = '';
    var list = (j.main ? [{ url: j.main.url, name: 'Huvudserver', players: j.main.players }] : []).concat(j.servers || []);
    var here = location.href.replace(/[?#].*$/, '').replace(/\/(tv)?$/, '');
    list.forEach(function (s) {
      var a = document.createElement('a');
      a.className = 'srv';
      a.href = s.url + page;
      var name = document.createElement('b'); name.textContent = s.name;
      var info = document.createElement('span');
      info.textContent = (s.url.replace(/^https?:\/\//, '') === here.replace(/^https?:\/\//, '') ? 'du är här · ' : '') +
        (s.players == null ? '?' : s.players) + ' spelare';
      a.appendChild(name); a.appendChild(info);
      el.appendChild(a);
    });
    var p = document.createElement('p');
    p.className = 'srvNote';
    p.textContent = (j.error ? j.error + '. ' : '') + 'Vill du ha en egen server i listan? Se README i spelets GitHub-repo.';
    el.appendChild(p);
  }).catch(function () { el.textContent = 'Kunde inte hämta serverlistan.'; });
};
