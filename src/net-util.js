import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { log } from './log.js';

/** Non-internal IPv4 addresses on this machine. */
export function lanIPv4() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces() || {})) {
    for (const n of list || []) {
      const fam = n.family === 'IPv4' || n.family === 4;
      if (fam && !n.internal && n.address) out.push(n.address);
    }
  }
  return [...new Set(out)];
}

/** Best LAN address for printing / publicHost default (prefer private ranges). */
export function primaryLanIP() {
  const all = lanIPv4();
  const priv = all.find((ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip));
  return priv || all[0] || null;
}

/** Open hub/gateway ports in the OS firewall (best-effort). Never touches 80. */
export function openFirewallPorts(ports) {
  const list = [...new Set((ports || []).filter((p) => Number.isInteger(p) && p > 0 && p < 65536 && p !== 80))];
  if (!list.length) return;
  try {
    if (process.platform === 'win32') {
      for (const port of list) {
        const name = 'Agent Hub ' + port;
        try {
          execFileSync('netsh', ['advfirewall', 'firewall', 'delete', 'rule', 'name=' + name], { stdio: 'ignore', windowsHide: true });
        } catch { /* no prior rule */ }
        execFileSync('netsh', [
          'advfirewall', 'firewall', 'add', 'rule', 'name=' + name, 'dir=in', 'action=allow',
          'protocol=TCP', 'localport=' + String(port), 'profile=any',
        ], { stdio: 'ignore', windowsHide: true });
      }
      log.info('firewall: allowed TCP', list.join(', '));
    } else if (process.platform === 'linux') {
      for (const port of list) {
        try {
          execFileSync('firewall-cmd', ['--permanent', '--add-port=' + port + '/tcp'], { stdio: 'ignore' });
        } catch {
          try {
            execFileSync('ufw', ['allow', port + '/tcp'], { stdio: 'ignore' });
          } catch { /* no firewall tool */ }
        }
      }
    }
  } catch (e) {
    log.warn('firewall rule failed', e.message);
  }
}
