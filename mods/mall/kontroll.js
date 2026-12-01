// Handkontrollens del: en knapp som skickar till moddens del i spelet.
export default function (ctl) {
  ctl.addButton('🧨', { title: 'Smäll', down: () => ctl.send('kasta') });
  return { stop() { } };
}
