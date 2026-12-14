// One daemon per machine. On the hub machine it runs the hub and attaches its own agent in-process;
// on every other machine it keeps an encrypted link to the hub.
import os from 'node:os';
import { ensureHome, ensureLocalCreds, loadConfig, saveConfig, VERSION } from './config.js';
import { Hub } from './hub/index.js';
import { readState, Store } from './hub/state.js';
import { startLocalServer } from './local-server.js';
import { log } from './log.js';
import { connectHub } from './node-client.js';
import { NodeSide } from './node-side.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ENDPOINT_RE = /^wss?:\/\/[A-Za-z0-9.\-[\]:]+(?:\/[^\s]*)?$/;

export class Daemon {
  constructor() {
    ensureHome();
    const { cfg, secrets } = loadConfig();
    this.cfg = cfg;
    this.secrets = secrets;
    this.node = new NodeSide(this);
    this.mode = 'starting';
    this.hub = null;
    this.endpoint = null;
    this.ws = null;
    this.lastError = null;
  }

  get isHub() {
    return this.cfg.role === 'hub';
  }

  status() {
    return {
      version: VERSION,
      role: this.cfg.role,
      nodeId: this.cfg.nodeId,
      nodeName: this.cfg.nodeName,
      mode: this.mode,
      panelUrl: this.hub?.url || null,
      panelLinks: this.hub?.panelLinks?.() || [],
      hubPort: this.cfg.hubPort,
      gatewayPort: this.cfg.gatewayPort,
      endpoints: this.isHub ? this.hub?.endpoints() || [] : this.cfg.endpoints,
      connectedVia: this.endpoint,
      hubName: this.isHub ? this.cfg.nodeName : this.cfg.hubName,
      paused: this.cfg.paused,
      readOnly: this.cfg.readOnly,
      revoked: !!this.cfg.revoked,
      lastError: this.lastError,
      outbox: this.node.outbox.length,
    };
  }

  saveCfg() {
    saveConfig(this.cfg, this.secrets);
  }

  /** Called by the CLI through the loopback endpoint. Hub-only actions return their result. */
  async localControl(body) {
    if (typeof body.paused === 'boolean') this.cfg.paused = body.paused;
    if (typeof body.readOnly === 'boolean') this.cfg.readOnly = body.readOnly;
    if (typeof body.paused === 'boolean' || typeof body.readOnly === 'boolean') {
      this.saveCfg();
      this.node.link?.send({ t: 'info', paused: this.cfg.paused, readOnly: this.cfg.readOnly });
      log.info('local control', body);
    }
    if (!body.action) return null;
    if (!this.hub) return { error: this.isHub ? 'Хаб ещё запускается, повторите через несколько секунд' : 'Эта машина не хаб' };
    const hub = this.hub;
    switch (body.action) {
      case 'reset-key':
        return { key: hub.auth.resetKey('cli') };
      case 'unlock':
        hub.auth.unlock('cli');
        return { ok: true };
      case 'link': {
        const maxUses = Number.isFinite(body.maxUses) ? Math.max(0, Math.min(1000, Math.round(body.maxUses))) : 1;
        const ttlHours = Number.isFinite(body.ttlHours) ? Math.max(1, Math.min(720, body.ttlHours)) : 24;
        let folder = null;
        if (body.folder === 'new') folder = 'new';
        else if (typeof body.folder === 'string' && body.folder) {
          const f = Object.values(hub.s.folders).find((x) => x.id === body.folder || x.name.toLowerCase() === body.folder.toLowerCase());
          if (!f) return { error: `Папка "${body.folder}" не найдена` };
          folder = f.id;
        }
        return hub.createLink({ label: String(body.label || '').slice(0, 60), folder, maxUses, ttlHours }, 'cli');
      }
      case 'telegram-approve':
        hub.store.mutate((s) => { s.telegram.approveLogins = !!body.value; });
        hub.store.audit('telegram_settings', 'cli', { approveLogins: !!body.value });
        return { ok: true };
      case 'network':
        await hub.setNetwork({ publicHost: body.publicHost ?? hub.net.publicHost, publicUrl: body.publicUrl ?? hub.net.publicUrl }, 'cli');
        return { ok: true, url: hub.url, endpoints: hub.endpoints() };
      case 'tunnel':
        return hub.setTunnel({ mode: body.mode, token: body.token, clearToken: body.clearToken }, 'cli');
      case 'sync-chats': {
        this.node.synced = false;
        await this.node.syncChats({ force: true });
        return { ok: true };
      }
      default:
        return { error: 'unknown action' };
    }
  }

  async run() {
    const creds = ensureLocalCreds(this.cfg.localPort);
    this.local = await startLocalServer({ port: this.cfg.localPort, token: creds.token, daemon: this });
    log.info(`agent-hub ${VERSION} ${this.cfg.role} "${this.cfg.nodeName}" (${this.cfg.nodeId}); hooks endpoint 127.0.0.1:${this.cfg.localPort}`);
    if (this.isHub) return this.runHub();
    return this.runNode();
  }

  // ---------- hub machine ----------
  async runHub() {
    for (;;) {
      this.mode = 'hub-starting';
      let store;
      try {
        store = new Store(this.secrets.stateKey, readState(this.secrets.stateKey));
      } catch (e) {
        this.mode = 'state-error';
        this.lastError = 'не удалось расшифровать hub-state.bin';
        log.error('cannot decrypt hub state', e.message);
        await sleep(60_000);
        continue;
      }
      const hub = new Hub({ cfg: this.cfg, store, secrets: this.secrets, persist: () => this.saveCfg() });
      try {
        await hub.start();
      } catch (e) {
        this.lastError = e.message;
        log.error('hub start failed', e.message);
        await hub.stop().catch(() => {});
        await sleep(15_000);
        continue;
      }
      this.hub = hub;
      this.lastError = null;
      const local = hub.attachLocal({ name: this.cfg.nodeName, platform: `${os.platform()}-${os.arch()}`, version: VERSION }, (m) => this.node.onHubMessage(m));
      this.node.setLink(local);
      this.mode = 'hub';
      log.info(`hub is running: ${hub.url}`);
      return new Promise(() => {});
    }
  }

  // ---------- agent machine ----------
  async runNode() {
    let backoff = 2000;
    let rejections = 0;
    for (;;) {
      if (this.cfg.revoked) {
        this.mode = 'revoked';
        await sleep(10 * 60_000);
        continue;
      }
      this.mode = 'connecting';
      let closed;
      const closedP = new Promise((r) => (closed = r));
      let conn;
      try {
        conn = await connectHub({
          endpoints: this.cfg.endpoints,
          nodeId: this.cfg.nodeId,
          nodeKey: this.secrets.nodeKey,
          name: this.cfg.nodeName,
          onMessage: (m) => this.node.onHubMessage(m),
          onClose: (code) => closed(code),
        });
      } catch (e) {
        this.lastError = e.message;
        if (e.rejected) {
          rejections += 1;
          this.mode = 'rejected';
          log.warn(`hub rejected this machine (${rejections}); it may have been disconnected in the panel`);
          await sleep(rejections >= 3 ? 5 * 60_000 : 30_000);
        } else {
          this.mode = 'hub-unreachable';
          log.warn(`cannot reach hub: ${e.message}`);
          await sleep(backoff);
          backoff = Math.min(backoff * 2, 60_000);
        }
        continue;
      }
      backoff = 2000;
      rejections = 0;
      this.lastError = null;
      this.mode = 'connected';
      this.ws = conn.ws;
      this.endpoint = conn.endpoint;
      this.node.setLink(conn.link);
      log.info(`connected to hub via ${conn.endpoint}`);
      const code = await closedP;
      this.node.setLink(null);
      this.ws = null;
      this.endpoint = null;
      this.mode = 'disconnected';
      log.warn(`hub connection closed (${code})`);
      await sleep(1000 + Math.floor(Math.random() * 2000));
    }
  }

  onHubMessage(m) {
    switch (m.t) {
      case 'endpoints': {
        const list = Array.isArray(m.list) ? m.list.filter((u) => typeof u === 'string' && ENDPOINT_RE.test(u)).slice(0, 6) : [];
        if (!list.length) return;
        // keep the endpoint that works first, then the hub's list, then anything we knew before as a fallback
        const merged = [...new Set([this.endpoint, ...list, ...this.cfg.endpoints].filter(Boolean))].slice(0, 8);
        if (merged.join(' ') !== this.cfg.endpoints.join(' ')) {
          this.cfg.endpoints = merged;
          this.saveCfg();
          log.info('hub endpoints updated', merged.join(', '));
        }
        return;
      }
      case 'revoked':
        log.error('this machine was disconnected from the hub by the owner');
        this.cfg.revoked = true;
        this.saveCfg();
        this.ws?.close();
        return;
      default:
    }
  }
}
