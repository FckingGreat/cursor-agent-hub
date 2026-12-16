import http from 'node:http';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { ROOT, VERSION } from '../config.js';
import { gateCookie, readGateCookie } from './auth.js';

/** Rewrite ?v= on index.html so iPhone always pulls fresh CSS/JS after agent-hub update. */
function renderIndex(filePath) {
  let html = readFileSync(filePath, 'utf8');
  html = html.replace(/\?v=[^"'&\s>]+/g, `?v=${VERSION}`);
  if (html.includes('name="ah-version"')) {
    html = html.replace(/<meta name="ah-version"[^>]*>/, `<meta name="ah-version" content="${VERSION}" />`);
  } else {
    html = html.replace('</head>', `  <meta name="ah-version" content="${VERSION}" />\n</head>`);
  }
  return html;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
};

const MAX_BODY = 256 * 1024;

/** Public without gate cookie — needed for iOS “Add to Home Screen” icon fetch (no cookies). */
const PUBLIC_STATIC = new Set([
  '/favicon.ico',
  '/icon.svg',
  '/apple-touch-icon.png',
  '/apple-touch-icon-180.png',
  '/icon-192.png',
  '/icon-512.png',
  '/site.webmanifest',
]);

export function securityHeaders(req) {
  const host = req.headers.host || '';
  const wsSrc = /^[A-Za-z0-9.:-]+$/.test(host) ? ` wss://${host} ws://${host}` : '';
  return {
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      "font-src 'self'",
      `connect-src 'self'${wsSrc}`,
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      'frame-ancestors https://web.telegram.org',
      "require-trusted-types-for 'script'",
      'trusted-types dompurify default',
    ].join('; '),
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Robots-Tag': 'noindex, nofollow',
  };
}

/** Prefer cf-connecting-ip only from loopback (cloudflared) or when already behind our own trust. */
export function clientIp(req) {
  const ra = req.socket.remoteAddress || '';
  const loop = ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
  const cf = req.headers['cf-connecting-ip'];
  if (loop && typeof cf === 'string' && cf.length < 64) return cf;
  return ra.replace(/^::ffff:/, '');
}

function loadStatic() {
  const web = join(ROOT, 'web');
  const files = new Map();
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (MIME[extname(name)]) files.set(`/${relative(web, p).split('\\').join('/')}`, p);
    }
  };
  walk(web);
  return files;
}

// ---------- validation ----------
export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * spec: { field: { type: 'string'|'boolean'|'number'|'nullable-string', min, max, pattern, optional } }
 * Unknown fields are rejected.
 */
export function validate(body, spec) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Некорректный запрос');
  for (const k of Object.keys(body)) if (!(k in spec)) throw new HttpError(400, `Лишнее поле: ${k}`);
  for (const [k, r] of Object.entries(spec)) {
    const v = body[k];
    if (v === undefined) {
      if (!r.optional) throw new HttpError(400, `Нет поля: ${k}`);
      continue;
    }
    if (r.type === 'nullable-string' && v === null) continue;
    if (r.type === 'string' || r.type === 'nullable-string') {
      if (typeof v !== 'string' || v.length < (r.min ?? 0) || v.length > (r.max ?? 1000)) throw new HttpError(400, `Поле ${k}`);
      if (r.pattern && !r.pattern.test(v)) throw new HttpError(400, `Поле ${k}`);
    } else if (r.type === 'boolean') {
      if (typeof v !== 'boolean') throw new HttpError(400, `Поле ${k}`);
    } else if (r.type === 'number') {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < (r.min ?? -Infinity) || v > (r.max ?? Infinity)) throw new HttpError(400, `Поле ${k}`);
    }
  }
  return body;
}

async function readBody(req) {
  const ct = req.headers['content-type'] || '';
  if (!ct.startsWith('application/json')) throw new HttpError(415, 'Нужен JSON');
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw new HttpError(413, 'Слишком большой запрос');
    chunks.push(c);
  }
  try {
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  } catch {
    throw new HttpError(400, 'Некорректный JSON');
  }
}

export class Router {
  constructor() {
    this.routes = [];
  }

  add(method, path, opts, handler) {
    const keys = [];
    const re = new RegExp(`^${path.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([A-Za-z0-9_%:.-]{1,300})'))}$`);
    this.routes.push({ method, re, keys, opts, handler });
  }

  match(method, pathname) {
    for (const r of this.routes) {
      if (r.method !== method) continue;
      const m = r.re.exec(pathname);
      if (m) return { route: r, params: Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])])) };
    }
    return null;
  }
}

/**
 * opts per route: { auth: bool (default true), csrf: bool (default true for non-GET) }
 * authenticate(req) -> session | null
 * gateToken: unguessable panel link secret; without cookie/path the panel is 404
 */
export function createServer({ router, authenticate, onUpgrade, gateToken = null }) {
  const statics = loadStatic();
  const GATE_RE = /^\/s\/([A-Za-z0-9_-]{20,80})\/?$/;
  const server = http.createServer(async (req, res) => {
    const headers = securityHeaders(req);
    const cookies = [];
    const send = (status, body, extra = {}) => {
      const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
      res.writeHead(status, {
        ...headers,
        'Cache-Control': 'no-store',
        ...(isJson ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
        ...(cookies.length ? { 'Set-Cookie': cookies } : {}),
        ...extra,
      });
      res.end(isJson ? JSON.stringify(body) : body);
    };
    try {
      req.ip = clientIp(req);
      const url = new URL(req.url, 'http://x');
      const pathname = url.pathname;

      if (pathname === '/healthz') return send(200, { ok: true });

      // Secret panel link: /s/<token> sets a gate cookie and redirects to /
      if (gateToken && GATE_RE.test(pathname)) {
        const tok = GATE_RE.exec(pathname)[1];
        if (tok !== gateToken) return send(404, { error: 'Не найдено' });
        cookies.push(gateCookie(req, gateToken));
        return send(302, '', { Location: '/' });
      }

      // From the network: panel only after secret link. Real TCP loopback is open for local admin / tests
      // (do not use req.ip here — it may be cf-connecting-ip from a loopback proxy).
      // Agents always use /node (separate crypto). Icon/manifest stay public so iOS PWA can fetch them.
      if (gateToken && pathname !== '/node' && !PUBLIC_STATIC.has(pathname)) {
        const ra = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
        const loop = ra === '127.0.0.1' || ra === '::1';
        const gateOk = readGateCookie(req) === gateToken;
        if (!loop && !gateOk) return send(404, { error: 'Не найдено' });
      }

      if (pathname.startsWith('/api/')) {
        const m = router.match(req.method, pathname);
        if (!m) return send(404, { error: 'Не найдено' });
        const { route, params } = m;
        const needAuth = route.opts.auth !== false;
        const isWrite = req.method !== 'GET';
        let session = null;
        if (needAuth) {
          session = authenticate(req);
          if (!session) return send(401, { error: 'Требуется вход' });
        }
        if (isWrite) {
          const site = req.headers['sec-fetch-site'];
          if (site && site !== 'same-origin') return send(403, { error: 'Запрещено' });
          const origin = req.headers.origin;
          if (origin && new URL(origin).host !== req.headers.host) return send(403, { error: 'Запрещено' });
          if (needAuth && route.opts.csrf !== false && req.headers['x-csrf-token'] !== session.csrf) {
            return send(403, { error: 'CSRF' });
          }
        }
        const body = isWrite ? await readBody(req) : null;
        const out = await route.handler({ req, res: { cookies }, params, query: url.searchParams, body, session });
        // Always refresh gate cookie on successful panel use so LAN sessions stay unlocked
        if (gateToken && readGateCookie(req) === gateToken) cookies.push(gateCookie(req, gateToken));
        return send(out?.status || 200, out?.body ?? out ?? { ok: true });
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { error: 'Метод не разрешён' });
      const file = statics.get(pathname === '/' ? '/index.html' : pathname);
      if (!file) {
        // SPA fallback only for clean paths
        if (/^\/[a-z0-9/-]*$/i.test(pathname)) {
          return send(200, renderIndex(statics.get('/index.html')), { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
        }
        return send(404, { error: 'Не найдено' });
      }
      const iconish = PUBLIC_STATIC.has(pathname);
      const ext = extname(file);
      if (pathname === '/' || pathname === '/index.html' || ext === '.html') {
        return send(200, renderIndex(file), { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
      }
      // JS/CSS versioned via ?v=VERSION from index — short cache is enough
      const asset = ext === '.js' || ext === '.mjs' || ext === '.css';
      return send(200, readFileSync(file), {
        'Content-Type': MIME[ext],
        'Cache-Control': iconish ? 'public, max-age=86400' : asset ? 'public, max-age=3600, must-revalidate' : 'no-store',
        ...(iconish ? { 'Cross-Origin-Resource-Policy': 'cross-origin' } : {}),
      });
    } catch (e) {
      if (e instanceof HttpError) return send(e.status, { error: e.message });
      console.error('[http]', e);
      return send(500, { error: 'Внутренняя ошибка' });
    }
  });
  server.on('upgrade', (req, socket, head) => {
    req.ip = clientIp(req);
    onUpgrade(req, socket, head);
  });
  server.headersTimeout = 20_000;
  server.requestTimeout = 60_000;
  return server;
}
