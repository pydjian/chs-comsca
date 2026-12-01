/* WebCrypto primitives — PBKDF2 credentials, SHA-256 hashing, AES-GCM backups. */

const TE = new TextEncoder();
const TD = new TextDecoder();
const ITERATIONS = 210_000;

export const b64 = {
  enc(buf) { return btoa(String.fromCharCode(...new Uint8Array(buf))); },
  dec(str) { return Uint8Array.from(atob(str), c => c.charCodeAt(0)); },
};

export function randomId() {
  return crypto.randomUUID();
}

export function randomB64(bytes = 16) {
  return b64.enc(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256Hex(str) {
  const digest = await crypto.subtle.digest('SHA-256', TE.encode(str));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function deriveBits(passphrase, salt, iterations = ITERATIONS) {
  const key = await crypto.subtle.importKey('raw', TE.encode(passphrase), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, key, 256
  );
  return new Uint8Array(bits);
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** Create a credential record for storage on a user document. */
export async function hashPassword(passphrase) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await deriveBits(passphrase, salt);
  return { algo: 'PBKDF2-SHA256', iterations: ITERATIONS, salt: b64.enc(salt), hash: b64.enc(hash) };
}

/** Constant-time verification against a stored credential record. */
export async function verifyPassword(passphrase, record) {
  if (!record?.salt || !record?.hash) return false;
  const hash = await deriveBits(passphrase, b64.dec(record.salt), record.iterations || ITERATIONS);
  return timingSafeEqual(hash, b64.dec(record.hash));
}

async function aesKey(passphrase, salt, iterations = ITERATIONS) {
  const base = await crypto.subtle.importKey('raw', TE.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
  );
}

/** Encrypt an arbitrary JSON-serialisable payload. Returns a self-describing envelope. */
export async function encryptJSON(payload, passphrase) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await aesKey(passphrase, salt);
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv }, key, TE.encode(JSON.stringify(payload))
  );
  return {
    v: 1, algo: 'AES-GCM-256', kdf: 'PBKDF2-SHA256',
    iterations: ITERATIONS, salt: b64.enc(salt), iv: b64.enc(iv), ciphertext: b64.enc(ct),
  };
}

export async function decryptJSON(envelope, passphrase) {
  const key = await aesKey(passphrase, b64.dec(envelope.salt), envelope.iterations || ITERATIONS);
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64.dec(envelope.iv) }, key, b64.dec(envelope.ciphertext)
  );
  return JSON.parse(TD.decode(pt));
}