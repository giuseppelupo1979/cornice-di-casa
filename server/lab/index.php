<?php header('X-Robots-Tag: noindex, nofollow'); ?>
<!doctype html>
<html lang="it">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="theme-color" content="#0d0c14">
<title>Lab · Giuseppe Lupo</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Playfair+Display:wght@600&display=swap" rel="stylesheet">
<style>
:root{--bg:#0d0c14;--card:#16141f;--line:#2a2638;--text:#ece9f5;--mute:#9a94ad;--acc:#7c6af7;--acc2:#a78bfa}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 Inter,system-ui,sans-serif}
main{max-width:760px;margin:0 auto;padding:40px 16px 48px}
.crumb{font-size:13px;color:var(--mute);text-decoration:none}
h1{font:600 40px/1.1 "Playfair Display",serif;margin:8px 0 6px}
.sub{color:var(--mute);margin:0 0 32px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:16px}
a.card{display:block;background:var(--card);border:1px solid var(--line);border-radius:16px;padding:20px;color:inherit;text-decoration:none;transition:border-color .2s,transform .2s}
a.card:hover{border-color:var(--acc);transform:translateY(-2px)}
.tag{font-size:12px;color:var(--acc2);text-transform:uppercase;letter-spacing:.08em}
.card h2{font:600 20px/1.3 Inter,sans-serif;margin:6px 0}
.card p{margin:0;color:var(--mute);font-size:14px}
</style>
</head>
<body>
<main>
<a class="crumb" href="/">← giuseppelupo.net</a>
<h1>Lab</h1>
<p class="sub">Esperimenti personali: elettronica, AI e piccoli strumenti di casa.</p>
<div class="grid">
  <a class="card" href="/lab/cornice/">
    <span class="tag">ESP32-S3 · 7"</span>
    <h2>Cornice di casa</h2>
    <p>Invio una foto dal telefono, ovunque sia, e la cornice in salotto si aggiorna da sola.</p>
  </a>
</div>
</main>
</body>
</html>
