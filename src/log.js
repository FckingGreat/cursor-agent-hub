import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { paths } from './config.js';

const MAX = 5 * 1024 * 1024;
const SECRETISH = /(bot\d{6,}:[A-Za-z0-9_-]{30,})|(\d{8,10}:[A-Za-z0-9_-]{35})/g;

function file() {
  return join(paths.logs, 'daemon.log');
}

function write(level, args) {
  const line = `${new Date().toISOString()} [${level}] ${args
    .map((a) => (a instanceof Error ? a.stack || a.message : typeof a === 'string' ? a : JSON.stringify(a)))
    .join(' ')}`.replace(SECRETISH, '[redacted]');
  (level === 'error' ? console.error : console.log)(line);
  try {
    mkdirSync(paths.logs, { recursive: true });
    const f = file();
    if (existsSync(f) && statSync(f).size > MAX) renameSync(f, `${f}.1`);
    appendFileSync(f, `${line}\n`);
  } catch {
    /* ignore */
  }
}

export const log = {
  info: (...a) => write('info', a),
  warn: (...a) => write('warn', a),
  error: (...a) => write('error', a),
  debug: (...a) => process.env.AGENT_HUB_DEBUG && write('debug', a),
};
