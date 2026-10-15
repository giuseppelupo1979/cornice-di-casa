// Cornice digitale per Waveshare ESP32-S3-Touch-LCD-7B (1024x600).
//
// Task di rete (core 0): ogni minuto chiede a labs.giuseppelupo.net/cornice/device/state lo stato
// (foto corrente, impostazioni notte/luminosita', firmware disponibile), scarica le foto in PSRAM
// e le passa al loop tramite una coda; se c'e' un firmware piu' nuovo lo installa via OTA.
// Loop (core 1): touch GT911, decodifica JPEG nel framebuffer nascosto, retroilluminazione e notte.
//
// OTA con rollback: il bootloader avvia il nuovo firmware "in prova"; lo confermiamo solo dopo il
// primo contatto riuscito col server. Se si riavvia prima (crash, niente rete per 10 minuti) torna al vecchio.
//
// Scheda Arduino: ESP32S3 Dev Module, PSRAM "OPI PSRAM", Flash 16MB, partizioni 3MB APP/9.9MB FATFS.

#include <WiFi.h>
#include <WiFiManager.h>
#include <NetworkClientSecure.h>
#include <HTTPClient.h>
#include <HTTPUpdate.h>
#include <ArduinoJson.h>
#include <Wire.h>
#include <JPEGDEC.h>
#include <time.h>
#include <Preferences.h>
#include "esp_lcd_panel_rgb.h"
#include "esp_lcd_panel_ops.h"
#include "esp_heap_caps.h"
#include "esp_ota_ops.h"
#include "esp_cache.h"

#include "secrets.h"
#include "roots.h"
#include "fonts.h"
#include "types.h"

#define FW_VERSION "1.3.1"

static const int W = 1024;
static const int H = 600;
static const uint32_t POLL_MS = 60 * 1000;
static const size_t MAX_JPEG = 2 * 1024 * 1024;
static const int MAX_FAILS_BEFORE_REBOOT = 30;
static const uint32_t BROWSE_IDLE_MS = 3 * 60 * 1000;   // dopo 3 minuti senza tocchi torna alla foto corrente
static const uint32_t NIGHT_WAKE_MS = 60 * 1000;        // di notte un tocco riaccende lo schermo per un minuto
static const uint32_t INFO_MS = 6000;
static const uint32_t MAP_MS = 60 * 1000;               // la mappa resta un minuto, poi torna la foto
static const uint32_t CONFIRM_DEADLINE_MS = 10 * 60 * 1000;
static const char *TZ_ITALIA = "CET-1CEST,M3.5.0,M10.5.0/3";

// Il core Arduino conferma da solo il firmware all'avvio se questa funzione restituisce false:
// restituendo true la conferma la diamo noi dopo aver parlato col server.
extern "C" bool verifyRollbackLater() { return true; }

// ---------- espansore I/O (CH32V003 a 0x24, protocollo Waveshare) ----------
// IO1 reset touch, IO2 retroilluminazione, IO3 reset LCD, IO4 CS della SD,
// IO5 selezione USB/CAN, IO6 alimentazione VCOM del pannello. Registro 0x05: PWM luminosita' (invertito).
static const uint8_t EXIO_ADDR = 0x24;
static const uint8_t EXIO_REG_MODE = 0x02;
static const uint8_t EXIO_REG_OUT = 0x03;
static const uint8_t EXIO_REG_PWM = 0x05;
static uint8_t exioOut = 0xFF;

static void exioWrite(uint8_t reg, uint8_t val) {
  Wire.beginTransmission(EXIO_ADDR);
  Wire.write(reg);
  Wire.write(val);
  Wire.endTransmission();
}

static void exioPin(uint8_t pin, bool high) {
  exioOut = high ? (exioOut | (1 << pin)) : (exioOut & ~(1 << pin));
  exioWrite(EXIO_REG_OUT, exioOut);
}

// ---------- retroilluminazione ----------
static int blLevel = -1;  // -1 = mai impostata, 0 = spenta, 3..100 = accesa

static void setBacklight(int pct) {
  if (pct == blLevel) return;
  if (pct <= 0) {
    exioPin(2, false);
  } else {
    pct = constrain(pct, 3, 100);
    exioWrite(EXIO_REG_PWM, (uint8_t)((100 - pct) * 255 / 100));  // 0 = massima luminosita'
    if (blLevel <= 0) exioPin(2, true);
  }
  blLevel = pct;
}

// ---------- touch GT911 (I2C 0x5D, INT su GPIO4, reset su IO1 dell'espansore) ----------
static const uint8_t GT_ADDR = 0x5D;
static const int GT_INT = 4;

static void touchInit() {
  // Sequenza di reset: INT basso durante il reset seleziona l'indirizzo 0x5D.
  pinMode(GT_INT, OUTPUT);
  digitalWrite(GT_INT, LOW);
  exioPin(1, false);
  delay(10);
  exioPin(1, true);
  delay(10);
  pinMode(GT_INT, INPUT);
  delay(60);
}

static bool gtRead(uint16_t reg, uint8_t *buf, uint8_t len) {
  Wire.beginTransmission(GT_ADDR);
  Wire.write(reg >> 8);
  Wire.write(reg & 0xFF);
  if (Wire.endTransmission(false) != 0) return false;
  if (Wire.requestFrom(GT_ADDR, len) != len) return false;
  for (uint8_t i = 0; i < len; i++) buf[i] = Wire.read();
  return true;
}

static void gtClear() {
  Wire.beginTransmission(GT_ADDR);
  Wire.write(0x81);
  Wire.write(0x4E);
  Wire.write(0);
  Wire.endTransmission();
}

// 1 = dito giu' (x,y validi), 0 = dito alzato, -1 = nessuna novita'
static int touchPoll(int &x, int &y) {
  uint8_t st;
  if (!gtRead(0x814E, &st, 1) || !(st & 0x80)) return -1;
  int n = st & 0x0F;
  int r = 0;
  if (n > 0) {
    uint8_t p[4];
    if (gtRead(0x8150, p, 4)) {
      x = p[0] | (p[1] << 8);
      y = p[2] | (p[3] << 8);
      r = 1;
    }
  }
  gtClear();
  return r;
}

// ---------- pannello RGB ----------
static esp_lcd_panel_handle_t panel = nullptr;
static uint16_t *fb[2] = {nullptr, nullptr};
static int frontFb = 0;

static void lcdInit() {
  esp_lcd_rgb_panel_config_t c;
  memset(&c, 0, sizeof(c));
  c.clk_src = LCD_CLK_SRC_DEFAULT;
  c.timings.pclk_hz = 30 * 1000 * 1000;
  c.timings.h_res = W;
  c.timings.v_res = H;
  c.timings.hsync_pulse_width = 162;
  c.timings.hsync_back_porch = 152;
  c.timings.hsync_front_porch = 48;
  c.timings.vsync_pulse_width = 45;
  c.timings.vsync_back_porch = 13;
  c.timings.vsync_front_porch = 3;
  c.timings.flags.pclk_active_neg = 1;
  c.data_width = 16;
  c.bits_per_pixel = 16;
  c.num_fbs = 2;
  c.bounce_buffer_size_px = W * 10;
  c.dma_burst_size = 64;
  c.hsync_gpio_num = 46;
  c.vsync_gpio_num = 3;
  c.de_gpio_num = 5;
  c.pclk_gpio_num = 7;
  c.disp_gpio_num = -1;
  const int data[16] = {14, 38, 18, 17, 10,       // B3..B7
                        39, 0, 45, 48, 47, 21,    // G2..G7
                        1, 2, 42, 41, 40};        // R3..R7
  for (int i = 0; i < 16; i++) c.data_gpio_nums[i] = data[i];
  c.flags.fb_in_psram = 1;

  ESP_ERROR_CHECK(esp_lcd_new_rgb_panel(&c, &panel));
  ESP_ERROR_CHECK(esp_lcd_panel_init(panel));
  void *a, *b;
  ESP_ERROR_CHECK(esp_lcd_rgb_panel_get_frame_buffer(panel, 2, &a, &b));
  fb[0] = (uint16_t *)a;
  fb[1] = (uint16_t *)b;
}

static uint16_t *backBuffer() { return fb[1 - frontFb]; }
static uint16_t *frontBuffer() { return fb[frontFb]; }

// Passare al driver uno dei suoi framebuffer = scambio al prossimo vsync, senza copie ne' strappi.
static void present() {
  frontFb = 1 - frontFb;
  esp_lcd_panel_draw_bitmap(panel, 0, 0, W, H, fb[frontFb]);
}

static inline uint16_t rgb(uint8_t r, uint8_t g, uint8_t b) {
  return ((r & 0xF8) << 8) | ((g & 0xFC) << 3) | (b >> 3);
}

// ---------- testo ----------
static void fill(uint16_t *dst, uint16_t col) {
  for (int i = 0; i < W * H; i++) dst[i] = col;
}

static void drawText(uint16_t *dst, int x, int y, const char *s, int scale, uint16_t col) {
  const sFONT &f = Font24;
  const int bpr = (f.Width + 7) / 8;
  for (; *s; s++, x += f.Width * scale) {
    char ch = (*s < ' ' || *s > '~') ? '?' : *s;
    const uint8_t *g = f.table + (ch - ' ') * f.Height * bpr;
    for (int r = 0; r < f.Height; r++) {
      for (int cx = 0; cx < f.Width; cx++) {
        if (!(g[r * bpr + cx / 8] & (0x80 >> (cx % 8)))) continue;
        for (int dy = 0; dy < scale; dy++) {
          int py = y + r * scale + dy;
          if (py < 0 || py >= H) continue;
          for (int dx = 0; dx < scale; dx++) {
            int px = x + cx * scale + dx;
            if (px >= 0 && px < W) dst[py * W + px] = col;
          }
        }
      }
    }
  }
}

// Font16 per la seconda riga dell'etichetta. '^' = simbolo dei gradi, '|' = puntino separatore.
static int smallWidth(const char *s) {
  int w = 0;
  for (; *s; s++) w += (*s == '^') ? 8 : Font16.Width;
  return w;
}

static void drawSmall(uint16_t *dst, int x, int y, const char *s, uint16_t col) {
  const sFONT &f = Font16;
  const int bpr = (f.Width + 7) / 8;
  for (; *s; s++) {
    if (*s == '^') {  // anellino dei gradi
      for (int dy = -3; dy <= 3; dy++)
        for (int dx = -3; dx <= 3; dx++) {
          int r2 = dx * dx + dy * dy;
          if (r2 >= 4 && r2 <= 10) dst[(y + 4 + dy) * W + x + 3 + dx] = col;
        }
      x += 8;
      continue;
    }
    if (*s == '|') {  // puntino centrale
      for (int dy = -1; dy <= 1; dy++)
        for (int dx = -1; dx <= 1; dx++) dst[(y + f.Height / 2 + dy) * W + x + f.Width / 2 + dx] = col;
      x += f.Width;
      continue;
    }
    char ch = (*s < ' ' || *s > '~') ? '?' : *s;
    const uint8_t *g = f.table + (ch - ' ') * f.Height * bpr;
    for (int r = 0; r < f.Height; r++)
      for (int cx = 0; cx < f.Width; cx++)
        if (g[r * bpr + cx / 8] & (0x80 >> (cx % 8))) {
          int px = x + cx, py = y + r;
          if (px >= 0 && px < W && py >= 0 && py < H) dst[py * W + px] = col;
        }
    x += f.Width;
  }
}

static void drawCentered(uint16_t *dst, int y, const char *s, int scale, uint16_t col) {
  int w = strlen(s) * Font24.Width * scale;
  drawText(dst, (W - w) / 2, y, s, scale, col);
}

// Elementi disegnati sopra la foto (etichetta, cuore) e mappa aperta.
static bool badgeShown = false;
static bool heartShown = false;
static bool mapShown = false;
static uint32_t mapUntil = 0;

// Schermata: titolo grande e fino a quattro righe di testo.
static void screen(const char *title, const char *l1 = nullptr, const char *l2 = nullptr,
                   const char *l3 = nullptr, const char *l4 = nullptr) {
  uint16_t *d = backBuffer();
  badgeShown = heartShown = mapShown = false;
  fill(d, rgb(13, 12, 20));
  drawCentered(d, 150, title, 2, rgb(255, 104, 61));
  const char *lines[4] = {l1, l2, l3, l4};
  int y = 270;
  for (auto l : lines) {
    if (l) drawCentered(d, y, l, 1, rgb(236, 233, 245));
    y += 44;
  }
  present();
}

// Barra informativa in alto sopra la foto: copia del fronte nel retro, banda scurita, testo, scambio.
// Per toglierla basta un altro present(): il buffer sotto contiene ancora la foto pulita.
static bool infoShown = false;
static uint32_t infoUntil = 0;

static void showInfo(const char *line) {
  if (infoShown) present();  // torna alla foto pulita prima di ridisegnare
  uint16_t *d = backBuffer();
  memcpy(d, frontBuffer(), W * H * 2);
  for (int i = 0; i < W * 48; i++) d[i] = (d[i] >> 2) & 0x39E7;  // circa un quarto della luminosita'
  drawCentered(d, 12, line, 1, rgb(255, 255, 255));
  present();
  infoShown = true;
  infoUntil = millis() + INFO_MS;
}

static bool infoShownFwd() { return infoShown; }

static void hideInfo() {
  if (!infoShown) return;
  present();
  infoShown = false;
}

// ---------- etichetta con le coordinate (in alto a destra, toccandola si apre la mappa) ----------
static int bx, by, bw, bh;
static float badgeLat, badgeLng;
static bool badgeLocal = false;              // seconda riga "li', adesso" (solo per la foto corrente)
static const int BADGE_BAND = 96;            // righe di foto salvate sotto l'etichetta, per ridisegnarla
static uint16_t *badgeSave = nullptr;
static portMUX_TYPE localMux = portMUX_INITIALIZER_UNLOCKED;
static LocalInfo localInfo;

static void localLine(char *out, size_t n) {
  LocalInfo li;
  portENTER_CRITICAL(&localMux);
  li = localInfo;
  portEXIT_CRITICAL(&localMux);
  out[0] = 0;
  if (!li.valid) return;
  char p[3][32];
  int k = 0;
  time_t now = time(nullptr);
  if (li.hasOffset && now > 1700000000) {
    time_t t = now + li.offset;
    struct tm tm;
    gmtime_r(&t, &tm);
    snprintf(p[k++], 32, "li' sono le %02d:%02d", tm.tm_hour, tm.tm_min);
  }
  if (li.hasTemp) snprintf(p[k++], 32, "%d^C %s", li.temp, li.desc);
  if (li.km >= 0) snprintf(p[k++], 32, "%d km da casa", li.km);
  for (int i = 0; i < k; i++) {
    if (i) strlcat(out, " | ", n);
    strlcat(out, p[i], n);
  }
}

static void drawBadge(uint16_t *d) {
  char t[40];
  float lat = badgeLat, lng = badgeLng;
  snprintf(t, sizeof(t), "%.4f%c %.4f%c", fabsf(lat), lat >= 0 ? 'N' : 'S', fabsf(lng), lng >= 0 ? 'E' : 'O');
  char l2[96] = "";
  if (badgeLocal) localLine(l2, sizeof(l2));
  int w1 = 48 + strlen(t) * Font24.Width + 16;
  int w2 = l2[0] ? 18 + smallWidth(l2) + 16 : 0;
  bh = l2[0] ? 72 : 44;
  bw = max(w1, w2);
  bx = W - bw - 16;
  by = 16;
  for (int y = by; y < by + bh; y++)
    for (int x = bx; x < bx + bw; x++) d[y * W + x] = (d[y * W + x] >> 2) & 0x39E7;
  for (int y = by; y < by + bh; y++)
    for (int x = bx; x < bx + 4; x++) d[y * W + x] = rgb(255, 104, 61);
  // segnaposto: cerchio arancione con centro bianco
  int cx = bx + 27, cy = by + 22;
  for (int y = -9; y <= 9; y++)
    for (int x = -9; x <= 9; x++) {
      int r2 = x * x + y * y;
      if (r2 <= 81) d[(cy + y) * W + cx + x] = r2 <= 9 ? rgb(255, 255, 255) : rgb(255, 104, 61);
    }
  drawText(d, bx + 48, by + 10, t, 1, rgb(255, 255, 255));
  if (l2[0]) drawSmall(d, bx + 18, by + 48, l2, rgb(255, 214, 196));
}

// Ridisegna l'etichetta sullo schermo (ora locale che cambia, meteo aggiornato).
static bool infoShownFwd();
static void refreshBadge() {
  if (!badgeShown || mapShown || infoShownFwd() || !badgeSave) return;
  uint16_t *d = fb[frontFb];
  memcpy(d, badgeSave, W * BADGE_BAND * 2);
  drawBadge(d);
  esp_cache_msync(d, W * BADGE_BAND * 2, ESP_CACHE_MSYNC_FLAG_DIR_C2M | ESP_CACHE_MSYNC_FLAG_UNALIGNED);
}

// ---------- cuore (in basso a destra): toccato, arriva una notifica a chi ha mandato la foto ----------
static const int HX = W - 58, HY = H - 58, HR = 36;
static bool heartSent = false;
static uint32_t heartTapAt = 0;
static volatile int serverHearts = -1;   // cuori registrati sul server per la foto corrente (-1 = non noto)
static char shownEtag[20] = "";

static void drawHeart(uint16_t *d, bool red, bool background) {
  if (background)
    for (int y = -HR; y <= HR; y++)
      for (int x = -HR; x <= HR; x++)
        if (x * x + y * y <= HR * HR) {
          uint16_t &px = d[(HY + y) * W + HX + x];
          px = (px >> 2) & 0x39E7;
        }
  uint16_t col = red ? rgb(255, 77, 109) : rgb(255, 255, 255);
  for (int y = -22; y <= 22; y++)
    for (int x = -24; x <= 24; x++) {
      float u = x / 17.0f, v = -y / 17.0f + 0.15f;
      float a = u * u + v * v - 1;
      if (a * a * a - u * u * v * v * v <= 0) d[(HY + y) * W + HX + x] = col;
    }
}

static bool inHeart(int x, int y) {
  return heartShown && (x - HX) * (x - HX) + (y - HY) * (y - HY) <= 64 * 64;
}

static bool infoShownFwd();
static bool inBadge(int x, int y) {
  return badgeShown && x >= bx - 20 && x <= bx + bw + 20 && y >= by - 20 && y <= by + bh + 20;
}

// ---------- decodifica JPEG nel framebuffer nascosto ----------
static JPEGDEC jpeg;
static uint16_t *decodeDst = nullptr;

static int jpegDraw(JPEGDRAW *p) {
  for (int y = 0; y < p->iHeight; y++) {
    int py = p->y + y;
    if (py < 0 || py >= H) continue;
    int w = p->iWidth;
    if (p->x + w > W) w = W - p->x;
    if (w <= 0) continue;
    memcpy(decodeDst + py * W + p->x, p->pPixels + y * p->iWidth, w * 2);
  }
  return 1;
}

static bool showJpeg(uint8_t *buf, size_t len, const Photo *meta = nullptr) {
  if (!jpeg.openRAM(buf, len, jpegDraw)) {
    Serial.printf("JPEG non apribile (err %d)\n", jpeg.getLastError());
    return false;
  }
  if (infoShown) {  // la foto pulita torna davanti, si decodifica sopra la copia con la barra
    present();
    infoShown = false;
  }
  int iw = jpeg.getWidth(), ih = jpeg.getHeight();
  decodeDst = backBuffer();
  if (iw != W || ih != H) fill(decodeDst, 0);
  jpeg.setPixelType(RGB565_LITTLE_ENDIAN);
  int ok = jpeg.decode(max(0, (W - iw) / 2), max(0, (H - ih) / 2), 0);
  jpeg.close();
  if (!ok) {
    Serial.printf("Decodifica fallita (err %d)\n", jpeg.getLastError());
    return false;
  }
  if (!meta || !meta->isMap) {  // la mappa si apre sopra la foto: etichetta e cuore della foto restano validi
    if (!badgeSave) badgeSave = (uint16_t *)heap_caps_malloc(W * BADGE_BAND * 2, MALLOC_CAP_SPIRAM);
    if (badgeSave) memcpy(badgeSave, decodeDst, W * BADGE_BAND * 2);
    badgeShown = meta && meta->hasGeo;
    if (badgeShown) {
      badgeLat = meta->lat;
      badgeLng = meta->lng;
      badgeLocal = meta->index == 0;
      drawBadge(decodeDst);
    }
    heartShown = meta != nullptr;
    heartSent = false;
    if (meta) strlcpy(shownEtag, meta->etag, sizeof(shownEtag));
    if (heartShown) drawHeart(decodeDst, false, true);
  }
  present();
  return true;
}

// ---------- stato condiviso fra task di rete e loop ----------


static portMUX_TYPE stateMux = portMUX_INITIALIZER_UNLOCKED;
static Settings settings;
static QueueHandle_t photoQ;
static TaskHandle_t netTask;
static volatile int wantIndex = 0;      // il loop chiede questa foto
static volatile int wantMap = -1;       // il loop chiede la mappa di questa foto
static volatile bool wantHeart = false; // il loop chiede di mandare un cuore
static char heartEtag[20] = "";
static char lastTouch[24] = "";
static volatile int archiveCount = 1;
static volatile bool otaRunning = false;
static volatile bool haveState = false;  // almeno un contatto riuscito col server
static volatile bool serverEmpty = false;
static volatile int netFails = 0;
static char otaVersion[16] = "";

// ---------- rete ----------
static String currentEtag;    // ETag della foto corrente gia' scaricata
static String failedOta;      // versione OTA fallita (anche dopo un rollback): non riprovarla
static Preferences prefs;
static bool fwConfirmed = false;
static bool fwPendingVerify = false;

static void addCommonHeaders(HTTPClient &http) {
  http.addHeader("X-Frame-Token", FRAME_TOKEN);
  http.addHeader("X-Frame-Fw", FW_VERSION);
  http.addHeader("X-Frame-Rssi", String(WiFi.RSSI()));
  http.addHeader("X-Frame-Uptime", String(millis() / 1000));
  if (lastTouch[0]) http.addHeader("X-Frame-Touch", lastTouch);
}

static int parseHm(const char *s, int def) {
  int h, m;
  return (s && sscanf(s, "%d:%d", &h, &m) == 2) ? h * 60 + m : def;
}

// "1.2.3" > "1.2.0"?
static bool isNewer(const char *a, const char *b) {
  int a1 = 0, a2 = 0, a3 = 0, b1 = 0, b2 = 0, b3 = 0;
  sscanf(a, "%d.%d.%d", &a1, &a2, &a3);
  sscanf(b, "%d.%d.%d", &b1, &b2, &b3);
  if (a1 != b1) return a1 > b1;
  if (a2 != b2) return a2 > b2;
  return a3 > b3;
}


static bool fetchState(ServerState &st) {
  NetworkClientSecure cli;
  cli.setCACert(ROOT_CA);
  cli.setTimeout(20);
  HTTPClient http;
  http.setTimeout(20000);
  if (!http.begin(cli, FRAME_BASE "/device/state")) return false;
  addCommonHeaders(http);
  http.addHeader("X-Frame-Shown", currentEtag);
  int code = http.GET();
  if (code != 200) {
    Serial.printf("state HTTP %d\n", code);
    http.end();
    return false;
  }
  JsonDocument doc;
  DeserializationError err = deserializeJson(doc, http.getString());
  http.end();
  if (err) return false;

  st.etag = doc["etag"] | "";
  st.archive = doc["archive_count"] | 0;
  st.fwVersion = doc["firmware"]["version"] | "";
  JsonObject s = doc["settings"];
  Settings ns;
  ns.nightEnabled = s["night_enabled"] | false;
  ns.nightStart = parseHm(s["night_start"] | "23:00", 23 * 60);
  ns.nightEnd = parseHm(s["night_end"] | "07:00", 7 * 60);
  ns.nightDim = strcmp(s["night_mode"] | "off", "dim") == 0;
  ns.dayBright = s["day_brightness"] | 100;
  ns.nightBright = s["night_brightness"] | 15;
  portENTER_CRITICAL(&stateMux);
  settings = ns;
  portEXIT_CRITICAL(&stateMux);

  JsonObject lo = doc["local"];
  LocalInfo li;
  li.valid = !lo.isNull();
  if (li.valid) {
    li.hasOffset = !lo["offset"].isNull();
    li.offset = lo["offset"] | 0;
    li.hasTemp = !lo["temp"].isNull();
    li.temp = lo["temp"] | 0;
    strlcpy(li.desc, lo["desc"] | "", sizeof(li.desc));
    li.km = lo["km"].isNull() ? -1 : (int)(lo["km"] | 0);
  }
  portENTER_CRITICAL(&localMux);
  localInfo = li;
  portEXIT_CRITICAL(&localMux);
  serverHearts = doc["hearts"] | 0;
  return true;
}

static void postHeart(const char *etag) {
  NetworkClientSecure cli;
  cli.setCACert(ROOT_CA);
  cli.setTimeout(20);
  HTTPClient http;
  http.setTimeout(20000);
  if (!http.begin(cli, FRAME_BASE "/device/heart")) return;
  addCommonHeaders(http);
  http.addHeader("Content-Type", "application/json");
  int code = http.POST(String("{\"etag\":\"") + etag + "\"}");
  Serial.printf("cuore HTTP %d\n", code);
  http.end();
}

static bool fetchPhoto(int index, bool map = false) {
  NetworkClientSecure cli;
  cli.setCACert(ROOT_CA);
  cli.setTimeout(20);
  HTTPClient http;
  http.setTimeout(20000);
  String url = String(FRAME_BASE) + (map ? "/frame/map" : "/frame");
  if (index > 0) url += "?back=" + String(index);
  if (!http.begin(cli, url)) return false;
  addCommonHeaders(http);
  const char *keys[] = {"ETag", "X-Uploaded-At", "X-Archive-Count", "X-Lat", "X-Lng"};
  http.collectHeaders(keys, 5);
  int code = http.GET();
  if (code == 204) {
    serverEmpty = true;
    http.end();
    return true;
  }
  if (code != 200) {
    Serial.printf("frame HTTP %d\n", code);
    http.end();
    return false;
  }
  int len = http.getSize();
  bool ok = false;
  if (len > 0 && (size_t)len <= MAX_JPEG) {
    uint8_t *buf = (uint8_t *)heap_caps_malloc(len, MALLOC_CAP_SPIRAM);
    if (buf) {
      WiFiClient *s = http.getStreamPtr();
      size_t got = 0;
      uint32_t t0 = millis();
      while (got < (size_t)len && millis() - t0 < 30000) {
        size_t n = s->available();
        if (n) {
          got += s->readBytes(buf + got, min(n, (size_t)len - got));
          t0 = millis();
        } else {
          delay(5);
        }
      }
      if (got == (size_t)len) {
        Photo ph = {buf, (size_t)len, index, (uint32_t)http.header("X-Uploaded-At").toInt(), false, 0, 0, map, ""};
        String et = http.header("ETag");
        et.replace("\"", "");
        strlcpy(ph.etag, et.c_str(), sizeof(ph.etag));
        if (http.header("X-Lat").length() && http.header("X-Lng").length()) {
          ph.hasGeo = true;
          ph.lat = http.header("X-Lat").toFloat();
          ph.lng = http.header("X-Lng").toFloat();
        }
        if (index == 0 && !map) currentEtag = http.header("ETag");
        if (http.header("X-Archive-Count").length()) archiveCount = http.header("X-Archive-Count").toInt();
        serverEmpty = false;
        if (xQueueSend(photoQ, &ph, pdMS_TO_TICKS(1000)) == pdTRUE) {
          ok = true;
          buf = nullptr;
        }
      } else {
        Serial.printf("Download incompleto %u/%d\n", (unsigned)got, len);
      }
      if (buf) heap_caps_free(buf);
    }
  }
  http.end();
  return ok;
}

static void runOta(const String &version) {
  strlcpy(otaVersion, version.c_str(), sizeof(otaVersion));
  otaRunning = true;
  delay(2500);  // il loop mostra la schermata e poi spegne la retroilluminazione
  NetworkClientSecure cli;
  cli.setCACert(ROOT_CA);
  cli.setTimeout(30);
  httpUpdate.rebootOnUpdate(false);
  prefs.putString("ota_try", version);  // se al riavvio gira un'altra versione, questa e' fallita
  Serial.printf("OTA %s -> %s\n", FW_VERSION, version.c_str());
  t_httpUpdate_return r = httpUpdate.update(cli, FRAME_BASE "/device/firmware", FW_VERSION,
                                            [](HTTPClient *h) { h->addHeader("X-Frame-Token", FRAME_TOKEN); });
  if (r == HTTP_UPDATE_OK) {
    Serial.println("OTA ok, riavvio");
    delay(300);
    ESP.restart();
  }
  Serial.printf("OTA fallito: %s\n", httpUpdate.getLastErrorString().c_str());
  prefs.remove("ota_try");
  failedOta = version;
  otaRunning = false;
  currentEtag = "";  // la schermata di aggiornamento ha coperto la foto: riscaricarla
}

static void netLoop(void *) {
  int loadedIndex = -1;
  for (;;) {
    bool woken = ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(POLL_MS)) > 0;
    if (WiFi.status() != WL_CONNECTED) {
      netFails++;
      continue;
    }
    int want = wantIndex;

    // Cuore toccato sulla cornice.
    if (woken && wantHeart) {
      postHeart(heartEtag);
      wantHeart = false;
      if (wantMap < 0 && !(want > 0 && want != loadedIndex)) continue;
    }

    // Mappa chiesta dal touch.
    if (woken && wantMap >= 0) {
      fetchPhoto(wantMap, true);
      wantMap = -1;
      continue;
    }

    // Sfoglio dell'archivio dal touch: niente stato, solo la foto chiesta.
    if (woken && want > 0 && want != loadedIndex) {
      if (fetchPhoto(want)) loadedIndex = want;
      continue;
    }

    ServerState st;
    if (!fetchState(st)) {
      netFails++;
      continue;
    }
    netFails = 0;
    haveState = true;
    archiveCount = max(1, st.archive);
    if (!fwConfirmed) {
      if (fwPendingVerify) Serial.println("Firmware confermato");
      esp_ota_mark_app_valid_cancel_rollback();
      fwConfirmed = true;
    }

    if (st.fwVersion.length() && isNewer(st.fwVersion.c_str(), FW_VERSION) && st.fwVersion != failedOta && want == 0) {
      runOta(st.fwVersion);
      loadedIndex = -1;
    }

    // Foto nuova sul server: ha la precedenza su qualsiasi sfoglio.
    if (st.etag.length() && ("\"" + st.etag + "\"") != currentEtag) {
      wantIndex = 0;
      if (fetchPhoto(0)) loadedIndex = 0;
    } else if (!st.etag.length()) {
      serverEmpty = true;
    } else if (want != loadedIndex) {
      if (fetchPhoto(want)) loadedIndex = want;
    }
  }
}

static void wifiConnect() {
  screen("Cornice", "Connessione a " WIFI_SSID "...");
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  if (strlen(WIFI_PASS) > 0) {
    WiFi.begin(WIFI_SSID, WIFI_PASS);
  } else {
    WiFi.begin();  // credenziali salvate in precedenza dal portale
  }
  for (int i = 0; i < 40 && WiFi.status() != WL_CONNECTED; i++) delay(500);
  if (WiFi.status() == WL_CONNECTED) return;

  screen("Configura il WiFi",
         "Col telefono collegati alla rete",
         "\"Cornice-Setup\"",
         "e scegli " WIFI_SSID " con la sua password.",
         "(se la pagina non si apre: http://192.168.4.1)");
  WiFiManager wm;
  wm.setConfigPortalTimeout(15 * 60);
  wm.setTitle("Cornice");
  if (!wm.startConfigPortal("Cornice-Setup")) {
    ESP.restart();
  }
}

// ---------- notte e luminosita' ----------
static uint32_t wakeUntil = 0;

static bool isNightNow(const Settings &s) {
  time_t now = time(nullptr);
  if (!s.nightEnabled || now < 1700000000) return false;  // ora non ancora sincronizzata
  struct tm t;
  localtime_r(&now, &t);
  int m = t.tm_hour * 60 + t.tm_min;
  if (s.nightStart == s.nightEnd) return false;
  return s.nightStart < s.nightEnd ? (m >= s.nightStart && m < s.nightEnd) : (m >= s.nightStart || m < s.nightEnd);
}

static bool screenOff() { return blLevel == 0; }

static void updateBacklight() {
  Settings s;
  portENTER_CRITICAL(&stateMux);
  s = settings;
  portEXIT_CRITICAL(&stateMux);
  bool night = isNightNow(s) && millis() > wakeUntil;
  if (!night) setBacklight(s.dayBright);
  else setBacklight(s.nightDim ? s.nightBright : 0);
}

// ---------- informazioni e sfoglio ----------
static int shownIndex = 0;
static uint32_t shownUploadedAt = 0;
static uint32_t lastTouchMs = 0;

static void infoLine(char *out, size_t n) {
  char when[24] = "";
  if (shownUploadedAt) {
    time_t t = shownUploadedAt;
    struct tm tm;
    localtime_r(&t, &tm);
    strftime(when, sizeof(when), "%d/%m/%Y %H:%M", &tm);
  }
  snprintf(out, n, "%s  %d di %d  WiFi %d  v%s", when, shownIndex + 1, (int)archiveCount, (int)WiFi.RSSI(), FW_VERSION);
}

static void requestIndex(int idx) {
  if (idx < 0 || idx > max(0, (int)archiveCount - 1)) {
    showInfo(idx < 0 ? "Questa e' la foto piu' recente" : "Questa e' la foto piu' vecchia");
    return;
  }
  wantIndex = idx;
  showInfo("...");
  xTaskNotifyGive(netTask);
}

static void sendHeart() {
  if (infoShown) hideInfo();
  if (heartSent) {
    showInfo("Cuore gia' inviato per questa foto");
    return;
  }
  heartSent = true;
  heartTapAt = millis();
  uint16_t *d = fb[frontFb];
  drawHeart(d, true, false);
  esp_cache_msync(d + (HY - HR) * W, W * (2 * HR + 1) * 2, ESP_CACHE_MSYNC_FLAG_DIR_C2M | ESP_CACHE_MSYNC_FLAG_UNALIGNED);
  strlcpy(heartEtag, shownEtag, sizeof(heartEtag));
  wantHeart = true;
  xTaskNotifyGive(netTask);
  showInfo("Cuore inviato a chi ha mandato la foto");
}

static void exitMap() {
  if (!mapShown) return;
  present();  // il buffer sotto contiene ancora la foto
  mapShown = false;
}

static void onTap(int x, int y) {
  snprintf(lastTouch, sizeof(lastTouch), "%d,%d", x, y);
  if (mapShown) {
    exitMap();
    return;
  }
  if (inHeart(x, y)) {
    sendHeart();
    return;
  }
  if (inBadge(x, y)) {
    wantMap = shownIndex;
    showInfo("Carico la mappa...");
    xTaskNotifyGive(netTask);
    return;
  }
  if (infoShown) {
    hideInfo();
    return;
  }
  char l[64];
  infoLine(l, sizeof(l));
  showInfo(l);
}

// Dito giu' / su: classifica tap e swipe orizzontali.
static bool touching = false;
static int tx0, ty0, tx1, ty1;
static uint32_t tt0;
static bool swallowTouch = false;

static void handleTouch() {
  int x, y;
  int r = touchPoll(x, y);
  if (r < 0) return;
  if (r == 1) {
    if (!touching) {
      touching = true;
      tx0 = tx1 = x;
      ty0 = ty1 = y;
      tt0 = millis();
      // di notte, a schermo spento, il primo tocco serve solo a riaccenderlo
      swallowTouch = screenOff();
      if (swallowTouch) {
        wakeUntil = millis() + NIGHT_WAKE_MS;
        updateBacklight();
      }
    } else {
      tx1 = x;
      ty1 = y;
    }
    return;
  }
  if (!touching) return;
  touching = false;
  lastTouchMs = millis();
  if (millis() < wakeUntil) wakeUntil = millis() + NIGHT_WAKE_MS;
  if (swallowTouch) return;
  int dx = tx1 - tx0, dy = ty1 - ty0;
  if (abs(dx) > 120 && abs(dx) > abs(dy) * 2) {
    exitMap();
    requestIndex(dx < 0 ? wantIndex + 1 : wantIndex - 1);  // verso sinistra = foto precedente
  } else if (abs(dx) < 30 && abs(dy) < 30 && millis() - tt0 < 700) {
    onTap(tx0, ty0);
  }
}

// ---------- setup / loop ----------
void setup() {
  Serial.begin(115200);
  Serial.println("\nCornice " FW_VERSION);

  const esp_partition_t *running = esp_ota_get_running_partition();
  esp_ota_img_states_t ota;
  if (esp_ota_get_state_partition(running, &ota) == ESP_OK && ota == ESP_OTA_IMG_PENDING_VERIFY) {
    fwPendingVerify = true;
    Serial.println("Firmware nuovo in prova: confermo dopo il primo contatto col server");
  }

  // Rollback: abbiamo provato una versione ma al riavvio gira un'altra -> quella e' da scartare.
  prefs.begin("cornice", false);
  String tried = prefs.getString("ota_try", "");
  if (tried.length() && tried != FW_VERSION) {
    Serial.printf("La %s non e' partita: resto sulla %s\n", tried.c_str(), FW_VERSION);
    prefs.putString("ota_bad", tried);
  }
  prefs.remove("ota_try");
  failedOta = prefs.getString("ota_bad", "");

  Wire.begin(8, 9, 400000);
  exioWrite(EXIO_REG_MODE, 0xFF);  // tutti i pin dell'espansore come uscite
  exioWrite(EXIO_REG_OUT, exioOut);

  lcdInit();
  setBacklight(100);
  touchInit();

  wifiConnect();
  Serial.printf("WiFi ok: %s  RSSI %d\n", WiFi.localIP().toString().c_str(), WiFi.RSSI());
  configTzTime(TZ_ITALIA, "pool.ntp.org", "time.google.com");
  screen("Cornice", "Collegata. Scarico la foto...");

  photoQ = xQueueCreate(2, sizeof(Photo));
  xTaskCreatePinnedToCore(netLoop, "net", 16384, nullptr, 1, &netTask, 0);
  xTaskNotifyGive(netTask);  // primo giro subito, senza aspettare un minuto
}

void loop() {
  static uint32_t lastBl = 0, lastTouch = 0;
  static bool otaShown = false, waitingShown = false, offlineShown = false;
  static uint32_t otaShownAt = 0;
  static bool hasPhoto = false;

  if (otaRunning) {
    if (!otaShown) {
      setBacklight(60);
      char l[48];
      snprintf(l, sizeof(l), "Versione %s, un minuto...", otaVersion);
      screen("Aggiornamento", l, "Non staccare la corrente.");
      otaShown = true;
      otaShownAt = millis();
    }
    // Mentre scrive la flash la PSRAM (dove sta l'immagine) non e' leggibile e il pannello
    // mostrerebbe spazzatura: dopo 2 secondi si spegne la retroilluminazione fino al riavvio.
    if (millis() - otaShownAt > 2000) setBacklight(0);
    delay(100);
    return;
  }
  if (otaShown) blLevel = -1;  // OTA fallito: forza la riaccensione dello schermo
  otaShown = false;

  Photo ph;
  if (xQueueReceive(photoQ, &ph, 0) == pdTRUE) {
    if (ph.isMap) {
      if (!mapShown && showJpeg(ph.buf, ph.len, &ph)) {
        mapShown = true;
        mapUntil = millis() + MAP_MS;
      }
    } else if (showJpeg(ph.buf, ph.len, &ph)) {
      mapShown = false;
      hasPhoto = true;
      shownIndex = ph.index;
      shownUploadedAt = ph.uploadedAt;
      if (ph.index > 0) {
        char l[64];
        infoLine(l, sizeof(l));
        showInfo(l);
      }
    }
    heap_caps_free(ph.buf);
  }

  if (!hasPhoto && serverEmpty && !waitingShown) {
    screen("Cornice pronta", "In attesa della prima foto da", "labs.giuseppelupo.net/cornice");
    waitingShown = true;
  }
  if (!hasPhoto && !haveState && netFails >= 3 && !offlineShown) {
    screen("Cornice", "Non riesco a raggiungere il sito.", "Riprovo ogni minuto.");
    offlineShown = true;
  }
  if (netFails >= MAX_FAILS_BEFORE_REBOOT) ESP.restart();
  // firmware in prova che non riesce a parlare col server: riavvio = il bootloader torna al precedente
  if (fwPendingVerify && !fwConfirmed && millis() > CONFIRM_DEADLINE_MS) ESP.restart();

  if (millis() - lastTouch >= 20) {
    lastTouch = millis();
    handleTouch();
  }
  if (infoShown && millis() > infoUntil) hideInfo();
  if (mapShown && millis() > mapUntil) exitMap();
  if (wantIndex != 0 && millis() - lastTouchMs > BROWSE_IDLE_MS) {
    wantIndex = 0;
    xTaskNotifyGive(netTask);
  }
  if (millis() - lastBl >= 1000) {
    lastBl = millis();
    updateBacklight();
    static int lastMinute = -1;
    time_t now = time(nullptr);
    int minute = (int)((now / 60) % 60);
    if (minute != lastMinute && badgeLocal) {
      lastMinute = minute;
      refreshBadge();
    }
    // Il cuore della foto corrente segue il server (un cuore annullato dalla pagina torna bianco).
    bool wantRed = serverHearts > 0;
    if (heartShown && shownIndex == 0 && serverHearts >= 0 && wantRed != heartSent && !infoShown && !mapShown &&
        (heartTapAt == 0 || millis() - heartTapAt > 90000)) {
      heartSent = wantRed;
      uint16_t *d = fb[frontFb];
      drawHeart(d, wantRed, false);
      esp_cache_msync(d + (HY - HR) * W, W * (2 * HR + 1) * 2, ESP_CACHE_MSYNC_FLAG_DIR_C2M | ESP_CACHE_MSYNC_FLAG_UNALIGNED);
    }
  }
  delay(5);
}
