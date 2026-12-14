// Local playground: a hub plus two machines joined by link, demo chats, mock Telegram.
// Usage: node test/dev.js   then open http://127.0.0.1:47952 and log in with the printed key.
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockTelegram } from './mock-telegram.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TMP = join(ROOT, 'test', '.tmp', 'dev');
const CLI = join(ROOT, 'bin', 'agent-hub.js');
const M = {
  A: { home: join(TMP, 'hub'), local: 47951, hub: 47952, gw: 47953 },
  B: { home: join(TMP, 'b'), local: 47961, name: 'prod-server-01' },
  C: { home: join(TMP, 'c'), local: 47971, name: 'gpu-box' },
};
const envFor = (n) => ({ ...process.env, AGENT_HUB_NO_DPAPI: '1', AGENT_HUB_HOME: n.home });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cli = (n, args) => new Promise((resolve, reject) => {
  const p = spawn(process.execPath, [CLI, ...args], { env: envFor(n) });
  let out = '';
  p.stdout.on('data', (c) => { out += c; });
  p.stderr.on('data', (c) => { out += c; });
  p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`${args[0]}: ${out}`))));
});
const hook = (n, event, payload) => new Promise((resolve) => {
  const p = spawn(process.execPath, [join(ROOT, 'hooks', 'hub-hook.js'), event], { env: envFor(n) });
  p.on('close', resolve);
  p.stdin.end(JSON.stringify(payload));
});
const daemons = [];
const start = (n) => daemons.push(spawn(process.execPath, [CLI, 'start'], { env: envFor(n), stdio: 'inherit' }));
process.on('SIGINT', () => { daemons.forEach((d) => d.kill()); process.exit(0); });

rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
const tg = await startMockTelegram({ autoApprove: true });
const out = await cli(M.A, ['init', '--name', 'workstation', '--yes', '--json', '--no-hooks', '--no-service', '--tunnel', 'none',
  '--hub-port', String(M.A.hub), '--local-port', String(M.A.local), '--gateway-port', String(M.A.gw), '--telegram-api', tg.url]);
const KEY = JSON.parse(out.trim().split('\n').find((l) => l.startsWith('{'))).key;
writeFileSync(join(TMP, 'dev-key.txt'), KEY);

// Two weeks of synthetic activity so the overview charts have something to show.
Object.assign(process.env, envFor(M.A));
const { loadConfig } = await import('../src/config.js');
const { readState, writeState } = await import('../src/hub/state.js');
const { sha256 } = await import('../src/crypto.js');
const hubWs = ['C:/work/demo-shop', 'C:/work/telegram-bot'];
{
  const { cfg, secrets } = loadConfig();
  const st = readState(secrets.stateKey);
  const now = Math.floor(Date.now() / 3600_000);
  const pids = hubWs.map((ws) => sha256(`${cfg.nodeId}|${ws}`).slice(0, 16));
  st.stats = { hours: {}, proj: {} };
  for (let h = now - 24 * 14; h <= now; h++) {
    const hour = new Date(h * 3600_000).getHours();
    const day = 0.4 + 0.6 * Math.abs(Math.sin(h / 37));
    const base = hour >= 9 && hour <= 23 ? Math.sin(((hour - 9) / 14) * Math.PI) * 28 * day : Math.random() * 2;
    const total = Math.round(base + Math.random() * 6);
    if (!total) continue;
    const talk = Math.round(total * (0.25 + Math.random() * 0.2));
    st.stats.hours[h] = [total, talk, total - talk];
    if (h > now - 48) pids.forEach((pid, i) => { (st.stats.proj[pid] ||= {})[h] = Math.round(total * (i ? 0.35 : 0.65)); });
  }
  writeState(secrets.stateKey, st);
}
start(M.A);
await sleep(5000);

for (const n of [M.B, M.C]) {
  const l = JSON.parse((await cli(M.A, ['link', '--folder', 'new', '--uses', '1', '--label', n.name, '--json'])).trim().split('\n').pop());
  await cli(n, ['join', l.link, '--name', n.name, '--yes', '--no-hooks', '--no-service', '--local-port', String(n.local)]);
  start(n);
}
await sleep(6000);

const longMd = `Страница оплаты готова.

## Что сделано
- Добавил компонент \`CheckoutForm\` в \`src/components/CheckoutForm.tsx\`
- Подключил **Stripe** через серверный эндпоинт
- Написал тесты (12 шт.)

\`\`\`ts
export async function createPayment(amount: number, currency = 'usd') {
  const res = await fetch('/api/pay', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ amount, currency }),
  });
  if (!res.ok) throw new Error(\`Payment failed: \${res.status}\`);
  return res.json();
}
\`\`\`

| Шаг | Статус |
|-----|--------|
| UI | готово |
| API | готово |
| Тесты | 11 из 12 |

> Проверка XSS: <img src=x onerror=alert(1)> <script>alert('xss')</script> [ссылка](javascript:alert(1))

Осталось: настроить вебхуки.`;

const a1 = { conversation_id: 'c-1', workspace_roots: [hubWs[0]], model: 'claude-opus' };
const a2 = { conversation_id: 'c-2', workspace_roots: [hubWs[1]], model: 'gpt-5' };
const a3 = { conversation_id: 'c-3', workspace_roots: [hubWs[0]], model: 'claude-sonnet' };
await hook(M.A, 'sessionStart', a1);
await hook(M.A, 'beforeSubmitPrompt', { ...a1, prompt: 'Сделай страницу оплаты со Stripe и тестами' });
await hook(M.A, 'afterShellExecution', { ...a1, command: 'npm install stripe @stripe/react-stripe-js', output: 'added 4 packages in 3s', exit_code: 0, duration: 3120 });
await hook(M.A, 'afterFileEdit', { ...a1, file_path: 'src/components/CheckoutForm.tsx', edits: [{ old_string: "import React from 'react';\n\nexport function Checkout() {\n  return null;\n}", new_string: "import React from 'react';\nimport { CardElement } from '@stripe/react-stripe-js';\n\nexport function Checkout() {\n  return <CardElement />;\n}" }] });
await hook(M.A, 'postToolUse', { ...a1, tool_name: 'Grep', tool_input: { pattern: 'stripe', path: 'src' }, tool_output: 'src/api/pay.ts:3: import Stripe from "stripe"' });
await hook(M.A, 'afterShellExecution', { ...a1, command: 'npm test', output: 'FAIL src/pay.test.ts\n  x rejects negative amounts (12 ms)\n\nTests: 1 failed, 11 passed', exit_code: 1, duration: 8400 });
await hook(M.A, 'afterAgentResponse', { ...a1, text: longMd });
await hook(M.A, 'sessionStart', a2);
await hook(M.A, 'beforeSubmitPrompt', { ...a2, prompt: 'Добавь команду /stats в бота и кэширование' });
await hook(M.A, 'afterAgentResponse', { ...a2, text: 'Начинаю: сначала изучу структуру хендлеров.' });
await hook(M.A, 'beforeSubmitPrompt', { ...a3, prompt: 'Отрефактори модуль корзины' });
await hook(M.A, 'afterAgentResponse', { ...a3, text: 'Рефакторинг завершён, см. `src/cart/*`.' });
await hook(M.A, 'stop', { ...a3, status: 'completed' });

const b1 = { conversation_id: 'b-1', workspace_roots: ['/srv/api-gateway'], model: 'claude-opus' };
const b2 = { conversation_id: 'b-2', workspace_roots: ['/srv/billing'], model: 'gpt-5' };
await hook(M.B, 'beforeSubmitPrompt', { ...b1, prompt: 'Подними rate limit до 200 rps и добавь метрики' });
await hook(M.B, 'afterShellExecution', { ...b1, command: 'docker compose up -d gateway', output: 'Container gateway  Started', exit_code: 0, duration: 2100 });
await hook(M.B, 'afterAgentResponse', { ...b1, text: 'Лимит поднят, метрики в `/metrics`. Перезапустить прод?' });
await hook(M.B, 'beforeSubmitPrompt', { ...b2, prompt: 'Почини двойное списание в инвойсах' });
await hook(M.B, 'afterAgentResponse', { ...b2, text: 'Нашёл гонку в `charge()`. Исправляю.' });
const c1 = { conversation_id: 'g-1', workspace_roots: ['/home/ml/finetune'], model: 'claude-sonnet' };
await hook(M.C, 'beforeSubmitPrompt', { ...c1, prompt: 'Запусти обучение на новом датасете' });
await hook(M.C, 'afterAgentResponse', { ...c1, text: 'Эпоха 3 из 10, loss 0.412.' });
await cli(M.A, ['progress', 'Шаг 3 из 5: подключаю кэш Redis']).catch(() => {});

console.log(`\n=== DEV PANEL: http://127.0.0.1:${M.A.hub}\n=== KEY: ${KEY}\n`);
