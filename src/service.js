// Autostart of the daemon at user login: Task Scheduler (Windows), systemd --user (Linux), launchd (macOS).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { HOME, ROOT } from './config.js';

const CLI = join(ROOT, 'bin', 'agent-hub.js');
const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit', windowsHide: true });

export function installService() {
  if (process.platform === 'win32') {
    const vbs = join(HOME, 'start-hidden.vbs');
    const env = process.env.AGENT_HUB_HOME ? `CreateObject("WScript.Shell").Environment("PROCESS")("AGENT_HUB_HOME") = "${HOME}"\r\n` : '';
    writeFileSync(vbs, `${env}CreateObject("WScript.Shell").Run """${process.execPath}"" ""${CLI}"" start --supervise", 0, False\r\n`);
    run('schtasks', ['/Create', '/F', '/SC', 'ONLOGON', '/RL', 'LIMITED', '/TN', 'AgentHub', '/TR', `wscript.exe "${vbs}"`]);
    run('schtasks', ['/Run', '/TN', 'AgentHub']);
    return 'Windows Task Scheduler: AgentHub';
  }
  if (process.platform === 'darwin') {
    const dir = join(os.homedir(), 'Library', 'LaunchAgents');
    mkdirSync(dir, { recursive: true });
    const plist = join(dir, 'com.agent-hub.daemon.plist');
    writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>com.agent-hub.daemon</string>
<key>ProgramArguments</key><array><string>${process.execPath}</string><string>${CLI}</string><string>start</string></array>
<key>EnvironmentVariables</key><dict><key>AGENT_HUB_HOME</key><string>${HOME}</string></dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
</dict></plist>
`);
    try { run('launchctl', ['unload', plist]); } catch { /* not loaded */ }
    run('launchctl', ['load', plist]);
    return `launchd: ${plist}`;
  }
  const dir = join(os.homedir(), '.config', 'systemd', 'user');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'agent-hub.service'), `[Unit]
Description=Cursor Agent Hub daemon
After=network-online.target

[Service]
Environment=AGENT_HUB_HOME=${HOME}
ExecStart=${process.execPath} ${CLI} start
Restart=always
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=default.target
`);
  run('systemctl', ['--user', 'daemon-reload']);
  run('systemctl', ['--user', 'enable', '--now', 'agent-hub.service']);
  try { execFileSync('loginctl', ['enable-linger', os.userInfo().username], { stdio: 'ignore' }); } catch { /* optional */ }
  return 'systemd --user: agent-hub.service';
}

export function uninstallService() {
  if (process.platform === 'win32') {
    try { run('schtasks', ['/End', '/TN', 'AgentHub']); } catch { /* not running */ }
    run('schtasks', ['/Delete', '/F', '/TN', 'AgentHub']);
    return;
  }
  if (process.platform === 'darwin') {
    const plist = join(os.homedir(), 'Library', 'LaunchAgents', 'com.agent-hub.daemon.plist');
    if (existsSync(plist)) {
      try { run('launchctl', ['unload', plist]); } catch { /* ignore */ }
      rmSync(plist);
    }
    return;
  }
  run('systemctl', ['--user', 'disable', '--now', 'agent-hub.service']);
}
