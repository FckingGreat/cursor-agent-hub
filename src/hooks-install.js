import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { ROOT } from './config.js';

const MARK = 'hub-hook.js';
export const HOOK_EVENTS = {
  sessionStart: { timeout: 10 },
  beforeSubmitPrompt: { timeout: 10 },
  afterAgentThought: { timeout: 10 },
  afterAgentResponse: { timeout: 10 },
  afterShellExecution: { timeout: 10 },
  afterFileEdit: { timeout: 10 },
  preToolUse: { timeout: 10 },
  postToolUse: { timeout: 10 },
  stop: { timeout: 14700, loop_limit: 100 },
  sessionEnd: { timeout: 10 },
};

/** True if our hub-hook entries are already in ~/.cursor/hooks.json */
export function hooksInstalled() {
  try {
    const cfg = read();
    return Object.values(cfg.hooks || {}).some((list) => (list || []).some((h) => String(h.command || '').includes(MARK)));
  } catch {
    return false;
  }
}

const cursorDir = () => join(os.homedir(), '.cursor');
const hooksFile = () => join(cursorDir(), 'hooks.json');
const q = (p) => `"${p.replace(/\\/g, '/')}"`;

function read() {
  if (!existsSync(hooksFile())) return { version: 1, hooks: {} };
  const j = JSON.parse(readFileSync(hooksFile(), 'utf8'));
  return { version: j.version || 1, ...j, hooks: j.hooks || {} };
}

function strip(cfg) {
  for (const [ev, list] of Object.entries(cfg.hooks)) {
    cfg.hooks[ev] = (list || []).filter((h) => !String(h.command || '').includes(MARK));
    if (!cfg.hooks[ev].length) delete cfg.hooks[ev];
  }
  return cfg;
}

export function installHooks() {
  mkdirSync(cursorDir(), { recursive: true });
  if (existsSync(hooksFile())) copyFileSync(hooksFile(), `${hooksFile()}.bak-${Date.now()}`);
  const cfg = strip(read());
  const script = join(ROOT, 'hooks', MARK);
  for (const [ev, opts] of Object.entries(HOOK_EVENTS)) {
    (cfg.hooks[ev] ||= []).push({ command: `${q(process.execPath)} ${q(script)} ${ev}`, ...opts });
  }
  writeFileSync(hooksFile(), `${JSON.stringify(cfg, null, 2)}\n`);
  return hooksFile();
}

export function uninstallHooks() {
  if (!existsSync(hooksFile())) return null;
  copyFileSync(hooksFile(), `${hooksFile()}.bak-${Date.now()}`);
  writeFileSync(hooksFile(), `${JSON.stringify(strip(read()), null, 2)}\n`);
  return hooksFile();
}
