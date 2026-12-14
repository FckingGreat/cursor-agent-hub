import http from 'node:http';
import { basename } from 'node:path';
import { WebSocketServer } from 'ws';
import { DEFAULT_REPO, VERSION } from '../config.js';
import { b64u, NonceCache, rand, randomId, sha256, unb64u } from '../crypto.js';
import { log } from '../log.js';
import { encodeLink, hubWelcome, SecureLink, verifyClientHello } from '../protocol.js';
import { clip } from '../redact.js';
import { Auth, parseCookies, COOKIE, readGateCookie } from './auth.js';
import { buildApi } from './api.js';
import { Bot } from './bot.js';
import { clientIp, createServer } from './http.js';
import { bumpStats, LIMITS } from './state.js';
import { lanIPv4, openFirewallPorts, primaryLanIP } from '../net-util.js';
import { NamedTunnel, QuickTunnel, ensureCloudflared, normalizeTunnelMode, waitReachable } from './tunnel.js';

const FIELD_MAX = { text: 20000, output: 6000, command: 4000, input: 3000, file: 500, old: 6000, new: 6000 };
const HELLO_MAX = 8 * 1024;
const MAX_PENDING_HANDSHAKES = 64;
const FOLDER_COLORS = ['#ff6a3d', '#7c5cff', '#2bb673', '#2f9bff', '#f5b400', '#e0457b', '#14b8a6', '#a3a3a3'];

function sanitizeEvent(ev) {
  const out = { kind: String(ev.kind || 'unknown').slice(0, 32) };
  for (const k of ['text', 'output', 'command', 'input', 'file', 'tool', 'status', 'reason']) {
    if (ev[k] != null) out[k] = clip(String(ev[k]), FIELD_MAX[k] || 300);
  }
  for (const k of ['exitCode', 'durationMs', 'holdUntil']) if (Number.isFinite(ev[k])) out[k] = ev[k];
  if (typeof ev.holding === 'boolean') out.holding = ev.holding;
  if (Array.isArray(ev.edits)) {
    out.edits = ev.edits.slice(0, 20).map((e) => ({ old: clip(String(e.old ?? ''), FIELD_MAX.old), new: clip(String(e.new ?? ''), FIELD_MAX.new) }));
  }
  return out;
}

const cleanName = (v, fallback) => String(v || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 60) || fallback;

export class Hub {
  /**
   * @param {object} o
   * @param {object} o.cfg hub machine config
   * @param {import('./state.js').Store} o.store
   * @param {object} [o.secrets]
   */
  constructor({ cfg, store, secrets = {}, persist = null }) {
    this.cfg = cfg;
    this.store = store;
    this.secrets = secrets;
    this.persist = persist;
    this.nodeId = cfg.nodeId;
    this.startedAt = Date.now();
    this.url = null;
    this.tunnelUrl = null;
    this.conns = new Map(); // nodeId -> { link, ws, info, connectedAt, local }
    this.live = new Set();
    this.nonces = new NonceCache();
    this.handshakeFails = new Map(); // ip -> { count, until }
    this.pendingHandshakes = 0;
    this.auth = new Auth(this);
    this.bot = new Bot(this);
    this.stopped = false;
  }

  get s() {
    return this.store.state;
  }

  get net() {
    return this.s.settings.network || {};
  }

  // ---------- lifecycle ----------
  ensurePanelGate() {
    if (this.secrets.panelGate && /^[A-Za-z0-9_-]{20,80}$/.test(this.secrets.panelGate)) return this.secrets.panelGate;
    this.secrets.panelGate = b64u(rand(24));
    this.persist?.();
    return this.secrets.panelGate;
  }

  /** http://IP:port/s/<gate> for each LAN address (+ publicUrl/tunnel if any). */
  panelLinks() {
    const gate = this.secrets.panelGate;
    const port = this.cfg.hubPort;
    const links = [];
    if (gate) {
      for (const ip of lanIPv4()) links.push(`http://${ip}:${port}/s/${gate}`);
      links.push(`http://127.0.0.1:${port}/s/${gate}`);
    }
    if (this.net.publicUrl) links.unshift(this.net.publicUrl.replace(/\/$/, '') + (gate ? `/s/${gate}` : ''));
    else if (this.tunnelUrl) links.unshift(this.tunnelUrl.replace(/\/$/, '') + (gate ? `/s/${gate}` : ''));
    return [...new Set(links)];
  }

  async start() {
    this.ensureSelf();
    this.ensurePanelGate();
    // Bind panel to all interfaces; without /s/<gate> cookie the UI is 404
    if (!this.net.publicHost) {
      const lan = primaryLanIP();
      if (lan) {
        this.store.mutate((s) => {
          s.settings.network = { ...(s.settings.network || {}), publicHost: lan, publicUrl: s.settings.network?.publicUrl || null };
        });
      }
    }
    const router = buildApi(this);
    this.server = createServer({
      router,
      authenticate: (req) => this.auth.getSession(req),
      onUpgrade: (req, socket, head) => this.handleUpgrade(req, socket, head),
      gateToken: this.secrets.panelGate,
    });
    this.wssNodes = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
    this.wssLive = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.cfg.hubPort, '0.0.0.0', resolve);
    });
    log.info(`hub panel listening on 0.0.0.0:${this.cfg.hubPort} (secret link required)`);
    openFirewallPorts([this.cfg.hubPort, this.cfg.gatewayPort]);
    await this.applyGateway();
    await this.startTunnel();
    this.bot.start();
    this.liveCheck = setInterval(() => this.checkLiveSessions(), 60_000);
    this.store.audit('hub_started', this.nodeId, { url: this.url });
    return this.url;
  }

  async startTunnel() {
    const mode = normalizeTunnelMode(this.cfg.tunnel);
    this.cfg.tunnel = mode;
    if (mode === 'none') {
      this.updateUrls();
      return;
    }
    try {
      const bin = await ensureCloudflared(this.cfg.cloudflaredPath);
      if (mode === 'named') {
        const token = this.secrets.tunnelToken || process.env.AGENT_HUB_TUNNEL_TOKEN || '';
        this.tunnel = new NamedTunnel(this.cfg.hubPort, bin, { token, publicUrl: this.net.publicUrl });
        this.tunnelUrl = null; // panel URL is publicUrl, not a random trycloudflare host
        await this.tunnel.start();
        this.tunnel.on('url', () => this.updateUrls());
        this.updateUrls();
        if (!(await waitReachable(this.url, 45_000))) await this.tunnel.verify();
      } else {
        this.tunnel = new QuickTunnel(this.cfg.hubPort, bin);
        this.tunnelUrl = await this.tunnel.start();
        this.tunnel.on('url', (u) => {
          this.tunnelUrl = u;
          this.updateUrls();
        });
        this.updateUrls();
        if (!(await waitReachable(this.tunnelUrl, 45_000))) await this.tunnel.verify();
        this.tunnelUrl = this.tunnel.url;
      }
    } catch (e) {
      log.error('tunnel failed, panel is only available locally', e.message);
    }
    this.updateUrls();
  }

  /** Panel URL and node endpoints; pushes endpoint changes to every connected agent. */
  updateUrls() {
    const n = this.net;
    const gate = this.secrets.panelGate;
    const base = n.publicUrl || this.tunnelUrl || (n.publicHost ? `http://${n.publicHost}:${this.cfg.hubPort}` : `http://127.0.0.1:${this.cfg.hubPort}`);
    this.url = gate ? `${String(base).replace(/\/$/, '')}/s/${gate}` : base;
    const eps = this.endpoints();
    const key = eps.join(' ');
    if (key !== this.lastEndpoints) {
      this.lastEndpoints = key;
      for (const c of this.conns.values()) if (!c.local) c.link.send({ t: 'endpoints', list: eps });
      this.bot.refreshMenu();
      this.broadcast({ type: 'state' });
    }
  }

  endpoints() {
    const n = this.net;
    const out = [];
    if (n.publicHost) out.push(`ws://${n.publicHost}:${this.cfg.gatewayPort}`);
    if (n.publicHost) out.push(`ws://${n.publicHost}:${this.cfg.hubPort}`);
    if (n.publicUrl) out.push(n.publicUrl.replace(/^http/, 'ws').replace(/\/$/, ''));
    if (this.tunnelUrl) out.push(this.tunnelUrl.replace(/^https/, 'wss'));
    for (const ip of lanIPv4()) {
      out.push(`ws://${ip}:${this.cfg.gatewayPort}`);
      out.push(`ws://${ip}:${this.cfg.hubPort}`);
    }
    // Always keep loopback so same-machine agents and tests can connect
    out.push(`ws://127.0.0.1:${this.cfg.hubPort}`);
    return [...new Set(out)].slice(0, 12);
  }

  /** Direct listener for agents on other machines: serves nothing but /node. */
  async applyGateway() {
    const want = !!(this.net.publicHost || lanIPv4().length);
    if (want && !this.gateway) {
      const gw = http.createServer((req, res) => {
        res.writeHead(404);
        res.end();
      });
      gw.on('upgrade', (req, socket, head) => {
        req.ip = req.socket.remoteAddress || '';
        if (new URL(req.url, 'http://x').pathname !== '/node') return socket.destroy();
        return this.wssNodes.handleUpgrade(req, socket, head, (ws) => this.acceptNode(ws, req));
      });
      gw.headersTimeout = 10_000;
      gw.requestTimeout = 15_000;
      await new Promise((resolve, reject) => {
        gw.once('error', reject);
        gw.listen(this.cfg.gatewayPort, '0.0.0.0', resolve);
      }).then(() => {
        this.gateway = gw;
        log.info(`agent gateway listening on 0.0.0.0:${this.cfg.gatewayPort}`);
      }).catch((e) => log.error('gateway failed', e.message));
    } else if (!want && this.gateway) {
      this.gateway.close();
      this.gateway = null;
    }
  }

  async setNetwork({ publicHost, publicUrl }, actor) {
    this.store.mutate((s) => {
      s.settings.network = { publicHost: publicHost || null, publicUrl: publicUrl || null };
    });
    this.store.audit('network_changed', actor, { publicHost, publicUrl });
    await this.applyGateway();
    this.updateUrls();
  }

  /** Persist tunnel mode (+ optional connector token). Token is never returned to the panel. */
  setTunnel({ mode, token, clearToken }, actor) {
    const next = normalizeTunnelMode(mode ?? this.cfg.tunnel);
    this.cfg.tunnel = next;
    if (clearToken) this.secrets.tunnelToken = null;
    if (typeof token === 'string' && token.trim()) this.secrets.tunnelToken = token.trim();
    this.persist?.();
    this.store.audit('tunnel_changed', actor, { mode: next, hasToken: !!this.secrets.tunnelToken });
    return { mode: next, hasToken: !!this.secrets.tunnelToken, needsRestart: true };
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.liveCheck);
    this.auth.stop();
    this.bot.stop();
    this.tunnel?.release();
    for (const c of this.conns.values()) if (!c.local) c.ws.close(4000, 'hub restarting');
    this.closeLiveSockets();
    this.gateway?.close();
    await new Promise((r) => (this.server ? this.server.close(() => r()) : r()));
    this.store.flush();
  }

  // ---------- websockets ----------
  handleUpgrade(req, socket, head) {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/node') {
      this.wssNodes.handleUpgrade(req, socket, head, (ws) => this.acceptNode(ws, req));
      return;
    }
    if (path === '/api/live') {
      const ra = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
      const loop = ra === '127.0.0.1' || ra === '::1';
      if (this.secrets.panelGate && !loop && readGateCookie(req) !== this.secrets.panelGate) {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }
      const origin = req.headers.origin;
      const sess = this.auth.getSession(req);
      // iOS Safari/PWA often omits Origin on WS reconnect after backgrounding — session cookie is enough
      if (!sess) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      if (origin) {
        try {
          if (new URL(origin).host !== req.headers.host) {
            socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
            socket.destroy();
            return;
          }
        } catch {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
      }
      this.wssLive.handleUpgrade(req, socket, head, (ws) => {
        ws.sessionHash = sess.hash;
        this.live.add(ws);
        ws.on('close', () => this.live.delete(ws));
        ws.on('message', () => {});
      });
      return;
    }
    socket.destroy();
  }

  closeLiveSockets() {
    for (const ws of this.live) ws.close(4001, 'session ended');
    this.live.clear();
  }

  checkLiveSessions() {
    for (const ws of this.live) if (!this.s.sessions[ws.sessionHash]) ws.close(4001, 'session ended');
  }

  broadcast(msg) {
    const data = JSON.stringify(msg);
    for (const ws of this.live) if (ws.readyState === 1) ws.send(data);
  }

  handshakeBlocked(ip) {
    const f = this.handshakeFails.get(ip);
    return !!f && f.until > Date.now();
  }

  handshakeFailed(ip) {
    const f = this.handshakeFails.get(ip) || { count: 0, until: 0, first: Date.now() };
    if (Date.now() - f.first > 10 * 60_000) Object.assign(f, { count: 0, first: Date.now() });
    f.count += 1;
    if (f.count >= 20) f.until = Date.now() + 15 * 60_000;
    this.handshakeFails.set(ip, f);
    if (this.handshakeFails.size > 5000) this.handshakeFails.delete(this.handshakeFails.keys().next().value);
  }

  lookupKey(kind, id) {
    if (kind === 'hello') {
      const n = this.s.nodes[id];
      return n && !n.revoked && n.key ? unb64u(n.key) : null;
    }
    const l = this.s.links[id];
    if (!l || l.revoked || l.exp < Date.now() || (l.maxUses && l.uses >= l.maxUses)) return null;
    return unb64u(l.secret);
  }

  acceptNode(ws, req) {
    const ip = req.ip || clientIp(req);
    if (this.handshakeBlocked(ip) || this.pendingHandshakes >= MAX_PENDING_HANDSHAKES) {
      ws.terminate();
      return;
    }
    this.pendingHandshakes += 1;
    let pending = true;
    const donePending = () => {
      if (pending) {
        pending = false;
        this.pendingHandshakes -= 1;
      }
    };
    let link = null;
    let nodeId = null;
    const timer = setTimeout(() => ws.close(4002, 'handshake timeout'), 10_000);
    ws.on('message', (raw) => {
      try {
        if (!link) {
          if (raw.length > HELLO_MAX) throw new Error('hello too large');
          const m = JSON.parse(raw);
          const ok = verifyClientHello(m, (kind, id) => this.lookupKey(kind, id));
          if (!ok || !this.nonces.check(m.cn)) {
            this.handshakeFailed(ip);
            ws.close(4401, 'auth failed');
            return;
          }
          const { msg, keys } = hubWelcome(ok.psk, m, this.s.hubId);
          ws.send(JSON.stringify(msg));
          link = new SecureLink(ws, keys, 'hub');
          clearTimeout(timer);
          donePending();
          if (m.t === 'join') {
            this.enroll(link, ws, m, ip);
            return;
          }
          nodeId = m.id;
          this.registerConn(nodeId, { ws, link, local: false, info: { name: cleanName(m.name, nodeId), platform: String(m.platform || '').slice(0, 40), version: String(m.version || '').slice(0, 20), ip } });
          link.send({ t: 'endpoints', list: this.endpoints() });
          return;
        }
        this.onNodeMessage(nodeId, link.receive(raw.toString()));
      } catch (e) {
        log.warn('node link error', nodeId || ip, e.message);
        ws.close(4003, 'protocol error');
      }
    });
    ws.on('close', () => {
      clearTimeout(timer);
      donePending();
      if (nodeId && this.conns.get(nodeId)?.ws === ws) this.unregisterConn(nodeId);
    });
  }

  /** A machine used a connection link: give it its own identity and key, bind it to a folder. */
  enroll(link, ws, m, ip) {
    const l = this.s.links[m.id];
    const nodeId = randomId(9);
    const nodeKey = rand(32);
    const name = cleanName(m.name, 'agent');
    let folderId = null;
    this.store.mutate((s) => {
      const L = s.links[m.id];
      L.uses += 1;
      L.nodes.push(nodeId);
      if (L.folder === 'new') folderId = this.makeFolder(s, L.folderName || name);
      else if (L.folder && s.folders[L.folder]) folderId = L.folder;
      s.nodes[nodeId] = {
        name, platform: String(m.platform || '').slice(0, 40), version: String(m.version || '').slice(0, 20),
        key: b64u(nodeKey), folderId, linkId: m.id, registeredAt: Date.now(), lastSeen: Date.now(), ip, readOnly: false, revoked: false,
      };
    });
    this.store.audit('agent_joined', ip, { name, nodeId, link: l.label || m.id });
    this.bot.notify(`Новый агент подключился к хабу: <b>${name}</b>`);
    link.send({ t: 'enrolled', nodeId, nodeKey: b64u(nodeKey), hubId: this.s.hubId, hubName: this.cfg.nodeName, endpoints: this.endpoints() });
    setTimeout(() => ws.close(1000, 'enrolled'), 1500).unref();
    this.broadcast({ type: 'state' });
  }

  makeFolder(s, name) {
    const id = randomId(6);
    const n = Object.keys(s.folders).length;
    s.folders[id] = { id, name: cleanName(name, 'Папка'), color: FOLDER_COLORS[n % FOLDER_COLORS.length], order: n, created: Date.now() };
    return id;
  }

  /** The hub machine itself is always an agent with its own folder. */
  ensureSelf() {
    if (this.s.nodes[this.nodeId]) return;
    this.store.mutate((s) => {
      const folderId = this.makeFolder(s, this.cfg.nodeName);
      s.nodes[this.nodeId] = { name: this.cfg.nodeName, platform: `${process.platform}-${process.arch}`, version: VERSION, key: null, folderId, linkId: null, registeredAt: Date.now(), lastSeen: Date.now(), ip: 'local', readOnly: false, revoked: false };
    });
  }

  /** In-process link for the agent running on the hub machine. */
  attachLocal(info, onMessage) {
    const link = { send: (m) => (setImmediate(() => onMessage(m)), true) };
    this.registerConn(this.nodeId, { link, local: true, info: { ...info, ip: 'local' } });
    return { send: (m) => this.onNodeMessage(this.nodeId, m) };
  }

  registerConn(nodeId, conn) {
    const old = this.conns.get(nodeId);
    if (old && !old.local && old.ws !== conn.ws) old.ws.close(4004, 'replaced');
    this.conns.set(nodeId, { ...conn, connectedAt: Date.now() });
    this.store.mutate((s) => {
      const n = s.nodes[nodeId];
      if (n) Object.assign(n, { name: conn.local ? conn.info.name : n.name || conn.info.name, platform: conn.info.platform, version: conn.info.version, lastSeen: Date.now(), ip: conn.info.ip });
    });
    log.info(`agent online: ${conn.info.name} (${nodeId})`);
    this.pushControls(nodeId);
    this.broadcast({ type: 'state' });
  }

  unregisterConn(nodeId) {
    this.conns.delete(nodeId);
    this.store.mutate((s) => {
      if (s.nodes[nodeId]) s.nodes[nodeId].lastSeen = Date.now();
    });
    log.info(`agent offline: ${nodeId}`);
    this.broadcast({ type: 'state' });
  }

  sendToNode(nodeId, msg) {
    return this.conns.get(nodeId)?.link.send(msg) || false;
  }

  onNodeMessage(nodeId, m) {
    switch (m?.t) {
      case 'event':
        return this.ingest(nodeId, m);
      case 'sync_done':
        log.info(`chat import from ${nodeId}: ${m.count || 0} chats`);
        return this.broadcast({ type: 'state' });
      case 'ack':
        return this.ack(nodeId, m.agentKey, m.ids);
      case 'ping':
        return this.sendToNode(nodeId, { t: 'pong', ts: m.ts });
      case 'info': {
        const c = this.conns.get(nodeId);
        if (c) c.info = { ...c.info, paused: !!m.paused, readOnly: !!m.readOnly };
        return this.broadcast({ type: 'state' });
      }
      default:
        return undefined;
    }
  }

  // ---------- chats ----------
  ingest(nodeId, { agentKey, workspace, model, ev, title, ts, imported }) {
    if (typeof agentKey !== 'string' || !agentKey || agentKey.length > 120 || !ev) return;
    const agentId = `${nodeId}:${agentKey}`;
    const when = Number.isFinite(ts) ? ts : Date.now();
    const e = { id: randomId(8), ts: when, ...sanitizeEvent(ev) };
    if (imported) e.imported = true;
    let agent;
    let skipBroadcast = false;
    this.store.mutate((s) => {
      const wsRaw = String(workspace || '').slice(0, 500) || '(без проекта)';
      // Normalize so C:\Foo and c:/foo map to the same project (old imports used to split)
      const wsKey = wsRaw === '(без проекта)'
        ? wsRaw
        : wsRaw.replace(/\//g, '\\').replace(/\\+$/, '');
      const projectId = sha256(`${nodeId}|${wsKey.toLowerCase()}`).slice(0, 16);
      if (!s.projects[projectId]) {
        const fid = s.nodes[nodeId]?.folderId;
        s.projects[projectId] = {
          id: projectId, nodeId, path: wsKey, name: basename(wsKey.replace(/[\\/]+$/, '')) || wsKey,
          folderId: fid && s.folders[fid] ? fid : null, created: when,
        };
      } else if (wsKey !== '(без проекта)' && s.projects[projectId].path !== wsKey) {
        // Prefer a nicer-cased path if we already had a lowercase key match
        s.projects[projectId].path = wsKey;
        s.projects[projectId].name = basename(wsKey.replace(/[\\/]+$/, '')) || wsKey;
      }
      agent = s.agents[agentId];
      if (!agent) {
        agent = s.agents[agentId] = {
          id: agentId, sid: randomId(5), nodeId, agentKey, projectId, title: '', status: imported ? 'idle' : 'working',
          created: when, lastActivity: when, hold: false, holdMinutes: s.settings.holdDefaultMinutes,
          pinned: false, unread: 0, model: null, lastText: '', holdUntil: null,
        };
      }
      if (title && (!agent.title || agent.title === 'Чат')) {
        agent.title = String(title).replace(/\s+/g, ' ').slice(0, 80);
      }
      agent.lastActivity = Math.max(agent.lastActivity || 0, e.ts);
      if (model) agent.model = String(model).slice(0, 60);
      switch (e.kind) {
        case 'user_prompt':
          if (!imported) agent.status = 'working';
          agent.stopRequested = false;
          if (!agent.title && e.text) agent.title = e.text.replace(/\s+/g, ' ').slice(0, 80);
          break;
        case 'agent_response':
          agent.lastText = clip(e.text, 4000);
          if (!imported) agent.unread += 1;
          break;
        case 'stop':
          agent.stopRequested = false;
          agent.status = e.holding ? 'waiting' : 'idle';
          agent.holdUntil = e.holding ? e.holdUntil || null : null;
          break;
        case 'idle':
          agent.status = 'idle';
          agent.holdUntil = null;
          break;
        case 'session_end':
          agent.status = imported ? 'idle' : 'ended';
          agent.holdUntil = null;
          break;
        default:
          if (!imported && agent.status !== 'working' && !['session_start', 'progress'].includes(e.kind)) agent.status = 'working';
      }
      if (!imported) bumpStats(s, agent.projectId, e.kind, e.ts);
      const feed = (s.feeds[agentId] ||= []);
      if (imported && feed.some((x) => x.kind === e.kind && x.ts === e.ts && x.text === e.text)) {
        skipBroadcast = true;
        return;
      }
      feed.push(e);
      if (feed.length > LIMITS.feedPerAgent) feed.splice(0, feed.length - LIMITS.feedPerAgent);
    });
    if (skipBroadcast || !agent) return;
    // Imported history: skip per-event WS spam; node sends sync_done at the end
    if (imported) return;
    this.broadcast({ type: 'event', agentId, event: e, agent: this.agentView(agent) });
    if (e.kind === 'stop' && e.status === 'completed') this.bot.notifyAgentStop(agent, e).catch((err) => log.warn('notify failed', err.message));
  }

  agentView(a) {
    const node = this.s.nodes[a.nodeId];
    return { ...a, nodeName: node?.name || a.nodeId, nodeOnline: this.conns.has(a.nodeId), queued: (this.s.queues[a.id] || []).filter((q) => !q.delivered).length };
  }

  findAgent(idOrSid) {
    return this.s.agents[idOrSid] || Object.values(this.s.agents).find((a) => a.sid === idOrSid) || null;
  }

  sendOwnerMessage(agentId, text, via) {
    const a = this.s.agents[agentId];
    if (!a) return { ok: false, error: 'Чат не найден' };
    if (this.s.nodes[a.nodeId]?.readOnly) return { ok: false, error: 'Агент в режиме «только чтение»' };
    if (this.s.nodes[a.nodeId]?.revoked) return { ok: false, error: 'Агент отключён от хаба' };
    const msg = { id: randomId(8), text: clip(text, 20000), ts: Date.now(), via, delivered: false };
    this.store.mutate((s) => {
      (s.queues[agentId] ||= []).push(msg);
      if (s.queues[agentId].length > 50) s.queues[agentId].splice(0, s.queues[agentId].length - 50);
      (s.feeds[agentId] ||= []).push({ id: msg.id, ts: msg.ts, kind: 'owner_message', text: msg.text, via, delivered: false });
      bumpStats(s, a.projectId, 'owner_message', msg.ts);
    });
    this.store.audit('message_to_agent', via, { agent: a.title || agentId, chars: msg.text.length });
    this.sendToNode(a.nodeId, { t: 'deliver', agentKey: a.agentKey, msg: { id: msg.id, text: msg.text, ts: msg.ts } });
    this.broadcast({ type: 'event', agentId, event: this.s.feeds[agentId].at(-1), agent: this.agentView(a) });
    return { ok: true, id: msg.id, nodeOnline: this.conns.has(a.nodeId) };
  }

  ack(nodeId, agentKey, ids) {
    const agentId = `${nodeId}:${agentKey}`;
    if (!Array.isArray(ids) || !this.s.agents[agentId]) return;
    this.store.mutate((s) => {
      for (const q of s.queues[agentId] || []) if (ids.includes(q.id)) q.delivered = true;
      for (const ev of s.feeds[agentId] || []) if (ev.kind === 'owner_message' && ids.includes(ev.id)) ev.delivered = true;
      s.queues[agentId] = (s.queues[agentId] || []).filter((q) => !q.delivered);
      s.agents[agentId].status = 'working';
      s.agents[agentId].holdUntil = null;
    });
    this.broadcast({ type: 'delivered', agentId, ids, agent: this.agentView(this.s.agents[agentId]) });
  }

  pushControls(nodeId) {
    for (const a of Object.values(this.s.agents)) {
      if (a.nodeId !== nodeId) continue;
      this.sendToNode(nodeId, { t: 'control', agentKey: a.agentKey, hold: a.hold, holdMinutes: a.holdMinutes, stop: !!a.stopRequested });
      for (const q of this.s.queues[a.id] || []) {
        if (!q.delivered) this.sendToNode(nodeId, { t: 'deliver', agentKey: a.agentKey, msg: { id: q.id, text: q.text, ts: q.ts } });
      }
    }
  }

  setAgent(agentId, patch, actor) {
    const a = this.s.agents[agentId];
    if (!a) return null;
    this.store.mutate((s) => {
      const x = s.agents[agentId];
      if (patch.hold !== undefined) x.hold = patch.hold;
      if (patch.holdMinutes !== undefined) x.holdMinutes = Math.round(patch.holdMinutes);
      if (patch.pinned !== undefined) x.pinned = patch.pinned;
      if (patch.title !== undefined) x.title = patch.title.slice(0, 120);
      if (patch.stopRequested !== undefined) x.stopRequested = patch.stopRequested;
      if (patch.unread !== undefined) x.unread = 0;
    });
    if (patch.hold !== undefined || patch.stopRequested !== undefined) {
      this.store.audit('agent_settings', actor, { agent: a.title || agentId, ...patch });
    }
    this.sendToNode(a.nodeId, { t: 'control', agentKey: a.agentKey, hold: a.hold, holdMinutes: a.holdMinutes, stop: !!a.stopRequested });
    this.broadcast({ type: 'agent', agent: this.agentView(a) });
    return a;
  }

  stopAgent(agentId, actor) {
    const a = this.setAgent(agentId, { stopRequested: true, hold: false }, actor);
    if (!a) return null;
    // the stop flag is consumed by the agent's preToolUse hook; clear it after a while
    setTimeout(() => {
      if (this.s.agents[agentId]?.stopRequested) this.setAgent(agentId, { stopRequested: false }, 'system');
    }, 10 * 60_000).unref();
    return a;
  }

  // ---------- connection links ----------
  /**
   * @param {object} o
   * @param {string} o.label
   * @param {string|null} o.folder folder id, 'new' (one folder per machine) or null
   * @param {string} [o.folderName] name for a single new folder shared by everyone using this link
   * @param {number} o.maxUses 0 = unlimited
   * @param {number} o.ttlHours
   */
  createLink({ label, folder, folderName, maxUses, ttlHours }, actor) {
    const id = randomId(9);
    const secret = rand(32);
    const exp = Date.now() + ttlHours * 3600_000;
    let folderId = folder;
    this.store.mutate((s) => {
      for (const [k, l] of Object.entries(s.links)) if (l.exp < Date.now() - 7 * 86400_000) delete s.links[k];
      if (folderName) folderId = this.makeFolder(s, folderName);
      s.links[id] = { id, secret: b64u(secret), label: cleanName(label, ''), folder: folderId || null, folderName: null, maxUses, uses: 0, exp, created: Date.now(), revoked: false, nodes: [] };
    });
    this.store.audit('link_created', actor, { id, label, folder: folderId, maxUses, ttlHours });
    return { id, exp, link: encodeLink({ endpoints: this.endpoints(), id, secret, hub: this.cfg.nodeName }) };
  }

  revokeLink(id, actor) {
    if (!this.s.links[id]) return false;
    this.store.mutate((s) => { s.links[id].revoked = true; });
    this.store.audit('link_revoked', actor, { id });
    return true;
  }

  // ---------- agents (machines) ----------
  updateNode(nodeId, patch, actor) {
    const n = this.s.nodes[nodeId];
    if (!n || n.revoked) return false;
    this.store.mutate((s) => {
      const x = s.nodes[nodeId];
      if (patch.name !== undefined) x.name = cleanName(patch.name, x.name);
      if (patch.folderId !== undefined) x.folderId = patch.folderId && s.folders[patch.folderId] ? patch.folderId : null;
      if (patch.moveProjects && x.folderId) for (const p of Object.values(s.projects)) if (p.nodeId === nodeId) p.folderId = x.folderId;
      if (patch.readOnly !== undefined) x.readOnly = patch.readOnly;
    });
    this.store.audit('agent_updated', actor, { nodeId, ...patch });
    this.broadcast({ type: 'state' });
    return true;
  }

  revokeNode(nodeId, actor) {
    if (nodeId === this.nodeId || !this.s.nodes[nodeId]) return false;
    this.store.mutate((s) => {
      s.nodes[nodeId].revoked = true;
      s.nodes[nodeId].key = null;
    });
    const c = this.conns.get(nodeId);
    if (c && !c.local) {
      c.link.send({ t: 'revoked' });
      c.ws.close(4005, 'revoked');
    }
    this.store.audit('agent_revoked', actor, { nodeId });
    this.broadcast({ type: 'state' });
    return true;
  }

  forgetNode(nodeId, actor) {
    const n = this.s.nodes[nodeId];
    if (!n || !n.revoked) return false;
    this.store.mutate((s) => {
      delete s.nodes[nodeId];
      for (const [id, a] of Object.entries(s.agents)) {
        if (a.nodeId !== nodeId) continue;
        delete s.agents[id];
        delete s.feeds[id];
        delete s.queues[id];
      }
      for (const [id, p] of Object.entries(s.projects)) if (p.nodeId === nodeId) delete s.projects[id];
    });
    this.store.audit('agent_forgotten', actor, { nodeId, name: n.name });
    return true;
  }

  // ---------- panel state ----------
  panelState() {
    const nodes = Object.entries(this.s.nodes).map(([id, n]) => {
      const c = this.conns.get(id);
      const { key, ...rest } = n;
      return { id, ...rest, online: !!c, isHub: id === this.nodeId, paused: c?.info.paused || false, connectedAt: c?.connectedAt || null };
    });
    const agents = Object.values(this.s.agents)
      .filter((a) => Date.now() - a.lastActivity < LIMITS.agentsOfflineDays * 86400_000 || a.pinned)
      .map((a) => this.agentView(a));
    const links = Object.values(this.s.links).map(({ secret, ...l }) => ({ ...l, active: !l.revoked && l.exp > Date.now() && (!l.maxUses || l.uses < l.maxUses) }));
    const t = this.s.telegram;
    return {
      hub: {
        id: this.s.hubId, name: this.cfg.nodeName, repo: this.cfg.repo || DEFAULT_REPO, url: this.url, tunnelUrl: this.tunnelUrl,
        tunnelMode: normalizeTunnelMode(this.cfg.tunnel), tunnelHasToken: !!this.secrets.tunnelToken,
        panelLinks: this.panelLinks(), hubPort: this.cfg.hubPort,
        endpoints: this.endpoints(), network: this.net, gatewayPort: this.cfg.gatewayPort, since: this.startedAt, version: VERSION,
        keyHint: this.s.admin.keyHint, keyCreatedAt: this.s.admin.keyCreatedAt,
      },
      folders: Object.values(this.s.folders),
      projects: Object.values(this.s.projects),
      agents,
      nodes,
      links,
      settings: { holdDefaultMinutes: this.s.settings.holdDefaultMinutes },
      telegram: { connected: !!t.botToken, username: t.username, bound: !!t.chatId, userName: t.userName, approveLogins: t.approveLogins, miniAppLogin: t.miniAppLogin, notify: t.notify, bindPending: !t.chatId && t.bindExp > Date.now() },
      activity: this.activityView(),
    };
  }

  activityView() {
    const st = this.s.stats || { hours: {}, proj: {} };
    const from = Math.floor(Date.now() / 3600_000) - 24 * 15;
    const hours = Object.entries(st.hours).filter(([h]) => Number(h) >= from).map(([h, r]) => [Number(h), ...r]);
    const proj = {};
    for (const [pid, p] of Object.entries(st.proj)) proj[pid] = Object.entries(p).map(([h, n]) => [Number(h), n]);
    return { hours, proj };
  }

  sessionIdFromReq(req) {
    const id = parseCookies(req.headers.cookie)[COOKIE.session];
    return id ? sha256(id) : null;
  }
}
