import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync } from 'node:fs';
import os from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { b64u, randomId, unb64u } from './crypto.js';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
export const HOME = process.env.AGENT_HUB_HOME || join(os.homedir(), '.agent-hub');
export const DEFAULT_REPO = 'FckingGreat/cursor-agent-hub';

export const paths = {
  home: HOME,
  config: join(HOME, 'config.json'),
  local: join(HOME, 'local.json'),
  state: join(HOME, 'hub-state.bin'),
  logs: join(HOME, 'logs'),
  bin: join(HOME, 'bin'),
};

const DEFAULTS = {
  role: null, // 'hub' | 'node'
  nodeId: null,
  nodeName: os.hostname(),
  localPort: 47821,
  // hub only
  hubPort: 47822, // panel + /node, loopback only (exposed through the tunnel)
  gatewayPort: 47823, // optional direct /node listener for agents on other machines
  publicHost: null, // host or IP other machines can reach directly; enables the gateway on 0.0.0.0
  tunnel: 'none', // 'none' | 'named' | 'quick' (legacy alias: cloudflared)
  publicUrl: null, // fixed https URL of the panel (required for named tunnel)
  telegramApiBase: 'https://api.telegram.org',
  // node only
  hubId: null,
  hubName: null,
  endpoints: [],
  revoked: false,
  // both
  repo: null,
  paused: false,
  readOnly: false,
};

export function ensureHome() {
  mkdirSync(HOME, { recursive: true });
  mkdirSync(paths.logs, { recursive: true });
  restrictPath(HOME, true);
}

/** Restrict a file or directory to the current OS user only. */
export function restrictPath(p, isDir = false) {
  try {
    if (process.platform === 'win32') {
      const user = process.env.USERNAME;
      if (!user) return;
      const grant = isDir ? `${user}:(OI)(CI)F` : `${user}:F`;
      execFileSync('icacls', [p, '/inheritance:r', '/grant:r', grant], { stdio: 'ignore', windowsHide: true });
    } else {
      chmodSync(p, isDir ? 0o700 : 0o600);
    }
  } catch {
    /* best effort */
  }
}

export function writeSecureFile(p, data) {
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  restrictPath(tmp);
  renameSync(tmp, p);
}

// ---------- DPAPI (Windows) ----------
const PS_PROTECT = `$i=[Console]::In.ReadToEnd();Add-Type -AssemblyName System.Security;$b=[Convert]::FromBase64String($i);[Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Protect($b,$null,'CurrentUser'))`;
const PS_UNPROTECT = `$i=[Console]::In.ReadToEnd();Add-Type -AssemblyName System.Security;$b=[Convert]::FromBase64String($i);[Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser'))`;

function useDpapi() {
  return process.platform === 'win32' && process.env.AGENT_HUB_NO_DPAPI !== '1';
}

function protect(json) {
  const raw = Buffer.from(json, 'utf8').toString('base64');
  if (!useDpapi()) return `plain:${raw}`;
  const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', PS_PROTECT], {
    input: raw, windowsHide: true, encoding: 'utf8',
  }).trim();
  return `dpapi:${out}`;
}

function unprotect(blob) {
  const [kind, data] = String(blob).split(':', 2);
  if (kind === 'plain') return Buffer.from(data, 'base64').toString('utf8');
  if (kind === 'dpapi') {
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', PS_UNPROTECT], {
      input: data, windowsHide: true, encoding: 'utf8',
    }).trim();
    return Buffer.from(out, 'base64').toString('utf8');
  }
  throw new Error('unknown secrets format');
}

// ---------- config ----------
export function hasConfig() {
  return existsSync(paths.config);
}

/** Returns { cfg, secrets }. Hub: secrets.stateKey. Node: secrets.nodeKey. Both are Buffers. */
export function loadConfig() {
  if (!hasConfig()) throw new Error(`Нет конфига ${paths.config}. Выполните "agent-hub init" или "agent-hub join <ссылка>".`);
  const file = JSON.parse(readFileSync(paths.config, 'utf8'));
  const cfg = { ...DEFAULTS, ...file.cfg };
  if (cfg.role !== 'hub' && cfg.role !== 'node') throw new Error('Конфиг от старой версии. Выполните "agent-hub init" заново.');
  const s = JSON.parse(unprotect(file.secrets));
  const secrets = {
    stateKey: s.stateKey ? unb64u(s.stateKey) : null,
    nodeKey: s.nodeKey ? unb64u(s.nodeKey) : null,
    tunnelToken: typeof s.tunnelToken === 'string' && s.tunnelToken ? s.tunnelToken : null,
    panelGate: typeof s.panelGate === 'string' && s.panelGate ? s.panelGate : null,
  };
  return { cfg, secrets };
}

export function saveConfig(cfg, secrets) {
  ensureHome();
  const payload = {
    cfg: { ...DEFAULTS, ...cfg, nodeId: cfg.nodeId || randomId(9) },
    secrets: protect(JSON.stringify({
      stateKey: secrets.stateKey ? b64u(secrets.stateKey) : null,
      nodeKey: secrets.nodeKey ? b64u(secrets.nodeKey) : null,
      tunnelToken: secrets.tunnelToken || null,
      panelGate: secrets.panelGate || null,
    })),
  };
  writeSecureFile(paths.config, JSON.stringify(payload, null, 2));
  return payload.cfg;
}

export function updateCfg(patch) {
  const { cfg, secrets } = loadConfig();
  return saveConfig({ ...cfg, ...patch }, secrets);
}

/** Local hook endpoint credentials (readable by hook scripts without DPAPI). */
export function ensureLocalCreds(port) {
  let cur = null;
  if (existsSync(paths.local)) {
    try { cur = JSON.parse(readFileSync(paths.local, 'utf8')); } catch { cur = null; }
  }
  if (!cur?.token || cur.port !== port) {
    cur = { port, token: cur?.token || randomId(32) };
    writeSecureFile(paths.local, JSON.stringify(cur));
  }
  return cur;
}
