// Lettore EXIF minimo per JPEG: data di scatto, GPS e orientamento.
// Caricato come script nel browser e importato dal server (definisce globalThis.parseExif).
(function () {
  function parseExif(bytes) {
    try {
      const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
      if (dv.getUint16(0) !== 0xffd8) return null;
      let off = 2;
      while (off + 10 < dv.byteLength) {
        const marker = dv.getUint16(off);
        if ((marker & 0xff00) !== 0xff00) return null;
        if (marker === 0xffda) return null;
        const len = dv.getUint16(off + 2);
        if (marker === 0xffe1 && dv.getUint32(off + 4) === 0x45786966) return readTiff(dv, off + 10);
        off += 2 + len;
      }
    } catch (e) {}
    return null;
  }

  function readTiff(dv, t) {
    const le = dv.getUint16(t) === 0x4949;
    const u16 = (o) => dv.getUint16(t + o, le);
    const u32 = (o) => dv.getUint32(t + o, le);
    const out = {};
    const ifd = (o, cb) => {
      const n = u16(o);
      for (let i = 0; i < n; i++) {
        const e = o + 2 + i * 12;
        cb(u16(e), u32(e + 4), e + 8);
      }
    };
    const ascii = (cnt, v) => {
      const p = cnt > 4 ? u32(v) : v;
      let s = '';
      for (let i = 0; i < cnt - 1; i++) s += String.fromCharCode(dv.getUint8(t + p + i));
      return s;
    };
    const rationals = (v) => {
      const p = u32(v);
      return [0, 1, 2].map((i) => u32(p + i * 8) / (u32(p + i * 8 + 4) || 1));
    };

    let exifOff = 0, gpsOff = 0;
    ifd(u32(4), (tag, cnt, v) => {
      if (tag === 0x8769) exifOff = u32(v);
      if (tag === 0x8825) gpsOff = u32(v);
      if (tag === 0x0112) out.orientation = u16(v);
      if (tag === 0x0132 && !out.date) out.date = ascii(cnt, v);
    });
    if (exifOff) ifd(exifOff, (tag, cnt, v) => { if (tag === 0x9003) out.date = ascii(cnt, v); });
    if (gpsOff) {
      const g = {};
      ifd(gpsOff, (tag, cnt, v) => {
        if (tag === 1) g.latRef = String.fromCharCode(dv.getUint8(t + v));
        if (tag === 2) g.lat = rationals(v);
        if (tag === 3) g.lngRef = String.fromCharCode(dv.getUint8(t + v));
        if (tag === 4) g.lng = rationals(v);
      });
      if (g.lat && g.lng) {
        const dms = (a) => a[0] + a[1] / 60 + a[2] / 3600;
        const lat = dms(g.lat) * (g.latRef === 'S' ? -1 : 1);
        const lng = dms(g.lng) * (g.lngRef === 'W' ? -1 : 1);
        if (Number.isFinite(lat) && Number.isFinite(lng) && (lat || lng)) { out.lat = lat; out.lng = lng; }
      }
    }
    const m = out.date && /^(\d{4}):(\d{2}):(\d{2})/.exec(out.date);
    out.date = m ? `${m[1]}-${m[2]}-${m[3]}` : null;
    return out;
  }

  // "14 ottobre 2026" da "2026-10-14"
  function italianDate(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
    if (!m) return '';
    const mesi = ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre'];
    return `${Number(m[3])} ${mesi[Number(m[2]) - 1]} ${m[1]}`;
  }

  globalThis.parseExif = parseExif;
  globalThis.italianDate = italianDate;
})();
