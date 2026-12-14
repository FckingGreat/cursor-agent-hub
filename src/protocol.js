// Node <-> hub link. Works over plain ws:// as well as wss://, because the channel is protected end to end:
//  - mutual authentication with a pre-shared key (per-node key, or the one-time join secret when enrolling);
//  - ephemeral X25519 key exchange, so recorded traffic stays private even if a key leaks later;
//  - every frame is AES-256-GCM encrypted with a per-direction session key and a strictly increasing counter.
import crypto from 'node:crypto';
import { b64u, hmacB64, rand, safeEqual, unb64u } from './crypto.js';

export const MAX_SKEW_MS = 60_000;
const ID_RE = /^[A-Za-z0-9_-]{6,40}$/;

function ephemeral() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return { privateKey, pub: b64u(raw) };
}

function sharedSecret(privateKey, peerPubB64) {
  const raw = unb64u(peerPubB64);
  if (raw.length !== 32) throw new Error('bad peer key');
  const der = Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), raw]);
  const publicKey = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
  return crypto.diffieHellman({ privateKey, publicKey });
}

function sessionKeys(psk, dh, cn, sn) {
  const out = Buffer.from(crypto.hkdfSync('sha256', Buffer.concat([dh, psk]), Buffer.from('agent-hub/link/v2'), Buffer.from(`${cn}|${sn}`), 64));
  return { n2h: out.subarray(0, 32), h2n: out.subarray(32) };
}

const fields = (m) => [m.t, m.id, m.cn, m.ts, m.epk, m.name, m.platform, m.version].map((x) => String(x ?? '')).join('|');

/** Client side: builds a hello (known node) or join (enrolment) message. */
export function clientHello({ kind, id, psk, name, platform, version }) {
  const e = ephemeral();
  const m = { t: kind, id, cn: b64u(rand(18)), ts: Date.now(), epk: e.pub, name: String(name || '').slice(0, 80), platform, version };
  m.mac = hmacB64(psk, fields(m));
  return { msg: m, eph: e, psk };
}

/** Hub side: validates a hello/join against a key lookup. Returns { psk, m } or null. */
export function verifyClientHello(m, lookupKey) {
  if (!m || (m.t !== 'hello' && m.t !== 'join') || typeof m.id !== 'string' || !ID_RE.test(m.id)) return null;
  if (typeof m.cn !== 'string' || typeof m.epk !== 'string' || typeof m.mac !== 'string') return null;
  if (Math.abs(Date.now() - Number(m.ts)) > MAX_SKEW_MS) return null;
  const psk = lookupKey(m.t, m.id);
  if (!psk) {
    hmacB64(rand(32), fields(m)); // keep timing similar for unknown ids
    return null;
  }
  return safeEqual(hmacB64(psk, fields(m)), m.mac) ? { psk, m } : null;
}

/** Hub side: answers a verified hello and derives the session. */
export function hubWelcome(psk, m, hubId) {
  const e = ephemeral();
  const sn = b64u(rand(18));
  const msg = { t: 'welcome', hubId, sn, epk: e.pub };
  msg.mac = hmacB64(psk, `welcome|${m.t}|${m.id}|${m.cn}|${m.epk}|${sn}|${e.pub}|${hubId}`);
  const keys = sessionKeys(psk, sharedSecret(e.privateKey, m.epk), m.cn, sn);
  return { msg, keys };
}

/** Client side: checks that the hub knows the same key, then derives the session. */
export function clientFinish(hello, w) {
  const m = hello.msg;
  if (!w || w.t !== 'welcome' || typeof w.sn !== 'string' || typeof w.epk !== 'string') return null;
  const expect = hmacB64(hello.psk, `welcome|${m.t}|${m.id}|${m.cn}|${m.epk}|${w.sn}|${w.epk}|${w.hubId}`);
  if (!safeEqual(expect, w.mac)) return null;
  return sessionKeys(hello.psk, sharedSecret(hello.eph.privateKey, w.epk), m.cn, w.sn);
}

function nonce(seq) {
  const n = Buffer.alloc(12);
  n.writeBigUInt64BE(BigInt(seq), 4);
  return n;
}

/** Encrypted, ordered frames over a ws-like socket. role: 'hub' | 'node'. */
export class SecureLink {
  constructor(ws, keys, role) {
    this.ws = ws;
    this.outKey = role === 'hub' ? keys.h2n : keys.n2h;
    this.inKey = role === 'hub' ? keys.n2h : keys.h2n;
    this.outDir = role === 'hub' ? 'h2n' : 'n2h';
    this.inDir = role === 'hub' ? 'n2h' : 'h2n';
    this.seqOut = 0;
    this.seqIn = 0;
  }

  send(data) {
    if (this.ws.readyState !== 1) return false;
    const s = ++this.seqOut;
    const c = crypto.createCipheriv('aes-256-gcm', this.outKey, nonce(s));
    c.setAAD(Buffer.from(`${this.outDir}|${s}`));
    const ct = Buffer.concat([c.update(Buffer.from(JSON.stringify(data))), c.final(), c.getAuthTag()]);
    this.ws.send(JSON.stringify({ s, c: b64u(ct) }));
    return true;
  }

  /** Returns the decrypted payload or throws on any integrity violation. */
  receive(raw) {
    const f = JSON.parse(raw);
    if (f.s !== this.seqIn + 1 || typeof f.c !== 'string') throw new Error('bad sequence');
    const buf = unb64u(f.c);
    if (buf.length < 17) throw new Error('short frame');
    const d = crypto.createDecipheriv('aes-256-gcm', this.inKey, nonce(f.s));
    d.setAAD(Buffer.from(`${this.inDir}|${f.s}`));
    d.setAuthTag(buf.subarray(buf.length - 16));
    const pt = Buffer.concat([d.update(buf.subarray(0, buf.length - 16)), d.final()]);
    this.seqIn = f.s;
    return JSON.parse(pt.toString('utf8'));
  }
}

// ---------- connection links ----------
const LINK_PREFIX = 'ahl1.';

/** Connection link: endpoints of the hub + a one-time enrolment secret. */
export function encodeLink({ endpoints, id, secret, hub }) {
  return LINK_PREFIX + b64u(JSON.stringify({ e: endpoints, i: id, s: b64u(secret), h: hub }));
}

export function decodeLink(link) {
  const s = String(link || '').trim();
  if (!s.startsWith(LINK_PREFIX)) throw new Error('Это не ссылка подключения Agent Hub (должна начинаться с ahl1.)');
  let p;
  try {
    p = JSON.parse(unb64u(s.slice(LINK_PREFIX.length)).toString('utf8'));
  } catch {
    throw new Error('Ссылка повреждена');
  }
  if (!Array.isArray(p.e) || !p.e.length || !ID_RE.test(p.i) || typeof p.s !== 'string') throw new Error('Ссылка повреждена');
  const endpoints = p.e.filter((u) => typeof u === 'string' && /^wss?:\/\/[^\s]+$/.test(u)).slice(0, 6);
  if (!endpoints.length) throw new Error('В ссылке нет адреса хаба');
  return { endpoints, id: p.i, secret: unb64u(p.s), hub: String(p.h || '').slice(0, 80) };
}
