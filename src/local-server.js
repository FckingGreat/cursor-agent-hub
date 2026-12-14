// Loopback-only endpoint for hook scripts and the CLI.
import http from 'node:http';
import { safeEqual } from './crypto.js';
import { log } from './log.js';

const HOOKS = new Set(['sessionStart', 'beforeSubmitPrompt', 'afterAgentResponse', 'afterShellExecution', 'afterFileEdit', 'preToolUse', 'postToolUse', 'stop', 'sessionEnd']);
const MAX_BODY = 2 * 1024 * 1024;

export function startLocalServer({ port, token, daemon }) {
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const server = http.createServer(async (req, res) => {
    const reply = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    try {
      // DNS-rebinding and browser protection: exact Host, no Origin / fetch-metadata headers.
      if (!allowedHosts.has(req.headers.host) || req.headers.origin || req.headers['sec-fetch-site'] || req.headers['sec-fetch-mode']) {
        return reply(403, { error: 'forbidden' });
      }
      if (!safeEqual(req.headers['x-agent-hub-token'], token)) return reply(401, { error: 'unauthorized' });
      const url = new URL(req.url, 'http://x');

      if (req.method === 'GET' && url.pathname === '/status') return reply(200, daemon.status());
      if (req.method !== 'POST') return reply(405, { error: 'method' });

      let size = 0;
      const chunks = [];
      for await (const c of req) {
        size += c.length;
        if (size > MAX_BODY) return reply(413, { error: 'too large' });
        chunks.push(c);
      }
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};

      const m = /^\/hook\/(\w+)$/.exec(url.pathname);
      if (m) {
        if (!HOOKS.has(m[1])) return reply(404, {});
        if (daemon.cfg.paused) return reply(200, m[1] === 'beforeSubmitPrompt' ? { continue: true } : {});
        return reply(200, await daemon.node.handleHook(m[1], body));
      }
      if (url.pathname === '/progress') {
        const ok = daemon.node.progress(String(body.cwd || ''), String(body.text || ''));
        return reply(ok ? 200 : 404, { ok });
      }
      if (url.pathname === '/control') {
        const out = await daemon.localControl(body);
        return reply(out?.error ? 409 : 200, out || daemon.status());
      }
      return reply(404, {});
    } catch (e) {
      log.warn('local server error', e.message);
      return reply(500, {});
    }
  });
  server.requestTimeout = 0; // stop hook may wait for the owner's reply for a long time
  server.headersTimeout = 10_000;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}
