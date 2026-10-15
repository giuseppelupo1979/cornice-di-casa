<?php
// Cornice digitale: funzioni condivise fra pagina di upload e endpoint del dispositivo.
// I dati stanno fuori da httpdocs, in /cornice_data, cosi' non sono raggiungibili dal web.

declare(strict_types=1);

if (basename($_SERVER['SCRIPT_FILENAME'] ?? '') === 'lib.php') {
    http_response_code(404);
    exit;
}

const FRAME_W = 1024;
const FRAME_H = 600;
const ARCHIVE_KEEP = 60;
const AUTH_COOKIE = 'cornice_auth';
const AUTH_DAYS = 365;

function data_dir(): string
{
    return dirname(__DIR__, 3) . '/cornice_data';
}

function cfg(): array
{
    static $c = null;
    if ($c === null) {
        $c = require data_dir() . '/config.php';
    }
    return $c;
}

function state_read(string $name): array
{
    $f = data_dir() . "/$name.json";
    if (!is_file($f)) {
        return [];
    }
    $j = json_decode((string) file_get_contents($f), true);
    return is_array($j) ? $j : [];
}

function state_write(string $name, array $data): void
{
    $f = data_dir() . "/$name.json";
    file_put_contents("$f.tmp", json_encode($data, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES));
    rename("$f.tmp", $f);
}

// ---------- autenticazione (cookie firmato, niente sessioni PHP che scadono) ----------

function password_ok(string $pw): bool
{
    $c = cfg();
    return hash_equals($c['password_sha256'], hash('sha256', $c['password_salt'] . $pw));
}

function auth_sign(int $exp): string
{
    return $exp . '.' . hash_hmac('sha256', "cornice|$exp", cfg()['cookie_key']);
}

function is_logged_in(): bool
{
    $v = $_COOKIE[AUTH_COOKIE] ?? '';
    if (!preg_match('/^(\d{10})\.[0-9a-f]{64}$/', $v, $m)) {
        return false;
    }
    $exp = (int) $m[1];
    return $exp > time() && hash_equals(auth_sign($exp), $v);
}

function login_set_cookie(): void
{
    $exp = time() + AUTH_DAYS * 86400;
    setcookie(AUTH_COOKIE, auth_sign($exp), [
        'expires' => $exp,
        'path' => '/lab/cornice/',
        'secure' => true,
        'httponly' => true,
        'samesite' => 'Strict',
    ]);
}

function logout_clear_cookie(): void
{
    setcookie(AUTH_COOKIE, '', ['expires' => 1, 'path' => '/lab/cornice/', 'secure' => true, 'httponly' => true, 'samesite' => 'Strict']);
}

// Freno ai tentativi di password: massimo 8 errori ogni 15 minuti per IP.
function login_throttled(string $ip): bool
{
    $s = state_read('login_fail');
    $now = time();
    $hits = array_filter($s[$ip] ?? [], fn($t) => $t > $now - 900);
    return count($hits) >= 8;
}

function login_record_fail(string $ip): void
{
    $s = state_read('login_fail');
    $now = time();
    foreach ($s as $k => $list) {
        $s[$k] = array_values(array_filter($list, fn($t) => $t > $now - 900));
        if (!$s[$k]) {
            unset($s[$k]);
        }
    }
    $s[$ip][] = $now;
    state_write('login_fail', $s);
}

function device_token_ok(): bool
{
    $t = $_SERVER['HTTP_X_FRAME_TOKEN'] ?? ($_GET['t'] ?? '');
    return is_string($t) && $t !== '' && hash_equals(cfg()['device_token'], $t);
}

// ---------- elaborazione immagine ----------

function load_image(string $path): GdImage
{
    $info = @getimagesize($path);
    if (!$info) {
        throw new RuntimeException('Il file non sembra un\'immagine.');
    }
    $img = match ($info[2]) {
        IMAGETYPE_JPEG => @imagecreatefromjpeg($path),
        IMAGETYPE_PNG => @imagecreatefrompng($path),
        IMAGETYPE_WEBP => @imagecreatefromwebp($path),
        IMAGETYPE_GIF => @imagecreatefromgif($path),
        default => false,
    };
    if (!$img) {
        throw new RuntimeException('Formato non supportato (usa JPEG, PNG o WebP).');
    }
    if ($info[2] === IMAGETYPE_JPEG && function_exists('exif_read_data')) {
        $exif = @exif_read_data($path);
        $o = (int) ($exif['Orientation'] ?? 1);
        $img = match ($o) {
            3 => imagerotate($img, 180, 0),
            6 => imagerotate($img, -90, 0),
            8 => imagerotate($img, 90, 0),
            default => $img,
        };
    }
    return $img;
}

// Foto sempre intera al centro; le bande vuote prendono la stessa foto ingrandita, sfocata e scurita.
function compose_frame(GdImage $src): GdImage
{
    $sw = imagesx($src);
    $sh = imagesy($src);
    $out = imagecreatetruecolor(FRAME_W, FRAME_H);

    // sfondo: "cover" su una tela piccola, poi riscalata = sfocatura economica e morbida
    $cover = max(FRAME_W / $sw, FRAME_H / $sh);
    $cw = (int) ceil($sw * $cover);
    $ch = (int) ceil($sh * $cover);
    $tw = 64;
    $th = (int) round($tw * FRAME_H / FRAME_W);
    $tiny = imagecreatetruecolor($tw, $th);
    $k = $tw / FRAME_W;
    imagecopyresampled($tiny, $src, (int) round(($tw - $cw * $k) / 2), (int) round(($th - $ch * $k) / 2), 0, 0, (int) ceil($cw * $k), (int) ceil($ch * $k), $sw, $sh);
    for ($i = 0; $i < 3; $i++) {
        imagefilter($tiny, IMG_FILTER_GAUSSIAN_BLUR);
    }
    imagefilter($tiny, IMG_FILTER_BRIGHTNESS, -50);
    // ingrandimento a tappe con sfocatura a ogni tappa: un salto unico 64 -> 1024 lascia i quadretti
    $prev = $tiny;
    foreach ([256, FRAME_W] as $stepW) {
        $stepH = (int) round($stepW * FRAME_H / FRAME_W);
        $step = $stepW === FRAME_W ? $out : imagecreatetruecolor($stepW, $stepH);
        imagecopyresampled($step, $prev, 0, 0, 0, 0, $stepW, $stepH, imagesx($prev), imagesy($prev));
        imagedestroy($prev);
        for ($i = 0; $i < ($stepW === FRAME_W ? 4 : 8); $i++) {
            imagefilter($step, IMG_FILTER_GAUSSIAN_BLUR);
        }
        $prev = $step;
    }

    // primo piano: "contain"
    $fit = min(FRAME_W / $sw, FRAME_H / $sh);
    $fw = (int) round($sw * $fit);
    $fh = (int) round($sh * $fit);
    imagecopyresampled($out, $src, intdiv(FRAME_W - $fw, 2), intdiv(FRAME_H - $fh, 2), 0, 0, $fw, $fh, $sw, $sh);
    return $out;
}

function publish_upload(string $tmpPath, string $origName): array
{
    $dir = data_dir();
    @mkdir("$dir/archivio", 0750, true);

    $img = load_image($tmpPath);
    $frame = compose_frame($img);
    imagedestroy($img);

    // JPEG baseline (non progressivo): e' l'unico che il decoder dell'ESP32 legge
    imageinterlace($frame, false);
    $tmp = "$dir/current.jpg.tmp";
    imagejpeg($frame, $tmp, 88);
    imagedestroy($frame);

    $etag = substr(sha1_file($tmp), 0, 16);
    copy($tmp, "$dir/archivio/" . date('Ymd-His') . "-$etag.jpg");
    rename($tmp, "$dir/current.jpg");

    $state = [
        'etag' => $etag,
        'uploaded_at' => time(),
        'original_name' => mb_substr($origName, 0, 120),
        'bytes' => filesize("$dir/current.jpg"),
    ];
    state_write('current', $state);

    $files = glob("$dir/archivio/*.jpg") ?: [];
    rsort($files);
    foreach (array_slice($files, ARCHIVE_KEEP) as $old) {
        @unlink($old);
    }
    return $state;
}

function human_ago(int $t): string
{
    $d = time() - $t;
    if ($d < 60) return 'pochi secondi fa';
    if ($d < 3600) return intdiv($d, 60) . ' min fa';
    if ($d < 86400) return intdiv($d, 3600) . ' ore fa';
    return intdiv($d, 86400) . ' giorni fa';
}
