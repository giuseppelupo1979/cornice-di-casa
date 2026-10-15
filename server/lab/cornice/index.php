<?php
// Cornice digitale: dal telefono scelgo una foto, la cornice di casa la mostra entro un minuto.

declare(strict_types=1);
require __DIR__ . '/lib.php';

header('X-Robots-Tag: noindex, nofollow');
header('Referrer-Policy: same-origin');

$ip = $_SERVER['REMOTE_ADDR'] ?? '?';
$action = $_GET['action'] ?? '';
$error = '';

function same_origin(): bool
{
    $origin = $_SERVER['HTTP_ORIGIN'] ?? '';
    if ($origin === '') {
        return true; // alcuni browser non lo mandano sui POST same-origin; il cookie e' comunque SameSite=Strict
    }
    return parse_url($origin, PHP_URL_HOST) === ($_SERVER['HTTP_HOST'] ?? '');
}

function status_payload(): array
{
    $cur = state_read('current');
    $dev = state_read('device');
    $online = $dev && (time() - (int) $dev['last_seen']) < 180;
    return [
        'etag' => $cur['etag'] ?? null,
        'uploaded_ago' => isset($cur['uploaded_at']) ? human_ago((int) $cur['uploaded_at']) : null,
        'device_seen_ago' => isset($dev['last_seen']) ? human_ago((int) $dev['last_seen']) : null,
        'device_online' => $online,
        'device_has_current' => $cur && $dev && ($dev['shown_etag'] ?? '') === ($cur['etag'] ?? '-'),
        'rssi' => $dev['rssi'] ?? null,
    ];
}

function json_out(array $data, int $code = 200): never
{
    http_response_code($code);
    header('Content-Type: application/json');
    header('Cache-Control: no-store');
    echo json_encode($data);
    exit;
}

if ($_SERVER['REQUEST_METHOD'] === 'POST' && !same_origin()) {
    http_response_code(403);
    exit;
}

if ($action === 'login' && $_SERVER['REQUEST_METHOD'] === 'POST') {
    if (login_throttled($ip)) {
        $error = 'Troppi tentativi. Riprova fra qualche minuto.';
    } elseif (password_ok((string) ($_POST['password'] ?? ''))) {
        login_set_cookie();
        header('Location: ./');
        exit;
    } else {
        login_record_fail($ip);
        usleep(600000);
        $error = 'Password errata.';
    }
}

if ($action === 'logout' && $_SERVER['REQUEST_METHOD'] === 'POST') {
    logout_clear_cookie();
    header('Location: ./');
    exit;
}

$logged = is_logged_in();

if ($action === 'status') {
    $logged ? json_out(status_payload()) : json_out(['error' => 'auth'], 403);
}

if ($action === 'upload' && $_SERVER['REQUEST_METHOD'] === 'POST') {
    if (!$logged) {
        json_out(['error' => 'Sessione scaduta, rientra.'], 403);
    }
    $f = $_FILES['photo'] ?? null;
    if (!$f || $f['error'] !== UPLOAD_ERR_OK) {
        $code = $f['error'] ?? -1;
        json_out(['error' => $code === UPLOAD_ERR_INI_SIZE || $code === UPLOAD_ERR_FORM_SIZE ? 'Foto troppo grande.' : "Upload non riuscito ($code)."], 400);
    }
    try {
        @ini_set('memory_limit', '256M');
        publish_upload($f['tmp_name'], (string) $f['name']);
        json_out(['ok' => true] + status_payload());
    } catch (Throwable $e) {
        json_out(['error' => $e->getMessage()], 400);
    }
}

$st = $logged ? status_payload() : [];
?>
<!doctype html>
<html lang="it">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<meta name="theme-color" content="#0d0c14">
<title>Cornice · Lab</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Playfair+Display:wght@600&display=swap" rel="stylesheet">
<style>
:root{--bg:#0d0c14;--card:#16141f;--line:#2a2638;--text:#ece9f5;--mute:#9a94ad;--acc:#7c6af7;--acc2:#a78bfa;--ok:#4ade80;--warn:#fbbf24;--err:#f87171}
*{box-sizing:border-box}
html,body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 Inter,system-ui,sans-serif;-webkit-text-size-adjust:100%}
main{max-width:560px;margin:0 auto;padding:24px 16px calc(32px + env(safe-area-inset-bottom))}
a{color:var(--acc2)}
.crumb{font-size:13px;color:var(--mute);text-decoration:none}
h1{font:600 32px/1.15 "Playfair Display",serif;margin:8px 0 4px}
.sub{color:var(--mute);margin:0 0 24px}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:16px;margin-bottom:16px}
.frame{aspect-ratio:1024/600;width:100%;border-radius:10px;background:#000 center/cover no-repeat;border:6px solid #1f1c2b;display:flex;align-items:center;justify-content:center;color:var(--mute);font-size:14px;overflow:hidden}
.frame img{width:100%;height:100%;object-fit:cover;display:block}
.status{display:flex;flex-wrap:wrap;gap:8px 16px;margin-top:12px;font-size:14px;color:var(--mute)}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px;vertical-align:1px;background:var(--mute)}
.dot.ok{background:var(--ok)}.dot.warn{background:var(--warn)}.dot.err{background:var(--err)}
.btn{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;min-height:52px;border:0;border-radius:12px;font:600 16px Inter,sans-serif;cursor:pointer;text-decoration:none}
.btn.primary{background:var(--acc);color:#fff}
.btn.primary:active{background:#6a58e8}
.btn.ghost{background:transparent;color:var(--mute);border:1px solid var(--line);min-height:44px;font-weight:500;font-size:14px}
.btn[disabled]{opacity:.5;cursor:default}
.row{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:10px}
input[type=password]{width:100%;min-height:52px;padding:0 14px;border-radius:12px;border:1px solid var(--line);background:#0f0e17;color:var(--text);font:16px Inter,sans-serif;margin-bottom:12px}
.msg{font-size:14px;margin:10px 0 0;min-height:20px}
.msg.err{color:var(--err)}.msg.ok{color:var(--ok)}
progress{width:100%;height:6px;margin-top:12px;accent-color:var(--acc);display:none}
.hidden{display:none!important}
footer{text-align:center;margin-top:24px}
footer form{display:inline}
footer button{background:none;border:0;color:var(--mute);font:13px Inter,sans-serif;text-decoration:underline;cursor:pointer}
</style>
</head>
<body>
<main>
<a class="crumb" href="/lab/">← Lab</a>
<h1>Cornice di casa</h1>
<p class="sub">Scegli una foto: la cornice in salotto la mostra entro un minuto.</p>

<?php if (!$logged): ?>
  <form class="card" method="post" action="?action=login" autocomplete="on">
    <input type="text" name="username" value="cornice" autocomplete="username" hidden>
    <input type="password" name="password" placeholder="Password" autocomplete="current-password" required autofocus>
    <button class="btn primary" type="submit">Entra</button>
    <?php if ($error): ?><p class="msg err"><?= htmlspecialchars($error) ?></p><?php endif; ?>
  </form>
<?php else: ?>
  <section class="card">
    <div class="frame" id="frame">
      <?php if ($st['etag']): ?>
        <img id="current" src="frame.php?v=<?= htmlspecialchars($st['etag']) ?>" alt="Foto ora sulla cornice">
      <?php else: ?>
        <span id="empty">Nessuna foto ancora</span>
      <?php endif; ?>
    </div>
    <div class="status" id="status"></div>
  </section>

  <section class="card">
    <input type="file" id="pick" accept="image/*" class="hidden">
    <button class="btn primary" id="choose" type="button">Scegli o scatta una foto</button>
    <div class="row hidden" id="confirmRow">
      <button class="btn ghost" id="cancel" type="button">Annulla</button>
      <button class="btn primary" id="send" type="button">Invia alla cornice</button>
    </div>
    <progress id="prog" max="100" value="0"></progress>
    <p class="msg" id="msg"></p>
  </section>

  <footer>
    <form method="post" action="?action=logout"><button type="submit">Esci</button></form>
  </footer>

<script>
(() => {
  const $ = id => document.getElementById(id);
  const frame = $('frame'), pick = $('pick'), choose = $('choose'), row = $('confirmRow'),
        send = $('send'), cancel = $('cancel'), prog = $('prog'), msg = $('msg'), statusEl = $('status');
  let blob = null, previewUrl = null, savedHtml = frame.innerHTML, watch = null;

  const say = (t, cls = '') => { msg.textContent = t; msg.className = 'msg ' + cls; };

  function renderStatus(s) {
    const dev = s.device_seen_ago
      ? `<span><i class="dot ${s.device_online ? 'ok' : 'err'}"></i>Cornice ${s.device_online ? 'online' : 'offline'} · vista ${s.device_seen_ago}</span>`
      : `<span><i class="dot"></i>Cornice mai collegata</span>`;
    const up = s.uploaded_ago ? `<span>Foto caricata ${s.uploaded_ago}</span>` : '';
    const shown = s.etag ? `<span><i class="dot ${s.device_has_current ? 'ok' : 'warn'}"></i>${s.device_has_current ? 'Già sullo schermo' : 'In arrivo sulla cornice…'}</span>` : '';
    statusEl.innerHTML = dev + shown + up;
  }
  renderStatus(<?= json_encode($st) ?>);

  async function refresh() {
    try {
      const r = await fetch('?action=status', { cache: 'no-store' });
      if (r.ok) { const s = await r.json(); renderStatus(s); return s; }
    } catch (e) {}
    return null;
  }
  setInterval(refresh, 30000);

  // Ridimensiono sul telefono: upload leggero anche in roaming, e l'orientamento EXIF lo applica il browser.
  async function prepare(file) {
    const MAX = 2048;
    let bmp;
    try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
    catch (e) {
      bmp = await new Promise((ok, ko) => {
        const im = new Image(); im.onload = () => ok(im); im.onerror = () => ko(new Error('Formato non leggibile'));
        im.src = URL.createObjectURL(file);
      });
    }
    const w = bmp.width, h = bmp.height, k = Math.min(1, MAX / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.round(w * k); c.height = Math.round(h * k);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    for (const q of [0.9, 0.82, 0.72, 0.6]) {
      const b = await new Promise(r => c.toBlob(r, 'image/jpeg', q));
      if (b && b.size < 1.8 * 1024 * 1024) return b;
    }
    throw new Error('Foto troppo pesante');
  }

  function reset() {
    blob = null;
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = null;
    frame.innerHTML = savedHtml;
    row.classList.add('hidden'); choose.classList.remove('hidden');
    pick.value = '';
  }

  choose.onclick = () => pick.click();
  cancel.onclick = () => { reset(); say(''); };

  pick.onchange = async () => {
    const file = pick.files[0];
    if (!file) return;
    say('Preparo la foto…');
    try {
      blob = await prepare(file);
      previewUrl = URL.createObjectURL(blob);
      frame.innerHTML = `<img src="${previewUrl}" alt="Anteprima" style="object-fit:contain">`;
      choose.classList.add('hidden'); row.classList.remove('hidden');
      say('Anteprima. Le bande vuote sulla cornice saranno riempite con la foto sfocata.');
    } catch (e) { reset(); say(e.message, 'err'); }
  };

  send.onclick = () => {
    if (!blob) return;
    send.disabled = cancel.disabled = true;
    prog.style.display = 'block'; prog.value = 0;
    say('Invio…');
    const fd = new FormData();
    fd.append('photo', blob, 'foto.jpg');
    const x = new XMLHttpRequest();
    x.open('POST', '?action=upload');
    x.upload.onprogress = e => { if (e.lengthComputable) prog.value = e.loaded / e.total * 100; };
    x.onload = () => {
      send.disabled = cancel.disabled = false; prog.style.display = 'none';
      let r = {}; try { r = JSON.parse(x.responseText); } catch (e) {}
      if (x.status === 200 && r.ok) {
        savedHtml = `<img id="current" src="frame.php?v=${r.etag}" alt="Foto ora sulla cornice">`;
        reset(); renderStatus(r);
        say('Inviata. La cornice la scarica entro un minuto.', 'ok');
        clearInterval(watch);
        let n = 0;
        watch = setInterval(async () => {
          const s = await refresh();
          if ((s && s.device_has_current) || ++n > 30) {
            clearInterval(watch);
            if (s && s.device_has_current) say('Ricevuta: è sullo schermo di casa ✓', 'ok');
          }
        }, 5000);
      } else {
        say(r.error || `Errore ${x.status}`, 'err');
      }
    };
    x.onerror = () => { send.disabled = cancel.disabled = false; prog.style.display = 'none'; say('Rete assente, riprova.', 'err'); };
    x.send(fd);
  };
})();
</script>
<?php endif; ?>
</main>
</body>
</html>
