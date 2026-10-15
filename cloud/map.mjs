// Mappa "dove e' stata scattata" per la cornice: 1024x600, JPEG baseline.
// In alto il planisfero (Natural Earth 110m via world-atlas), in basso luogo, coordinate, data
// e un riquadro ingrandito della zona (Natural Earth 50m). Tutto disegnato in SVG e convertito da sharp.
// I percorsi sono in gradi (x = longitudine, y = -latitudine): ogni vista e' solo un viewBox diverso.

import { createRequire } from 'node:module';
import sharp from 'sharp';
import { feature } from 'topojson-client';

const require = createRequire(import.meta.url);
const W = 1024, H = 600;
const MAP_H = 412;                 // altezza del planisfero
const LAT_TOP = 85, LAT_SPAN = 145; // 85N .. 60S: l'Antartide non serve
const INSET = { x: 664, y: 424, w: 344, h: 164, lonSpan: 16 };
const C = { bg: '#101114', ocean: '#0b1622', land: '#22364b', border: '#3f5d7c', grid: '#16263a', acc: '#ff683d', text: '#f2eee7', mute: '#a8aab2', line: '#41434c' };

// Gli anelli che scavalcano l'antimeridiano (Russia, Fiji) saltano da +180 a -180 e disegnerebbero
// una riga attraverso tutto il mondo: si "srotolano" le longitudini e si aggiunge una copia spostata
// di 360 gradi; il viewBox taglia quello che esce.
function ringsToPath(rings, digits) {
  let d = '';
  for (const ring of rings) {
    let prev = null, shift = 0, min = Infinity, max = -Infinity;
    const pts = ring.map(([lon, lat]) => {
      if (prev !== null && Math.abs(lon - prev) > 180) shift += lon > prev ? -360 : 360;
      prev = lon;
      const x = lon + shift;
      min = Math.min(min, x); max = Math.max(max, x);
      return [x, lat];
    });
    const offsets = [0];
    if (min < -180) offsets.push(360);
    if (max > 180) offsets.push(-360);
    for (const off of offsets) {
      pts.forEach(([x, lat], i) => { d += `${i ? 'L' : 'M'}${(x + off).toFixed(digits)} ${(-lat).toFixed(digits)}`; });
      d += 'Z';
    }
  }
  return d;
}

function load(file, digits) {
  const topo = require(`world-atlas/${file}`);
  return feature(topo, topo.objects.countries).features.map((f) => {
    const polys = f.geometry ? (f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates) : [];
    let minX = 180, maxX = -180, minY = 90, maxY = -90;
    for (const p of polys) for (const [lon, lat] of p[0]) {
      minX = Math.min(minX, lon); maxX = Math.max(maxX, lon); minY = Math.min(minY, lat); maxY = Math.max(maxY, lat);
    }
    return { d: polys.map((p) => ringsToPath(p, digits)).join(''), bbox: [minX, minY, maxX, maxY] };
  });
}

const WORLD = load('countries-110m.json', 2).map((f) => f.d).join('');
const DETAIL = load('countries-50m.json', 3);

const esc = (s) => String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]);

export function formatCoords(lat, lng) {
  return `${Math.abs(lat).toFixed(4)}° ${lat >= 0 ? 'N' : 'S'}, ${Math.abs(lng).toFixed(4)}° ${lng >= 0 ? 'E' : 'O'}`;
}

function graticule() {
  let g = '';
  for (let lon = -150; lon <= 150; lon += 30) g += `M${lon} ${-LAT_TOP}V${LAT_SPAN - LAT_TOP}`;
  for (let lat = -60; lat <= 60; lat += 30) g += `M-180 ${-lat}H180`;
  return g;
}

export async function renderMap({ lat, lng, place = '', date = '' }) {
  const kWorld = W / 360; // pixel per grado nel planisfero
  const sw = (px) => (px / kWorld).toFixed(3);

  // riquadro ingrandito
  const latSpan = (INSET.lonSpan * INSET.h) / INSET.w;
  const vx = lng - INSET.lonSpan / 2, vy = -lat - latSpan / 2;
  const kInset = INSET.w / INSET.lonSpan;
  const near = DETAIL.filter(({ bbox: [a, b, c, d] }) => c >= vx - 1 && a <= vx + INSET.lonSpan + 1 && -b >= vy - 1 && -d <= vy + latSpan + 1);
  const isw = (px) => (px / kInset).toFixed(4);

  const title = place || formatCoords(lat, lng);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
  <rect width="${W}" height="${H}" fill="${C.bg}"/>
  <svg x="0" y="0" width="${W}" height="${MAP_H}" viewBox="-180 ${-LAT_TOP} 360 ${LAT_SPAN}" preserveAspectRatio="none">
    <rect x="-180" y="${-LAT_TOP}" width="360" height="${LAT_SPAN}" fill="${C.ocean}"/>
    <path d="${graticule()}" stroke="${C.grid}" stroke-width="${sw(1)}" fill="none"/>
    <path d="${WORLD}" fill="${C.land}" stroke="${C.border}" stroke-width="${sw(0.6)}" stroke-linejoin="round"/>
    <path d="M-180 ${-lat}H180M${lng} ${-LAT_TOP}V${LAT_SPAN - LAT_TOP}" stroke="${C.acc}" stroke-opacity="0.45" stroke-width="${sw(1)}"/>
    <circle cx="${lng}" cy="${-lat}" r="${sw(18)}" fill="${C.acc}" fill-opacity="0.15" stroke="${C.acc}" stroke-opacity="0.6" stroke-width="${sw(1.5)}"/>
    <circle cx="${lng}" cy="${-lat}" r="${sw(6)}" fill="${C.acc}" stroke="#fff" stroke-width="${sw(2)}"/>
  </svg>
  <line x1="0" y1="${MAP_H}" x2="${W}" y2="${MAP_H}" stroke="${C.line}"/>
  <text x="32" y="${MAP_H + 36}" font-family="DejaVu Sans" font-size="15" font-weight="bold" letter-spacing="3" fill="${C.acc}">DOVE È STATA SCATTATA</text>
  <text x="32" y="${MAP_H + 80}" font-family="DejaVu Sans" font-size="34" font-weight="bold" fill="${C.text}">${esc(title.length > 30 ? title.slice(0, 29) + '…' : title)}</text>
  <text x="32" y="${MAP_H + 118}" font-family="DejaVu Sans" font-size="22" fill="${C.mute}">${esc(formatCoords(lat, lng))}</text>
  <text x="32" y="${MAP_H + 152}" font-family="DejaVu Sans" font-size="22" fill="${C.mute}">${esc(date)}</text>
  <text x="32" y="${H - 10}" font-family="DejaVu Sans" font-size="13" fill="${C.line}">Tocca per tornare alla foto</text>
  <svg x="${INSET.x}" y="${INSET.y}" width="${INSET.w}" height="${INSET.h}" viewBox="${vx} ${vy} ${INSET.lonSpan} ${latSpan}" preserveAspectRatio="none">
    <rect x="${vx}" y="${vy}" width="${INSET.lonSpan}" height="${latSpan}" fill="${C.ocean}"/>
    <path d="${near.map((f) => f.d).join('')}" fill="${C.land}" stroke="${C.border}" stroke-width="${isw(1)}" stroke-linejoin="round"/>
    <circle cx="${lng}" cy="${-lat}" r="${isw(16)}" fill="${C.acc}" fill-opacity="0.18" stroke="${C.acc}" stroke-opacity="0.7" stroke-width="${isw(1.5)}"/>
    <circle cx="${lng}" cy="${-lat}" r="${isw(6)}" fill="${C.acc}" stroke="#fff" stroke-width="${isw(2)}"/>
  </svg>
  <rect x="${INSET.x}" y="${INSET.y}" width="${INSET.w}" height="${INSET.h}" fill="none" stroke="${C.line}" stroke-width="2"/>
</svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 90, progressive: false, mozjpeg: false }).toBuffer();
}
