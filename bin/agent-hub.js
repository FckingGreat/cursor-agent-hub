#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { join } from 'node:path';
import readline from 'node:readline';
import { DEFAULT_REPO, hasConfig, loadConfig, paths, updateCfg, VERSION } from '../src/config.js';
import { hooksInstalled, installHooks, uninstallHooks } from '../src/hooks-install.js';
import { installService, uninstallService } from '../src/service.js';
import { initHub, joinHub } from '../src/setup.js';
import { updateFromGithub } from '../src/update.js';

const argv = process.argv.slice(2);
const cmd = argv[0];
const flag = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const has = (name) => argv.includes(`--${name}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PID_FILE = join(paths.home, 'daemon.pid');
const CHILD_PID_FILE = join(paths.home, 'daemon-child.pid');

const ok = (...a) => console.log('[ok]', ...a);

function ask(question, { def } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl.question(`${question}${def ? ` [${def}]` : ''}: `, (a) => {
      rl.close();
      resolve(a.trim() || def || '');
    });
  });
}

const yes = async (q, def = true) => has('yes') || /^(y|д|да|yes)?$/i.test(await ask(`${q} (${def ? 'Д/н' : 'д/Н'})`)) === def;

function local(path, body, timeout = 8000) {
  const creds = JSON.parse(readFileSync(paths.local, 'utf8'));
  const data = body ? Buffer.from(JSON.stringify(body)) : null;
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: creds.port, path, method: data ? 'POST' : 'GET',
      headers: { 'x-agent-hub-token': creds.token, ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) },
      timeout,
    }, (res) => {
      let out = '';
      res.on('data', (c) => { out += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: out ? JSON.parse(out) : {} }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => reject(new Error('Демон не запущен. Запустите: agent-hub restart (или agent-hub start в отдельном окне)')));
    req.end(data);
  });
}

async function action(body) {
  const r = await local('/control', body);
  if (r.body.error) throw new Error(r.body.error);
  return r.body;
}

/** Waits until the local daemon answers and (on the hub) reports a panel URL. */
async function waitDaemon(ms = 120_000) {
  const end = Date.now() + ms;
  let last = null;
  while (Date.now() < end) {
    try {
      last = (await local('/status', null, 3000)).body;
      if (last.role !== 'hub' || (last.mode === 'hub' && last.panelUrl)) return last;
    } catch {
      /* not up yet */
    }
    await sleep(1500);
  }
  return last;
}

function installCmd(repo, link) {
  const raw = `https://raw.githubusercontent.com/${repo}/main`;
  return {
    windows: `& ([scriptblock]::Create((irm ${raw}/install.ps1))) -Join '${link}'`,
    unix: `curl -fsSL ${raw}/install.sh | bash -s -- --join '${link}'`,
  };
}

async function postSetup() {
  if (!has('no-hooks') && (await yes('Подключить хуки Cursor (~/.cursor/hooks.json)?'))) ok('Хуки:', installHooks());
  if (!has('no-service') && (await yes('Включить автозапуск демона при входе в систему?'))) {
    stopDaemon();
    ok('Автозапуск:', installService());
    return true;
  }
  console.log('Запустить вручную: agent-hub start');
  return false;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Force-kill a process (and its tree on Windows). Soft kill left orphans holding ports. */
function killPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true });
    } else {
      try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ }
      try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
    }
    return true;
  } catch {
    return false;
  }
}

/** PIDs that currently listen on TCP ports (best-effort). */
function pidsListeningOn(ports) {
  const want = new Set((ports || []).map(Number).filter((p) => p > 0 && p < 65536));
  if (!want.size) return [];
  const found = new Set();
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      for (const line of out.split(/\r?\n/)) {
        if (!/LISTENING/i.test(line)) continue;
        const m = /:(\d+)\s+.*LISTENING\s+(\d+)\s*$/i.exec(line.trim());
        if (!m) continue;
        const port = Number(m[1]);
        const pid = Number(m[2]);
        if (want.has(port) && pid > 0 && pid !== process.pid) found.add(pid);
      }
    } else {
      for (const port of want) {
        try {
          const out = execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], {
            encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
          });
          for (const part of out.split(/\s+/)) {
            const pid = Number(part);
            if (pid > 0 && pid !== process.pid) found.add(pid);
          }
        } catch { /* lsof missing or nothing listening */ }
      }
    }
  } catch { /* ignore */ }
  return [...found];
}

function configuredPorts() {
  const ports = new Set();
  try {
    if (existsSync(paths.local)) {
      const j = JSON.parse(readFileSync(paths.local, 'utf8'));
      if (j?.port) ports.add(Number(j.port));
    }
  } catch { /* ignore */ }
  try {
    if (hasConfig()) {
      const { cfg } = loadConfig();
      for (const p of [cfg.localPort, cfg.hubPort, cfg.gatewayPort]) if (p) ports.add(Number(p));
    }
  } catch { /* ignore */ }
  if (!ports.size) ports.add(47821);
  return [...ports];
}

async function waitPortsFree(ports, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!pidsListeningOn(ports).length) return true;
    await sleep(200);
  }
  return !pidsListeningOn(ports).length;
}

function stopDaemon() {
  let stopped = false;
  for (const f of [PID_FILE, CHILD_PID_FILE]) {
    if (!existsSync(f)) continue;
    const pid = Number(readFileSync(f, 'utf8'));
    if (killPid(pid)) stopped = true;
    rmSync(f, { force: true });
  }
  // Reclaim ports even if pid files were stale/missing (the usual Windows EADDRINUSE mess)
  for (const pid of pidsListeningOn(configuredPorts())) {
    if (killPid(pid)) stopped = true;
  }
  return stopped;
}

/** Detached Windows/Linux start when Task Scheduler / service is missing or broken. */
function spawnDetachedDaemon() {
  const child = spawn(process.execPath, [process.argv[1], 'start', '--supervise'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: process.env,
  });
  child.unref();
  writeFileSync(PID_FILE, String(child.pid));
  return child.pid;
}

async function startViaServiceOrSpawn() {
  if (process.platform === 'win32') {
    try {
      execFileSync('schtasks', ['/Run', '/TN', 'AgentHub'], { stdio: 'ignore', windowsHide: true });
      return 'task';
    } catch {
      spawnDetachedDaemon();
      return 'spawn';
    }
  }
  if (process.platform === 'darwin') {
    try {
      execFileSync('launchctl', ['kickstart', '-k', `gui/${os.userInfo().uid}/com.agent-hub.daemon`], { stdio: 'ignore' });
      return 'launchd';
    } catch {
      spawnDetachedDaemon();
      return 'spawn';
    }
  }
  try {
    execFileSync('systemctl', ['--user', 'restart', 'agent-hub.service'], { stdio: 'ignore' });
    return 'systemd';
  } catch {
    spawnDetachedDaemon();
    return 'spawn';
  }
}

function printKeyBlock(key, url, links = []) {
  console.log('');
  console.log('==================== AGENT HUB ====================');
  console.log('Ключ доступа к панели (показывается один раз, сохраните его):');
  console.log('');
  console.log(`    ${key}`);
  console.log('');
  if (url) console.log(`Панель: ${url}`);
  if (links?.length) {
    console.log('');
    console.log('Секретные ссылки (без них с сети панель не открывается):');
    for (const l of links) console.log(`    ${l}`);
  }
  console.log('===================================================');
}

const commands = {
  async init() {
    const nodeName = flag('name') || (has('yes') ? os.hostname() : await ask('Имя этой машины', { def: os.hostname() }));
    const cfg = {};
    if (flag('tunnel')) cfg.tunnel = flag('tunnel');
    if (flag('hub-port')) cfg.hubPort = Number(flag('hub-port'));
    if (flag('local-port')) cfg.localPort = Number(flag('local-port'));
    if (flag('gateway-port')) cfg.gatewayPort = Number(flag('gateway-port'));
    if (flag('telegram-api')) cfg.telegramApiBase = flag('telegram-api');
    if (has('force')) stopDaemon();
    const network = { publicHost: flag('public-host') || null, publicUrl: flag('public-url') || null };
    const { key } = initHub({ nodeName, repo: flag('repo') || process.env.AGENT_HUB_REPO || DEFAULT_REPO, force: has('force'), cfg, network });
    ok(`Хаб создан на машине "${nodeName}"`);
    const started = await postSetup();
    let url = null;
    if (started) {
      console.log('Жду запуска хаба и публичного адреса (до 2 минут)...');
      url = (await waitDaemon())?.panelUrl || null;
    }
    if (has('json')) console.log(JSON.stringify({ key, panelUrl: url }));
    else printKeyBlock(key, url);
    if (!url) console.log('Адрес панели появится после запуска демона: agent-hub url');
    console.log('Подключить другие машины: Панель -> Агенты -> "Подключить агента", или: agent-hub link');
  },

  async join() {
    const link = argv[1] && !argv[1].startsWith('--') ? argv[1] : await ask('Ссылка подключения из панели (ahl1...)');
    const nodeName = flag('name') || (has('yes') ? os.hostname() : await ask('Имя этой машины в панели', { def: os.hostname() }));
    if (has('force')) stopDaemon();
    const cfg = await joinHub({
      link, nodeName, repo: flag('repo') || process.env.AGENT_HUB_REPO || undefined, force: has('force'),
      cfg: flag('local-port') ? { localPort: Number(flag('local-port')) } : {},
    });
    ok(`Машина "${cfg.nodeName}" подключена к хабу "${cfg.hubName}"`);
    const started = await postSetup();
    if (started) {
      const st = await waitDaemon(30_000);
      if (st?.mode === 'connected') ok('Агент в сети, он уже виден в панели');
      else console.log(`Состояние: ${st?.mode || 'неизвестно'}. Проверить: agent-hub status`);
    }
  },

  async start() {
    writeFileSync(has('child') ? CHILD_PID_FILE : PID_FILE, String(process.pid));
    if (has('supervise')) return supervise();
    const { Daemon } = await import('../src/daemon.js');
    const d = new Daemon();
    const stop = () => process.exit(0);
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    try {
      await d.run();
    } catch (e) {
      if (!/EADDRINUSE/i.test(e.message || '')) throw e;
      // Stale process still holds the port after a bad restart — reclaim and retry once
      stopDaemon();
      await waitPortsFree(configuredPorts(), 10_000);
      const d2 = new Daemon();
      await d2.run();
    }
    return undefined;
  },

  /** npm start: create the hub on first run, then run the daemon in this window and print the panel address. */
  async up() {
    let firstKey = null;
    if (!hasConfig()) {
      const nodeName = flag('name') || os.hostname();
      const cfg = flag('tunnel') ? { tunnel: flag('tunnel') } : {};
      firstKey = initHub({ nodeName, repo: process.env.AGENT_HUB_REPO || DEFAULT_REPO, cfg, network: { publicHost: null, publicUrl: null } }).key;
      ok(`Хаб создан на машине "${nodeName}"`);
      if (!has('no-hooks')) ok('Хуки Cursor:', installHooks());
    } else {
      try {
        const st = (await local('/status', null, 2000)).body;
        console.log(st.role === 'hub' ? `Хаб уже запущен. Панель: ${st.panelUrl || '(ещё запускается)'}` : `Агент уже запущен, состояние: ${st.mode}`);
        return;
      } catch {
        /* not running: start below */
      }
    }
    writeFileSync(PID_FILE, String(process.pid));
    const { Daemon } = await import('../src/daemon.js');
    const stop = () => process.exit(0);
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    waitDaemon().then((st) => {
      if (st?.role !== 'hub') return console.log(`\nАгент запущен, состояние: ${st?.mode || 'неизвестно'}. Остановить: Ctrl+C`);
      if (firstKey) printKeyBlock(firstKey, st.panelUrl, st.panelLinks);
      else {
        console.log(`\nПанель: ${st.panelUrl || '(адрес ещё не готов: agent-hub url)'}`);
        if (st.panelLinks?.length) {
          console.log('Секретные ссылки:');
          for (const l of st.panelLinks) console.log(`  ${l}`);
        }
      }
      console.log('Хаб работает, пока открыто это окно (Ctrl+C - остановить). Автозапуск: agent-hub service install');
      return undefined;
    });
    await new Daemon().run();
  },

  async stop() {
    try {
      if (process.platform === 'win32') execFileSync('schtasks', ['/End', '/TN', 'AgentHub'], { stdio: 'ignore', windowsHide: true });
      else if (process.platform === 'darwin') execFileSync('launchctl', ['unload', join(os.homedir(), 'Library', 'LaunchAgents', 'com.agent-hub.daemon.plist')], { stdio: 'ignore' });
      else execFileSync('systemctl', ['--user', 'stop', 'agent-hub.service'], { stdio: 'ignore' });
    } catch {
      /* service not installed */
    }
    const killed = stopDaemon();
    await waitPortsFree(configuredPorts(), 5000);
    ok(killed ? 'Демон остановлен' : 'Демон остановлен или не был запущен');
    if (has('tunnel')) {
      const { killPersistentTunnel } = await import('../src/hub/tunnel.js');
      killPersistentTunnel();
      ok('Туннель остановлен (адрес панели изменится при следующем запуске)');
    }
  },

  async restart() {
    try {
      if (process.platform === 'win32') execFileSync('schtasks', ['/End', '/TN', 'AgentHub'], { stdio: 'ignore', windowsHide: true });
      else if (process.platform === 'darwin') execFileSync('launchctl', ['unload', join(os.homedir(), 'Library', 'LaunchAgents', 'com.agent-hub.daemon.plist')], { stdio: 'ignore' });
      else execFileSync('systemctl', ['--user', 'stop', 'agent-hub.service'], { stdio: 'ignore' });
    } catch { /* no service */ }
    stopDaemon();
    const ports = configuredPorts();
    if (!(await waitPortsFree(ports, 10_000))) {
      // Last resort: kill whoever still sits on our ports
      for (const pid of pidsListeningOn(ports)) killPid(pid);
      await waitPortsFree(ports, 5000);
    }
    const via = await startViaServiceOrSpawn();
    const st = await waitDaemon(45_000);
    if (!st) {
      throw new Error(
        `Демон не поднялся после restart (через ${via}). Порт занят? Проверьте: netstat -ano | findstr :47821`
        + (process.platform === 'win32' ? ' и taskkill /F /PID <pid>' : ''),
      );
    }
    ok(`Демон перезапущен (${via})`);
    if (st.role === 'hub' && st.panelUrl) console.log(`Панель: ${st.panelUrl}`);
    else if (st.role === 'hub') console.log('Панель ещё поднимается — через пару секунд: agent-hub url');
    else console.log(`Режим: ${st.mode || st.role}`);
  },

  async status() {
    if (!hasConfig()) return console.log('Не настроено. Хаб: agent-hub init. Агент: agent-hub join <ссылка>');
    const r = await local('/status');
    console.log(JSON.stringify(r.body, null, 2));
    return undefined;
  },

  async url() {
    const st = (await local('/status')).body;
    if (st.role !== 'hub') {
      console.log(`Эта машина - агент хаба "${st.hubName}". Состояние: ${st.mode}`);
      return;
    }
    console.log(`Панель: ${st.panelUrl || '(ещё запускается)'}`);
    if (st.panelLinks?.length) {
      console.log('Секретные ссылки:');
      for (const l of st.panelLinks) console.log(`  ${l}`);
    }
    console.log(`Порты: панель ${st.hubPort || 47822}, агенты ${st.endpoints?.find((e) => /:47823|:/.test(e)) || st.gatewayPort || 47823}`);
    console.log(`Адреса для агентов: ${(st.endpoints || []).join(', ')}`);
  },

  async 'sync-chats'() {
    const r = await action({ action: 'sync-chats' });
    ok(`Импорт чатов: ${r.count ?? '?'} (полная история Cursor / Grok Build)`);
  },

  async link() {
    const uses = flag('uses');
    const out = await action({
      action: 'link',
      folder: flag('folder') || null,
      maxUses: uses === 'unlimited' ? 0 : Number(uses || 1),
      ttlHours: Number(flag('hours') || 24),
      label: flag('label') || '',
    });
    const { cfg } = loadConfig();
    const c = installCmd(cfg.repo || DEFAULT_REPO, out.link);
    if (has('json')) return console.log(JSON.stringify({ ...out, install: c }));
    console.log('\nСсылка подключения (секрет, не публикуйте):\n');
    console.log(out.link);
    console.log(`\nДействует до ${new Date(out.exp).toLocaleString('ru-RU')}.`);
    console.log('\nНа другой машине, где Agent Hub ещё не установлен:');
    console.log(`  Windows (PowerShell): ${c.windows}`);
    console.log(`  Linux / macOS:        ${c.unix}`);
    console.log('\nЕсли уже установлен:  agent-hub join <ссылка>');
    return undefined;
  },

  async 'reset-key'() {
    let key;
    try {
      key = (await action({ action: 'reset-key' })).key;
    } catch (e) {
      if (!/Демон не запущен/.test(e.message)) throw e;
      const { cfg, secrets } = loadConfig();
      if (cfg.role !== 'hub') throw new Error('Эта машина не хаб');
      const { readState, writeState } = await import('../src/hub/state.js');
      const { newAccessKey } = await import('../src/hub/auth.js');
      const st = readState(secrets.stateKey);
      const n = newAccessKey();
      key = n.key;
      Object.assign(st, { admin: n.admin, sessions: {}, devices: {}, locked: false, failStreak: 0 });
      writeState(secrets.stateKey, st);
    }
    console.log('Все сессии и запомненные устройства сброшены.');
    printKeyBlock(key, null);
  },

  async unlock() {
    await action({ action: 'unlock' });
    ok('Панель разблокирована');
  },

  async telegram() {
    if (argv[1] !== 'approve' || !['on', 'off'].includes(argv[2])) throw new Error('Использование: agent-hub telegram approve on|off');
    await action({ action: 'telegram-approve', value: argv[2] === 'on' });
    ok(`Подтверждение входа в Telegram: ${argv[2] === 'on' ? 'включено' : 'выключено'}`);
  },

  async pause() {
    await local('/control', { paused: true });
    ok('Агент на паузе: хуки ничего не отправляют и не принимают');
  },
  async resume() {
    await local('/control', { paused: false });
    ok('Агент снова активен');
  },
  async readonly() {
    const on = argv[1] !== 'off';
    await local('/control', { readOnly: on });
    ok(on ? 'Режим «только чтение»: сообщения из панели этой машине не доставляются' : 'Режим «только чтение» выключен');
  },

  async progress() {
    const text = argv.slice(1).join(' ').trim();
    if (!text) throw new Error('Использование: agent-hub progress "текст"');
    const r = await local('/progress', { cwd: process.cwd(), text });
    if (r.status !== 200) console.log('Нет активного чата для этой папки (событие не отправлено).');
  },

  async hooks() {
    if (argv[1] === 'uninstall') ok('Хуки удалены:', uninstallHooks());
    else ok('Хуки установлены:', installHooks());
  },

  async service() {
    if (argv[1] === 'uninstall') {
      uninstallService();
      stopDaemon();
      ok('Автозапуск отключён');
    } else {
      stopDaemon();
      ok('Автозапуск:', installService());
    }
  },

  async uninstall() {
    try { uninstallService(); } catch { /* not installed */ }
    stopDaemon();
    ok('Хуки удалены:', uninstallHooks());
    const { killPersistentTunnel } = await import('../src/hub/tunnel.js');
    killPersistentTunnel();
    if (has('purge')) {
      rmSync(paths.home, { recursive: true, force: true });
      ok(`Данные удалены: ${paths.home}`);
    } else console.log(`Данные оставлены в ${paths.home} (удалить: agent-hub uninstall --purge)`);
  },

  async update() {
    const { cfg } = loadConfig();
    await updateFromGithub({ repo: flag('repo') || cfg.repo || DEFAULT_REPO, token: process.env.AGENT_HUB_GH_TOKEN, ref: flag('ref') || 'main' });
    // Refresh Cursor hooks so new events (e.g. afterAgentThought) appear without a manual reinstall
    if (hooksInstalled()) ok('Хуки Cursor обновлены:', installHooks());
    ok('Обновлено. Перезапуск: agent-hub restart');
  },

  async set() {
    const allowed = ['nodeName', 'localPort', 'hubPort', 'gatewayPort', 'tunnel', 'repo', 'telegramApiBase', 'cloudflaredPath'];
    const [, key, value] = argv;
    if (!allowed.includes(key)) throw new Error(`Можно менять: ${allowed.join(', ')}`);
    if (key === 'tunnel') {
      const { normalizeTunnelMode } = await import('../src/hub/tunnel.js');
      const mode = normalizeTunnelMode(value);
      updateCfg({ tunnel: mode });
      ok(`tunnel = ${mode}. Применится после: agent-hub restart`);
      if (mode === 'named') console.log('Для named нужен токен: agent-hub tunnel named --token <TOKEN> --url https://ваш.домен');
      if (mode === 'quick') console.log('Внимание: quick (trycloudflare) меняет домен после перезагрузки машины. Для постоянства используйте named или publicHost.');
      return;
    }
    updateCfg({ [key]: /Port$/.test(key) ? Number(value) : value });
    ok(`${key} = ${value}. Применится после: agent-hub restart`);
  },

  async tunnel() {
    const modeArg = argv[1];
    const { normalizeTunnelMode } = await import('../src/hub/tunnel.js');
    const { loadConfig, saveConfig } = await import('../src/config.js');
    const mode = normalizeTunnelMode(modeArg || flag('mode') || 'named');
    const { cfg, secrets } = loadConfig();
    if (cfg.role !== 'hub') throw new Error('Команда tunnel только на машине хаба');
    cfg.tunnel = mode;
    if (has('clear-token')) secrets.tunnelToken = null;
    const token = flag('token');
    if (token) secrets.tunnelToken = token;
    const url = flag('url');
    if (url) {
      if (!/^https:\/\/[A-Za-z0-9.-]+(?::\d{2,5})?\/?$/.test(url)) throw new Error('--url должен быть https://домен');
    }
    saveConfig(cfg, secrets);
    if (url) {
      const clean = url.replace(/\/$/, '');
      try {
        await action({ action: 'network', publicUrl: clean, publicHost: null });
      } catch {
        if (secrets.stateKey) {
          const { readState, writeState } = await import('../src/hub/state.js');
          const st = readState(secrets.stateKey);
          if (!st) throw new Error('Не удалось прочитать hub-state.bin');
          st.settings.network = { ...(st.settings.network || {}), publicUrl: clean, publicHost: st.settings.network?.publicHost || null };
          writeState(secrets.stateKey, st);
          ok(`HTTPS-адрес записан в state: ${clean}`);
        }
      }
    }
    ok(`Туннель: ${mode}${secrets.tunnelToken ? ' (token сохранён)' : ''}${url ? `, url ${url.replace(/\/$/, '')}` : ''}`);
    if (mode === 'named' && !secrets.tunnelToken) console.log('Нужен --token из Cloudflare Zero Trust -> Networks -> Tunnels');
    if (mode === 'named' && !url && !cfg.publicUrl) console.log('Нужен --url https://ваш.домен (маршрут туннеля на 127.0.0.1:47822)');
    console.log('Применить: agent-hub restart');
  },

  async logs() {
    const f = join(paths.logs, 'daemon.log');
    if (existsSync(f)) console.log(readFileSync(f, 'utf8').split('\n').slice(-80).join('\n'));
  },

  help() {
    console.log(`agent-hub ${VERSION}

Хаб (одна машина):
  up [--name N] [--no-hooks]         (npm start) создать хаб при первом запуске и запустить в этом окне
  init [--name N] [--yes] [--json]   сделать эту машину хабом, выдать ключ доступа
  url                                адрес панели и адреса для агентов
  link [--folder имя|new] [--uses N|unlimited] [--hours H] [--label текст]
                                     ссылка подключения для другой машины
  reset-key                          выпустить новый ключ доступа (старый перестанет работать)
  unlock                             снять блокировку панели после неудачных входов
  telegram approve on|off            подтверждение входа с новых устройств в Telegram

Агент (любая другая машина):
  join <ссылка> [--name N] [--yes]   подключить машину к хабу

Общие:
  status                             состояние демона
  start | stop | restart             демон в текущем окне / остановка / перезапуск
  pause | resume                     приостановить / возобновить отправку событий
  readonly on|off                    не принимать сообщения из панели
  progress "текст"                   отчёт о прогрессе от агента Cursor
  hooks install|uninstall            хуки Cursor
  service install|uninstall          автозапуск
  update [--ref main]                обновиться из GitHub
  set <ключ> <значение>              изменить настройку
  tunnel named --token T --url https://hub.example.com
                                     постоянный Cloudflare Tunnel (рекомендуется)
  tunnel none | tunnel quick         без туннеля | временный trycloudflare (домен плывёт)
  sync-chats                         заново подтянуть все чаты Cursor / Grok Build
  logs                               последние строки лога
  uninstall [--purge]                удалить автозапуск, хуки (и данные)

Порты по умолчанию: панель 47822, шлюз агентов 47823 (не 80). Смена: --hub-port / agent-hub set hubPort N`);
  },
};

/** Keeps the daemon alive on systems without a service manager restart policy (Windows). */
async function supervise() {
  let backoff = 1000;
  for (;;) {
    const started = Date.now();
    writeFileSync(PID_FILE, String(process.pid));
    const child = spawn(process.execPath, [process.argv[1], 'start', '--child'], {
      stdio: 'ignore',
      windowsHide: true,
      env: process.env,
    });
    const code = await new Promise((r) => child.on('exit', r));
    const lived = Date.now() - started;
    if (lived < 5000 && code) {
      try {
        const { log } = await import('../src/log.js');
        log.error(`daemon child exited after ${lived}ms with code ${code}`);
      } catch { /* ignore */ }
    }
    if (Date.now() - started > 60_000) backoff = 1000;
    await sleep(backoff);
    backoff = Math.min(backoff * 2, 60_000);
    if (code === 0 && !existsSync(PID_FILE)) return;
  }
}

const fn = commands[cmd] || commands.help;
Promise.resolve(fn()).catch((e) => {
  console.error(`[error] ${e.message}`);
  process.exit(1);
});
