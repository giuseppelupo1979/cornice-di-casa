// Tipi condivisi: in un header perche' i prototipi generati da Arduino li precedono nello sketch.
#pragma once
#include <Arduino.h>

struct Settings {
  bool nightEnabled = false;
  int nightStart = 23 * 60;  // minuti dalla mezzanotte
  int nightEnd = 7 * 60;
  bool nightDim = false;
  int dayBright = 100;
  int nightBright = 15;
};

struct Photo {
  uint8_t *buf;
  size_t len;
  int index;            // 0 = foto corrente, N = N-esima precedente
  uint32_t uploadedAt;  // epoch
  bool hasGeo;
  float lat, lng;
  bool isMap;           // immagine della mappa, non una foto
  char etag[20];
};

// "Li', adesso" per la foto corrente: ora locale (offset UTC), meteo, distanza da casa.
struct LocalInfo {
  bool valid = false;
  bool hasOffset = false;
  int32_t offset = 0;
  bool hasTemp = false;
  int temp = 0;
  char desc[24] = "";
  int km = -1;
};

struct ServerState {
  String etag;
  String fwVersion;
  int archive = 0;
};
