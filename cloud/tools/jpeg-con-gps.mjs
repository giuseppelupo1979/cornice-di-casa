// Aggiunge a un JPEG un blocco EXIF con data di scatto e GPS, per provare didascalia automatica e mappa.
// Uso: node tools/jpeg-con-gps.mjs ingresso.jpg uscita.jpg [lat] [lng] [AAAA:MM:GG]
import fs from 'node:fs';

const [src, out, latArg = '35.0116', lngArg = '135.7681', day = '2026:10:12'] = process.argv.slice(2);
const lat = Number(latArg), lng = Number(lngArg);
const u16 = (v) => [v & 255, v >> 8];
const u32 = (v) => [v & 255, (v >> 8) & 255, (v >> 16) & 255, v >>> 24];
const dms = (deg) => {
  const a = Math.abs(deg), d = Math.floor(a), m = Math.floor((a - d) * 60), s = Math.round(((a - d) * 60 - m) * 60 * 1000);
  return [[d, 1], [m, 1], [s, 1000]];
};
const rat = (a) => a.flatMap(([n, d]) => [...u32(n), ...u32(d)]);

// TIFF little endian: IFD0@8 (2 voci) -> ExifIFD@38 (1 voce) -> data@56 -> GPS IFD@76 (4 voci) -> razionali@130/@154
const t = [0x49, 0x49, ...u16(42), ...u32(8),
  ...u16(2), ...u16(0x8769), ...u16(4), ...u32(1), ...u32(38), ...u16(0x8825), ...u16(4), ...u32(1), ...u32(76), ...u32(0),
  ...u16(1), ...u16(0x9003), ...u16(2), ...u32(20), ...u32(56), ...u32(0),
  ...Buffer.from(`${day} 09:30:00\0`),
  ...u16(4),
  ...u16(1), ...u16(2), ...u32(2), lat >= 0 ? 0x4e : 0x53, 0, 0, 0,
  ...u16(2), ...u16(5), ...u32(3), ...u32(130),
  ...u16(3), ...u16(2), ...u32(2), lng >= 0 ? 0x45 : 0x57, 0, 0, 0,
  ...u16(4), ...u16(5), ...u32(3), ...u32(154),
  ...u32(0),
  ...rat(dms(lat)), ...rat(dms(lng))];

const body = Buffer.concat([Buffer.from('Exif\0\0'), Buffer.from(t)]);
const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, (body.length + 2) >> 8, (body.length + 2) & 255]), body]);
const jpg = fs.readFileSync(src);
fs.writeFileSync(out, Buffer.concat([jpg.subarray(0, 2), app1, jpg.subarray(2)]));
console.log(out);
