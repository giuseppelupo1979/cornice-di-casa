// Genera data/config.json per il server della cornice.
// Uso: node tools/crea-config.mjs "password della pagina" > data/config.json
import { randomBytes, scryptSync } from 'node:crypto';

const password = process.argv[2];
if (!password) {
  console.error('Uso: node tools/crea-config.mjs "password della pagina" > data/config.json');
  process.exit(1);
}
const salt = randomBytes(16);
console.log(JSON.stringify({
  password_salt: salt.toString('hex'),
  password_scrypt: scryptSync(password, salt, 32).toString('hex'),
  device_token: randomBytes(32).toString('base64url'),
  share_token: randomBytes(24).toString('base64url'),
  cookie_key: randomBytes(32).toString('hex'),
}, null, 2));
