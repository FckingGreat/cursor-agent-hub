import crypto from 'node:crypto';
import { b64u, hmac, rand, randomId, safeEqual, sha256 } from '../crypto.js';

/** HTTPS (tunnel / publicUrl): __Host- + Secure. LAN HTTP: plain names, no Secure. */
export const COOKIE_HTTPS = { session: '__Host-ahs', pending: '__Host-ahp', device: '__Host-ahd', gate: '__Host-ahg' };
export const COOKIE_HTTP = { session: 'ahs', pending: 'ahp', device: 'ahd', gate: 'ahg' };
export const COOKIE = COOKIE_HTTPS; // default names for docs / e2e expectations on Secure path
const IDLE_MS = 30 * 60_000;
const ABSOLUTE_MS = 12 * 3600_000;
const PENDING_MS = 10 * 60_000;
const DEVICE_MS = 180 * 24 * 3600_000;
const GATE_MS = 180 * 24 * 3600_000;
const LOCK_AFTER = 10;
const INITDATA_MAX_AGE_S = 300;
const KEY_RE = /^ahk_[A-Za-z0-9_-]{43}$/;

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) {
      try {
        out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        /* malformed cookie */
      }
    }
  }
  return out;
}

export function requestSecure(req) {
  if (req?.socket?.encrypted) return true;
  const xf = String(req?.headers?.['x-forwarded-proto'] || '');
  if (xf.split(',')[0].trim() === 'https') return true;
  if (/https/i.test(String(req?.headers?.['cf-visitor'] || ''))) return true;
  // Loopback keeps Secure/__Host- cookies (tests + prior behavior). LAN HTTP cannot use Secure.
  const ra = req?.socket?.remoteAddress || '';
  if (ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1') return true;
  return false;
}

export function cookieNames(req) {
  return requestSecure(req) ? COOKIE_HTTPS : COOKIE_HTTP;
}

export function cookie(name, value, maxAgeS, { secure = true } = {}) {
  if (secure) {
    return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeS}`;
  }
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}`;
}

export function gateCookie(req, token) {
  const names = cookieNames(req);
  return cookie(names.gate, token, GATE_MS / 1000, { secure: requestSecure(req) });
}

export function readGateCookie(req) {
  const c = parseCookies(req.headers.cookie);
  return c[COOKIE_HTTPS.gate] || c[COOKIE_HTTP.gate] || null;
}

export function uaSummary(ua = '') {
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : 'unknown';
  const br = /Telegram/i.test(ua) ? 'Telegram' : /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  return `${br} · ${os}`;
}

/** Access key: 256 random bits. Stored only as HMAC(salt, key). */
export function newAccessKey() {
  const key = `ahk_${b64u(rand(32))}`;
  const salt = rand(16);
  return { key, admin: { keySalt: b64u(salt), keyHash: hmac(salt, key).toString('hex'), keyHint: key.slice(-4), keyCreatedAt: Date.now() } };
}

export class Auth {
  constructor(hub) {
    this.hub = hub;
    this.pending = new Map(); // pendingToken -> { ip, ua, created, approvalId, approved }
    this.ipFails = new Map(); // ip -> { count, last }
    this.seen = new Map(); // sessionHash -> lastSeen (in memory, avoids state churn)
    this.timer = setInterval(() => this.cleanup(), 60_000);
    this.timer.unref();
  }

  get store() {
    return this.hub.store;
  }

  get s() {
    return this.hub.store.state;
  }

  get tg() {
    return this.s.telegram;
  }

  // ---------- rate limiting ----------
  retryAfter(ip) {
    const f = this.ipFails.get(ip);
    if (!f || f.count < 3) return 0;
    const wait = Math.min(2 ** (f.count - 3) * 2000, 15 * 60_000);
    return Math.max(0, f.last + wait - Date.now());
  }

  recordFail(ip, reason) {
    const f = this.ipFails.get(ip) || { count: 0, last: 0 };
    f.count += 1;
    f.last = Date.now();
    this.ipFails.set(ip, f);
    let locked = false;
    this.store.mutate((s) => {
      s.failStreak += 1;
      if (s.failStreak >= LOCK_AFTER && !s.locked) {
        s.locked = true;
        s.sessions = {};
        locked = true;
      }
    });
    this.store.audit('login_failed', ip, { reason });
    if (locked) {
      this.store.audit('panel_locked', 'system', { reason: 'too many failed logins' });
      this.hub.closeLiveSockets();
      this.hub.bot.notify(`<b>Панель заблокирована</b>\n${LOCK_AFTER} неудачных попыток входа подряд, последний IP ${ip}.\nРазблокировать: /unlock здесь или "agent-hub unlock" на машине хаба.`);
    }
  }

  checkKey(key) {
    const a = this.s.admin;
    const k = String(key || '').trim();
    if (!a.keyHash || !KEY_RE.test(k)) {
      hmac(rand(16), k);
      return false;
    }
    return safeEqual(hmac(Buffer.from(a.keySalt, 'base64url'), k).toString('hex'), a.keyHash);
  }

  resetKey(actor) {
    const { key, admin } = newAccessKey();
    this.store.mutate((s) => {
      s.admin = admin;
      s.sessions = {};
      s.devices = {};
      s.locked = false;
      s.failStreak = 0;
    });
    this.pending.clear();
    this.ipFails.clear();
    this.hub.closeLiveSockets();
    this.store.audit('access_key_reset', actor);
    return key;
  }

  // ---------- Telegram Mini App initData ----------
  validateInitData(initData) {
    const t = this.tg;
    if (!t.botToken || !t.userId || !initData || typeof initData !== 'string' || initData.length > 4096) return null;
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!hash) return null;
    params.delete('hash');
    const dcs = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(t.botToken).digest();
    const expect = crypto.createHmac('sha256', secret).update(dcs).digest('hex');
    if (!safeEqual(expect, hash)) return null;
    const authDate = Number(params.get('auth_date'));
    if (!authDate || Date.now() / 1000 - authDate > INITDATA_MAX_AGE_S) return null;
    try {
      const user = JSON.parse(params.get('user'));
      return Number(user.id) === Number(t.userId) ? user : null;
    } catch {
      return null;
    }
  }

  // ---------- sessions ----------
  getSession(req) {
    const names = cookieNames(req);
    const c = parseCookies(req.headers.cookie);
    const id = c[names.session] || c[COOKIE_HTTPS.session] || c[COOKIE_HTTP.session];
    if (!id) return null;
    const h = sha256(id);
    const sess = this.s.sessions[h];
    if (!sess) return null;
    const now = Date.now();
    const last = Math.max(this.seen.get(h) || 0, sess.lastSeen);
    if (now - last > IDLE_MS || now - sess.created > ABSOLUTE_MS || this.s.locked) {
      this.store.mutate((s) => delete s.sessions[h], { silent: true });
      return null;
    }
    this.seen.set(h, now);
    return { ...sess, hash: h };
  }

  createSession(req, res, { via, deviceHash = null }) {
    const id = randomId(32);
    const h = sha256(id);
    const csrf = randomId(24);
    const names = cookieNames(req);
    const secure = requestSecure(req);
    this.store.mutate((s) => {
      s.sessions[h] = { created: Date.now(), lastSeen: Date.now(), ip: req.ip, ua: uaSummary(req.headers['user-agent']), csrf, via, device: deviceHash };
      s.failStreak = 0;
    });
    this.ipFails.delete(req.ip);
    res.cookies.push(cookie(names.session, id, ABSOLUTE_MS / 1000, { secure }));
    res.cookies.push(cookie(names.pending, '', 0, { secure }));
    this.store.audit('login_success', req.ip, { ua: uaSummary(req.headers['user-agent']), via });
    return csrf;
  }

  issueDevice(req, res) {
    const token = randomId(32);
    const h = sha256(token);
    const names = cookieNames(req);
    this.store.mutate((s) => {
      s.devices[h] = { created: Date.now(), lastUsed: Date.now(), ip: req.ip, name: uaSummary(req.headers['user-agent']) };
    });
    res.cookies.push(cookie(names.device, token, DEVICE_MS / 1000, { secure: requestSecure(req) }));
    return h;
  }

  knownDevice(req) {
    const names = cookieNames(req);
    const c = parseCookies(req.headers.cookie);
    const t = c[names.device] || c[COOKIE_HTTPS.device] || c[COOKIE_HTTP.device];
    if (!t) return null;
    const h = sha256(t);
    const d = this.s.devices[h];
    if (!d || Date.now() - d.created > DEVICE_MS) return null;
    this.store.mutate((s) => { if (s.devices[h]) s.devices[h].lastUsed = Date.now(); }, { silent: true });
    return h;
  }

  getPending(req) {
    const names = cookieNames(req);
    const c = parseCookies(req.headers.cookie);
    const t = c[names.pending] || c[COOKIE_HTTPS.pending] || c[COOKIE_HTTP.pending];
    const p = t && this.pending.get(t);
    if (!p || Date.now() - p.created > PENDING_MS || p.ip !== req.ip) return null;
    return p;
  }

  /** Telegram confirmation is required for unknown devices when a bot is bound and the option is on. */
  needsApproval() {
    return !!(this.tg.botToken && this.tg.chatId && this.tg.approveLogins);
  }

  // ---------- login flow ----------
  async loginKey(req, res, { key, initData }) {
    if (this.s.locked) return { status: 423, body: { error: 'Панель заблокирована' } };
    const wait = this.retryAfter(req.ip);
    if (wait > 0) return { status: 429, body: { error: 'Слишком много попыток', retryAfterMs: wait } };
    if (!this.checkKey(key)) {
      this.recordFail(req.ip, 'key');
      return { status: 401, body: { error: 'Неверный ключ доступа' } };
    }
    const device = this.knownDevice(req);
    const tgUser = this.validateInitData(initData);
    if (device || tgUser || !this.needsApproval()) {
      const deviceHash = device || this.issueDevice(req, res);
      const csrf = this.createSession(req, res, { via: tgUser ? 'telegram+key' : 'key', deviceHash });
      return { status: 200, body: { stage: 'ok', csrf } };
    }
    const token = randomId(32);
    const p = { token, ip: req.ip, ua: req.headers['user-agent'] || '', created: Date.now(), approvalId: randomId(9), approved: false };
    this.pending.set(token, p);
    res.cookies.push(cookie(cookieNames(req).pending, token, PENDING_MS / 1000, { secure: requestSecure(req) }));
    const sent = await this.hub.bot.requestLoginApproval(p);
    if (!sent) {
      this.pending.delete(token);
      return { status: 503, body: { error: 'Telegram недоступен, подтверждение входа не отправлено. Повторите позже или выполните "agent-hub telegram approve off" на машине хаба.' } };
    }
    return { status: 200, body: { stage: 'approve' } };
  }

  loginTelegram(req, res, { initData }) {
    if (this.s.locked) return { status: 423, body: { error: 'Панель заблокирована' } };
    const wait = this.retryAfter(req.ip);
    if (wait > 0) return { status: 429, body: { error: 'Слишком много попыток', retryAfterMs: wait } };
    if (!this.tg.miniAppLogin) return { status: 403, body: { error: 'Вход из Telegram выключен в настройках' } };
    const user = this.validateInitData(initData);
    if (!user) {
      this.recordFail(req.ip, 'telegram');
      return { status: 401, body: { error: 'Telegram не подтвердил вход' } };
    }
    const csrf = this.createSession(req, res, { via: 'telegram', deviceHash: this.knownDevice(req) || this.issueDevice(req, res) });
    return { status: 200, body: { stage: 'ok', csrf } };
  }

  loginStatus(req, res) {
    const sess = this.getSession(req);
    if (sess) return { status: 200, body: { stage: 'ok', csrf: sess.csrf } };
    const tgLogin = !!(this.tg.botToken && this.tg.userId && this.tg.miniAppLogin);
    if (this.s.locked) return { status: 200, body: { stage: 'locked', tgLogin: false } };
    const p = this.getPending(req);
    if (p?.approved) {
      this.pending.delete(p.token);
      const csrf = this.createSession(req, res, { via: 'key+telegram', deviceHash: this.issueDevice(req, res) });
      return { status: 200, body: { stage: 'ok', csrf } };
    }
    return { status: 200, body: { stage: p ? 'approve' : 'key', tgLogin } };
  }

  approve(approvalId) {
    for (const p of this.pending.values()) {
      if (p.approvalId === approvalId && !p.approved) {
        p.approved = true;
        this.store.audit('login_approved_tg', 'admin', { ip: p.ip });
        return true;
      }
    }
    return false;
  }

  deny(approvalId) {
    for (const p of this.pending.values()) if (p.approvalId === approvalId) this.pending.delete(p.token);
    this.lock('admin denied a login attempt from Telegram');
  }

  logout(req, res) {
    const sess = this.getSession(req);
    if (sess) this.store.mutate((s) => delete s.sessions[sess.hash]);
    const secure = requestSecure(req);
    const names = cookieNames(req);
    res.cookies.push(cookie(names.session, '', 0, { secure }));
    res.cookies.push(cookie(COOKIE_HTTPS.session, '', 0, { secure: true }));
    res.cookies.push(cookie(COOKIE_HTTP.session, '', 0, { secure: false }));
  }

  revokeAllSessions(actor) {
    this.store.mutate((s) => { s.sessions = {}; });
    this.pending.clear();
    this.store.audit('sessions_revoked_all', actor);
    this.hub.closeLiveSockets();
  }

  lock(reason) {
    this.store.mutate((s) => { s.locked = true; s.sessions = {}; });
    this.pending.clear();
    this.store.audit('panel_locked', 'admin', { reason });
    this.hub.closeLiveSockets();
  }

  unlock(actor = 'admin') {
    this.store.mutate((s) => { s.locked = false; s.failStreak = 0; });
    this.ipFails.clear();
    this.store.audit('panel_unlocked', actor);
  }

  stop() {
    clearInterval(this.timer);
  }

  cleanup() {
    const now = Date.now();
    for (const [t, p] of this.pending) if (now - p.created > PENDING_MS) this.pending.delete(t);
    for (const [ip, f] of this.ipFails) if (now - f.last > 3600_000) this.ipFails.delete(ip);
    const dead = Object.entries(this.s.sessions).filter(([h, x]) => now - Math.max(this.seen.get(h) || 0, x.lastSeen) > IDLE_MS || now - x.created > ABSOLUTE_MS);
    if (dead.length) this.store.mutate((s) => dead.forEach(([h]) => delete s.sessions[h]), { silent: true });
    if (this.seen.size) {
      this.store.mutate((s) => {
        for (const [h, t] of this.seen) if (s.sessions[h]) s.sessions[h].lastSeen = t;
      }, { silent: true });
    }
  }
}
