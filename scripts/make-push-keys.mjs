// Makes the key pair the server uses to send phone notifications (Web Push / VAPID).
// The private key is saved to a file next to this project (never printed) so it can
// be uploaded as a Cloudflare secret; the public key goes in wrangler.toml.
import { generateKeyPairSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const out = process.argv[2] || '.push-private-key.json';
const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const jwk = privateKey.export({ format: 'jwk' });
const publicKey = Buffer.concat([
  Buffer.from([4]),
  Buffer.from(jwk.x, 'base64url'),
  Buffer.from(jwk.y, 'base64url'),
]).toString('base64url');

writeFileSync(out, JSON.stringify({ kty: jwk.kty, crv: jwk.crv, d: jwk.d, x: jwk.x, y: jwk.y }));
console.log('PUBLIC_KEY=' + publicKey);
console.log('Private key written to ' + out);
