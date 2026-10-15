# Hardware e installazione

## Hardware necessario

| Componente | Note |
|---|---|
| **Waveshare ESP32-S3-Touch-LCD-7B** | ESP32-S3R8 (8 MB PSRAM ottale), 16 MB flash, schermo IPS 7" 1024×600 RGB, touch capacitivo GT911, espansore I/O CH32V003, slot microSD, CAN e RS485 (non usati). Attenzione a non confonderla con la versione senza "B" (800×480, espansore CH422G): piedinatura ed espansore sono diversi. |
| **Alimentatore USB-C 5 V, almeno 2 A** | La scheda con retroilluminazione al massimo e WiFi attivo assorbe circa 500-700 mA; un alimentatore da telefono di qualità basta. |
| **Cavo USB-C dati** | Serve solo per la prima programmazione. La scheda ha due porte: quella con il convertitore CH343 (UART) e quella USB nativa dell'ESP32-S3. Per programmare va bene l'una o l'altra; il log seriale esce solo da quella CH343. |
| **Rete WiFi a 2,4 GHz** | L'ESP32-S3 non supporta i 5 GHz. |
| **Un server con Docker e un reverse proxy HTTPS** | Qui un VPS con Caddy; va bene qualsiasi macchina raggiungibile da internet con un certificato valido (Let's Encrypt). |
| Facoltativo: cornice o supporto | Lo schermo misura 164,9 × 100 mm (area attiva 154,2 × 85,9 mm); un supporto stampato in 3D o una cornice con passe-partout da 13×18 lo nascondono bene. |

Nessun sensore aggiuntivo. Il connettore I2C della scheda resta libero per espansioni future.

## 1. Server

Requisiti: Docker con Compose, un reverse proxy che inoltri `/cornice/*` al container, Node 22 sulla macchina da cui si prepara la configurazione.

```bash
git clone <questo repository> cornice && cd cornice/cloud
mkdir -p data && chmod 700 data
node tools/crea-config.mjs "una password lunga per la pagina" > data/config.json
chmod 600 data/config.json
```

`data/config.json` contiene password (come hash scrypt), token della cornice, token di condivisione e chiave dei cookie. Annotare `device_token` e `share_token`: servono dopo.

Il `compose.yml` si aggancia alla rete Docker esterna `edge`, la stessa del reverse proxy. Se la rete ha un altro nome, cambiarlo. Il container gira come utente `node` (uid 1000): `data/` deve appartenere a quell'uid.

```bash
docker compose up -d --build
docker logs cornice          # "cornice in ascolto su 0.0.0.0:8789"
```

Nel Caddyfile, dentro il blocco del dominio:

```
redir /cornice /cornice/ permanent
handle /cornice/* {
    reverse_proxy cornice:8789
}
```

Poi `caddy validate` e `caddy reload`. Se il Caddyfile è montato come singolo file nel container, va modificato **in place** (`cat nuovo > Caddyfile`): un editor che lo sostituisce crea un inode nuovo e il container continua a leggere la copia vecchia.

Prova: `https://<dominio>/cornice/` mostra la pagina di accesso.

Se si usa un dominio diverso da `labs.giuseppelupo.net`, cambiarlo in: `ORIGIN` in `compose.yml`, `FRAME_BASE` in `firmware/Cornice/secrets.h`, l'URL in `cloud/tools/crea-comando-rapido.py` (e rigenerare il Comando Rapido), il soggetto VAPID in `server.mjs`.

## 2. Firmware: prima installazione via USB

Strumenti: [arduino-cli](https://arduino.github.io/arduino-cli/) (su macOS `brew install arduino-cli`).

```bash
arduino-cli core install esp32:esp32@3.3.11
arduino-cli lib install JPEGDEC WiFiManager ArduinoJson
cp firmware/Cornice/secrets.example.h firmware/Cornice/secrets.h
```

In `secrets.h`:
- `WIFI_SSID`: la rete di casa. `WIFI_PASS` si può lasciare vuota: al primo avvio la cornice apre la rete `Cornice-Setup` e la password si inserisce dal telefono (pagina `http://192.168.4.1`), poi resta salvata.
- `FRAME_BASE`: l'indirizzo del server, per esempio `https://labs.giuseppelupo.net/cornice`.
- `FRAME_TOKEN`: il `device_token` di `data/config.json`.

Se il certificato del server non risale a Let's Encrypt (ISRG Root X1 o X2), sostituire le root in `roots.h`.

Compilazione e caricamento (porta da `ls /dev/cu.usb*`):

```bash
FQBN="esp32:esp32:esp32s3:PSRAM=opi,FlashSize=16M,PartitionScheme=app3M_fat9M_16MB,FlashMode=qio"
arduino-cli compile --fqbn "$FQBN" --output-dir firmware/build firmware/Cornice
arduino-cli upload -p /dev/cu.usbmodemXXXX --fqbn "$FQBN,UploadSpeed=921600" --input-dir firmware/build firmware/Cornice
```

Le opzioni contano: **PSRAM "OPI"** (con la QSPI la scheda non parte), **flash 16 MB** e partizioni **3 MB APP / 9,9 MB FATFS**, che hanno due slot per l'OTA.

Al riavvio: "Connessione a ...", poi la foto corrente, oppure "In attesa della prima foto".

## 3. Telefono

1. Aprire `https://<dominio>/cornice/` ed entrare con la password.
2. **Installare la pagina come app**: su iPhone Condividi → *Aggiungi alla schermata Home*; su Android menu ⋮ → *Installa app*.
3. Dall'app: *Notifiche dalla cornice* → *Attiva su questo telefono* → *Invia una notifica di prova*.
4. *Notte e luminosità*: orari, luminosità, città di casa.
5. iPhone, facoltativo: *Invia dalla galleria* → *Scarica il Comando Rapido*; all'importazione incollare il codice di condivisione mostrato nella stessa sezione.

Su iPhone, scegliendo una foto dalla pagina, iOS può togliere la posizione: nel selettore toccare *Opzioni* e attivare *Posizione*. Il Comando Rapido mantiene i metadati.

## 4. Aggiornamenti successivi (senza cavo)

```bash
# alzare FW_VERSION in firmware/Cornice/Cornice.ino, poi:
bash firmware/pubblica-ota.sh
```

Lo script compila, carica il binario e il manifest in `data/firmware/` sul server (via SSH: adattare `KEY` e `REMOTE` nello script) e tiene gli ultimi tre binari. Entro un minuto la cornice mostra "Aggiornamento", spegne lo schermo, installa e riparte. Se la versione nuova non riesce a ricollegarsi al server entro 10 minuti, il bootloader torna alla precedente e quella versione non viene più riprovata.

Per il server: copiare `cloud/` (senza `data/` e `node_modules/`) e rifare `docker compose build && docker compose up -d`.

## Risoluzione problemi

| Sintomo | Causa probabile |
|---|---|
| Schermo nero, cornice online sulla pagina | Modalità notte attiva in quell'orario: un tocco riaccende per un minuto. |
| Disturbi durante "Aggiornamento" | Firmware precedente alla 1.2.1: normale, spariscono al riavvio. |
| Rete `Cornice-Setup` non visibile dal telefono | Aspettare 15 secondi nella schermata WiFi; il portale resta aperto 15 minuti, poi la cornice si riavvia e lo riapre. |
| Etichetta delle coordinate assente | La foto non ha il GPS (vedi l'opzione *Posizione* su iPhone). |
| Foto rifiutata dal server | Il server accetta dalla pagina solo JPEG baseline 1024×600: la composizione la fa la pagina, quindi una pagina molto vecchia va ricaricata. |
| Porta USB diversa ogni volta | Le due porte della scheda hanno nomi diversi (`usbmodem5B9...` per la CH343, `usbmodem2140x` per la USB nativa). |
