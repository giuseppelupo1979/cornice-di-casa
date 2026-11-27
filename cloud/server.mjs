// Cornice di casa: backend su labs.giuseppelupo.net/cornice/.
//
// Pagina web (cookie):     carica foto gia' composte dal telefono, imposta notte/luminosita'.
// Condividi (token):       /api/share riceve una foto qualsiasi (Comando Rapido iPhone) e la compone qui con sharp.
// Cornice (X-Frame-Token): /device/state ogni minuto (stato, impostazioni, firmware disponibile),
//                          /frame?back=N per la foto corrente o le precedenti, /device/firmware per l'OTA.

import http from 'node:http';
import { createHash, createHmac, scryptSync, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import webpush from 'web-push';
import './public/exif.js';
import { renderMap, formatCoords } from './map.mjs';

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8789);
const DATA_DIR = process.env.DATA_DIR || './data';
const ORIGIN = process.env.ORIGIN || 'https://labs.giuseppelupo.net';
const BASE = '/cornice';
const APP_VERSION = '1.4.0'; // da alzare insieme a APP_VERSION in public/app.js: le pagine vecchie si ricaricano
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');

const FRAME_W = 1024;
const FRAME_H = 600;
const MAX_UPLOAD = 3 * 1024 * 1024;
const MAX_SHARE = 25 * 1024 * 1024;
const ARCHIVE_KEEP = 60;
const AUTH_COOKIE = 'cornice_auth';
const AUTH_DAYS = 365;
const ONLINE_WINDOW_S = 180;

const ARCHIVE_DIR = path.join(DATA_DIR, 'archivio');
const FIRMWARE_DIR = path.join(DATA_DIR, 'firmware');
const MAP_DIR = path.join(DATA_DIR, 'mappe');
fs.mkdirSync(ARCHIVE_DIR, { recursive: true, mode: 0o700 });
fs.mkdirSync(FIRMWARE_DIR, { recursive: true, mode: 0o700 });
fs.mkdirSync(MAP_DIR, { recursive: true, mode: 0o700 });

const config = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'config.json'), 'utf8'));

const DEFAULT_SETTINGS = {
  night_enabled: false, // la notte si attiva dalla pagina
  night_start: '23:00',
  night_end: '07:00',
  night_mode: 'off', // 'off' = schermo spento, 'dim' = attenuato
  day_brightness: 100,
  night_brightness: 15,
};

// ---------- stato su disco ----------

function readState(name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA_DIR, `${name}.json`), 'utf8'));
  } catch {
    return null;
  }
}

function writeState(name, data) {
  const f = path.join(DATA_DIR, `${name}.json`);
  fs.writeFileSync(`${f}.tmp`, JSON.stringify(data, null, 2));
  fs.renameSync(`${f}.tmp`, f);
}

let current = readState('current');
let device = readState('device');
let settings = { ...DEFAULT_SETTINGS, ...(readState('settings') || {}) };

let home = readState('home'); // { name, lat, lng } per la distanza "da casa"

// ---------- notifiche push (Web Push standard, nessun servizio esterno) ----------
let vapid = readState('vapid');
if (!vapid) {
  vapid = webpush.generateVAPIDKeys();
  writeState('vapid', vapid);
}
webpush.setVapidDetails('https://labs.giuseppelupo.net/cornice/', vapid.publicKey, vapid.privateKey);
let pushSubs = readState('push') || [];

async function sendPush(payload) {
  let sent = 0;
  const dead = new Set();
  await Promise.all(pushSubs.map((sub) =>
    webpush.sendNotification(sub, JSON.stringify(payload), { TTL: 86400 })
      .then(() => { sent++; })
      .catch((e) => { if (e.statusCode === 404 || e.statusCode === 410) dead.add(sub.endpoint); else console.error('push', e.statusCode, e.body); })));
  if (dead.size) {
    pushSubs = pushSubs.filter((s) => !dead.has(s.endpoint));
    writeState('push', pushSubs);
  }
  return sent;
}

// ---------- "li', adesso": ora locale, meteo, distanza da casa ----------
const WMO_IT = (c) => c === 0 ? 'sereno' : c <= 2 ? 'poco nuvoloso' : c === 3 ? 'nuvoloso' : c === 45 || c === 48 ? 'nebbia'
  : c >= 51 && c <= 57 ? 'pioviggine' : c >= 61 && c <= 67 ? 'pioggia' : (c >= 71 && c <= 77) || c === 85 || c === 86 ? 'neve'
  : c >= 80 && c <= 82 ? 'rovesci' : c >= 95 ? 'temporale' : '';

const weatherCache = new Map();
async function weatherAt(lat, lng) {
  const key = `${lat.toFixed(2)},${lng.toFixed(2)}`;
  const hit = weatherCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.w;
  const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}&current=temperature_2m,weather_code,is_day&timezone=auto`,
    { signal: AbortSignal.timeout(5000) });
  const j = await r.json();
  const w = { offset: j.utc_offset_seconds, tz: j.timezone, temp: Math.round(j.current.temperature_2m), desc: WMO_IT(j.current.weather_code) };
  weatherCache.set(key, { at: Date.now(), w });
  return w;
}

function distanceKm(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

async function localNow(meta) {
  if (!hasGeo(meta)) return null;
  const w = await weatherAt(meta.lat, meta.lng).catch(() => null);
  return {
    offset: w ? w.offset : null,
    tz: w ? w.tz : null,
    temp: w ? w.temp : null,
    desc: w ? w.desc : '',
    km: home ? Math.round(distanceKm(home, meta)) : null,
  };
}

function firmwareManifest() {
  const m = readState('firmware/manifest');
  if (!m || !m.version || !m.file || !fs.existsSync(path.join(FIRMWARE_DIR, m.file))) return null;
  return m;
}

// ---------- autenticazione ----------

const safeEq = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

function passwordOk(pw) {
  const h = scryptSync(String(pw), Buffer.from(config.password_salt, 'hex'), 32).toString('hex');
  return safeEq(h, config.password_scrypt);
}

const sign = (exp) => `${exp}.${createHmac('sha256', config.cookie_key).update(`cornice|${exp}`).digest('hex')}`;

function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function loggedIn(req) {
  const v = cookies(req)[AUTH_COOKIE] || '';
  const m = /^(\d{10})\.[0-9a-f]{64}$/.exec(v);
  return !!m && Number(m[1]) > Date.now() / 1000 && safeEq(sign(Number(m[1])), v);
}

function authCookie(clear = false) {
  const exp = Math.floor(Date.now() / 1000) + AUTH_DAYS * 86400;
  const value = clear ? '' : sign(exp);
  const expires = clear ? 'Thu, 01 Jan 1970 00:00:00 GMT' : new Date(exp * 1000).toUTCString();
  return `${AUTH_COOKIE}=${value}; Path=${BASE}/; Expires=${expires}; HttpOnly; Secure; SameSite=Strict`;
}

function deviceOk(req, url) {
  const t = req.headers['x-frame-token'] || url.searchParams.get('t');
  return !!t && safeEq(t, config.device_token);
}

function shareOk(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  return !!m && !!config.share_token && safeEq(m[1].trim(), config.share_token);
}

// Massimo 8 password sbagliate ogni 15 minuti per IP.
const loginFails = new Map();
function throttled(ip) {
  const now = Date.now();
  const list = (loginFails.get(ip) || []).filter((t) => t > now - 15 * 60 * 1000);
  loginFails.set(ip, list);
  return list.length >= 8;
}

// ---------- JPEG: deve essere baseline 1024x600, l'unico formato che il decoder dell'ESP32 regge ----------

function inspectJpeg(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return { ok: false, why: "non e' un JPEG" };
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) return { ok: false, why: 'JPEG malformato' };
    const marker = buf[i + 1];
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01 || marker === 0xff) {
      i += marker === 0xff ? 1 : 2;
      continue;
    }
    const len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const h = buf.readUInt16BE(i + 5);
      const w = buf.readUInt16BE(i + 7);
      if (marker !== 0xc0 && marker !== 0xc1) return { ok: false, why: 'JPEG progressivo non supportato' };
      if (w !== FRAME_W || h !== FRAME_H) return { ok: false, why: `dimensioni ${w}x${h}, servono ${FRAME_W}x${FRAME_H}` };
      return { ok: true };
    }
    i += 2 + len;
  }
  return { ok: false, why: 'JPEG senza dimensioni' };
}

function archiveFiles() {
  return fs.readdirSync(ARCHIVE_DIR).filter((f) => f.endsWith('.jpg')).sort().reverse();
}

// geo = { lat, lng, place, taken } dall'EXIF della foto originale, oppure null
function publish(buf, caption, source, geo = null, message = '') {
  const etag = createHash('sha1').update(buf).digest('hex').slice(0, 16);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  current = { etag, uploaded_at: Math.floor(Date.now() / 1000), bytes: buf.length, caption: caption || '', message, source, ...(geo || {}) };
  fs.writeFileSync(path.join(ARCHIVE_DIR, `${stamp}-${etag}.jpg`), buf);
  fs.writeFileSync(path.join(ARCHIVE_DIR, `${stamp}-${etag}.json`), JSON.stringify(current));
  fs.writeFileSync(path.join(DATA_DIR, 'current.jpg.tmp'), buf);
  fs.renameSync(path.join(DATA_DIR, 'current.jpg.tmp'), path.join(DATA_DIR, 'current.jpg'));
  writeState('current', current);
  for (const old of archiveFiles().slice(ARCHIVE_KEEP)) {
    fs.rmSync(path.join(ARCHIVE_DIR, old), { force: true });
    fs.rmSync(path.join(ARCHIVE_DIR, old.replace(/\.jpg$/, '.json')), { force: true });
    fs.rmSync(path.join(MAP_DIR, `${old.slice(16, 32)}.jpg`), { force: true });
  }
}

// Metadati della foto N-esima (0 = corrente) dell'archivio.
function photoMeta(back) {
  if (back === 0) return current;
  const f = archiveFiles()[back];
  if (!f) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(ARCHIVE_DIR, f.replace(/\.jpg$/, '.json')), 'utf8'));
  } catch {
    const m = /^(\d{8})-(\d{6})-([0-9a-f]+)\.jpg$/.exec(f);
    return m ? { etag: m[3] } : null;
  }
}

function sidecarFor(etag) {
  const f = archiveFiles().find((x) => x.includes(`-${etag}.`));
  return f ? path.join(ARCHIVE_DIR, f.replace(/\.jpg$/, '.json')) : null;
}

// Annulla i cuori di una foto (es. toccato per sbaglio).
function clearHearts(etag) {
  const side = sidecarFor(etag);
  if (side) {
    try {
      const meta = JSON.parse(fs.readFileSync(side, 'utf8'));
      delete meta.hearts;
      delete meta.last_heart;
      fs.writeFileSync(side, JSON.stringify(meta));
    } catch {}
  }
  if (current && current.etag === etag) {
    delete current.hearts;
    delete current.last_heart;
    writeState('current', current);
  }
}

function recordHeart(etag) {
  const now = Math.floor(Date.now() / 1000);
  let meta = null;
  const side = sidecarFor(etag);
  if (side) {
    try { meta = JSON.parse(fs.readFileSync(side, 'utf8')); } catch { meta = { etag }; }
    meta.hearts = (meta.hearts || 0) + 1;
    meta.last_heart = now;
    fs.writeFileSync(side, JSON.stringify(meta));
  }
  if (current && current.etag === etag) {
    current.hearts = (current.hearts || 0) + 1;
    current.last_heart = now;
    writeState('current', current);
    meta = current;
  }
  return meta;
}

const hasGeo = (m) => !!m && Number.isFinite(m.lat) && Number.isFinite(m.lng);

function geoHeaders(m) {
  return hasGeo(m) ? { 'X-Lat': m.lat.toFixed(5), 'X-Lng': m.lng.toFixed(5) } : {};
}

function geoHeadersJson(m) {
  return hasGeo(m) ? { lat: m.lat, lng: m.lng } : {};
}

function validGeo(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && (lat !== 0 || lng !== 0);
}

async function mapFor(meta) {
  const f = path.join(MAP_DIR, `${meta.etag}.jpg`);
  if (fs.existsSync(f)) return fs.readFileSync(f);
  const place = meta.place || (await placeName(meta.lat, meta.lng));
  const when = meta.taken ? globalThis.italianDate(meta.taken) : new Date((meta.uploaded_at || 0) * 1000).toLocaleDateString('it-IT', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Rome' });
  const buf = await renderMap({ lat: meta.lat, lng: meta.lng, place, date: when });
  fs.writeFileSync(f, buf);
  return buf;
}

// ---------- composizione lato server (per Condividi) ----------

const escapeXml = (s) => s.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]);

function captionSvg(text) {
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${FRAME_W}" height="${FRAME_H}">
  <defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity="0.6"/></linearGradient></defs>
  <rect x="0" y="${FRAME_H - 100}" width="${FRAME_W}" height="100" fill="url(#g)"/>
  <text x="28" y="${FRAME_H - 28}" font-family="DejaVu Sans" font-size="26" font-weight="bold" fill="#fff">${escapeXml(text)}</text>
</svg>`);
}

// Testo del messaggio: niente caratteri di controllo, al massimo 4 righe e 140 caratteri.
function cleanMessage(raw) {
  const lines = String(raw || '')
    .replace(/\r\n?|\u2028|\u2029/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, ' ')
    .split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length > 4) lines.splice(3, lines.length, lines.slice(3).join(' '));
  return Array.from(lines.join('\n')).slice(0, 140).join('').trim();
}

// Messaggio in sovraimpressione (stesse misure di drawMessage() in public/app.js).
// Pango va a capo da solo; se il testo supera le 4 righe si riprova con un corpo piu' piccolo.
async function messageLayers(message, hasCaption) {
  let out;
  for (const size of [42, 36, 32, 28]) {
    out = await sharp({
      text: {
        text: `<span foreground="#ffffff">${escapeXml(message)}</span>`,
        font: `DejaVu Sans Bold ${size}`,
        width: 760, align: 'centre', wrap: 'word-char', dpi: 72, rgba: true,
      },
    }).png().toBuffer({ resolveWithObject: true });
    if (out.info.height <= size * 1.3 * 4) break;
  }
  const w = out.info.width + 56, h = out.info.height + 36;
  const left = Math.round((FRAME_W - w) / 2);
  const top = FRAME_H - (hasCaption ? 74 : 28) - h; // dal Comando Rapido il messaggio sta sempre in basso
  const box = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" rx="18" fill="#000" fill-opacity="0.55"/></svg>`);
  return [{ input: box, left, top }, { input: out.data, left: left + 28, top: top + 18 }];
}

async function composeOnServer(buf, caption, message = '') {
  const src = sharp(buf, { failOn: 'none' }).rotate();
  const fg = await src.clone().resize(FRAME_W, FRAME_H, { fit: 'inside' }).toBuffer({ resolveWithObject: true });
  const bg = await src
    .clone()
    .resize(96, 56, { fit: 'cover' })
    .blur(3)
    .modulate({ brightness: 0.55 })
    .toBuffer()
    .then((small) => sharp(small).resize(FRAME_W, FRAME_H).blur(12).toBuffer());
  const layers = [{ input: fg.data, left: Math.round((FRAME_W - fg.info.width) / 2), top: Math.round((FRAME_H - fg.info.height) / 2) }];
  if (caption) layers.push({ input: captionSvg(caption), left: 0, top: 0 });
  if (message) layers.push(...(await messageLayers(message, !!caption)));
  return sharp(bg).composite(layers).jpeg({ quality: 88, progressive: false, mozjpeg: false }).toBuffer();
}

let lastHeartAt = 0;

// Coordinate da nome (per la citta' di casa).
async function geocode(q) {
  const wait = lastGeocode + 1100 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastGeocode = Date.now();
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&accept-language=it&q=${encodeURIComponent(q)}`, {
      headers: { 'User-Agent': 'cornice-labs/1.3 (+https://labs.giuseppelupo.net/cornice/)' },
      signal: AbortSignal.timeout(5000),
    });
    const [hit] = await r.json();
    if (!hit) return null;
    return { name: String(hit.display_name || q).split(',')[0], lat: Number(hit.lat), lng: Number(hit.lon) };
  } catch {
    return null;
  }
}

// Nome del luogo da coordinate (Nominatim, max 1 richiesta al secondo, risultati in cache).
const placeCache = new Map();
let lastGeocode = 0;
async function placeName(lat, lng) {
  const key = `${lat.toFixed(2)},${lng.toFixed(2)}`;
  if (placeCache.has(key)) return placeCache.get(key);
  const wait = lastGeocode + 1100 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastGeocode = Date.now();
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=10&accept-language=it,en&lat=${lat}&lon=${lng}`, {
      headers: { 'User-Agent': 'cornice-labs/1.1 (+https://labs.giuseppelupo.net/cornice/)' },
      signal: AbortSignal.timeout(5000),
    });
    const j = await r.json();
    const a = j.address || {};
    // Solo nomi in alfabeto latino: il font delle didascalie (e quello della cornice) non ha ideogrammi.
    const latin = (s) => typeof s === 'string' && /^[\p{Script=Latin}\p{N}\s'’.,()-]+$/u.test(s);
    const city = [a.city, a.town, a.village, a.municipality, a.county, a.province, a.state].find(latin) || '';
    if (!latin(a.country)) a.country = '';
    const name = city && a.country && a.country_code !== 'it' ? `${city}, ${a.country}` : city || a.country || '';
    placeCache.set(key, name);
    return name;
  } catch {
    return '';
  }
}

async function exifGeo(buf) {
  const ex = globalThis.parseExif(buf);
  if (!ex) return { geo: null, caption: '' };
  const ok = ex.lat != null && validGeo(ex.lat, ex.lng);
  const place = ok ? await placeName(ex.lat, ex.lng) : '';
  const geo = ok ? { lat: ex.lat, lng: ex.lng, place, taken: ex.date || null } : null;
  return { geo, caption: [place, globalThis.italianDate(ex.date)].filter(Boolean).join(' · ') };
}

// ---------- stato per pagina e cornice ----------

function status() {
  const now = Math.floor(Date.now() / 1000);
  const fw = firmwareManifest();
  return {
    etag: current?.etag ?? null,
    uploaded_at: current?.uploaded_at ?? null,
    caption: current?.caption ?? '',
    lat: hasGeo(current) ? current.lat : null,
    lng: hasGeo(current) ? current.lng : null,
    coords: hasGeo(current) ? formatCoords(current.lat, current.lng) : null,
    hearts: current?.hearts || 0,
    last_heart_at: current?.last_heart || null,
    push_devices: pushSubs.length,
    home_name: home?.name || '',
    device_seen_at: device?.last_seen ?? null,
    device_online: !!device && now - device.last_seen < ONLINE_WINDOW_S,
    device_has_current: !!current && !!device && device.shown_etag === current.etag,
    device_fw: device?.fw ?? null,
    firmware_available: fw?.version ?? null,
    rssi: device?.rssi ?? null,
    settings,
    app_version: APP_VERSION,
    now,
  };
}

function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
}

function noteDevice(req, shownEtag) {
  device = {
    last_seen: Math.floor(Date.now() / 1000),
    ip: clientIp(req),
    fw: String(req.headers['x-frame-fw'] || '').slice(0, 20),
    rssi: Number(req.headers['x-frame-rssi'] || 0) || 0,
    uptime_s: Number(req.headers['x-frame-uptime'] || 0) || 0,
    shown_etag: shownEtag,
    last_touch: String(req.headers['x-frame-touch'] || '').slice(0, 40), // per verificare l'orientamento del touch
  };
  writeState('device', device);
}

function validSettings(s) {
  const time = (v) => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
  const pct = (v, min) => Number.isInteger(v) && v >= min && v <= 100;
  if (typeof s.night_enabled !== 'boolean' || !time(s.night_start) || !time(s.night_end)) return null;
  if (!['off', 'dim'].includes(s.night_mode) || !pct(s.day_brightness, 10) || !pct(s.night_brightness, 3)) return null;
  const { night_enabled, night_start, night_end, night_mode, day_brightness, night_brightness } = s;
  return { night_enabled, night_start, night_end, night_mode, day_brightness, night_brightness };
}

// ---------- HTTP ----------

const SECURITY = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  'X-Robots-Tag': 'noindex, nofollow',
  'Referrer-Policy': 'same-origin',
};

function send(res, code, body = '', headers = {}) {
  res.writeHead(code, { ...SECURITY, ...headers });
  res.end(body);
}

const json = (res, code, data, headers = {}) =>
  send(res, code, JSON.stringify(data), { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });

const text = (res, code, msg) => send(res, code, msg, { 'Content-Type': 'text/plain; charset=utf-8' });

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('troppo grande'), { code: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  try {
    return JSON.parse((await readBody(req, 8192)).toString());
  } catch {
    return {};
  }
}

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/exif.js': ['exif.js', 'text/javascript; charset=utf-8'],
  '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/icon-192.png': ['icon-192.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
};

function sendFrame(res, file, etag, extra = {}) {
  const buf = fs.readFileSync(file);
  return send(res, 200, buf, { ETag: `"${etag}"`, 'Cache-Control': 'no-cache, private', 'Content-Type': 'image/jpeg', 'Content-Length': buf.length, ...extra });
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === BASE) return send(res, 301, '', { Location: `${BASE}/` });
  if (!url.pathname.startsWith(`${BASE}/`)) return send(res, 404);
  const p = url.pathname.slice(BASE.length);

  if (req.method === 'POST' && p !== '/api/share') {
    const origin = req.headers.origin;
    if (origin && origin !== ORIGIN) return send(res, 403);
  }

  if (req.method === 'GET' && STATIC[p]) {
    const [file, type] = STATIC[p];
    const f = path.join(PUBLIC_DIR, file);
    if (!fs.existsSync(f)) return send(res, 404);
    return send(res, 200, fs.readFileSync(f), { 'Content-Type': type, 'Cache-Control': 'no-cache' });
  }

  // Android: il service worker intercetta la condivisione; se non e' ancora installato si torna alla pagina.
  if (p === '/share' && req.method === 'POST') return send(res, 303, '', { Location: `${BASE}/?share=nosw` });

  // ----- cornice -----

  if (p === '/device/state' && req.method === 'GET') {
    if (!deviceOk(req, url)) return send(res, 403);
    noteDevice(req, String(req.headers['x-frame-shown'] || '').replace(/[^0-9a-f]/g, ''));
    const fw = firmwareManifest();
    return json(res, 200, {
      etag: current?.etag ?? '',
      uploaded_at: current?.uploaded_at ?? 0,
      archive_count: archiveFiles().length,
      ...geoHeadersJson(current),
      local: await localNow(current),
      hearts: current?.hearts || 0,
      settings,
      firmware: fw ? { version: fw.version, size: fw.size, md5: fw.md5 } : null,
    });
  }

  if (p === '/device/firmware' && req.method === 'GET') {
    if (!deviceOk(req, url)) return send(res, 403);
    const fw = firmwareManifest();
    if (!fw) return send(res, 404);
    const buf = fs.readFileSync(path.join(FIRMWARE_DIR, fw.file));
    return send(res, 200, buf, { 'Content-Type': 'application/octet-stream', 'Content-Length': buf.length, 'x-MD5': fw.md5 });
  }

  if (p === '/frame' && req.method === 'GET') {
    const isDevice = deviceOk(req, url);
    if (!isDevice && !loggedIn(req)) return send(res, 403);
    const inm = String(req.headers['if-none-match'] || '').replace(/[^0-9a-f]/g, '');
    const back = Math.max(0, Math.min(ARCHIVE_KEEP, Number(url.searchParams.get('back') || 0) | 0));
    if (back > 0) {
      const files = archiveFiles();
      if (back >= files.length) return send(res, 404);
      const f = files[back];
      const m = /^(\d{8})-(\d{6})-([0-9a-f]+)\.jpg$/.exec(f);
      const ts = m ? Date.parse(`${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6)}T${m[2].slice(0, 2)}:${m[2].slice(2, 4)}:${m[2].slice(4)}Z`) / 1000 : 0;
      return sendFrame(res, path.join(ARCHIVE_DIR, f), m ? m[3] : 'x', { 'X-Uploaded-At': String(ts), 'X-Archive-Count': String(files.length), ...geoHeaders(photoMeta(back)) });
    }
    // il firmware 1.0.x non chiama /device/state: lo stato della cornice si aggiorna qui
    if (isDevice && String(req.headers['x-frame-fw'] || '').startsWith('1.0')) noteDevice(req, inm);
    const file = path.join(DATA_DIR, 'current.jpg');
    if (!current || !fs.existsSync(file)) return send(res, 204);
    if (inm === current.etag) return send(res, 304, '', { ETag: `"${current.etag}"` });
    return sendFrame(res, file, current.etag, { 'X-Uploaded-At': String(current.uploaded_at), ...geoHeaders(current) });
  }

  if (p === '/frame/map' && req.method === 'GET') {
    if (!deviceOk(req, url) && !loggedIn(req)) return send(res, 403);
    const back = Math.max(0, Math.min(ARCHIVE_KEEP, Number(url.searchParams.get('back') || 0) | 0));
    const meta = photoMeta(back);
    if (!hasGeo(meta)) return send(res, 404);
    const buf = await mapFor(meta);
    return send(res, 200, buf, { 'Content-Type': 'image/jpeg', 'Content-Length': buf.length, 'Cache-Control': 'private, max-age=3600' });
  }

  // ----- pagina -----

  if (p === '/api/login' && req.method === 'POST') {
    const ip = clientIp(req);
    if (throttled(ip)) return json(res, 429, { error: 'Troppi tentativi. Riprova fra qualche minuto.' });
    const { password = '' } = await readJson(req);
    if (!passwordOk(password)) {
      loginFails.get(ip).push(Date.now());
      await new Promise((r) => setTimeout(r, 600));
      return json(res, 401, { error: 'Password errata.' });
    }
    return json(res, 200, status(), { 'Set-Cookie': authCookie() });
  }

  if (p === '/api/logout' && req.method === 'POST') return json(res, 200, { ok: true }, { 'Set-Cookie': authCookie(true) });

  if (p === '/api/status' && req.method === 'GET') {
    return loggedIn(req) ? json(res, 200, { ...status(), local: await localNow(current) }) : json(res, 401, { error: 'auth' });
  }

  // ----- cuore dalla cornice -> notifica sul telefono -----

  if (p === '/device/heart' && req.method === 'POST') {
    if (!deviceOk(req, url)) return send(res, 403);
    const { etag = '' } = await readJson(req);
    const e = String(etag).replace(/[^0-9a-f]/g, '').slice(0, 16) || current?.etag;
    if (!e) return json(res, 400, { error: 'etag' });
    if (Date.now() - lastHeartAt < 15000) return json(res, 200, { ok: true, throttled: true });
    lastHeartAt = Date.now();
    const meta = recordHeart(e);
    const what = meta?.caption ? `: ${meta.caption}` : '';
    const sent = await sendPush({ title: '❤️ A casa', body: `Hanno visto la tua foto${what}`, tag: `cuore-${e}`, url: '/cornice/' });
    return json(res, 200, { ok: true, sent });
  }

  if (p === '/api/heart/undo' && req.method === 'POST') {
    if (!loggedIn(req)) return json(res, 401, { error: 'auth' });
    if (current) clearHearts(current.etag);
    return json(res, 200, { ok: true, ...status() });
  }

  // ----- notifiche: iscrizione del telefono -----

  if (p === '/api/push/key' && req.method === 'GET') {
    return loggedIn(req) ? json(res, 200, { key: vapid.publicKey }) : json(res, 401, { error: 'auth' });
  }

  if (p === '/api/push/subscribe' && req.method === 'POST') {
    if (!loggedIn(req)) return json(res, 401, { error: 'auth' });
    const sub = await readJson(req);
    if (!sub || typeof sub.endpoint !== 'string' || !sub.endpoint.startsWith('https://') || !sub.keys?.p256dh || !sub.keys?.auth) {
      return json(res, 400, { error: 'Iscrizione non valida.' });
    }
    pushSubs = pushSubs.filter((s) => s.endpoint !== sub.endpoint).concat([{ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } }]).slice(-10);
    writeState('push', pushSubs);
    return json(res, 200, { ok: true, devices: pushSubs.length });
  }

  if (p === '/api/push/test' && req.method === 'POST') {
    if (!loggedIn(req)) return json(res, 401, { error: 'auth' });
    const sent = await sendPush({ title: 'Cornice', body: 'Le notifiche dalla cornice funzionano ✓', tag: 'prova', url: '/cornice/' });
    return json(res, 200, { ok: true, sent });
  }

  // ----- citta' di casa (per la distanza) -----

  if (p === '/api/home' && req.method === 'POST') {
    if (!loggedIn(req)) return json(res, 401, { error: 'auth' });
    const { name = '' } = await readJson(req);
    const q = String(name).trim().slice(0, 80);
    if (!q) {
      home = null;
      fs.rmSync(path.join(DATA_DIR, 'home.json'), { force: true });
      return json(res, 200, { ok: true, home_name: '' });
    }
    const found = await geocode(q);
    if (!found) return json(res, 404, { error: 'Luogo non trovato.' });
    home = found;
    writeState('home', home);
    return json(res, 200, { ok: true, home_name: home.name });
  }

  if (p === '/api/settings' && req.method === 'POST') {
    if (!loggedIn(req)) return json(res, 401, { error: 'Sessione scaduta, rientra.' });
    const s = validSettings(await readJson(req));
    if (!s) return json(res, 400, { error: 'Impostazioni non valide.' });
    settings = s;
    writeState('settings', settings);
    return json(res, 200, status());
  }

  // Il Comando Rapido non contiene segreti: il codice di condivisione lo chiede iOS all'importazione.
  if (p === '/api/shortcut' && req.method === 'GET') {
    const f = path.join(PUBLIC_DIR, 'Invia-alla-cornice.shortcut');
    if (!fs.existsSync(f)) return text(res, 404, 'Comando Rapido non disponibile');
    return send(res, 200, fs.readFileSync(f), {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="Invia alla cornice.shortcut"',
      'Cache-Control': 'no-cache',
    });
  }

  if (p === '/api/share-token' && req.method === 'GET') {
    if (!loggedIn(req)) return json(res, 401, { error: 'auth' });
    return json(res, 200, { token: config.share_token || '' });
  }

  if (p === '/api/place' && req.method === 'GET') {
    if (!loggedIn(req)) return json(res, 401, { error: 'auth' });
    const lat = Number(url.searchParams.get('lat'));
    const lng = Number(url.searchParams.get('lng'));
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return json(res, 400, { error: 'coordinate' });
    return json(res, 200, { place: await placeName(lat, lng) });
  }

  if (p === '/api/upload' && req.method === 'POST') {
    if (!loggedIn(req)) return json(res, 401, { error: 'Sessione scaduta, rientra.' });
    let buf;
    try {
      buf = await readBody(req, MAX_UPLOAD);
    } catch (e) {
      return json(res, e.code === 413 ? 413 : 400, { error: e.code === 413 ? 'Foto troppo grande.' : 'Upload interrotto.' });
    }
    const check = inspectJpeg(buf);
    if (!check.ok) return json(res, 400, { error: `Foto non valida: ${check.why}.` });
    let caption = '';
    try {
      caption = decodeURIComponent(String(req.headers['x-caption'] || '')).slice(0, 80);
    } catch {}
    let message = '';
    try {
      message = cleanMessage(decodeURIComponent(String(req.headers['x-message'] || '')));
    } catch {}
    const lat = Number(req.headers['x-lat']), lng = Number(req.headers['x-lng']);
    const taken = /^\d{4}-\d{2}-\d{2}$/.test(String(req.headers['x-taken'] || '')) ? String(req.headers['x-taken']) : null;
    const geo = req.headers['x-lat'] && validGeo(lat, lng) ? { lat, lng, place: await placeName(lat, lng), taken } : taken ? { taken } : null;
    publish(buf, caption, 'pagina', geo, message); // il messaggio e' gia' disegnato nella foto dal telefono
    return json(res, 200, { ok: true, ...status() });
  }

  // ----- Condividi (Comando Rapido) -----

  if (p === '/api/share' && req.method === 'POST') {
    if (!shareOk(req)) return text(res, 401, 'Token non valido');
    let buf;
    try {
      buf = await readBody(req, MAX_SHARE);
    } catch (e) {
      return text(res, e.code === 413 ? 413 : 400, 'Foto troppo grande o upload interrotto');
    }
    let caption = (url.searchParams.get('caption') || '').trim().slice(0, 80);
    const message = cleanMessage(url.searchParams.get('message'));
    try {
      const { geo, caption: auto } = await exifGeo(buf);
      if (!caption) caption = auto;
      publish(await composeOnServer(buf, caption, message), caption, 'condividi', geo, message);
    } catch (e) {
      console.error('share', e.message);
      return text(res, 400, 'Formato non supportato: invia JPEG, PNG o WebP');
    }
    return text(res, 200, caption ? `Inviata alla cornice: ${caption}` : 'Inviata alla cornice');
  }

  return send(res, 404);
}

http
  .createServer((req, res) => {
    handle(req, res).catch((e) => {
      console.error(e);
      if (!res.headersSent) send(res, 500);
    });
  })
  .listen(PORT, HOST, () => console.log(`cornice in ascolto su ${HOST}:${PORT}`));
