#!/usr/bin/env node
// Cursor hook -> local agent-hub daemon. Always fails open so Cursor keeps working if the daemon is down.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';

const event = process.argv[2] || 'unknown';
const fallback = event === 'beforeSubmitPrompt' ? { continue: true } : {};
const done = (obj) => {
  process.stdout.write(JSON.stringify(obj ?? fallback));
  process.exit(0);
};

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  let creds;
  try {
    const home = process.env.AGENT_HUB_HOME || join(os.homedir(), '.agent-hub');
    creds = JSON.parse(readFileSync(join(home, 'local.json'), 'utf8'));
  } catch {
    return done(fallback);
  }
  const body = Buffer.from(input || '{}');
  const req = http.request({
    host: '127.0.0.1',
    port: creds.port,
    path: `/hook/${encodeURIComponent(event)}`,
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': body.length, 'x-agent-hub-token': creds.token },
    timeout: event === 'stop' ? 0 : 8000,
  }, (res) => {
    let out = '';
    res.setEncoding('utf8');
    res.on('data', (c) => { out += c; });
    res.on('end', () => {
      try {
        done(res.statusCode === 200 ? JSON.parse(out) : fallback);
      } catch {
        done(fallback);
      }
    });
  });
  req.on('timeout', () => req.destroy());
  req.on('error', () => done(fallback));
  req.end(body);
  return undefined;
});
