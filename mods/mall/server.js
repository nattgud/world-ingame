// Serverdelen: servern avgör alltid. Spelaren ber om en smäll, servern bestämmer var och hur stor.
module.exports = function (api) {
  const senast = new Map();   // spelar-id -> tid för senaste smällen

  api.on('message', (spelare, data) => {
    if (data !== 'kasta' || !spelare.alive) return;
    const nu = Date.now();
    if (nu - (senast.get(spelare.id) || 0) < 1000) return;   // högst en smäll per sekund
    senast.set(spelare.id, nu);
    // Vid spelarens position (som servern känner till), ofarlig: dmg 0
    api.explode({ lat: spelare.lat, lon: spelare.lon, alt: spelare.alt + 3, r: 6, dmg: 0, by: spelare.id, kind: 'smällare' });
    api.send(spelare, { text: 'Pang!' });
  });

  api.on('leave', (spelare) => senast.delete(spelare.id));

  return { stop() { senast.clear(); } };
};
