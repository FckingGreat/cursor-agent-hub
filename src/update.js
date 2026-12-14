// Self-update from the public GitHub repo (optional token for private forks).
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { ROOT } from './config.js';

export async function updateFromGithub({ repo, token, ref = 'main' }) {
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('Не задан репозиторий (agent-hub set repo owner/name)');
  if (!/^[\w./-]{1,100}$/.test(ref)) throw new Error('Некорректная ветка/тег');
  const api = process.env.AGENT_HUB_GH_API || 'https://api.github.com';
  const res = await fetch(`${api}/repos/${repo}/tarball/${encodeURIComponent(ref)}`, {
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), accept: 'application/vnd.github+json', 'user-agent': 'agent-hub', 'x-github-api-version': '2022-11-28' },
  });
  if (!res.ok) throw new Error(`GitHub ответил ${res.status}. Проверьте имя репозитория и ветку.`);
  const tmp = mkdtempSync(join(os.tmpdir(), 'agent-hub-'));
  try {
    const tgz = join(tmp, 'src.tgz');
    writeFileSync(tgz, Buffer.from(await res.arrayBuffer()));
    execFileSync('tar', ['-xzf', tgz, '-C', tmp], { stdio: 'inherit' });
    const top = readdirSync(tmp).find((n) => n !== 'src.tgz');
    const src = join(tmp, top);
    cpSync(src, ROOT, { recursive: true, force: true, filter: (p) => !/[\\/](node_modules|\.git|test)([\\/]|$)/.test(p) });
    const npmArgs = 'ci --omit=dev --ignore-scripts --no-audit --no-fund';
    if (process.platform === 'win32') execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `npm ${npmArgs}`], { cwd: ROOT, stdio: 'inherit' });
    else execFileSync('npm', npmArgs.split(' '), { cwd: ROOT, stdio: 'inherit' });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
