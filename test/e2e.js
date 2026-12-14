// End-to-end test: one hub + two agent machines, mock Telegram, connection links, hooks, auth and security checks.
// Usage: node test/e2e.js   (does not touch ~/.cursor or ~/.agent-hub)
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdirSync, readFileSync, rmSync, createWriteStream } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { rand } from '../src/crypto.js';
import { clientFinish, clientHello, decodeLink, SecureLink } from '../src/protocol.js';
import { startMockTelegram } from './mock-telegram.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TMP = join(ROOT, 'test', '.tmp', 'e2e');
const CLI = join(ROOT, 'bin', 'agent-hub.js');
const ADMIN = 777;
const BOT_TOKEN = '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
let passes = 0;

function check(cond, name, extra = '') {
  if (cond) {
    passes++;
    console.log(`  ok   ${name}`);
  } else {
    failures++;
    console.log(`  FAIL ${name} ${extra}`);
  }
}

const M = {
  A: { home: join(TMP, 'a'), local: 47901, hub: 47902, gw: 47903 },
  B: { home: join(TMP, 'b'), local: 47911 },
  C: { home: join(TMP, 'c'), local: 47921 },
};
const envFor = (n) => ({ ...process.env, AGENT_HUB_NO_DPAPI: '1', AGENT_HUB_NO_CHAT_SCAN: '1', AGENT_HUB_HOME: n.home });

function cliRaw(n, args, { cwd } = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { env: envFor(n), cwd });
    let out = '';
    p.stdout.on('data', (c) => { out += c; });
    p.stderr.on('data', (c) => { out += c; });
    p.on('close', (status) => resolve({ status, out }));
  });
}

async function cli(n, args, opts) {
  const r = await cliRaw(n, args, opts);
  if (r.status !== 0) throw new Error(`cli ${args[0]} failed: ${r.out}`);
  return r.out;
}

function startDaemon(n, name) {
  const log = createWriteStream(join(TMP, `${name}.log`), { flags: 'a' });
  const p = spawn(process.execPath, [CLI, 'start'], { env: envFor(n), stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.pipe(log);
  p.stderr.pipe(log);
  n.proc = p;
  return p;
}

function local(n, path, { body, headers = {} } = {}) {
  const creds = JSON.parse(readFileSync(join(n.home, 'local.json'), 'utf8'));
  const data = body ? Buffer.from(JSON.stringify(body)) : null;
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: creds.port, path, method: data ? 'POST' : 'GET',
      headers: { 'x-agent-hub-token': creds.token, 'content-type': 'application/json', ...(data ? { 'content-length': data.length } : {}), ...headers },
    }, (res) => {
      let out = '';
      res.on('data', (c) => { out += c; });
      res.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(out); } catch { /* empty */ }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

const status = async (n) => (await local(n, '/status')).body;

async function waitFor(fn, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if (await fn()) return true;
    } catch {
      /* retry */
    }
    await sleep(400);
  }
  console.log(`  ...  timeout waiting for ${label}`);
  return false;
}

function hook(n, event, payload, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [join(ROOT, 'hooks', 'hub-hook.js'), event], { env: envFor(n) });
    let out = '';
    p.stdout.on('data', (c) => { out += c; });
    const t = setTimeout(() => p.kill(), timeoutMs);
    p.on('close', () => {
      clearTimeout(t);
      try { resolve(JSON.parse(out)); } catch { resolve({ raw: out }); }
    });
    p.stdin.end(JSON.stringify(payload));
  });
}

// cookie-aware panel client
function panel(port) {
  const jar = new Map();
  let csrf = '';
  const req = async (path, { body, method, headers = {} } = {}) => {
    const m = method || (body === undefined ? 'GET' : 'POST');
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: m,
      headers: {
        cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
        ...(m !== 'GET' ? { 'content-type': 'application/json', 'x-csrf-token': csrf } : {}),
        ...headers,
      },
      body: m !== 'GET' ? JSON.stringify(body || {}) : undefined,
    });
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(';');
      const i = kv.indexOf('=');
      const v = decodeURIComponent(kv.slice(i + 1));
      if (v) jar.set(kv.slice(0, i), v);
      else jar.delete(kv.slice(0, i));
    }
    const data = await res.json().catch(() => ({}));
    if (data.csrf) csrf = data.csrf;
    return { status: res.status, body: data, headers: res.headers };
  };
  return { req, jar, get csrf() { return csrf; }, set csrf(v) { csrf = v; } };
}

function nodeSecrets(n) {
  const c = JSON.parse(readFileSync(join(n.home, 'config.json'), 'utf8'));
  const s = JSON.parse(Buffer.from(c.secrets.slice(6), 'base64').toString());
  return { cfg: c.cfg, nodeKey: s.nodeKey ? Buffer.from(s.nodeKey, 'base64url') : null };
}

/** Raw client handshake against the hub; returns { ws, keys, welcome, code }. */
function rawHandshake(url, helloArgs, { tamperFirstFrame = false, replayFrame = false } = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`${url}/node`);
    const hello = clientHello({ platform: 'test', version: '0', name: 'probe', ...helloArgs });
    const out = { welcome: false, code: null, hello };
    ws.on('open', () => ws.send(JSON.stringify(hello.msg)));
    ws.on('message', (d) => {
      const m = JSON.parse(d);
      if (m.t === 'welcome' && !out.welcome) {
        out.welcome = true;
        out.keys = clientFinish(hello, m);
        if (tamperFirstFrame || replayFrame) {
          const sent = [];
          const fake = { readyState: 1, send: (x) => sent.push(x) };
          const link = new SecureLink(fake, out.keys, 'node');
          link.send({ t: 'ping', ts: 1 });
          const f = JSON.parse(sent[0]);
          if (tamperFirstFrame) {
            const buf = Buffer.from(f.c, 'base64url');
            buf[0] ^= 1;
            f.c = buf.toString('base64url');
            ws.send(JSON.stringify(f));
          } else {
            ws.send(sent[0]);
            ws.send(sent[0]);
          }
        }
      }
    });
    ws.on('close', (code) => {
      out.code = code;
      resolve(out);
    });
    ws.on('error', () => {});
    setTimeout(() => { ws.terminate(); resolve({ ...out, code: out.code || 'open' }); }, 3500);
  });
}

function initData(userId, token = BOT_TOKEN) {
  const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), query_id: 'AAE', user: JSON.stringify({ id: userId, first_name: 'Owner' }) });
  const dcs = [...p.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  p.set('hash', crypto.createHmac('sha256', secret).update(dcs).digest('hex'));
  return p.toString();
}

async function main() {
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });
  const tg = await startMockTelegram();
  const HUB = `http://127.0.0.1:${M.A.hub}`;
  console.log(`mock telegram at ${tg.url}`);

  // ---------- hub ----------
  console.log('\n[1] init hub');
  const out = await cli(M.A, ['init', '--name', 'hub-A', '--yes', '--json', '--no-hooks', '--no-service', '--tunnel', 'none',
    '--hub-port', String(M.A.hub), '--local-port', String(M.A.local), '--gateway-port', String(M.A.gw), '--telegram-api', tg.url]);
  const KEY = JSON.parse(out.trim().split('\n').find((l) => l.startsWith('{'))).key;
  check(/^ahk_[A-Za-z0-9_-]{43}$/.test(KEY), 'init prints a 256-bit access key');
  const rawCfg = readFileSync(join(M.A.home, 'config.json'), 'utf8') + readFileSync(join(M.A.home, 'hub-state.bin'), 'utf8');
  check(!rawCfg.includes(KEY) && !rawCfg.includes(KEY.slice(4)), 'access key is not stored anywhere in plain text');
  startDaemon(M.A, 'A');
  check(await waitFor(async () => (await status(M.A)).mode === 'hub', 30000, 'hub'), 'hub daemon is running');

  // ---------- HTTP security ----------
  console.log('\n[2] panel HTTP security');
  const P = panel(M.A.hub);
  const root = await fetch(`${HUB}/`);
  const csp = root.headers.get('content-security-policy') || '';
  check(csp.includes("default-src 'self'") && csp.includes("require-trusted-types-for 'script'") && !csp.includes('unsafe-inline'), 'strict CSP with Trusted Types');
  check(root.headers.get('x-content-type-options') === 'nosniff' && root.headers.get('referrer-policy') === 'no-referrer' && !!root.headers.get('strict-transport-security'), 'nosniff / referrer / HSTS headers');
  check((await P.req('/api/state')).status === 401, 'API requires login');
  check((await P.req('/api/links', { body: { maxUses: 1, ttlHours: 1 } })).status === 401, 'write API requires login');

  // ---------- login ----------
  console.log('\n[3] login with the access key');
  check((await P.req('/api/auth/key', { body: { key: `ahk_${'A'.repeat(43)}` } })).status === 401, 'wrong key rejected');
  check((await P.req('/api/auth/key', { body: { key: 'admin' } })).status === 401, 'malformed key rejected');
  check((await P.req('/api/auth/key', { body: { key: KEY, extra: 1 } })).status === 400, 'unknown fields rejected (schema)');
  const lg = await P.req('/api/auth/key', { body: { key: KEY } });
  check(lg.status === 200 && lg.body.stage === 'ok', 'correct key logs in (no Telegram bound yet)', JSON.stringify(lg.body));
  const ck = lg.headers.getSetCookie().join(' ');
  check(/__Host-ahs=[^;]+;.*HttpOnly; Secure; SameSite=Strict/.test(ck), 'session cookie is __Host-, HttpOnly, Secure, SameSite=Strict');
  const st0 = await P.req('/api/state');
  check(st0.status === 200 && st0.body.nodes.length === 1 && st0.body.nodes[0].isHub, 'hub machine is listed as the first agent');
  check(st0.body.folders.some((f) => f.id === st0.body.nodes[0].folderId), 'hub machine has its own folder');
  check(!JSON.stringify(st0.body).includes('"key"') && !JSON.stringify(st0.body).includes('secret'), 'panel state contains no keys or secrets');
  const goodCsrf = P.csrf;
  P.csrf = 'bad';
  check((await P.req('/api/folders', { body: { name: 'X' } })).status === 403, 'write without valid CSRF token rejected');
  P.csrf = goodCsrf;
  check((await P.req('/api/folders', { body: { name: 'X' }, headers: { origin: 'https://evil.example' } })).status === 403, 'cross-origin write rejected');
  const folder = await P.req('/api/folders', { body: { name: 'Клиенты', color: '#22c55e' } });
  check(folder.status === 200, 'folder created');
  const folderId = folder.body.folder.id;

  // ---------- connection links ----------
  console.log('\n[4] connect agents with links');
  const l1 = await P.req('/api/links', { body: { label: 'server B', folder: 'new', maxUses: 1, ttlHours: 1 } });
  check(l1.status === 200 && l1.body.link.startsWith('ahl1.'), 'connection link created');
  const dl = decodeLink(l1.body.link);
  check(dl.endpoints.includes(`ws://127.0.0.1:${M.A.hub}`) && dl.secret.length === 32, 'link carries hub endpoints and a 256-bit secret');
  const j1 = await cliRaw(M.B, ['join', l1.body.link, '--name', 'node-B', '--yes', '--no-hooks', '--no-service', '--local-port', String(M.B.local)]);
  check(j1.status === 0, 'machine B joined with the link', j1.out);
  const reuse = await cliRaw(M.C, ['join', l1.body.link, '--name', 'node-C', '--yes', '--no-hooks', '--no-service', '--local-port', String(M.C.local)]);
  check(reuse.status !== 0 && /истекла|использована/.test(reuse.out), 'single-use link cannot be reused');
  const l2 = await P.req('/api/links', { body: { maxUses: 0, ttlHours: 1 } });
  await P.req(`/api/links/${l2.body.id}/revoke`, { body: {} });
  const rv = await cliRaw(M.C, ['join', l2.body.link, '--name', 'node-C', '--yes', '--no-hooks', '--no-service', '--local-port', String(M.C.local)]);
  check(rv.status !== 0, 'revoked link is rejected');
  const forged = l2.body.link.slice(0, -6) + (l2.body.link.endsWith('AAAAAA') ? 'BBBBBB' : 'AAAAAA');
  check((await cliRaw(M.C, ['join', forged, '--yes', '--no-hooks', '--no-service'])).status !== 0, 'tampered link is rejected');
  const l3 = await P.req('/api/links', { body: { folder: folderId, maxUses: 5, ttlHours: 1 } });
  const j3 = await cliRaw(M.C, ['join', l3.body.link, '--name', 'node-C', '--yes', '--no-hooks', '--no-service', '--local-port', String(M.C.local)]);
  check(j3.status === 0, 'machine C joined into an existing folder', j3.out);
  const secB = nodeSecrets(M.B);
  check(secB.cfg.role === 'node' && secB.nodeKey?.length === 32 && !JSON.stringify(secB.cfg).includes(dl.id), 'agent got its own key (no shared cluster secret)');
  startDaemon(M.B, 'B');
  startDaemon(M.C, 'C');
  check(await waitFor(async () => (await status(M.B)).mode === 'connected' && (await status(M.C)).mode === 'connected', 20000, 'B,C connected'), 'both agents connected to the hub');
  const st1 = (await P.req('/api/state')).body;
  const nB = st1.nodes.find((n) => n.name === 'node-B');
  const nC = st1.nodes.find((n) => n.name === 'node-C');
  check(nB?.online && nC?.online, 'panel lists both agents online');
  check(st1.folders.find((f) => f.id === nB?.folderId)?.name === 'node-B', '"new folder" link created a folder named after the machine');
  check(nC?.folderId === folderId, 'agent C is bound to the chosen folder');
  check(st1.links.find((l) => l.id === l1.body.id)?.active === false && st1.links.find((l) => l.id === l3.body.id)?.uses === 1, 'link usage is tracked');

  // ---------- hooks ----------
  console.log('\n[5] hooks: chats, redaction, messages, stop');
  const base = { conversation_id: 'conv-1', workspace_roots: [ROOT], model: 'test-model' };
  await hook(M.B, 'sessionStart', base);
  const sub = await hook(M.B, 'beforeSubmitPrompt', { ...base, prompt: 'Сделай страницу оплаты' });
  check(sub.continue === true, 'beforeSubmitPrompt returns continue:true');
  await hook(M.B, 'afterAgentResponse', { ...base, text: 'Готово! <img src=x onerror=alert(1)> token ghp_abcdefghijklmnopqrstuvwxyz0123456789AB и password=SuperSecret123' });
  await hook(M.B, 'afterShellExecution', { ...base, command: 'npm test', output: 'ok 12 tests', exit_code: 0, duration: 1234 });
  await hook(M.B, 'afterFileEdit', { ...base, file_path: 'src/pay.js', edits: [{ old_string: 'a\nb', new_string: 'a\nc' }] });
  check((await cliRaw(M.B, ['progress', 'Сделано 2 из 5 шагов'], { cwd: join(ROOT, 'src') })).status === 0, 'progress CLI runs');
  let agent;
  check(await waitFor(async () => {
    agent = (await P.req('/api/state')).body.agents.find((a) => a.agentKey === 'conv-1');
    return agent;
  }, 10000, 'chat'), 'chat from machine B appears in the hub');
  const feedUrl = `/api/agents/${encodeURIComponent(agent.id)}/feed`;
  const feed = (await P.req(feedUrl)).body.events;
  const resp = feed.find((e) => e.kind === 'agent_response')?.text || '';
  check(!resp.includes('ghp_abc') && !resp.includes('SuperSecret123'), 'secrets redacted before leaving the machine');
  check(feed.some((e) => e.kind === 'shell' && e.exitCode === 0) && feed.some((e) => e.kind === 'file_edit') && feed.some((e) => e.kind === 'progress'), 'shell, file-edit and progress events recorded');
  const proj = (await P.req('/api/state')).body.projects.find((p) => p.id === agent.projectId);
  check(proj?.name === 'cursor-agent-hub' && proj.folderId === nB.folderId, "new project lands in the agent's folder automatically");
  await hook(M.C, 'beforeSubmitPrompt', { conversation_id: 'conv-c', workspace_roots: [join(ROOT, 'web')], prompt: 'Проверь верстку' });
  check(await waitFor(async () => (await P.req('/api/state')).body.projects.some((p) => p.name === 'web' && p.folderId === folderId), 8000, 'C project'), "machine C's project lands in its folder");

  const msg = await P.req(`/api/agents/${encodeURIComponent(agent.id)}/message`, { body: { text: 'Добавь ещё Apple Pay' } });
  check(msg.status === 200, 'owner message queued');
  await sleep(500);
  const ptu = await hook(M.B, 'postToolUse', { ...base, tool_name: 'Read', tool_input: { path: 'x' }, tool_output: 'content' });
  check(String(ptu.additional_context || '').includes('Добавь ещё Apple Pay'), 'message delivered mid-run via postToolUse additional_context');
  check(await waitFor(async () => (await P.req(feedUrl)).body.events.some((e) => e.kind === 'owner_message' && e.delivered), 5000, 'delivered'), 'delivery acknowledged in hub');
  await P.req(`/api/agents/${encodeURIComponent(agent.id)}/stop`, { body: {} });
  await sleep(500);
  const pre = await hook(M.B, 'preToolUse', { ...base, tool_name: 'Shell' });
  check(pre.permission === 'deny', 'stop from panel denies the next tool call');
  const preOther = await hook(M.B, 'preToolUse', { ...base, conversation_id: 'conv-2' });
  check(!preOther.permission, 'other chats are not affected');
  await hook(M.B, 'stop', { ...base, status: 'completed', loop_count: 0 });
  check(await waitFor(async () => (await P.req(feedUrl)).body.events.some((e) => e.kind === 'stop' && e.status === 'stopped'), 5000, 'stopped'), 'chat ends as "stopped by owner"');

  // ---------- link crypto ----------
  console.log('\n[6] hub link security');
  const WS = `ws://127.0.0.1:${M.A.hub}`;
  const r1 = await rawHandshake(WS, { kind: 'hello', id: secB.cfg.nodeId, psk: rand(32) });
  check(!r1.welcome && r1.code === 4401, 'hello with a wrong key is rejected');
  const r2 = await rawHandshake(WS, { kind: 'hello', id: secB.cfg.nodeId, psk: secB.nodeKey });
  check(r2.welcome && !!r2.keys, 'hello with the real key is accepted, hub proves its identity');
  const rp = await new Promise((resolve) => {
    const ws = new WebSocket(`${WS}/node`);
    let welcomed = false;
    ws.on('open', () => ws.send(JSON.stringify(r2.hello.msg)));
    ws.on('message', () => { welcomed = true; });
    ws.on('close', () => resolve(welcomed));
    setTimeout(() => { ws.terminate(); resolve(welcomed); }, 3000);
  });
  check(!rp, 'replayed hello is rejected');
  const r3 = await rawHandshake(WS, { kind: 'hello', id: secB.cfg.nodeId, psk: secB.nodeKey }, { tamperFirstFrame: true });
  check(r3.welcome && r3.code === 4003, 'tampered encrypted frame kills the connection');
  const r4 = await rawHandshake(WS, { kind: 'hello', id: secB.cfg.nodeId, psk: secB.nodeKey }, { replayFrame: true });
  check(r4.welcome && r4.code === 4003, 'replayed encrypted frame kills the connection');
  const wire = [];
  const tap = new SecureLink({ readyState: 1, send: (x) => wire.push(x) }, r2.keys, 'node');
  tap.send({ t: 'event', ev: { text: 'TOP-SECRET-PAYLOAD' } });
  check(!wire[0].includes('TOP-SECRET') && !wire[0].includes('event'), 'frames on the wire are encrypted');
  const r5 = await rawHandshake(WS, { kind: 'join', id: dl.id, psk: dl.secret });
  check(!r5.welcome && r5.code === 4401, 'used-up link secret cannot open a session');
  await waitFor(async () => (await status(M.B)).mode === 'connected', 20000, 'B reconnect');

  // ---------- local endpoint ----------
  console.log('\n[7] local hook endpoint');
  const credsB = JSON.parse(readFileSync(join(M.B.home, 'local.json'), 'utf8'));
  const hostStatus = await new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port: credsB.port, path: '/status', headers: { host: 'evil.example', 'x-agent-hub-token': credsB.token } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', () => resolve(0));
  });
  check(hostStatus === 403, 'foreign Host header rejected (DNS rebinding)');
  check((await local(M.B, '/status', { headers: { 'x-agent-hub-token': 'wrong' } })).status === 401, 'request without valid local token rejected');
  const viaFetch = await fetch(`http://127.0.0.1:${M.B.local}/status`, { headers: { 'x-agent-hub-token': credsB.token } });
  check(viaFetch.status === 403, 'browser-style fetch rejected even with token');

  // ---------- Telegram (optional) ----------
  console.log('\n[8] Telegram binding from the panel');
  const noSudo = await P.req('/api/telegram/connect', { body: { botToken: BOT_TOKEN } });
  check(noSudo.status === 403 && noSudo.body.error === 'SUDO', 'connecting a bot requires re-entering the key');
  check((await P.req('/api/auth/confirm', { body: { key: `ahk_${'B'.repeat(43)}` } })).status === 401, 'confirm with wrong key rejected');
  check((await P.req('/api/auth/confirm', { body: { key: KEY } })).status === 200, 'confirm with the key opens a 10-minute window');
  check((await P.req('/api/telegram/connect', { body: { botToken: '123456789:BADBADBADBADBADBADBADBADBADBADBADBA' } })).status === 400, 'invalid bot token rejected');
  const con = await P.req('/api/telegram/connect', { body: { botToken: BOT_TOKEN } });
  check(con.status === 200 && /^https:\/\/t\.me\/mock_hub_bot\?start=[A-Za-z0-9_-]{16}$/.test(con.body.bindUrl || ''), 'bot connected, deep link for binding issued');
  const code = con.body.bindUrl.split('start=')[1];
  tg.text(999, `/start ${code.slice(0, -1)}${code.endsWith('x') ? 'y' : 'x'}`, { fromId: 999 });
  await sleep(1200);
  check(!(await P.req('/api/state')).body.telegram.bound, 'wrong bind code does not bind');
  tg.text(ADMIN, `/start ${code}`);
  check(await waitFor(async () => (await P.req('/api/state')).body.telegram.bound, 8000, 'bound'), 'deep link binds the owner account');
  tg.text(999, `/start ${code}`, { fromId: 999 });
  tg.text(999, '/unlock', { fromId: 999 });
  await sleep(800);
  check(!tg.sent.some((m) => m.chat.id === 999), 'bot ignores everyone except the owner');

  await P.req(`/api/agents/${encodeURIComponent(agent.id)}/settings`, { body: { hold: true, holdMinutes: 1 } });
  await sleep(400);
  const stopP = hook(M.B, 'stop', { ...base, status: 'completed', loop_count: 0 }, 70000);
  check(await waitFor(async () => (await P.req('/api/state')).body.agents.find((a) => a.id === agent.id)?.status === 'waiting', 8000, 'waiting'), 'chat shows "waiting" while held');
  let notify;
  await waitFor(() => (notify = tg.sent.find((m) => /Жду ответа/.test(m.text || ''))), 5000, 'notify');
  check(!!notify, 'Telegram notification sent');
  tg.text(ADMIN, 'Да, и добавь Google Pay', { replyTo: notify?.message_id });
  check(String((await stopP).followup_message || '').includes('Google Pay'), 'Telegram reply continues the agent');

  const PN = panel(M.A.hub);
  const ln = await PN.req('/api/auth/key', { body: { key: KEY } });
  check(ln.body.stage === 'approve', 'new device needs confirmation in Telegram once bound');
  check((await PN.req('/api/state')).status === 401, 'no access before confirmation');
  await waitFor(() => tg.lastWithButton('ap:'), 5000, 'approval msg');
  const apMsg = tg.lastWithButton('ap:');
  const apData = apMsg.reply_markup.inline_keyboard.flat().find((b) => b.callback_data.startsWith('ap:')).callback_data;
  tg.press(ADMIN, apMsg.message_id, apData, 999);
  await sleep(1000);
  check((await PN.req('/api/auth/state')).body.stage === 'approve', 'confirmation by a stranger is ignored');
  tg.press(ADMIN, apMsg.message_id, apData);
  check(await waitFor(async () => (await PN.req('/api/auth/state')).body.stage === 'ok', 8000, 'approved'), 'owner confirmation logs the device in');
  const PT = panel(M.A.hub);
  check((await PT.req('/api/auth/telegram', { body: { initData: initData(ADMIN) } })).body.stage === 'ok', 'Mini App login with valid Telegram initData');
  const PT2 = panel(M.A.hub);
  check((await PT2.req('/api/auth/telegram', { body: { initData: initData(999) } })).status === 401, 'Mini App initData of another user rejected');
  check((await PT2.req('/api/auth/telegram', { body: { initData: initData(ADMIN, '1:forged') } })).status === 401, 'forged initData rejected');

  // ---------- network / gateway ----------
  console.log('\n[9] direct gateway for agents');
  const net = await P.req('/api/network', { body: { publicHost: '127.0.0.1', publicUrl: null } });
  check(net.status === 200 && net.body.endpoints.includes(`ws://127.0.0.1:${M.A.gw}`), 'gateway endpoint enabled');
  check(await waitFor(() => nodeSecrets(M.B).cfg.endpoints.includes(`ws://127.0.0.1:${M.A.gw}`), 8000, 'endpoints push'), 'new endpoints pushed to connected agents');
  const gwRoot = await fetch(`http://127.0.0.1:${M.A.gw}/`).then((r) => r.status, () => 0);
  const gwApi = await fetch(`http://127.0.0.1:${M.A.gw}/api/state`).then((r) => r.status, () => 0);
  check(gwRoot === 404 && gwApi === 404, 'gateway exposes no panel and no API');
  const gwHello = await rawHandshake(`ws://127.0.0.1:${M.A.gw}`, { kind: 'hello', id: secB.cfg.nodeId, psk: secB.nodeKey });
  check(gwHello.welcome, 'agents can connect through the gateway');

  console.log('\n[10] hub restart keeps state and agents reconnect');
  M.A.proc.kill();
  await sleep(1500);
  startDaemon(M.A, 'A');
  check(await waitFor(async () => (await status(M.A)).mode === 'hub', 30000, 'hub again'), 'hub restarted');
  check(await waitFor(async () => (await status(M.B)).mode === 'connected' && (await status(M.C)).mode === 'connected', 30000, 'reconnect'), 'agents reconnected by themselves');
  const st2 = await P.req('/api/state');
  check(st2.status === 200 && st2.body.agents.some((a) => a.agentKey === 'conv-1') && st2.body.folders.some((f) => f.name === 'Клиенты'), 'session, chats and folders survived the restart (encrypted state)');

  // ---------- brute force / lock ----------
  console.log('\n[11] brute force lock');
  const PX = panel(M.A.hub);
  let locked = false;
  for (let i = 0; i < 12; i++) {
    const r = await PX.req('/api/auth/key', { body: { key: `ahk_${String(i).padStart(43, 'x')}` }, headers: { 'cf-connecting-ip': `203.0.113.${i}` } });
    if (r.status === 423) locked = true;
  }
  check(locked, 'panel locks after 10 failed logins (even from different IPs)');
  check((await P.req('/api/state')).status === 401, 'lock kills existing sessions');
  check(tg.sent.some((m) => /Панель заблокирована/.test(m.text || '')), 'owner notified in Telegram');
  check((await PX.req('/api/auth/key', { body: { key: KEY } })).status === 423, 'even the right key is refused while locked');
  await cli(M.A, ['unlock']);
  check((await PX.req('/api/auth/key', { body: { key: KEY } })).status === 200, '"agent-hub unlock" on the hub machine unlocks');

  // ---------- revoke / reset ----------
  console.log('\n[12] disconnect an agent, reset the key');
  const PR = panel(M.A.hub);
  await PR.req('/api/auth/telegram', { body: { initData: initData(ADMIN) } });
  check((await PR.req(`/api/nodes/${nC.id}/revoke`, { body: {} })).status === 403, 'disconnecting an agent requires re-entering the key');
  await PR.req('/api/auth/confirm', { body: { key: KEY } });
  check((await PR.req(`/api/nodes/${nC.id}/revoke`, { body: {} })).status === 200, 'agent C disconnected');
  check(await waitFor(async () => (await status(M.C)).revoked === true, 8000, 'C revoked'), 'machine C is cut off and knows it');
  const secC = nodeSecrets(M.C);
  check((await rawHandshake(WS, { kind: 'hello', id: secC.cfg.nodeId, psk: secC.nodeKey })).code === 4401, "C's old key no longer works");
  const sec = await PR.req('/api/security');
  check(sec.body.auditOk && sec.body.audit.some((e) => e.type === 'agent_revoked') && sec.body.audit.some((e) => e.type === 'agent_joined'), 'audit log intact and records joins and revocations');
  const linkOut = await cli(M.A, ['link', '--folder', 'Клиенты', '--uses', '2', '--json']);
  check(JSON.parse(linkOut.trim().split('\n').pop()).link?.startsWith('ahl1.'), '"agent-hub link" prints a link on the hub machine');
  const rk = await cli(M.A, ['reset-key']);
  const KEY2 = /(ahk_[A-Za-z0-9_-]{43})/.exec(rk)?.[1];
  check(!!KEY2 && KEY2 !== KEY, '"agent-hub reset-key" issues a new key');
  check((await PR.req('/api/state')).status === 401, 'reset kills all sessions');
  check((await panel(M.A.hub).req('/api/auth/key', { body: { key: KEY } })).status === 401, 'old key stops working');

  for (const n of Object.values(M)) n.proc?.kill();
  await tg.close();
  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  for (const n of Object.values(M)) n.proc?.kill();
  process.exit(1);
});
