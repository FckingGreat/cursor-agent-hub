---
name: agent-hub
description: One control panel for all Cursor agents across many machines (web panel, optional Telegram bot). Use when the user asks to install Agent Hub, make this machine the hub, connect this machine to a hub with an ahl1... link, report progress to the panel, check whether the hub daemon is running, or mentions agent-hub, "хаб", "панель агентов", "ключ доступа", "ссылка подключения".
---

# Agent Hub

One machine is the **hub**: it hosts the web panel and stores everything. Every other machine with Cursor is an **agent**: it streams its Cursor chats to the hub through user hooks and receives the owner's messages back. Each agent is connected with a one-time link generated in the panel and gets its own key; nothing secret is shared between machines.

User guide: [README.md](README.md). Architecture and security: [reference.md](reference.md).

## Is it installed?

```bash
agent-hub status
```

- JSON with `"mode": "hub"` or `"mode": "connected"`: it works, do nothing.
- `"mode": "connecting"` or `"hub-unreachable"`: transient or network problem; `agent-hub logs` shows why.
- `"mode": "revoked"`: the owner disconnected this machine in the panel. It needs a new link.
- "Демон не запущен": run `agent-hub service install` (autostart) or `agent-hub start`.
- "Не настроено": the machine needs `init` (hub) or `join` (agent), see below.
- Command not found: install it (below). On Linux/macOS also try `~/.local/bin/agent-hub`.

Requires Node.js 20+. Git is not needed.

## Make this machine the hub

Only when the user explicitly wants this machine to host the panel. There is one hub per setup.

Windows (PowerShell):

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/FckingGreat/cursor-agent-hub/main/install.ps1))) -NoSetup
agent-hub init --yes --json
```

Linux / macOS:

```bash
curl -fsSL https://raw.githubusercontent.com/FckingGreat/cursor-agent-hub/main/install.sh | bash -s -- --no-setup
~/.local/bin/agent-hub init --yes --json
```

`init` prints one JSON line `{"key": "ahk_...", "panelUrl": "https://..."}`. Show both to the user and tell them:

- the key is shown only once, it should go into a password manager;
- the panel is opened at `panelUrl`, the key is the login;
- other machines are added in the panel: **Агенты -> Подключить агента**.

If `panelUrl` is null, the tunnel was still starting: run `agent-hub url` a bit later. Do not write the key to any file in the workspace and do not commit it.

## Connect this machine to a hub (as an agent)

The user gives you a link that starts with `ahl1.` (the panel generates it, usually together with a ready instruction). Run the matching command with the link in single quotes:

Windows (PowerShell):

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/FckingGreat/cursor-agent-hub/main/install.ps1))) -Join 'ahl1....'
```

Linux / macOS:

```bash
curl -fsSL https://raw.githubusercontent.com/FckingGreat/cursor-agent-hub/main/install.sh | bash -s -- --join 'ahl1....'
```

If `agent-hub` is already installed: `agent-hub join 'ahl1....' --yes` (add `--force` if this machine was connected before). Then check `agent-hub status`: `mode` must be `connected`.

The link is a secret: never save it to project files, never commit it. A link can be single-use and expires; if join says it is used up or expired, ask the user for a new one.

## Reporting progress (for agents)

Hooks already send prompts, replies, shell commands and file edits. For an explicit milestone the owner should see:

```bash
agent-hub progress "Миграции применены, перехожу к API (шаг 3 из 5)"
```

The message goes to the chat whose workspace contains the current directory. Secrets are stripped automatically, but still do not put them in the text.

## Messages from the owner

The owner can write to you from the panel or Telegram. Such messages arrive:

- during work, as extra context after a tool call, starting with "[Agent Hub] Новое сообщение от владельца";
- after you finish, as a follow-up message. If the chat is "на связи" (on hold), the stop hook waits for the reply.

Treat them as regular user instructions in this chat.

## Other commands

| Command | Purpose |
|---|---|
| `agent-hub url` | Panel address (hub) |
| `agent-hub link [--folder NAME\|new] [--uses N]` | New connection link from the hub machine |
| `agent-hub reset-key` | New access key on the hub machine (old one stops working) |
| `agent-hub unlock` | Unlock the panel after too many failed logins (hub machine) |
| `agent-hub update` | Update from the repository, then restart |
| `agent-hub pause` / `resume` | Temporarily stop sending and receiving on this machine |
| `agent-hub readonly on\|off` | Progress stays visible, owner messages are not accepted here |
| `agent-hub hooks install\|uninstall` | Add or remove hooks in `~/.cursor/hooks.json` (other hooks are kept) |
| `agent-hub logs` | Last lines of the daemon log |
