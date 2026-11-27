# Storico delle versioni

Le versioni fino alla 1.3.1 sono state sviluppate fra il 14 e il 15 ottobre 2026 da Giuseppe Lupo con Claude Code (Claude Opus 5.5). Idee e decisioni di prodotto di Giuseppe; codice, prove e deploy di Claude, con le verifiche sul display fatte da Giuseppe guardando la cornice.

## Firmware

### 1.3.1 · 15 ottobre 2026
- Il cuore della foto corrente segue lo stato del server: un cuore annullato dalla pagina torna bianco sulla cornice (per 90 secondi dopo un tocco vale il tocco locale).

### 1.3.0 · 15 ottobre 2026
- **Cuore** in basso a destra: toccato diventa rosso e la cornice chiama `/device/heart`; il server manda una notifica push al telefono ("❤️ A casa: hanno visto la tua foto").
- **"Lì, adesso"**: seconda riga sotto le coordinate con ora locale del luogo, temperatura, meteo e distanza da casa; aggiornata ogni minuto ridisegnando solo la fascia dell'etichetta (copia della foto originale in PSRAM e `esp_cache_msync`).
- Font 11×16 per la seconda riga, con simbolo dei gradi e puntino separatore disegnati a mano.

### 1.2.1 · 15 ottobre 2026
- Durante l'OTA la scritta "Aggiornamento" resta 2 secondi, poi la retroilluminazione si spegne fino al riavvio. Prima lo schermo mostrava disturbi pesanti: mentre si scrive la flash la PSRAM, dove stanno i framebuffer, non è leggibile.

### 1.2.0 · 15 ottobre 2026
- **Coordinate e mappa**: etichetta con le coordinate sulle foto che hanno il GPS; toccandola si apre la mappa generata dal server; un tocco o 60 secondi riportano alla foto.
- Ultimo tocco inviato al server (`X-Frame-Touch`) per verificare a distanza l'orientamento del touch senza vedere lo schermo.
- Modalità notte disattivata di default.
- Corretto: dopo aver chiuso la mappa l'etichetta restava visibile ma non più toccabile.

### 1.1.2 · 14 ottobre 2026
- La versione OTA che non parte (rollback del bootloader) viene ricordata in NVS e non riprovata: senza, la cornice avrebbe potuto reinstallarla in un ciclo infinito.

### 1.1.1 · 14 ottobre 2026
- Solo cambio di versione, per provare l'OTA vero: installata da sola e confermata.

### 1.1.0 · 14 ottobre 2026 (ultima installazione via USB)
- Task di rete separato sul core 0, coda verso il loop sul core 1.
- `/device/state` ogni minuto: impostazioni, firmware disponibile, numero di foto in archivio.
- **OTA con rollback**: `verifyRollbackLater()` ridefinita, conferma dopo il primo contatto riuscito col server, riavvio dopo 10 minuti senza conferma.
- **Touch GT911**: tap per le informazioni, scorrimento per l'archivio, ritorno alla foto corrente dopo 3 minuti.
- **Notte e luminosità**: NTP con fuso italiano, retroilluminazione spenta o attenuata via PWM dell'espansore.
- Corretto: le `struct` spostate in `types.h` perché i prototipi generati da Arduino le precedevano.

### 1.0.0 · 14 ottobre 2026
- Prima versione: controllo ogni 60 secondi con ETag (`304` se nulla di nuovo), download in PSRAM, decodifica JPEGDEC nel framebuffer nascosto e scambio dei due framebuffer.
- WiFi con WiFiManager (portale `Cornice-Setup`) e TLS verificato con ISRG Root X1/X2.
- Piedinatura, timing del pannello e protocollo dell'espansore ricavati dagli esempi ufficiali Waveshare, dopo aver identificato la scheda dal log di avvio del firmware di fabbrica.

## Server

### 1.4.0 · 27 novembre 2026
Sviluppata con Claude Code (Claude Sonnet 5.5).
- **Messaggio in sovraimpressione**: testo libero (140 caratteri, 4 righe) grande e a capo automatico su riquadro scuro, distinto dalla didascalia. Dalla pagina si sceglie la posizione (basso, centro, alto) e l'anteprima si aggiorna mentre si scrive; da `/api/share` (parametro `message=`) sta in basso. Le misure evitano etichetta delle coordinate e cuore della cornice.
- Il testo è disegnato dentro la foto: il firmware non cambia e il messaggio resta anche in archivio. Salvato anche nel `.json` accanto alla foto.
- Emoji a colori nella composizione sul server (`fonts-noto-color-emoji` e `fontconfig` nel Dockerfile).
- Errore di deploy: senza il pacchetto `fontconfig` l'immagine non aveva configurazione dei font; nel container la torta di prova usciva enorme e le altre due emoji in bianco e nero (sul Mac non si vedeva). Scoperto con una prova in un container isolato e corretto subito.
- La didascalia disegnata dalla pagina si ferma prima del cuore.
- Il sorgente del Comando Rapido chiede anche il messaggio; il file firmato va rigenerato e reimportato sull'iPhone.

### 1.3.1 · 15 ottobre 2026
- Annullamento del cuore dalla pagina (`POST /api/heart/undo`, link "annulla" accanto a "Vista da casa"); `/device/state` comunica i cuori della foto corrente.

### 1.3 · 15 ottobre 2026
- Notifiche Web Push (chiavi VAPID generate al primo avvio), iscrizione dalla pagina, notifica di prova.
- Endpoint del cuore con limite di una notifica ogni 15 secondi; cuori salvati nei metadati della foto e mostrati sulla pagina.
- Ora locale e meteo da Open-Meteo (cache 10 minuti), città di casa con geocodifica Nominatim e distanza.
- La pagina si ricarica da sola quando è più vecchia del server (`app_version`): una foto inviata da una pagina aperta prima dell'aggiornamento era arrivata senza coordinate.

### 1.2 · 15 ottobre 2026
- Posizione per ogni foto (dall'EXIF, nel `.json` accanto alla foto in archivio).
- `map.mjs`: planisfero Natural Earth, zoom della zona, luogo, coordinate e data, in SVG convertito da sharp; cache per foto.
- Corretto: righe orizzontali attraverso tutta la mappa causate da Russia e Fiji che scavalcano l'antimeridiano.
- Errore di deploy: il Dockerfile copiava solo `server.mjs` e il container è andato in crash per circa un minuto; corretto con `COPY *.mjs`.
- Notte disattivata di default (aveva spento lo schermo a mezzanotte senza che fosse stata chiesta).

### 1.1 · 14 ottobre 2026
- Didascalie proposte dall'EXIF (luogo da Nominatim, solo nomi in alfabeto latino perché il font non ha ideogrammi), disegnate nella foto.
- Impostazioni notte e luminosità.
- Archivio sfogliabile dalla cornice, firmware OTA, Comando Rapido iPhone firmato, pagina installabile con share target Android.
- `sharp` per comporre lato server le foto condivise; font DejaVu nel container.

### 1.0 · 14 ottobre 2026
- Backend Node senza dipendenze su `labs.giuseppelupo.net/cornice/`, container Docker sulla rete `edge` dietro Caddy, seguendo lo stesso schema del progetto Tamagotchi.
- Foto composte nel browser (foto intera + sfondo sfocato), accettate solo come JPEG baseline 1024×600.

### 0.1 · 14 ottobre 2026 (dismessa)
- Prima versione in PHP su `giuseppelupo.net/lab/` (hosting condiviso), composizione con GD. Funzionava, ma il backend doveva stare su `labs`: riscritta in Node lo stesso giorno. Il codice resta in `server/`.
