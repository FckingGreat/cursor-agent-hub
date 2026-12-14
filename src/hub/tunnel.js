import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { paths } from '../config.js';
import { log } from '../log.js';

const EXE = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';

function assetName() {
  const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : process.arch === 'arm' ? 'arm' : '386';
  if (process.platform === 'win32') return `cloudflared-windows-${arch === 'arm64' ? 'amd64' : arch}.exe`;
  if (process.platform === 'darwin') return `cloudflared-darwin-${arch}.tgz`;
  return `cloudflared-linux-${arch}`;
}

function onPath() {
  try {
    execFileSync(EXE, ['--version'], { stdio: 'ignore', windowsHide: true });
    return EXE;
  } catch {
    return null;
  }
}

/** Downloads cloudflared from the official GitHub release and verifies its SHA256. */
export async function ensureCloudflared(customPath) {
  if (customPath && existsSync(customPath)) return customPath;
  const local = join(paths.bin, EXE);
  if (existsSync(local)) return local;
  const sys = onPath();
  if (sys) return sys;

  const name = assetName();
  log.info(`downloading ${name} from github.com/cloudflare/cloudflared`);
  const rel = await (await fetch('https://api.github.com/repos/cloudflare/cloudflared/releases/latest', {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'agent-hub' },
  })).json();
  const asset = rel.assets?.find((a) => a.name === name);
  if (!asset) throw new Error(`cloudflared asset ${name} not found`);
  let expected = asset.digest?.startsWith('sha256:') ? asset.digest.slice(7) : null;
  if (!expected) {
    const m = new RegExp(`${name.replace(/[.]/g, '\\.')}:\\s*([a-f0-9]{64})`).exec(rel.body || '');
    expected = m?.[1] || null;
  }
  if (!expected && process.env.AGENT_HUB_ALLOW_UNVERIFIED !== '1') {
    throw new Error('cloudflared checksum not found; refusing to run unverified binary');
  }
  const res = await fetch(asset.browser_download_url, { headers: { 'user-agent': 'agent-hub' } });
  if (!res.ok) throw new Error(`download failed: ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const got = crypto.createHash('sha256').update(buf).digest('hex');
  if (expected && got !== expected) throw new Error(`cloudflared checksum mismatch (${got} != ${expected})`);

  mkdirSync(paths.bin, { recursive: true });
  if (name.endsWith('.tgz')) {
    const tgz = join(paths.bin, name);
    writeFileSync(tgz, buf);
    execFileSync('tar', ['-xzf', tgz, '-C', paths.bin]);
    rmSync(tgz);
  } else {
    writeFileSync(`${local}.tmp`, buf);
    renameSync(`${local}.tmp`, local);
  }
  if (process.platform !== 'win32') chmodSync(local, 0o755);
  log.info('cloudflared installed and verified', got.slice(0, 16));
  return local;
}

const TUNNEL_FILE = join(paths.home, 'tunnel.json');
const URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;

/** Normalize legacy values: cloudflared -> quick. */
export function normalizeTunnelMode(mode) {
  const m = String(mode || 'none').toLowerCase();
  if (m === 'cloudflared' || m === 'try' || m === 'quick') return 'quick';
  if (m === 'named' || m === 'token') return 'named';
  if (m === 'none' || m === 'off' || m === 'false') return 'none';
  return 'none';
}

function isCloudflared(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const out = process.platform === 'win32'
      ? execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true })
      : execFileSync('ps', ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8' });
    return /cloudflared/i.test(out);
  } catch {
    return false;
  }
}

function readTunnelFile() {
  try {
    return JSON.parse(readFileSync(TUNNEL_FILE, 'utf8'));
  } catch {
    return null;
  }
}

/** Kills a detached tunnel left by a previous run (used by "agent-hub stop/uninstall"). */
export function killPersistentTunnel() {
  const t = readTunnelFile();
  if (t && isCloudflared(t.pid)) {
    try { process.kill(t.pid); } catch { /* gone */ }
  }
  rmSync(TUNNEL_FILE, { force: true });
}

/**
 * Cloudflare quick tunnel (trycloudflare.com). URL is temporary: survives daemon restart
 * while the process lives, but changes after reboot or when cloudflared dies.
 * Prefer NamedTunnel for a stable hostname.
 */
export class QuickTunnel extends EventEmitter {
  constructor(port, binPath) {
    super();
    this.port = port;
    this.bin = binPath;
    this.url = null;
    this.pid = null;
    this.watch = null;
    this.kind = 'quick';
  }

  async start() {
    const prev = readTunnelFile();
    if (prev && prev.kind !== 'named' && prev.port === this.port && URL_RE.test(prev.url || '') && isCloudflared(prev.pid)) {
      this.url = prev.url;
      this.pid = prev.pid;
      log.info('reusing running quick tunnel', this.url);
    } else {
      if (prev && isCloudflared(prev.pid)) {
        try { process.kill(prev.pid); } catch { /* gone */ }
      }
      await this.spawnNew();
    }
    this.watch = setInterval(() => this.check(), 30_000);
    this.watch.unref();
    return this.url;
  }

  async spawnNew(timeoutMs = 60_000) {
    const logFile = join(paths.logs, 'cloudflared.log');
    mkdirSync(paths.logs, { recursive: true });
    const fd = openSync(logFile, 'w');
    const args = ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${this.port}`];
    const proc = spawn(this.bin, args, { detached: true, windowsHide: true, stdio: ['ignore', fd, fd] });
    proc.unref();
    closeSync(fd);
    this.pid = proc.pid;
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      await new Promise((r) => setTimeout(r, 500));
      const m = URL_RE.exec(readFileSync(logFile, 'utf8'));
      if (m) {
        this.url = m[0];
        writeFileSync(TUNNEL_FILE, JSON.stringify({ kind: 'quick', pid: this.pid, port: this.port, url: this.url, started: Date.now() }));
        log.info('quick tunnel url', this.url);
        return this.url;
      }
      if (!isCloudflared(this.pid)) break;
    }
    throw new Error('cloudflared did not report a tunnel URL');
  }

  async verify() {
    if (await waitReachable(this.url, 45_000)) return true;
    log.warn('quick tunnel unreachable, starting a new one');
    if (isCloudflared(this.pid)) {
      try { process.kill(this.pid); } catch { /* gone */ }
    }
    await this.spawnNew();
    await waitReachable(this.url, 60_000);
    this.emit('url', this.url);
    return false;
  }

  async check() {
    if (this.busy || isCloudflared(this.pid)) return;
    this.busy = true;
    try {
      log.warn('cloudflared exited, restarting quick tunnel');
      await this.spawnNew();
      await waitReachable(this.url, 60_000);
      this.emit('url', this.url);
    } catch (e) {
      log.error('tunnel restart failed', e.message);
    } finally {
      this.busy = false;
    }
  }

  release() {
    clearInterval(this.watch);
  }
}

/** @deprecated alias */
export const PersistentTunnel = QuickTunnel;

/**
 * Named Cloudflare tunnel with a fixed hostname. Requires a connector token from the
 * Cloudflare dashboard and publicUrl (https://your.domain) that routes to this hub port.
 * Token is passed via env, never on the command line.
 */
export class NamedTunnel extends EventEmitter {
  constructor(port, binPath, { token, publicUrl }) {
    super();
    this.port = port;
    this.bin = binPath;
    this.token = token;
    this.publicUrl = String(publicUrl || '').replace(/\/$/, '');
    this.url = this.publicUrl;
    this.pid = null;
    this.watch = null;
    this.kind = 'named';
  }

  async start() {
    if (!this.token || this.token.length < 20) throw new Error('Для именованного туннеля нужен Cloudflare Tunnel token');
    if (!/^https:\/\/[A-Za-z0-9.-]+(?::\d{2,5})?$/.test(this.publicUrl)) {
      throw new Error('Для именованного туннеля укажите постоянный HTTPS-адрес панели (publicUrl)');
    }
    const prev = readTunnelFile();
    if (prev?.kind === 'named' && prev.port === this.port && prev.url === this.publicUrl && isCloudflared(prev.pid)) {
      this.pid = prev.pid;
      log.info('reusing named tunnel', this.url);
    } else {
      if (prev && isCloudflared(prev.pid)) {
        try { process.kill(prev.pid); } catch { /* gone */ }
      }
      await this.spawnNew();
    }
    this.watch = setInterval(() => this.check(), 30_000);
    this.watch.unref();
    return this.url;
  }

  async spawnNew() {
    const logFile = join(paths.logs, 'cloudflared.log');
    mkdirSync(paths.logs, { recursive: true });
    const fd = openSync(logFile, 'w');
    // Token only via env (never argv); dashboard route must point at http://127.0.0.1:hubPort
    const proc = spawn(this.bin, ['tunnel', '--no-autoupdate', 'run'], {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', fd, fd],
      env: { ...process.env, TUNNEL_TOKEN: this.token },
    });
    proc.unref();
    closeSync(fd);
    this.pid = proc.pid;
    writeFileSync(TUNNEL_FILE, JSON.stringify({ kind: 'named', pid: this.pid, port: this.port, url: this.url, started: Date.now() }));
    log.info('named tunnel started', this.url);
    await new Promise((r) => setTimeout(r, 1500));
    if (!isCloudflared(this.pid)) throw new Error('cloudflared named tunnel exited immediately; проверьте token и маршрут в Cloudflare');
    return this.url;
  }

  async verify() {
    if (await waitReachable(this.url, 45_000)) return true;
    log.warn('named tunnel unreachable, restarting connector');
    if (isCloudflared(this.pid)) {
      try { process.kill(this.pid); } catch { /* gone */ }
    }
    await this.spawnNew();
    await waitReachable(this.url, 60_000);
    this.emit('url', this.url);
    return false;
  }

  async check() {
    if (this.busy || isCloudflared(this.pid)) return;
    this.busy = true;
    try {
      log.warn('named cloudflared exited, restarting');
      await this.spawnNew();
      this.emit('url', this.url);
    } catch (e) {
      log.error('named tunnel restart failed', e.message);
    } finally {
      this.busy = false;
    }
  }

  release() {
    clearInterval(this.watch);
  }
}

/** Waits until the public URL actually answers (DNS for quick tunnels takes a few seconds). */
export async function waitReachable(url, timeoutMs = 60_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const r = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(5000) });
      if (r.ok) return true;
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  return false;
}
