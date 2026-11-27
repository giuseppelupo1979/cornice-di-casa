// Cornice di casa: login, composizione della foto a 1024x600 nel browser (con messaggio e didascalia), invio, impostazioni.
(() => {
  const APP_VERSION = '1.4.0'; // deve coincidere con APP_VERSION in server.mjs
  const W = 1024, H = 600;
  const $ = (id) => document.getElementById(id);
  const loginForm = $('login'), app = $('app'), frame = $('frame'), statusEl = $('status');
  const pick = $('pick'), choose = $('choose'), confirmBox = $('confirmBox'), send = $('send'), cancel = $('cancel');
  const messageIn = $('message'), messagePos = $('messagePos');
  const captionIn = $('caption'), prog = $('prog'), msg = $('msg');
  let source = null;      // immagine decodificata della foto scelta
  let sourceExif = null;  // { lat, lng, date } della foto scelta, se presenti
  let blob = null, previewUrl = null, savedHtml = frame.innerHTML, watch = null, lastEtag, recomposeTimer;

  const say = (el, t, cls = '') => { el.textContent = t; el.className = 'msg ' + cls; };

  function ago(t, now) {
    const d = Math.max(0, now - t);
    if (d < 60) return 'pochi secondi fa';
    if (d < 3600) return `${Math.floor(d / 60)} min fa`;
    if (d < 86400) return `${Math.floor(d / 3600)} ore fa`;
    return `${Math.floor(d / 86400)} giorni fa`;
  }

  function showCurrent(etag) {
    savedHtml = etag
      ? `<img src="/cornice/frame?v=${etag}" alt="Foto ora sulla cornice">`
      : '<span class="empty">Nessuna foto ancora</span>';
    if (!blob) frame.innerHTML = savedHtml;
  }

  function renderStatus(s) {
    const parts = [];
    parts.push(s.device_seen_at
      ? `<span><i class="dot ${s.device_online ? 'ok' : 'err'}"></i>Cornice ${s.device_online ? 'online' : 'offline'} · vista ${ago(s.device_seen_at, s.now)}</span>`
      : '<span><i class="dot"></i>Cornice mai collegata</span>');
    if (s.etag) {
      parts.push(`<span><i class="dot ${s.device_has_current ? 'ok' : 'warn'}"></i>${s.device_has_current ? 'Già sullo schermo' : 'In arrivo sulla cornice…'}</span>`);
      parts.push(`<span>Foto caricata ${ago(s.uploaded_at, s.now)}</span>`);
      if (s.coords) parts.push(`<a class="coords" href="/cornice/frame/map?v=${s.etag}" target="_blank" rel="noopener">📍 ${s.coords}</a>`);
      if (s.local) parts.push(`<span>${localLine(s.local, s.now)}</span>`);
      if (s.hearts) parts.push(`<span>❤️ Vista da casa ${ago(s.last_heart_at, s.now)}${s.hearts > 1 ? ` (${s.hearts} volte)` : ''} <button type="button" class="linkbtn" id="undoHeart">annulla</button></span>`);
    }
    statusEl.innerHTML = parts.join('');
    const undo = document.getElementById('undoHeart');
    if (undo) undo.onclick = async () => {
      const r = await fetch('/cornice/api/heart/undo', { method: 'POST' }).catch(() => null);
      if (r && r.ok) renderStatus(await r.json());
    };
    const fw = [];
    if (s.device_fw) fw.push(`Firmware della cornice: ${s.device_fw}`);
    if (s.firmware_available && s.firmware_available !== s.device_fw) fw.push(`in arrivo la ${s.firmware_available}`);
    $('fwInfo').textContent = fw.join(' · ');
  }

  // "Lì sono le 03:12 · 14° sereno · a 9.412 km da casa"
  function localLine(l, now) {
    const bits = [];
    if (l.offset != null) {
      const d = new Date((now + l.offset) * 1000);
      bits.push(`Lì sono le ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`);
    }
    if (l.temp != null) bits.push(`${l.temp}° ${l.desc}`.trim());
    if (l.km != null) bits.push(`a ${l.km.toLocaleString('it-IT')} km da casa`);
    return bits.join(' · ');
  }

  async function refresh() {
    const r = await fetch('/cornice/api/status', { cache: 'no-store' });
    if (r.status === 401) return null;
    const s = await r.json();
    // pagina aperta da prima di un aggiornamento: si ricarica (se non c'e' una foto in preparazione)
    if (s.app_version && s.app_version !== APP_VERSION && !source) { location.reload(); return null; }
    renderStatus(s);
    if (s.etag !== lastEtag) { lastEtag = s.etag; showCurrent(s.etag); }
    return s;
  }

  // ---------- impostazioni notte / luminosità ----------

  let settingsLoaded = false;
  function fillSettings(st) {
    $('nightEnabled').checked = st.night_enabled;
    $('nightStart').value = st.night_start;
    $('nightEnd').value = st.night_end;
    $('nightMode').value = st.night_mode;
    $('nightBright').value = st.night_brightness;
    $('dayBright').value = st.day_brightness;
    syncSettingsUi();
  }
  function syncSettingsUi() {
    $('nightBrightOut').textContent = `${$('nightBright').value}%`;
    $('dayBrightOut').textContent = `${$('dayBright').value}%`;
    $('nightBrightRow').classList.toggle('hidden', $('nightMode').value !== 'dim');
  }
  ['nightBright', 'dayBright', 'nightMode'].forEach((id) => $(id).addEventListener('input', syncSettingsUi));

  $('settings').onsubmit = async (e) => {
    e.preventDefault();
    const body = {
      night_enabled: $('nightEnabled').checked,
      night_start: $('nightStart').value,
      night_end: $('nightEnd').value,
      night_mode: $('nightMode').value,
      night_brightness: Number($('nightBright').value),
      day_brightness: Number($('dayBright').value),
    };
    const r = await fetch('/cornice/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
    const j = r ? await r.json().catch(() => ({})) : {};
    if (!(r && r.ok)) { say($('settingsMsg'), j.error || 'Rete assente.', 'err'); return; }
    const homeName = $('homeName').value.trim();
    if (homeName !== $('homeName').dataset.saved) {
      const h = await fetch('/cornice/api/home', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: homeName }) }).catch(() => null);
      const hj = h ? await h.json().catch(() => ({})) : {};
      if (!(h && h.ok)) { say($('settingsMsg'), hj.error || 'Casa non salvata.', 'err'); return; }
      $('homeName').value = hj.home_name; $('homeName').dataset.saved = hj.home_name;
    }
    say($('settingsMsg'), 'Salvato: la cornice lo applica entro un minuto.', 'ok');
  };

  async function boot() {
    const s = await refresh().catch(() => null);
    if (!s) {
      app.classList.add('hidden'); loginForm.classList.remove('hidden');
      $('pw').focus();
      return;
    }
    loginForm.classList.add('hidden'); app.classList.remove('hidden');
    if (!settingsLoaded) { fillSettings(s.settings); $('homeName').value = s.home_name || ''; $('homeName').dataset.saved = s.home_name || ''; settingsLoaded = true; }
    setupPush(s);
    setInterval(() => refresh().catch(() => {}), 30000);
    takeSharedPhoto();
  }

  loginForm.onsubmit = async (e) => {
    e.preventDefault();
    say($('loginMsg'), 'Accesso…');
    const r = await fetch('/cornice/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: $('pw').value }),
    }).catch(() => null);
    if (r && r.ok) { $('pw').value = ''; say($('loginMsg'), ''); boot(); return; }
    const j = r ? await r.json().catch(() => ({})) : {};
    say($('loginMsg'), j.error || 'Rete assente.', 'err');
  };

  $('logout').onclick = async () => {
    await fetch('/cornice/api/logout', { method: 'POST' }).catch(() => {});
    location.reload();
  };

  // ---------- composizione: foto intera al centro, bande dalla stessa foto sfocata, didascalia in basso ----------

  async function decode(file) {
    try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); }
    catch {
      return await new Promise((ok, ko) => {
        const im = new Image();
        im.onload = () => ok(im);
        im.onerror = () => ko(new Error('Formato non leggibile da questo browser.'));
        im.src = URL.createObjectURL(file);
      });
    }
  }

  function canvas(w, h) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    return [c, ctx];
  }

  // Messaggio in sovraimpressione: stesse misure di messageLayer() in server.mjs.
  // La cornice disegna l'etichetta coordinate in alto a destra (fino a y=88) e il cuore in basso a destra (da x=930).
  const MSG = { width: 760, maxLines: 4, sizes: [42, 36, 32, 28], padX: 28, padY: 18, top: 104 };
  const msgFont = (size) => `700 ${size}px system-ui, -apple-system, "Segoe UI", sans-serif`;
  const graphemes = (s) => (globalThis.Intl && Intl.Segmenter ? Array.from(new Intl.Segmenter().segment(s), (x) => x.segment) : Array.from(s));
  const cleanMessage = () => messageIn.value.split('\n').map((l) => l.trim()).filter(Boolean).join('\n');

  function wrapText(ctx, text, maxWidth) {
    const lines = [];
    for (const paragraph of text.split('\n')) {
      let line = '';
      for (const word of paragraph.split(/\s+/)) {
        const joined = line ? `${line} ${word}` : word;
        if (ctx.measureText(joined).width <= maxWidth) { line = joined; continue; }
        if (line) lines.push(line);
        line = '';
        for (const ch of graphemes(word)) { // parola piu' larga della riga: si spezza
          if (line && ctx.measureText(line + ch).width > maxWidth) { lines.push(line); line = ''; }
          line += ch;
        }
      }
      lines.push(line);
    }
    return lines;
  }

  function drawMessage(ctx, message, position, hasCaption) {
    let size, lines;
    for (size of MSG.sizes) {
      ctx.font = msgFont(size);
      lines = wrapText(ctx, message, MSG.width);
      if (lines.length <= MSG.maxLines) break;
    }
    const lineH = Math.round(size * 1.28);
    const boxW = Math.ceil(Math.max(...lines.map((l) => ctx.measureText(l).width))) + MSG.padX * 2;
    const boxH = lines.length * lineH + MSG.padY * 2;
    const x = Math.round((W - boxW) / 2);
    const y = position === 'top' ? MSG.top
      : position === 'center' ? Math.round((H - boxH) / 2)
      : H - (hasCaption ? 74 : 28) - boxH;
    ctx.save();
    ctx.shadowColor = 'transparent';
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, boxW, boxH, 18); else ctx.rect(x, y, boxW, boxH);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    lines.forEach((l, i) => ctx.fillText(l, W / 2, y + MSG.padY + lineH * i + lineH / 2));
    ctx.restore();
  }

  function compose(img, caption, message, position) {
    const sw = img.width, sh = img.height;
    // sfondo: "cover" su tela minuscola, poi ingrandita a tappe = sfocatura morbida senza filtri
    let [step, sctx] = canvas(16, 9);
    const cover = Math.max(step.width / sw, step.height / sh);
    sctx.drawImage(img, (step.width - sw * cover) / 2, (step.height - sh * cover) / 2, sw * cover, sh * cover);
    for (const w of [48, 160]) {
      const [next, nctx] = canvas(w, Math.round((w * H) / W));
      nctx.drawImage(step, 0, 0, next.width, next.height);
      step = next;
    }
    const [out, ctx] = canvas(W, H);
    ctx.drawImage(step, 0, 0, W, H);
    ctx.fillStyle = 'rgba(0,0,0,0.45)';
    ctx.fillRect(0, 0, W, H);

    const fit = Math.min(W / sw, H / sh);
    const fw = Math.round(sw * fit), fh = Math.round(sh * fit);
    ctx.drawImage(img, Math.round((W - fw) / 2), Math.round((H - fh) / 2), fw, fh);

    if (caption) {
      const g = ctx.createLinearGradient(0, H - 100, 0, H);
      g.addColorStop(0, 'rgba(0,0,0,0)');
      g.addColorStop(1, 'rgba(0,0,0,0.6)');
      ctx.fillStyle = g;
      ctx.fillRect(0, H - 100, W, 100);
      ctx.font = '600 26px system-ui, -apple-system, "Segoe UI", sans-serif';
      ctx.fillStyle = '#fff';
      ctx.shadowColor = 'rgba(0,0,0,0.5)';
      ctx.shadowBlur = 6;
      ctx.fillText(caption, 28, H - 28, 852); // si ferma prima del cuore
    }
    if (message) drawMessage(ctx, message, position, !!caption);
    return new Promise((ok, ko) => out.toBlob((b) => (b ? ok(b) : ko(new Error('Conversione fallita.'))), 'image/jpeg', 0.88));
  }

  async function renderPreview() {
    if (!source) return;
    const next = await compose(source, captionIn.value.trim(), cleanMessage(), messagePos.value);
    if (!source) return; // annullata mentre si componeva
    blob = next;
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = URL.createObjectURL(blob);
    frame.innerHTML = `<img src="${previewUrl}" alt="Anteprima di come apparirà sulla cornice">`;
  }

  // Didascalia proposta: luogo (dal GPS, se c'e') e data di scatto.
  async function suggestCaption(file) {
    const ex = globalThis.parseExif ? globalThis.parseExif(await file.slice(0, 256 * 1024).arrayBuffer()) : null;
    sourceExif = ex;
    if (!ex) return '';
    let place = '';
    if (ex.lat != null) {
      const r = await fetch(`/cornice/api/place?lat=${ex.lat.toFixed(5)}&lng=${ex.lng.toFixed(5)}`).catch(() => null);
      if (r && r.ok) place = (await r.json()).place || '';
    }
    return [place, globalThis.italianDate(ex.date)].filter(Boolean).join(' · ');
  }

  function reset() {
    source = null; blob = null; sourceExif = null;
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = null;
    frame.innerHTML = savedHtml;
    confirmBox.classList.add('hidden'); choose.classList.remove('hidden');
    captionIn.value = '';
    messageIn.value = '';
    messagePos.value = 'bottom';
    $('messagePosRow').classList.add('hidden');
    pick.value = '';
  }

  async function usePhoto(file) {
    say(msg, 'Preparo la foto…');
    try {
      source = await decode(file);
      captionIn.value = '';
      await renderPreview();
      choose.classList.add('hidden'); confirmBox.classList.remove('hidden');
      say(msg, 'Ecco come apparirà sulla cornice.');
      const sug = await suggestCaption(file).catch(() => '');
      if (sug && !captionIn.value && source) { captionIn.value = sug; await renderPreview(); }
    } catch (e) { reset(); say(msg, e.message, 'err'); }
  }

  choose.onclick = () => pick.click();
  cancel.onclick = () => { reset(); say(msg, ''); };
  pick.onchange = () => { if (pick.files[0]) usePhoto(pick.files[0]); };
  const recompose = () => {
    clearTimeout(recomposeTimer);
    recomposeTimer = setTimeout(() => renderPreview().catch(() => {}), 250);
  };
  captionIn.addEventListener('input', recompose);
  messageIn.addEventListener('input', () => {
    $('messagePosRow').classList.toggle('hidden', !cleanMessage());
    recompose();
  });
  messagePos.addEventListener('change', recompose);

  send.onclick = async () => {
    if (!source) return;
    clearTimeout(recomposeTimer);
    await renderPreview();
    send.disabled = cancel.disabled = true;
    prog.style.display = 'block'; prog.value = 0;
    say(msg, 'Invio…');
    const x = new XMLHttpRequest();
    x.open('POST', '/cornice/api/upload');
    x.setRequestHeader('Content-Type', 'image/jpeg');
    x.setRequestHeader('X-Caption', encodeURIComponent(captionIn.value.trim()));
    x.setRequestHeader('X-Message', encodeURIComponent(cleanMessage()));
    if (sourceExif && sourceExif.lat != null) {
      x.setRequestHeader('X-Lat', sourceExif.lat.toFixed(6));
      x.setRequestHeader('X-Lng', sourceExif.lng.toFixed(6));
    }
    if (sourceExif && sourceExif.date) x.setRequestHeader('X-Taken', sourceExif.date);
    x.upload.onprogress = (e) => { if (e.lengthComputable) prog.value = (e.loaded / e.total) * 100; };
    const done = () => { send.disabled = cancel.disabled = false; prog.style.display = 'none'; };
    x.onload = () => {
      done();
      let r = {};
      try { r = JSON.parse(x.responseText); } catch {}
      if (x.status === 200 && r.ok) {
        blob = null; lastEtag = r.etag; showCurrent(r.etag); reset(); renderStatus(r);
        say(msg, 'Inviata. La cornice la scarica entro un minuto.', 'ok');
        clearInterval(watch);
        let n = 0;
        watch = setInterval(async () => {
          const s = await refresh().catch(() => null);
          if ((s && s.device_has_current) || ++n > 30) {
            clearInterval(watch);
            if (s && s.device_has_current) say(msg, 'Ricevuta: è sullo schermo di casa ✓', 'ok');
          }
        }, 5000);
      } else {
        say(msg, r.error || `Errore ${x.status}`, 'err');
      }
    };
    x.onerror = () => { done(); say(msg, 'Rete assente, riprova.', 'err'); };
    x.send(blob);
  };

  // ---------- notifiche push ----------

  const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  let pushReady = false;

  function setupPush(s) {
    if (pushReady) return;
    pushReady = true;
    const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
    if (isIos && !standalone) { $('pushIosHint').classList.remove('hidden'); $('pushOn').disabled = true; }
    else if (!supported) { say($('pushMsg'), 'Questo browser non supporta le notifiche.', 'err'); $('pushOn').disabled = true; }
    if (supported && Notification.permission === 'granted') {
      navigator.serviceWorker.ready.then((reg) => reg.pushManager.getSubscription()).then((sub) => {
        if (sub) { $('pushOn').textContent = 'Notifiche attive su questo telefono ✓'; $('pushTest').classList.remove('hidden'); }
      });
    }
  }

  const b64ToBytes = (b64) => {
    const s = atob((b64 + '='.repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(s, (c) => c.charCodeAt(0));
  };

  $('pushOn').onclick = async () => {
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') { say($('pushMsg'), 'Permesso negato: riattivalo dalle impostazioni del telefono.', 'err'); return; }
      const reg = await navigator.serviceWorker.ready;
      const { key } = await (await fetch('/cornice/api/push/key')).json();
      const sub = (await reg.pushManager.getSubscription()) || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(key) }));
      const r = await fetch('/cornice/api/push/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(sub) });
      if (!r.ok) throw new Error('Iscrizione rifiutata dal server.');
      $('pushOn').textContent = 'Notifiche attive su questo telefono ✓';
      $('pushTest').classList.remove('hidden');
      say($('pushMsg'), 'Fatto. Prova con il pulsante qui sotto.', 'ok');
    } catch (e) { say($('pushMsg'), e.message || 'Attivazione non riuscita.', 'err'); }
  };

  $('pushTest').onclick = async () => {
    const r = await fetch('/cornice/api/push/test', { method: 'POST' }).catch(() => null);
    const j = r ? await r.json().catch(() => ({})) : {};
    say($('pushMsg'), j.sent ? 'Inviata: dovrebbe arrivare tra pochi secondi.' : 'Nessun telefono iscritto.', j.sent ? 'ok' : 'err');
  };

  // ---------- codice per il Comando Rapido ----------

  $('shareCard').addEventListener('toggle', async () => {
    if (!$('shareCard').open || $('shareToken').dataset.loaded) return;
    const r = await fetch('/cornice/api/share-token', { cache: 'no-store' }).catch(() => null);
    if (r && r.ok) { $('shareToken').textContent = (await r.json()).token || '—'; $('shareToken').dataset.loaded = '1'; }
  });
  $('copyToken').onclick = async () => {
    try { await navigator.clipboard.writeText($('shareToken').textContent); $('copyToken').textContent = 'Copiato ✓'; }
    catch { getSelection().selectAllChildren($('shareToken')); }
  };

  // ---------- Condividi su Android (web app installata) ----------

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/cornice/sw.js', { scope: '/cornice/' }).catch(() => {});

  async function takeSharedPhoto() {
    const q = new URLSearchParams(location.search).get('share');
    if (!q) return;
    history.replaceState(null, '', '/cornice/');
    if (q === 'nosw') { say(msg, 'Riapri la condivisione: la web app si stava ancora installando.', 'err'); return; }
    const cache = await caches.open('cornice-share');
    const r = await cache.match('/cornice/__shared');
    if (!r) return;
    await cache.delete('/cornice/__shared');
    const b = await r.blob();
    usePhoto(new File([b], 'condivisa.jpg', { type: b.type }));
  }

  boot();
})();
