# World Ingame

Flyg och kör var du vill på jorden i 3D, direkt i webbläsaren. Terrängen, flygbilderna och byggnaderna är riktiga.
Styr med tangentbordet, eller luta mobilen som en ratt och visa spelet på TV:n.
I Sverige kan du också se riktiga tåg i realtid och åka med dem, och på haven riktiga fartyg.

Spela direkt på huvudservern: **https://anderssondavid.se/vehicle/**

## Kör på din egen dator

1. Installera **Node.js 18 eller nyare** från https://nodejs.org
2. Ladda ner koden: `git clone https://github.com/nattgud/flyg-och-kor.git`, eller *Code › Download ZIP* på GitHub.
3. Starta:
   - **Windows:** dubbelklicka på `start.bat`
   - **Mac/Linux:** kör `./start.sh` i en terminal

   Eller kör `npm install` och sedan `npm start`.
4. Öppna **http://localhost:3000/tv?solo=1** i webbläsaren.

Styrning på datorn: piltangenter/WASD styr, Q/E gas, mellanslag broms. 1 flyg, 2 bil, 5 tåg (T byter tåg),
C kamera, R omstart. Menyn har resten (fordon, startplats, kvalitet m.m.).

## Egna nycklar (för fartyg och tåg)

Spelet fungerar utan nycklar, men då visas inga fartyg och inga tåg. Båda nycklarna är gratis.

### 1. Skaffa nycklarna

**Fartyg – AISStream**
1. Gå till https://aisstream.io och logga in (med ett GitHub-konto).
2. Öppna **API Keys** och skapa en ny nyckel.
3. Kopiera nyckeln.

AISStream visar bara fartyg där frivilliga har mottagare på land. Täckningen är god i t.ex. Europa och USA,
men på vissa platser (t.ex. Bahamas) syns inga fartyg alls.

**Tåg – Trafikverket** (bara Sverige)
1. Gå till https://api.trafikinfo.trafikverket.se och välj **Registrera** / skapa konto.
2. Bekräfta e-posten och logga in.
3. Skapa en nyckel under **Mina sidor** (nycklar) och kopiera den.

### 2. Lägg in dem i programmet

1. Kopiera filen `.env.example` till en ny fil som heter **`.env`**, i samma mapp som `server.js`.
2. Klistra in nycklarna efter likhetstecknet:
   ```
   AISSTREAM_KEY=din-aisstream-nyckel
   TRAFIKVERKET_KEY=din-trafikverket-nyckel
   ```
3. Spara och starta om servern.

Nycklarna stannar på din server och skickas aldrig till webbläsaren. Dela inte `.env`-filen
(den är redan undantagen från git).

## Spela med mobilen

Mobilen kan användas som handkontroll (luta den för att styra) eller spela själv. Webbläsare ger bara
tillgång till rörelsesensorerna över **HTTPS**, så för mobilstyrning behöver servern ligga på en adress med HTTPS,
t.ex. bakom nginx med Let's Encrypt eller via en HTTPS-tunnel. Sätt `HOST=0.0.0.0` i `.env` om andra enheter ska nå servern.

Startsidan (`/`) är handkontrollen. Tryck **📺 Starta på TV** för att casta till en Chromecast, eller öppna
`/tv` på en annan skärm och skriv in rumskoden.

## Serverlistan

Alla servrar visas under fliken **Servrar** i spelets meny, med huvudservern först. Så får din server synas där:

1. Servern måste nås från internet på en publik adress.
2. Lägg till i `.env`:
   ```
   PUBLIC_URL=https://min-server.example.se
   SERVER_NAME=Mitt namn på servern
   ```
3. Starta om. Servern anmäler sig till huvudservern direkt och sedan var 5:e minut.
   Huvudservern kontrollerar att adressen svarar innan den visas. En server som slutar anmäla sig försvinner efter 15 minuter.

Utan `PUBLIC_URL` syns servern inte i listan, men du kan ändå bläddra bland de andra.

## Serveradmin

På `/admin` (t.ex. `http://localhost:3000/admin`) styr du din server:

- **Funktioner:** slå av och på andra spelare, röstchatt, pratbubblor, riktiga flygplan, fartyg och tåg. Ändringar gäller direkt.
- **Serverlistan:** servernamn och om servern ska synas i listan. Påslagna funktioner visas som ikoner i listan.
- **Moddar:** installera, slå på och av moddar. Se [mods/README.md](mods/README.md), där står också hur man gör egna.
- **Spelare:** se vilka som spelar, **kicka** (kan komma tillbaka efter 2 minuter) eller **blockera** (efter IP-adress).

Så slår du på den:

1. Lägg till ett långt, hemligt lösenord i `.env`:
   ```
   ADMIN_KEY=ett-långt-hemligt-lösenord
   ```
2. Starta om servern och öppna `/admin`. Logga in med lösenordet.

Inställningarna sparas i `data/settings.json`. Utan `ADMIN_KEY` är adminsidan avstängd.
Efter tio felaktiga inloggningsförsök spärras adressen i tio minuter.

## Status för tjänsterna (felsökning)

Under **Servrar & status** i menyn visas varje extern tjänst som spelet använder: höjddata, flygbilder,
byggnader, väder, flygplan, tåg, fartyg och träd. Samma uppgifter finns som JSON på `/api/status`.

- **Grön:** senaste anropet lyckades.
- **Röd:** senaste anropet misslyckades, med orsak. Det kan t.ex. vara *gränsen nådd (HTTP 429)*,
  *nekad, kontrollera nyckeln* eller *svarar inte*.
- **Gul:** pausad efter för många anrop. Servern försöker igen själv.
- **Grå:** avstängd, för att nyckeln saknas, eller inte använd än.

Siffrorna räknas från när servern startade. Håll musen över en rad för att se antalet anrop och senaste felet.

## Docker (valfritt)

```bash
docker compose up -d      # spelet på http://localhost:3088/tv?solo=1
```

`.env` läses in automatiskt.

## Inställningar

Alla är valfria och sätts i `.env`.

| Variabel | Standard | Vad |
|---|---|---|
| `AISSTREAM_KEY` | – | Nyckel för fartyg |
| `TRAFIKVERKET_KEY` | – | Nyckel för tåg |
| `PORT` / `HOST` | `3000` / `127.0.0.1` | Var servern lyssnar |
| `PUBLIC_URL` / `SERVER_NAME` | – | Din servers adress och namn i serverlistan |
| `ADMIN_KEY` | – | Lösenord till adminsidan `/admin`. Tomt = avstängd |
| `DATA_DIR` | `data/` | Var inställningarna sparas |
| `MODS_DIR` | `mods/` | Var installerade moddar ligger |
| `MAIN_SERVER` | huvudservern | Vilken server listan hämtas från och anmäls till. Tomt = din server blir sin egen huvudserver |
| `CACHE_TTL_MIN` / `CACHE_MAX_GB` | `720` / `5` | Hur länge och hur mycket hämtad kartdata sparas i `cache/` |
| `OSM_USER_AGENT` | – | Kontaktuppgift till OpenStreetMap-tjänsterna (rekommenderas av deras villkor) |

## Datakällor

| Data | Källa | Licens |
|---|---|---|
| Höjd | AWS Terrain Tiles (Mapzen) | Öppen, med attribution |
| Flygbilder i Sverige | Lantmäteriets ortofoto | CC BY 4.0 |
| Flygbilder utanför Sverige | Bing / Esri | Leverantörernas villkor (gråzon, för privat bruk) |
| Satellit 10 m | Sentinel-2 cloudless av EOX | CC BY-NC-SA 4.0 |
| Byggnader, vägar, adresser | OpenStreetMap (OpenFreeMap, Overpass, Nominatim) | ODbL |
| Träd | Meta & WRI, Global Canopy Height | CC BY 4.0 |
| Fartyg | AISStream | Deras villkor, egen nyckel |
| Tåg | Trafikverket | Deras villkor, egen nyckel |

Attributionen visas i spelet. Spelet har inget byggsteg och använder Three.js 0.162 (WebGL 1, för äldre Chromecast).

## Licens

Koden är MIT-licensierad, se [LICENSE](LICENSE). Datakällorna ovan har egna villkor.
