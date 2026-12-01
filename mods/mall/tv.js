// Spelets del: tangenten B (eller knappen i mobilen) ber servern om en smäll.
export default function (game) {
  function kasta() {
    if (game.state === 'play') game.send('kasta');
  }

  game.on('key', (e) => {
    if (e.code !== 'KeyB') return false;
    if (!e.repeat) kasta();
    return true;                       // tangenten är hanterad
  });
  game.on('control', (d) => { if (d === 'kasta') kasta(); });     // från mobilens knapp
  game.on('server', (d) => {                                      // från moddens serverdel
    game.showMsg('', d.text);
    setTimeout(() => game.showMsg('', ''), 800);
  });

  return { stop() { } };
}
