import { randomId } from '../crypto.js';
import { HttpError, Router, validate } from './http.js';

const ID = /^[A-Za-z0-9_:.-]{1,200}$/;
const COLOR = /^#[0-9a-fA-F]{6}$/;
const HOST = /^(?:[A-Za-z0-9-]{1,63}\.)*[A-Za-z0-9-]{1,63}$|^\d{1,3}(?:\.\d{1,3}){3}$|^\[[0-9a-fA-F:]+\]$/;
const HTTPS_URL = /^https:\/\/[A-Za-z0-9.-]+(?::\d{2,5})?\/?$/;
const SUDO_MS = 10 * 60_000;

export function buildApi(hub) {
  const r = new Router();
  const s = () => hub.store.state;
  const pub = { auth: false };

  const needAgent = (id) => {
    const a = s().agents[id];
    if (!a) throw new HttpError(404, 'Чат не найден');
    return a;
  };
  const needNode = (id) => {
    const n = s().nodes[id];
    if (!n) throw new HttpError(404, 'Агент не найден');
    return n;
  };
  // sensitive actions need the access key re-entered within the last 10 minutes
  const needSudo = (session) => {
    if (!(s().sessions[session.hash]?.sudoUntil > Date.now())) throw new HttpError(403, 'SUDO');
  };

  // ---------- auth ----------
  r.add('GET', '/api/auth/state', pub, ({ req, res }) => hub.auth.loginStatus(req, res).body);

  r.add('POST', '/api/auth/key', pub, async ({ req, res, body }) => {
    validate(body, { key: { type: 'string', min: 1, max: 200 }, initData: { type: 'string', max: 4096, optional: true } });
    return hub.auth.loginKey(req, res, body);
  });

  r.add('POST', '/api/auth/telegram', pub, ({ req, res, body }) => {
    validate(body, { initData: { type: 'string', min: 1, max: 4096 } });
    return hub.auth.loginTelegram(req, res, body);
  });

  r.add('POST', '/api/auth/logout', {}, ({ req, res }) => {
    hub.auth.logout(req, res);
    return { ok: true };
  });

  r.add('POST', '/api/auth/confirm', {}, ({ req, body, session }) => {
    validate(body, { key: { type: 'string', min: 1, max: 200 } });
    const wait = hub.auth.retryAfter(req.ip);
    if (wait > 0) return { status: 429, body: { error: 'Слишком много попыток', retryAfterMs: wait } };
    if (!hub.auth.checkKey(body.key)) {
      hub.auth.recordFail(req.ip, 'confirm');
      throw new HttpError(401, 'Неверный ключ доступа');
    }
    hub.store.mutate((st) => { if (st.sessions[session.hash]) st.sessions[session.hash].sudoUntil = Date.now() + SUDO_MS; }, { silent: true });
    return { ok: true, until: Date.now() + SUDO_MS };
  });

  r.add('POST', '/api/auth/reset-key', {}, ({ session }) => {
    needSudo(session);
    return { key: hub.auth.resetKey('panel') };
  });

  // ---------- state & chats ----------
  r.add('GET', '/api/state', {}, () => hub.panelState());

  r.add('GET', '/api/agents/:id/feed', {}, ({ params }) => {
    needAgent(params.id);
    return { events: s().feeds[params.id] || [] };
  });

  r.add('POST', '/api/agents/:id/read', {}, ({ params }) => {
    needAgent(params.id);
    hub.setAgent(params.id, { unread: 0 }, 'panel');
    return { ok: true };
  });

  r.add('POST', '/api/agents/:id/message', {}, ({ params, body }) => {
    validate(body, { text: { type: 'string', min: 1, max: 20000 } });
    needAgent(params.id);
    const out = hub.sendOwnerMessage(params.id, body.text, 'panel');
    if (!out.ok) throw new HttpError(409, out.error);
    return out;
  });

  r.add('POST', '/api/agents/:id/settings', {}, ({ params, body }) => {
    validate(body, {
      hold: { type: 'boolean', optional: true },
      holdMinutes: { type: 'number', min: 1, max: 240, optional: true },
      pinned: { type: 'boolean', optional: true },
      title: { type: 'string', max: 120, optional: true },
    });
    needAgent(params.id);
    return { agent: hub.agentView(hub.setAgent(params.id, body, 'panel')) };
  });

  r.add('POST', '/api/agents/:id/stop', {}, ({ params }) => {
    needAgent(params.id);
    hub.stopAgent(params.id, 'panel');
    return { ok: true };
  });

  r.add('POST', '/api/agents/:id/forget', {}, ({ params }) => {
    needAgent(params.id);
    hub.store.mutate((st) => {
      delete st.agents[params.id];
      delete st.feeds[params.id];
      delete st.queues[params.id];
    });
    hub.broadcast({ type: 'state' });
    return { ok: true };
  });

  // ---------- folders & projects ----------
  const folderSpec = {
    name: { type: 'string', min: 1, max: 60 },
    color: { type: 'string', pattern: COLOR, optional: true },
    parentId: { type: 'nullable-string', pattern: ID, optional: true },
  };

  r.add('POST', '/api/folders', {}, ({ body }) => {
    validate(body, folderSpec);
    if (body.parentId && !s().folders[body.parentId]) throw new HttpError(400, 'Нет родительской папки');
    const id = randomId(6);
    hub.store.mutate((st) => {
      st.folders[id] = { id, name: body.name.trim(), color: body.color || '#ff6a3d', parentId: body.parentId || null, order: Date.now(), created: Date.now() };
    });
    hub.broadcast({ type: 'state' });
    return { folder: s().folders[id] };
  });

  r.add('POST', '/api/folders/:id', {}, ({ params, body }) => {
    validate(body, { ...folderSpec, name: { ...folderSpec.name, optional: true } });
    if (!s().folders[params.id]) throw new HttpError(404, 'Папка не найдена');
    if (body.parentId) {
      let p = body.parentId;
      while (p) {
        if (p === params.id) throw new HttpError(400, 'Нельзя вложить папку саму в себя');
        p = s().folders[p]?.parentId;
      }
      if (!s().folders[body.parentId]) throw new HttpError(400, 'Нет родительской папки');
    }
    hub.store.mutate((st) => Object.assign(st.folders[params.id], body));
    hub.broadcast({ type: 'state' });
    return { folder: s().folders[params.id] };
  });

  r.add('POST', '/api/folders/:id/delete', {}, ({ params }) => {
    const f = s().folders[params.id];
    if (!f) throw new HttpError(404, 'Папка не найдена');
    hub.store.mutate((st) => {
      for (const x of Object.values(st.folders)) if (x.parentId === params.id) x.parentId = f.parentId || null;
      for (const p of Object.values(st.projects)) if (p.folderId === params.id) p.folderId = f.parentId || null;
      for (const n of Object.values(st.nodes)) if (n.folderId === params.id) n.folderId = f.parentId || null;
      for (const l of Object.values(st.links)) if (l.folder === params.id) l.folder = null;
      delete st.folders[params.id];
    });
    hub.broadcast({ type: 'state' });
    return { ok: true };
  });

  r.add('POST', '/api/projects/:id', {}, ({ params, body }) => {
    validate(body, { name: { type: 'string', min: 1, max: 80, optional: true }, folderId: { type: 'nullable-string', pattern: ID, optional: true } });
    if (!s().projects[params.id]) throw new HttpError(404, 'Проект не найден');
    if (body.folderId && !s().folders[body.folderId]) throw new HttpError(400, 'Папка не найдена');
    hub.store.mutate((st) => Object.assign(st.projects[params.id], body));
    hub.broadcast({ type: 'state' });
    return { project: s().projects[params.id] };
  });

  r.add('POST', '/api/settings', {}, ({ body }) => {
    validate(body, { holdDefaultMinutes: { type: 'number', min: 1, max: 240, optional: true } });
    hub.store.mutate((st) => Object.assign(st.settings, body));
    return { ok: true };
  });

  // ---------- agents (machines) & connection links ----------
  r.add('POST', '/api/links', {}, ({ body }) => {
    validate(body, {
      label: { type: 'string', max: 60, optional: true },
      folder: { type: 'nullable-string', pattern: ID, optional: true },
      folderName: { type: 'string', min: 1, max: 60, optional: true },
      maxUses: { type: 'number', min: 0, max: 1000 },
      ttlHours: { type: 'number', min: 1, max: 24 * 30 },
    });
    if (body.folder && body.folder !== 'new' && !s().folders[body.folder]) throw new HttpError(400, 'Папка не найдена');
    const out = hub.createLink({ label: body.label || '', folder: body.folder || null, folderName: body.folderName, maxUses: Math.round(body.maxUses), ttlHours: body.ttlHours }, 'panel');
    hub.broadcast({ type: 'state' });
    return out;
  });

  r.add('POST', '/api/links/:id/revoke', {}, ({ params }) => {
    if (!hub.revokeLink(params.id, 'panel')) throw new HttpError(404, 'Ссылка не найдена');
    hub.broadcast({ type: 'state' });
    return { ok: true };
  });

  r.add('POST', '/api/nodes/:id', {}, ({ params, body }) => {
    validate(body, {
      name: { type: 'string', min: 1, max: 60, optional: true },
      folderId: { type: 'nullable-string', pattern: ID, optional: true },
      moveProjects: { type: 'boolean', optional: true },
      readOnly: { type: 'boolean', optional: true },
    });
    needNode(params.id);
    if (body.folderId && !s().folders[body.folderId]) throw new HttpError(400, 'Папка не найдена');
    if (!hub.updateNode(params.id, body, 'panel')) throw new HttpError(409, 'Агент отключён');
    return { ok: true };
  });

  r.add('POST', '/api/nodes/:id/revoke', {}, ({ params, session }) => {
    needSudo(session);
    needNode(params.id);
    if (!hub.revokeNode(params.id, 'panel')) throw new HttpError(400, 'Нельзя отключить машину хаба');
    return { ok: true };
  });

  r.add('POST', '/api/nodes/:id/forget', {}, ({ params }) => {
    needNode(params.id);
    if (!hub.forgetNode(params.id, 'panel')) throw new HttpError(400, 'Сначала отключите агента');
    hub.broadcast({ type: 'state' });
    return { ok: true };
  });

  r.add('POST', '/api/network', {}, async ({ body, session }) => {
    needSudo(session);
    validate(body, { publicHost: { type: 'nullable-string', pattern: HOST, max: 255 }, publicUrl: { type: 'nullable-string', pattern: HTTPS_URL, max: 255 } });
    await hub.setNetwork(body, 'panel');
    return { ok: true, endpoints: hub.endpoints(), url: hub.url };
  });

  r.add('POST', '/api/tunnel', {}, ({ body, session }) => {
    needSudo(session);
    validate(body, {
      mode: { type: 'string', pattern: /^(none|named|quick|cloudflared)$/, optional: true },
      token: { type: 'string', min: 20, max: 2048, optional: true },
      clearToken: { type: 'boolean', optional: true },
    });
    return hub.setTunnel(body, 'panel');
  });

  // ---------- Telegram (optional) ----------
  r.add('POST', '/api/telegram/connect', {}, async ({ body, session }) => {
    needSudo(session);
    validate(body, { botToken: { type: 'string', min: 20, max: 100, pattern: /^\d{5,15}:[A-Za-z0-9_-]{30,60}$/ } });
    return hub.bot.connect(body.botToken, 'panel');
  });

  r.add('POST', '/api/telegram/bind-link', {}, () => hub.bot.newBindLink());

  r.add('POST', '/api/telegram/disconnect', {}, async ({ session }) => {
    needSudo(session);
    await hub.bot.disconnect('panel');
    return { ok: true };
  });

  r.add('POST', '/api/telegram/settings', {}, ({ body, session }) => {
    validate(body, { approveLogins: { type: 'boolean', optional: true }, miniAppLogin: { type: 'boolean', optional: true }, notify: { type: 'boolean', optional: true } });
    if (body.approveLogins === false || body.miniAppLogin === true) needSudo(session);
    hub.store.mutate((st) => Object.assign(st.telegram, body));
    hub.store.audit('telegram_settings', 'panel', body);
    hub.broadcast({ type: 'state' });
    return { ok: true };
  });

  // ---------- security ----------
  r.add('GET', '/api/security', {}, ({ session }) => ({
    sessions: Object.entries(s().sessions).map(([h, x]) => ({ id: h.slice(0, 16), created: x.created, lastSeen: x.lastSeen, ip: x.ip, ua: x.ua, via: x.via, current: h === session.hash })),
    devices: Object.entries(s().devices).map(([h, d]) => ({ id: h.slice(0, 16), ...d })),
    sudoUntil: s().sessions[session.hash]?.sudoUntil || 0,
    auditOk: hub.store.verifyAudit() === -1,
    audit: s().audit.slice(-300).reverse(),
  }));

  r.add('POST', '/api/sessions/:id/revoke', {}, ({ params }) => {
    const h = Object.keys(s().sessions).find((x) => x.startsWith(params.id));
    if (!h) throw new HttpError(404, 'Сессия не найдена');
    hub.store.mutate((st) => delete st.sessions[h]);
    hub.store.audit('session_revoked', 'panel', { id: params.id });
    hub.checkLiveSessions();
    return { ok: true };
  });

  r.add('POST', '/api/sessions/revoke-all', {}, () => {
    hub.auth.revokeAllSessions('panel');
    return { ok: true };
  });

  r.add('POST', '/api/devices/:id/revoke', {}, ({ params }) => {
    const h = Object.keys(s().devices).find((x) => x.startsWith(params.id));
    if (!h) throw new HttpError(404, 'Устройство не найдено');
    hub.store.mutate((st) => {
      delete st.devices[h];
      for (const [sh, x] of Object.entries(st.sessions)) if (x.device === h) delete st.sessions[sh];
    });
    hub.store.audit('device_revoked', 'panel', { id: params.id });
    hub.checkLiveSessions();
    return { ok: true };
  });

  return r;
}
