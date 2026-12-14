import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(crypto.scrypt);

export const rand = (n = 32) => crypto.randomBytes(n);
export const b64u = (buf) => Buffer.from(buf).toString('base64url');
export const unb64u = (s) => Buffer.from(String(s), 'base64url');
export const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
export const randomId = (bytes = 16) => b64u(rand(bytes));

export function hkdf(key, info, len = 32) {
  return Buffer.from(crypto.hkdfSync('sha256', key, Buffer.from('agent-hub/v1'), Buffer.from(info), len));
}

export function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

export function hmacB64(key, data) {
  return b64u(hmac(key, data));
}

export function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  if (x.length !== y.length) {
    crypto.timingSafeEqual(x, x);
    return false;
  }
  return crypto.timingSafeEqual(x, y);
}

/** AES-256-GCM. Output: base64url(iv | ciphertext | tag). */
export function seal(key, plaintext, aad = '') {
  const iv = rand(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext)), c.final()]);
  return b64u(Buffer.concat([iv, ct, c.getAuthTag()]));
}

export function open(key, sealed, aad = '') {
  const buf = unb64u(sealed);
  if (buf.length < 29) throw new Error('sealed data too short');
  const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(buf.subarray(buf.length - 16));
  return Buffer.concat([d.update(buf.subarray(12, buf.length - 16)), d.final()]);
}

// ---------- passwords (scrypt) ----------
const SCRYPT = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };

export async function hashPassword(password) {
  const salt = rand(16);
  const hash = await scryptAsync(String(password).normalize('NFKC'), salt, 32, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${b64u(salt)}$${b64u(hash)}`;
}

export async function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    await scryptAsync('x', 'dummy-salt-dummy', 32, SCRYPT);
    return false;
  }
  const [, N, r, p, salt, hash] = parts;
  const out = await scryptAsync(String(password).normalize('NFKC'), unb64u(salt), 32, {
    N: Number(N), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem,
  });
  return crypto.timingSafeEqual(out, unb64u(hash));
}

/** Key from a human passphrase, used for join codes. */
export function passphraseKey(passphrase, salt) {
  return crypto.scryptSync(String(passphrase).normalize('NFKC'), salt, 32, SCRYPT);
}

// ---------- TOTP (RFC 6238, SHA1, 30s, 6 digits) ----------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(str) {
  const clean = String(str).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, value = 0;
  const out = [];
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function totpAt(secretB32, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', base32Decode(secretB32)).update(msg).digest();
  const off = h[h.length - 1] & 15;
  const code = (h.readUInt32BE(off) & 0x7fffffff) % 1_000_000;
  return String(code).padStart(6, '0');
}

/** Returns the matched counter (to block reuse) or null. */
export function verifyTotp(secretB32, code, lastCounter = -1, now = Date.now()) {
  const c = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return null;
  const cur = Math.floor(now / 30000);
  for (const delta of [0, -1, 1]) {
    const counter = cur + delta;
    if (counter <= lastCounter) continue;
    if (safeEqual(totpAt(secretB32, counter), c)) return counter;
  }
  return null;
}

export function newTotpSecret() {
  return base32Encode(rand(20));
}

export function newRecoveryCodes(n = 8) {
  return Array.from({ length: n }, () => {
    const s = base32Encode(rand(8)).slice(0, 12).toLowerCase();
    return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`;
  });
}

// ---------- replay protection ----------
export class NonceCache {
  constructor(ttlMs = 5 * 60_000) {
    this.ttl = ttlMs;
    this.map = new Map();
  }
  /** true if nonce is fresh (and records it), false if seen before. */
  check(nonce) {
    const now = Date.now();
    if (this.map.size > 10_000) {
      for (const [k, exp] of this.map) if (exp < now) this.map.delete(k);
    }
    const exp = this.map.get(nonce);
    if (exp && exp > now) return false;
    this.map.set(nonce, now + this.ttl);
    return true;
  }
}
