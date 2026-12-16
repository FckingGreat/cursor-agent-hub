// Node-side agent logic: turns Cursor / Grok Build hook payloads into hub events and hands owner messages back to agents.
import { scanLocalChats } from './chat-scan.js';
import { safe } from './redact.js';
import { log } from './log.js';

const OUTBOX_MAX = 50_000;
const DEDICATED_TOOLS = /shell|terminal|bash|command|write|edit|replace|delete|notebook/i;

function formatMessages(msgs, mid) {
  const body = msgs.map((m) => m.text).join('\n\n---\n\n');
  return mid
    ? `[Agent Hub] Новое сообщение от владельца из панели Agent Hub (прочитай и учти в текущей работе):\n\n${body}`
    : body;
}

function summarizeInput(input) {
  if (input == null) return '';
  if (typeof input === 'string') return input;
  try {
    return JSON.stringify(input, null, 1);
  } catch {
    return String(input);
  }
}

export class NodeSide {
  constructor(daemon) {
    this.daemon = daemon;
    this.link = null;
    this.queue = new Map(); // agentKey -> [{id,text,ts}]
    this.delivered = new Set();
    this.controls = new Map(); // agentKey -> {hold, holdMinutes, stop}
    this.waiters = new Map(); // agentKey -> Set<fn>
    this.outbox = [];
    this.lastByWorkspace = new Map(); // workspace -> agentKey
    this.meta = new Map(); // agentKey -> {workspace, model}
    this.synced = false;
    this.syncing = false;
  }

  get cfg() {
    return this.daemon.cfg;
  }

  setLink(link) {
    this.link = link;
    if (!link) return;
    link.send({ t: 'info', paused: this.cfg.paused, readOnly: this.cfg.readOnly });
    const pending = this.outbox.splice(0);
    for (const m of pending) link.send(m);
    // Always re-scan on reconnect — hub dedupes imported events; previously a failed first sync stuck forever
    this.synced = false;
    this.syncChats({ force: true }).catch((e) => log.warn('chat sync failed', e.message));
  }

  /** Pull existing Cursor / Grok Build chats into the hub (full history). */
  async syncChats({ force = false } = {}) {
    if ((!force && this.synced) || this.syncing || !this.link) return;
    if (process.env.AGENT_HUB_NO_CHAT_SCAN === '1') {
      this.synced = true;
      return;
    }
    this.syncing = true;
    try {
      const chats = await scanLocalChats();
      let i = 0;
      for (const chat of chats) {
        this.meta.set(chat.agentKey, { workspace: chat.workspace });
        if (chat.workspace) this.lastByWorkspace.set(chat.workspace, chat.agentKey);
        this.send({
          t: 'event', agentKey: chat.agentKey, workspace: chat.workspace, title: chat.title,
          ts: chat.created, imported: true, ev: { kind: 'session_start' },
        });
        for (const item of chat.events) {
          this.send({
            t: 'event', agentKey: chat.agentKey, workspace: chat.workspace, title: chat.title,
            ts: item.ts, imported: true, ev: item.ev,
          });
        }
        this.send({
          t: 'event', agentKey: chat.agentKey, workspace: chat.workspace, title: chat.title,
          ts: chat.updated, imported: true, ev: { kind: 'session_end', reason: 'imported' },
        });
        // Yield so local/hub WS can flush during large imports
        if (++i % 5 === 0) await new Promise((r) => setImmediate(r));
      }
      this.send({ t: 'sync_done', count: chats.length });
      this.synced = true;
      if (chats.length) log.info(`pushed ${chats.length} existing chats to hub`);
    } finally {
      this.syncing = false;
    }
  }

  send(msg) {
    if (this.link?.send(msg)) return;
    if (msg.t === 'event') {
      this.outbox.push(msg);
      if (this.outbox.length > OUTBOX_MAX) this.outbox.shift();
    }
  }

  event(agentKey, ev) {
    const meta = this.meta.get(agentKey) || {};
    this.send({ t: 'event', agentKey, workspace: meta.workspace, model: meta.model, ev });
  }

  // ---------- messages from hub ----------
  onHubMessage(m) {
    switch (m?.t) {
      case 'deliver': {
        if (this.cfg.readOnly || this.delivered.has(m.msg?.id)) return;
        const q = this.queue.get(m.agentKey) || [];
        if (!q.some((x) => x.id === m.msg.id)) q.push(m.msg);
        this.queue.set(m.agentKey, q);
        this.wake(m.agentKey);
        return;
      }
      case 'control':
        this.controls.set(m.agentKey, { hold: !!m.hold, holdMinutes: Number(m.holdMinutes) || 15, stop: !!m.stop });
        this.wake(m.agentKey);
        return;
      default:
        this.daemon.onHubMessage(m);
    }
  }

  wake(agentKey) {
    for (const fn of this.waiters.get(agentKey) || []) fn();
  }

  take(agentKey) {
    const q = this.queue.get(agentKey);
    if (!q?.length) return [];
    this.queue.delete(agentKey);
    for (const m of q) this.delivered.add(m.id);
    if (this.delivered.size > 5000) this.delivered = new Set([...this.delivered].slice(-2000));
    this.send({ t: 'ack', agentKey, ids: q.map((m) => m.id) });
    return q;
  }

  /** Waits for owner messages; resolves early if hold is turned off or a stop is requested. */
  waitForMessages(agentKey, ms) {
    return new Promise((resolve) => {
      const set = this.waiters.get(agentKey) || new Set();
      this.waiters.set(agentKey, set);
      const done = (val) => {
        clearTimeout(timer);
        set.delete(check);
        resolve(val);
      };
      const check = () => {
        const c = this.controls.get(agentKey);
        if (this.queue.get(agentKey)?.length) return done(this.take(agentKey));
        if (!c?.hold || c.stop) return done([]);
        return undefined;
      };
      const timer = setTimeout(() => done([]), ms);
      set.add(check);
      check();
    });
  }

  // ---------- hooks ----------
  async handleHook(event, p) {
    const agentKey = String(p.conversation_id || p.session_id || '').slice(0, 120);
    if (!agentKey) return {};
    const workspace = (Array.isArray(p.workspace_roots) && p.workspace_roots[0]) || p.cwd || '';
    this.meta.set(agentKey, { workspace, model: p.model || this.meta.get(agentKey)?.model });
    if (workspace) this.lastByWorkspace.set(workspace, agentKey);
    const ctrl = this.controls.get(agentKey) || { hold: false, holdMinutes: 15, stop: false };

    switch (event) {
      case 'sessionStart':
        this.event(agentKey, { kind: 'session_start' });
        return {};
      case 'beforeSubmitPrompt':
        if (ctrl.stop) this.controls.set(agentKey, { ...ctrl, stop: false });
        this.event(agentKey, { kind: 'user_prompt', text: safe(p.prompt, 20000) });
        return { continue: true };
      case 'afterAgentThought':
        this.event(agentKey, {
          kind: 'thinking',
          text: safe(p.text, 20000),
          durationMs: Number.isFinite(p.duration_ms) ? p.duration_ms : Number.isFinite(p.durationMs) ? p.durationMs : undefined,
        });
        return {};
      case 'afterAgentResponse':
        this.event(agentKey, { kind: 'agent_response', text: safe(p.text, 20000) });
        return {};
      case 'afterShellExecution':
        this.event(agentKey, {
          kind: 'shell',
          command: safe(p.command, 4000),
          output: safe(p.output, 6000),
          exitCode: Number.isFinite(p.exit_code) ? p.exit_code : Number.isFinite(p.exitCode) ? p.exitCode : undefined,
          durationMs: Number.isFinite(p.duration) ? p.duration : undefined,
        });
        return {};
      case 'afterFileEdit':
        this.event(agentKey, {
          kind: 'file_edit',
          file: String(p.file_path || '').slice(0, 500),
          edits: (Array.isArray(p.edits) ? p.edits : []).slice(0, 20).map((e) => ({ old: safe(e.old_string, 6000), new: safe(e.new_string, 6000) })),
        });
        return {};
      case 'preToolUse':
        if (ctrl.stop) {
          return {
            permission: 'deny',
            user_message: 'Остановлено владельцем из панели Agent Hub',
            agent_message: 'Владелец остановил эту задачу из панели управления Agent Hub. Не вызывай больше инструментов: кратко опиши, на чём остановился, и заверши ответ.',
          };
        }
        return {};
      case 'postToolUse': {
        const tool = String(p.tool_name || '');
        if (tool && !DEDICATED_TOOLS.test(tool)) {
          this.event(agentKey, { kind: 'tool', tool: tool.slice(0, 80), input: safe(summarizeInput(p.tool_input), 1500), output: safe(summarizeInput(p.tool_output), 1500) });
        }
        const msgs = this.take(agentKey);
        return msgs.length ? { additional_context: formatMessages(msgs, true) } : {};
      }
      case 'stop':
        return this.onStop(agentKey, p, ctrl);
      case 'sessionEnd':
        this.event(agentKey, { kind: 'session_end', reason: String(p.reason || '').slice(0, 100) });
        return {};
      default:
        return {};
    }
  }

  async onStop(agentKey, p, ctrl) {
    const status = String(p.status || 'completed');
    if (status !== 'completed') {
      this.event(agentKey, { kind: 'stop', status, holding: false });
      return {};
    }
    if (ctrl.stop) {
      this.controls.set(agentKey, { ...ctrl, stop: false });
      this.event(agentKey, { kind: 'stop', status: 'stopped', holding: false });
      return {};
    }
    const now = this.take(agentKey);
    if (now.length) {
      this.event(agentKey, { kind: 'stop', status, holding: false });
      return { followup_message: formatMessages(now, false) };
    }
    if (ctrl.hold && !this.cfg.readOnly) {
      const ms = Math.min(240, Math.max(1, ctrl.holdMinutes)) * 60_000;
      this.event(agentKey, { kind: 'stop', status, holding: true, holdUntil: Date.now() + ms });
      const msgs = await this.waitForMessages(agentKey, ms);
      if (msgs.length) return { followup_message: formatMessages(msgs, false) };
      this.event(agentKey, { kind: 'idle' });
      return {};
    }
    this.event(agentKey, { kind: 'stop', status, holding: false });
    return {};
  }

  progress(cwd, text) {
    let key = null;
    let best = '';
    for (const [ws, k] of this.lastByWorkspace) {
      const norm = (x) => x.replace(/\\/g, '/').toLowerCase();
      if (norm(cwd).startsWith(norm(ws)) && ws.length > best.length) {
        best = ws;
        key = k;
      }
    }
    if (!key) {
      log.warn('progress: no active agent for', cwd);
      return false;
    }
    this.event(key, { kind: 'progress', text: safe(text, 4000) });
    return true;
  }
}
