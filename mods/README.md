# Moddar

Moddar lägger till saker i spelet. Ingen modd är på från början: serverns admin installerar och slår på
dem på `/admin`, och spelarna får dem automatiskt från servern de spelar på.

## Installera en modd (för serveradmins)

Öppna `/admin` och gå till **Moddar**. Det finns tre sätt:

- **Officiella moddar:** tryck *Visa listan* och sedan *Installera*. Listan finns i [index.json](index.json).
- **Från en länk:** en länk till en zip-fil, eller ett GitHub-repo (`https://github.com/namn/repo`).
- **Från en zip-fil** på datorn.

En installerad modd är avstängd tills du slår på den. Den sparas i `mods/<id>/` på servern
(ändra mappen med `MODS_DIR` i `.env`), och vilka moddar som är på sparas i `data/settings.json`.
Påslagna moddar visas som ikoner i serverlistan. När du slår på eller av en modd laddas den om direkt
för alla spelare, utan omstart.

Ligger servern bakom nginx behöver uppladdningen en större gräns, t.ex. `client_max_body_size 30m;`
för adressen `api/admin/moddar/`.

> Moddar kör egen kod på servern och hos spelarna. Installera bara moddar du litar på.

## Gör en egen modd

Börja från [mall/](mall/), som är en färdig liten modd (en ofarlig smäll när man trycker B eller 🧨).
En modd är en mapp med `manifest.json` och upp till tre delar:

| Fil | Körs | Gör |
|---|---|---|
| `server.js` | på servern | Avgör allt som ska vara rättvist: träffar, skada, explosioner |
| `tv.js` | i spelet | Grafik, kamera, tangenter, det spelaren ser |
| `kontroll.js` | i mobilens handkontroll | Knappar för mobilen |

Alla delar är valfria. En modd som bara ändrar grafiken behöver bara `tv.js`.

### manifest.json

```json
{
  "id": "min-modd",
  "namn": "Min modd",
  "version": "1.0.0",
  "beskrivning": "Vad den gör, visas för admin.",
  "ikon": "🧩",
  "api": 1,
  "kraver": [],
  "server": "server.js",
  "spel": "tv.js",
  "kontroll": "kontroll.js"
}
```

- `id` = mappens namn: små bokstäver, siffror och `-`.
- `kraver`: id för andra moddar som måste vara på först, t.ex. `["fordon"]`.
- `api`: vilken version av modd-API:t modden är gjord för (nu `1`).

Allt i mappen utom `server.js` och mappen `server/` kan spelarna hämta, t.ex. modeller (`.glb`) och ljud.
Lägg därför hemligheter och serverkod i `server.js` eller `server/`.

Testa lokalt: lägg mappen i `mods/`, starta servern, slå på modden på `/admin` och ladda om spelet.

### Servern: server.js

```js
module.exports = function (api) {
  api.on('message', (spelare, data) => { /* från moddens del i spelet */ });
  return { stop() { /* städa upp */ } };
};
```

| | |
|---|---|
| `api.on(händelse, fn)` | `'message'` (spelare, data), `'join'` / `'leave'` (spelare), `'damage'` / `'destroyed'` (ev), `'explosion'` (ev) |
| `api.send(spelare, data)` | Till moddens del i spelet hos en spelare |
| `api.sendNear({lat, lon, alt} eller spelare, meter, data)` | Till alla inom så många meter |
| `api.broadcast(data)` | Till alla spelare |
| `api.players()` / `api.player(id)` | Spelare: `{ id, name, lat, lon, alt, kind, alive }` |
| `api.distance(a, b)` | Meter mellan två `{lat, lon, alt}` |
| `api.explode({ lat, lon, alt, r, dmg, by, kind })` | Explosion: skada `dmg` i mitten som avtar ut till radien `r` meter. Visas för alla inom 5 km |
| `api.health.get(id)` / `.set(id, hp, max, {lat, lon})` / `.damage(id, mängd, info)` / `.remove(id)` | Hälsa. Spelare heter `p:<id>` och har 100 från början. Egna saker, t.ex. `bil:12`, skapas med `set` |
| `api.setTimeout` / `api.setInterval` / `api.clearTimer` | Som vanligt, men stoppas när modden stängs av |
| `api.load()` / `api.save(obj)` | Liten JSON-lagring för modden (`data/mods/<id>.json`) |
| `api.log(...)` | Logg i serverns konsol |

Spelare som får 0 i hälsa kraschar och startar om med full hälsa.

### Spelet: tv.js

```js
export default function (game) {
  game.on('frame', (dt) => { /* varje bildruta */ });
  return { stop() { /* ta bort det modden lagt i scenen */ } };
}
```

| | |
|---|---|
| `game.on(händelse, fn)` | Se nedan. Tas bort automatiskt när modden stängs av |
| `game.send(data)` | Till moddens serverdel |
| `game.sendControl(data)` | Till moddens del i handkontrollen |
| `game.THREE`, `scene`, `camera`, `renderer` | Three.js 0.162 (WebGL 1) |
| `game.terrain.heightAt(x, z)`, `game.buildings` | Marken och husen |
| `game.toWorld(lat, lon, alt)` / `game.toLatLon(v)` | Mellan lat/lon och världen (meter; X öster, Y upp, Z söder) |
| `game.vehicle`, `game.kind`, `game.state` | Fordonet (`.pos`), `'plane'`/`'car'`/`'heli'`/`'gps'`/`'train'`, `'loading'`/`'play'`/`'crash'` |
| `game.input` | Styrningen just nu (`pitch`, `roll`, `yaw`, `throttle`, `brake`), går att ändra i `'input'` |
| `game.hp`, `game.playerId` | Egen hälsa `{ hp, max, dead }` och id |
| `game.showMsg(stor, liten)`, `game.showBoom({lat, lon, alt, r})` | Text mitt på skärmen, en explosion bara hos spelaren |
| `game.url` | Adressen till moddens mapp, för modeller och ljud |
| `game.models` | Spelets fordonsmodeller: `makeCar()`, `makePlane()`, `makeHeli()`, `makeAirliner(färg)` |
| `game.mod(id)` | `api` från en annan modd (det den returnerar som `{ api, stop }`), t.ex. `game.mod('fordon')` |
| `game.lockSetting(nyckel, skäl)` | Låser en inställning i menyn och mobilen (t.ex. `'vehicle'`), skälet visas om någon försöker. `game.lockSetting(nyckel)` låser upp. Moddens egna `setSetting` fungerar ändå. |
| `game.players()` | Andra spelare: `[{ id, name, lat, lon }]` |
| hook `'setting'` (nyckel, värde) | Returnera `true` för att säga nej till en ändring från menyn/mobilen (t.ex. en startplats för nära någon) |

Händelser: `'input'` (dt, input) efter att styrningen lästs, `'camera'` (dt) efter kameran, `'frame'` (dt) precis
före ritningen, `'key'` / `'keyup'` (KeyboardEvent; returnera `true` om tangenten är hanterad),
`'server'` (data) och `'control'` (data) från moddens andra delar, `'boom'` (explosion), `'hp'` (`{ id, hp, max }`),
`'crash'`, `'respawn'` och `'rebase'` (dx, dz). Världen flyttas då och då så att fordonet är nära origo:
flytta egna saker med `x -= dx, z -= dz` i `'rebase'`.

Kartdata för moddar: `api/platser/<x>/<y>.json` (z14) ger flygplatsernas plattor, helikopterplattor,
parkeringar och parkeringsgångar från OpenStreetMap (se `fetchSpots` i `server.js`). Modden [fordon](fordon/)
använder den och har ett api för andra moddar (parkerade fordon, ta/ställa fordon, rörliga fordon).
Modden [tredje-person](tredje-person/) använder fordons api för att kliva in i parkerade fordon, och `game.setFocus(pos, hdg)` för att låta kartan, terrängen och minikartan följa gubben i stället för fordonet.

### Handkontrollen: kontroll.js

```js
export default function (ctl) {
  ctl.addButton('💣', { down: () => ctl.send('kasta'), up: () => {} });
  return { stop() { } };
}
```

`ctl.send(data)` går till moddens del i spelet (`'control'`), `ctl.on('game', fn)` tar emot från `game.sendControl`.
`ctl.addElement(el)` lägger till ett eget element, t.ex. en joystick. `ctl.vehicle` och `ctl.solo` (spelet visas i mobilen) finns också.
Knappar och element tas bort när modden stängs av.

### Prestanda

Spelet ska gå på svaga datorer och gamla Chromecasts. Använd `InstancedMesh` för många likadana saker,
gör inget tungt i `'frame'`, och skicka till servern bara när något händer (högst 60 meddelanden per sekund).

### Lägga till en modd i den officiella listan

Gör en pull request med modden i `mods/<id>/` och en rad i `index.json`.
