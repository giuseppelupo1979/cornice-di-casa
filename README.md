# Cornice di casa

Una cornice digitale da 7 pollici che si aggiorna da sola. Sono in giro per il mondo, scatto una foto, la mando dal telefono e entro un minuto compare sulla cornice in salotto, con la didascalia, le coordinate del luogo, l'ora e il meteo di lì. A casa toccano un cuore sullo schermo e sul mio telefono arriva la notifica: hanno visto la foto.

Progetto di Giuseppe Lupo, sviluppato con Claude Code (modello Claude Opus 5.5) a ottobre 2026.

![Architettura](docs/img/architettura.png)

## Cosa fa

**Dal telefono**
- Pagina web protetta da password su `labs.giuseppelupo.net/cornice/`, installabile come app. Si sceglie o si scatta una foto, il telefono la compone già a 1024×600 (foto intera al centro, bande laterali riempite dalla stessa foto sfocata) e la invia.
- Messaggio in sovraimpressione, facoltativo: testo grande (fino a 140 caratteri, emoji comprese) in basso, al centro o in alto, con anteprima mentre si scrive.
- Didascalia proposta automaticamente dai dati della foto: luogo (dal GPS, tradotto in nome con Nominatim) e data di scatto. Si può modificare, l'anteprima si aggiorna subito.
- Invio da Condividi: su iPhone con un Comando Rapido firmato (*Invia alla cornice*), su Android installando la pagina come app (share target).
- Notifica push quando a casa toccano il cuore sulla cornice.
- Impostazioni della cornice: modalità notte (spenta o attenuata, con orari), luminosità di giorno e di notte, città di casa per la distanza.
- Stato in tempo reale: cornice online, foto già sullo schermo, versione del firmware.

**Sulla cornice**
- Nuove foto entro un minuto. Se non è cambiato nulla il server risponde `304` e non si scarica niente.
- Etichetta con le coordinate in alto a destra quando la foto ha il GPS, e sotto: *lì sono le 03:12 · 14°C sereno · 9412 km da casa*. Si aggiorna ogni minuto.
- Toccando l'etichetta si apre un planisfero con il punto, lo zoom della zona, il nome del luogo e la data.
- Cuore in basso a destra: toccato, diventa rosso e parte la notifica verso il telefono.
- Tocco: barra informazioni (data, posizione nell'archivio, WiFi, versione). Scorrimento a sinistra e destra: le ultime 60 foto. Dopo 3 minuti torna alla foto corrente.
- Modalità notte con orari presi da NTP (fuso italiano); di notte un tocco riaccende lo schermo per un minuto.
- Aggiornamento del firmware a distanza (OTA) con ritorno automatico alla versione precedente se quella nuova non riesce a ricollegarsi.

| Foto composta con didascalia automatica | Mappa aperta toccando le coordinate |
|---|---|
| ![Foto composta](docs/img/foto-composta.jpg) | ![Mappa](docs/img/mappa.jpg) |

## Come è fatta

```
cloud/                 backend (container Docker "cornice" sul VPS)
  server.mjs           HTTP: pagina, API, endpoint della cornice, push, OTA
  map.mjs              mappa 1024x600 in SVG -> JPEG (Natural Earth via world-atlas)
  public/              pagina web, service worker, manifest, Comando Rapido firmato
  tools/               generatori: config, Comando Rapido, JPEG di prova con GPS, schema
firmware/
  Cornice/             sketch Arduino per ESP32-S3
  pubblica-ota.sh      compila e pubblica un nuovo firmware: la cornice lo installa da sola
docs/
  INSTALLAZIONE.md     hardware necessario e installazione passo passo
  img/                 immagini del README
server/                prima versione PHP (obsoleta, tenuta per lo storico)
CHANGELOG.md           storico delle versioni
```

### Backend (`cloud/`)

Node 22 con quattro dipendenze: `sharp` per le immagini, `world-atlas` e `topojson-client` per i confini della mappa, `web-push` per le notifiche. Gira in un container read-only dietro Caddy, che inoltra `/cornice/*`.

| Rotta | Chi la usa | Cosa fa |
|---|---|---|
| `GET /cornice/` | telefono | pagina (HTML, JS e CSS statici, CSP rigida) |
| `POST /api/login`, `/api/logout` | telefono | cookie firmato HMAC valido un anno |
| `GET /api/status` | telefono | stato della cornice, foto corrente, coordinate, "lì, adesso", cuori |
| `POST /api/upload` | telefono | JPEG 1024×600 baseline già composto + didascalia, messaggio, coordinate e data negli header |
| `POST /api/share` | Comando Rapido | foto qualsiasi con `Authorization: Bearer` e parametri `caption`, `message`; la compone il server |
| `POST /api/settings`, `/api/home` | telefono | notte e luminosità; città di casa (geocodifica Nominatim) |
| `GET /api/push/key`, `POST /api/push/subscribe`, `/api/push/test` | telefono | iscrizione alle notifiche Web Push |
| `GET /api/place` | telefono | nome del luogo da coordinate, per la didascalia |
| `GET /device/state` | cornice | ogni 60 s: foto corrente, impostazioni, "lì, adesso", firmware disponibile |
| `GET /frame?back=N` | cornice | foto corrente (`N=0`) o N-esima precedente, con `X-Lat`/`X-Lng` |
| `GET /frame/map?back=N` | cornice e telefono | mappa della foto |
| `POST /device/heart` | cornice | cuore toccato: notifica push al telefono |
| `GET /device/firmware` | cornice | binario OTA con `x-MD5` |

La cornice si autentica con l'header `X-Frame-Token`. Dati in `data/` (fuori dall'immagine Docker): `config.json`, foto corrente, archivio delle ultime 60 con un `.json` accanto a ogni foto (didascalia, coordinate, data, cuori), mappe in cache, impostazioni, chiavi VAPID, iscrizioni push, firmware.

Servizi esterni gratuiti e senza chiave: Nominatim (OpenStreetMap) per i nomi dei luoghi, con al massimo una richiesta al secondo e cache; Open-Meteo per ora locale e meteo, con cache di 10 minuti.

### Firmware (`firmware/Cornice/`)

Arduino core esp32 3.3.11, librerie JPEGDEC, WiFiManager, ArduinoJson.

- **Display**: pannello RGB a 16 bit pilotato con `esp_lcd`, due framebuffer in PSRAM. Ogni foto si decodifica nel buffer nascosto e si scambia al vsync, senza strappi. Etichetta, cuore e barra informazioni si disegnano sopra.
- **Espansore I/O** CH32V003 a `0x24` (protocollo Waveshare): retroilluminazione, reset di touch e LCD, PWM della luminosità (registro `0x05`, invertito).
- **Touch** GT911 a `0x5D`, letto in polling: tap, scorrimento orizzontale, aree attive (etichetta e cuore).
- **Due core**: il task di rete sul core 0 (stato, foto, mappa, cuore, OTA) passa le immagini al loop sul core 1 con una coda. Il touch resta reattivo durante i download.
- **TLS** verificato con le root ISRG X1 e X2 (`roots.h`), valide fino al 2035 e al 2040.
- **OTA** con il rollback del bootloader: il firmware nuovo parte "in prova" e si conferma solo dopo il primo contatto riuscito col server. Se non ci riesce entro 10 minuti si riavvia e torna al precedente; la versione fallita resta in NVS e non viene riprovata. Durante la scrittura della flash la retroilluminazione si spegne, perché la PSRAM non è leggibile e il pannello mostrerebbe disturbi.
- **Notte**: ora da NTP, fuso `CET-1CEST`.
- **Font**: bitmap 17×24 e 11×16 (STMicroelectronics, licenza BSD) con gradi e puntino disegnati a mano.

## Installazione

Hardware necessario, configurazione del server, prima programmazione via USB e aggiornamenti successivi: **[docs/INSTALLAZIONE.md](docs/INSTALLAZIONE.md)**.

In breve:

```bash
# server
cd cloud && mkdir -p data
node tools/crea-config.mjs "una password lunga" > data/config.json
docker compose up -d --build          # rete Docker "edge" con Caddy davanti

# firmware: copiare secrets.example.h in secrets.h e incollare device_token, poi la prima volta via USB
arduino-cli compile --fqbn "esp32:esp32:esp32s3:PSRAM=opi,FlashSize=16M,PartitionScheme=app3M_fat9M_16MB,FlashMode=qio" firmware/Cornice
arduino-cli upload -p /dev/cu.usbmodemXXXX --fqbn "esp32:esp32:esp32s3:PSRAM=opi,FlashSize=16M,PartitionScheme=app3M_fat9M_16MB,FlashMode=qio" firmware/Cornice

# aggiornamenti successivi, senza cavo
bash firmware/pubblica-ota.sh
```

## Sicurezza

- Nessun segreto nel repository: `segreti/`, `firmware/Cornice/secrets.h` e `cloud/data/` sono esclusi; `cloud/config.example.json` e `firmware/Cornice/secrets.example.h` mostrano il formato.
- Password della pagina salvata come scrypt, cookie `HttpOnly`, `Secure`, `SameSite=Strict`, controllo dell'`Origin` sulle richieste che modificano, massimo 8 tentativi sbagliati ogni 15 minuti per IP.
- Token della cornice e token di condivisione confrontati in tempo costante.
- Il Comando Rapido non contiene il token: lo chiede iOS all'importazione.
- I binari compilati contengono il token della cornice: per questo `build/` non va mai pubblicato, e il server consegna il firmware OTA solo con `X-Frame-Token`.

## Storico

Vedi **[CHANGELOG.md](CHANGELOG.md)**: firmware dalla 1.0.0 alla 1.3.1 e server dalla prima versione PHP alla 1.4.0, con le scelte e gli errori di percorso.

## Crediti

- Hardware ed esempi: [Waveshare ESP32-S3-Touch-LCD-7B](https://docs.waveshare.com/ESP32-S3-Touch-LCD-7B).
- Confini: [Natural Earth](https://www.naturalearthdata.com/) via [world-atlas](https://github.com/topojson/world-atlas) (dominio pubblico).
- Luoghi: [Nominatim](https://nominatim.org/) / © contributori OpenStreetMap. Meteo: [Open-Meteo](https://open-meteo.com/).
- Font bitmap: STMicroelectronics (BSD).
