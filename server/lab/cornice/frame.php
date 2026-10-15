<?php
// Endpoint interrogato dalla cornice ogni minuto (header X-Frame-Token) e usato
// dalla pagina di upload per l'anteprima (cookie di login).
// Con If-None-Match uguale all'ETag corrente risponde 304 senza corpo.

declare(strict_types=1);
require __DIR__ . '/lib.php';

$device = device_token_ok();
if (!$device && !is_logged_in()) {
    http_response_code(403);
    exit;
}

if ($device) {
    state_write('device', [
        'last_seen' => time(),
        'ip' => $_SERVER['REMOTE_ADDR'] ?? '',
        'fw' => substr((string) ($_SERVER['HTTP_X_FRAME_FW'] ?? ''), 0, 20),
        'rssi' => (int) ($_SERVER['HTTP_X_FRAME_RSSI'] ?? 0),
        'uptime_s' => (int) ($_SERVER['HTTP_X_FRAME_UPTIME'] ?? 0),
        'shown_etag' => preg_replace('/[^0-9a-f]/', '', (string) ($_SERVER['HTTP_IF_NONE_MATCH'] ?? '')),
    ]);
}

$cur = state_read('current');
$file = data_dir() . '/current.jpg';
if (!$cur || !is_file($file)) {
    http_response_code(204);
    exit;
}

$etag = '"' . $cur['etag'] . '"';
header('ETag: ' . $etag);
header('Cache-Control: no-cache, private');

if (trim((string) ($_SERVER['HTTP_IF_NONE_MATCH'] ?? '')) === $etag) {
    http_response_code(304);
    exit;
}

header('Content-Type: image/jpeg');
header('Content-Length: ' . filesize($file));
readfile($file);
