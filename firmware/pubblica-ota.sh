#!/bin/bash
# Compila il firmware e lo pubblica sul VPS: la cornice lo installa da sola entro un minuto.
# La versione e' quella di FW_VERSION in Cornice/Cornice.ino: va alzata a ogni rilascio.
# Uso: bash pubblica-ota.sh
set -euo pipefail

cd "$(dirname "$0")"
FQBN="esp32:esp32:esp32s3:PSRAM=opi,FlashSize=16M,PartitionScheme=app3M_fat9M_16MB,FlashMode=qio"
KEY="$HOME/Desktop/codice/VPS_OVH_Cloud/ssh_keys/vps_ed25519"
REMOTE="ubuntu@51.77.215.28"
SSH="ssh -i $KEY -p 55022 -o LogLevel=ERROR"

VERSION=$(sed -nE 's/^#define FW_VERSION "([0-9.]+)"/\1/p' Cornice/Cornice.ino)
[ -n "$VERSION" ] || { echo "FW_VERSION non trovata"; exit 1; }

echo "[ota] compilo la $VERSION..."
arduino-cli compile --fqbn "$FQBN" --output-dir build Cornice | tail -2

BIN="build/Cornice.ino.bin"
FILE="cornice-$VERSION.bin"
MD5=$(md5 -q "$BIN")
SIZE=$(stat -f%z "$BIN")
printf '{\n  "version": "%s",\n  "file": "%s",\n  "md5": "%s",\n  "size": %s,\n  "published_at": "%s"\n}\n' \
  "$VERSION" "$FILE" "$MD5" "$SIZE" "$(date -u +%FT%TZ)" > build/manifest.json

echo "[ota] carico $FILE ($SIZE byte, md5 $MD5)..."
scp -q -i "$KEY" -P 55022 -o LogLevel=ERROR "$BIN" "$REMOTE:/opt/stack/cornice/data/firmware/$FILE"
# il manifest per ultimo: finche' non c'e' la cornice non vede la nuova versione
scp -q -i "$KEY" -P 55022 -o LogLevel=ERROR build/manifest.json "$REMOTE:/opt/stack/cornice/data/firmware/manifest.json.tmp"
$SSH "$REMOTE" "cd /opt/stack/cornice/data/firmware && mv manifest.json.tmp manifest.json && ls -t cornice-*.bin | tail -n +4 | xargs -r rm --"

echo "[ota] pubblicata la $VERSION: la cornice la installa al prossimo controllo (entro un minuto)."
