import { Telegram, escapeHtml } from '../telegram.js';
import { randomId, safeEqual } from '../crypto.js';
import { log } from '../log.js';
import { HttpError } from './http.js';
import { LIMITS } from './state.js';
import { uaSummary } from './auth.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const STATUS = { working: 'работает', waiting: 'ждёт ответа', idle: 'свободен', ended: 'завершён' };
const BIND_MS = 15 * 60_000;

/** Optional Telegram bot: bound from the panel to exactly one Telegram account. */
export class Bot {
  constructor(hub) {
    this.hub = hub;
    this.tg = null;
    this.running = false;
    this.ctrl = null;
    this.gen = 0;
  }

  get s() {
    return this.hub.store.state;
  }

  get t() {
    return this.s.telegram;
  }

  get bound() {
    return !!(this.t.botToken && this.t.chatId);
  }

  isHttps() {
    return /^https:\/\//.test(this.hub.url || '');
  }

  panelUrl(hash = '') {
    return `${this.hub.url}/${hash ? `#${hash}` : ''}`;
  }

  start() {
    if (!this.t.botToken || this.running) return;
    this.tg = new Telegram(this.t.botToken, this.hub.cfg.telegramApiBase);
    this.running = true;
    const gen = ++this.gen;
    this.loop(gen);
    this.setup().catch((e) => log.warn('bot setup', e.message));
  }

  stop() {
    this.running = false;
    this.gen += 1;
    this.ctrl?.abort();
  }

  // ---------- connect / bind (from the panel) ----------
  async connect(botToken, actor) {
    const tg = new Telegram(botToken, this.hub.cfg.telegramApiBase);
    let me;
    try {
      me = await tg.call('getMe', {}, { timeoutMs: 15_000 });
    } catch (e) {
      throw new HttpError(400, e.code === 401 || e.code === 404 ? 'Telegram не принял токен бота' : 'Telegram недоступен, попробуйте позже');
    }
    if (!me?.is_bot || !me.username) throw new HttpError(400, 'Это не токен бота');
    this.stop();
    this.hub.store.mutate((s) => {
      Object.assign(s.telegram, { botToken, username: me.username, chatId: null, userId: null, userName: null, offset: 0, notifyMap: {}, bindCode: null, bindExp: 0 });
    });
    this.hub.store.audit('telegram_connected', actor, { bot: me.username });
    this.start();
    return { username: me.username, ...this.newBindLink() };
  }

  newBindLink() {
    if (!this.t.botToken) throw new HttpError(400, 'Сначала подключите бота');
    const code = randomId(12);
    this.hub.store.mutate((s) => {
      s.telegram.bindCode = code;
      s.telegram.bindExp = Date.now() + BIND_MS;
    });
    this.hub.broadcast({ type: 'state' });
    return { bindUrl: `https://t.me/${this.t.username}?start=${code}`, exp: this.t.bindExp };
  }

  async disconnect(actor) {
    if (this.bound) await this.send(this.t.chatId, 'Бот отвязан от Agent Hub.').catch(() => {});
    this.stop();
    this.hub.store.mutate((s) => {
      Object.assign(s.telegram, { botToken: null, username: null, chatId: null, userId: null, userName: null, offset: 0, notifyMap: {}, bindCode: null, bindExp: 0 });
    });
    this.hub.store.audit('telegram_disconnected', actor);
    this.hub.broadcast({ type: 'state' });
  }

  async setup() {
    await this.tg.call('deleteWebhook', { drop_pending_updates: false }).catch(() => {});
    await this.tg.call('setMyCommands', {
      commands: [
        { command: 'panel', description: 'Открыть панель' },
        { command: 'chats', description: 'Активные чаты агентов' },
        { command: 'status', description: 'Состояние хаба и агентов' },
        { command: 'lock', description: 'Заблокировать панель' },
        { command: 'unlock', description: 'Разблокировать панель' },
      ],
    });
    await this.refreshMenu();
  }

  async refreshMenu() {
    if (!this.bound || !this.isHttps() || !this.tg) return;
    await this.tg.call('setChatMenuButton', { chat_id: this.t.chatId, menu_button: { type: 'web_app', text: 'Панель', web_app: { url: this.panelUrl() } } }).catch(() => {});
  }

  async loop(gen) {
    while (this.running && gen === this.gen) {
      try {
        this.ctrl = new AbortController();
        const updates = await this.tg.call(
          'getUpdates',
          { offset: this.t.offset, timeout: 25, allowed_updates: ['message', 'callback_query'] },
          { timeoutMs: 35_000, signal: this.ctrl.signal },
        );
        if (gen !== this.gen) return;
        for (const u of updates) {
          this.hub.store.mutate((s) => { s.telegram.offset = u.update_id + 1; }, { silent: true });
          await this.handle(u).catch((e) => log.warn('bot handler', e.message));
        }
      } catch (e) {
        if (!this.running || gen !== this.gen) return;
        if (e.code === 401) {
          log.error('telegram rejected the bot token, bot stopped');
          this.running = false;
          return;
        }
        await sleep(e.code === 409 ? 5000 : 3000);
      }
    }
  }

  send(chatId, text, extra = {}) {
    return this.tg.call('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra });
  }

  /** Security notices go out regardless of the notification setting. */
  async notify(html, extra) {
    if (!this.bound || !this.tg) return false;
    return this.send(this.t.chatId, html, extra).then(() => true, () => false);
  }

  openButton(hash, text = 'Открыть в панели') {
    if (!this.isHttps()) return null;
    return { text, web_app: { url: this.panelUrl(hash) } };
  }

  agentKeyboard(a) {
    const rows = [[
      { text: 'Продолжай', callback_data: `ag:cont:${a.sid}` },
      { text: a.hold ? 'На связи: вкл' : 'На связи: выкл', callback_data: `ag:hold:${a.sid}` },
      { text: 'Стоп', callback_data: `ag:stop:${a.sid}` },
    ]];
    const open = this.openButton(`/chat/${encodeURIComponent(a.id)}`);
    if (open) rows.push([open]);
    return { inline_keyboard: rows };
  }

  agentLabel(a) {
    const p = this.s.projects[a.projectId];
    const node = this.s.nodes[a.nodeId];
    return `<b>${escapeHtml(p?.name || 'проект')}</b> · ${escapeHtml(node?.name || '')}\n<i>${escapeHtml(a.title || 'чат')}</i>`;
  }

  remember(msgId, agentId) {
    this.hub.store.mutate((s) => {
      s.telegram.notifyMap[msgId] = agentId;
      const keys = Object.keys(s.telegram.notifyMap);
      if (keys.length > LIMITS.notifyMap) for (const k of keys.slice(0, keys.length - LIMITS.notifyMap)) delete s.telegram.notifyMap[k];
    }, { silent: true });
  }

  async notifyAgentStop(a, ev) {
    if (!this.bound || (!a.hold && !this.t.notify)) return;
    const text = (a.lastText || '').slice(0, 1500);
    const wait = ev.holding && ev.holdUntil
      ? `\n\n<b>Жду ответа до ${new Date(ev.holdUntil).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}</b>. Ответьте на это сообщение (reply).`
      : '\n\nОтветьте на это сообщение (reply), чтобы продолжить.';
    const html = `<b>Готово</b> · ${this.agentLabel(a)}\n\n${escapeHtml(text) || '<i>(без текста)</i>'}${wait}`;
    const m = await this.send(this.t.chatId, html, { reply_markup: this.agentKeyboard(a) }).catch(() => null);
    if (m) this.remember(m.message_id, a.id);
  }

  async requestLoginApproval(p) {
    const html = `<b>Запрос входа в панель</b>\n\nУстройство: ${escapeHtml(uaSummary(p.ua))}\nIP: <code>${escapeHtml(p.ip)}</code>\nВремя: ${new Date().toLocaleString('ru-RU')}\n\nКлюч доступа введён верно. Разрешить вход с этого устройства?`;
    return this.notify(html, {
      reply_markup: { inline_keyboard: [[{ text: 'Разрешить', callback_data: `ap:${p.approvalId}` }, { text: 'Это не я', callback_data: `dn:${p.approvalId}` }]] },
    });
  }

  // ---------- updates ----------
  isOwner(from, chat) {
    return this.bound && from && Number(from.id) === Number(this.t.userId) && (!chat || chat.type === 'private');
  }

  async tryBind(m, code) {
    const t = this.t;
    if (t.chatId || !t.bindCode || t.bindExp < Date.now() || m.chat.type !== 'private' || !code) return false;
    if (!safeEqual(code, t.bindCode)) return false;
    const name = [m.from.first_name, m.from.last_name].filter(Boolean).join(' ') || m.from.username || String(m.from.id);
    this.hub.store.mutate((s) => {
      Object.assign(s.telegram, { chatId: m.chat.id, userId: m.from.id, userName: name.slice(0, 60), bindCode: null, bindExp: 0, approveLogins: true });
    });
    this.hub.store.audit('telegram_bound', 'telegram', { user: name.slice(0, 60) });
    this.hub.broadcast({ type: 'state' });
    await this.send(m.chat.id, `<b>Agent Hub привязан</b>\n\nСюда будут приходить уведомления агентов и запросы на вход с новых устройств. Ответьте на уведомление (reply), чтобы написать агенту.\n\n/panel · /chats · /status · /lock`, this.panelMarkup());
    await this.refreshMenu();
    return true;
  }

  async handle(u) {
    if (u.callback_query) return this.onCallback(u.callback_query);
    const m = u.message;
    if (!m?.from || !m.chat) return undefined;
    const text = (m.text || '').trim();
    if (!text) return undefined;
    const [cmd, ...rest] = text.split(/\s+/);
    const command = cmd.replace(/@.*$/, '');
    if (command === '/start' && !this.t.chatId) return this.tryBind(m, rest[0]);
    if (!this.isOwner(m.from, m.chat)) return undefined;

    if (m.reply_to_message) {
      const agentId = this.t.notifyMap[m.reply_to_message.message_id];
      if (agentId && this.s.agents[agentId]) return this.deliver(m.chat.id, agentId, text);
    }
    switch (command) {
      case '/start':
      case '/help':
        return this.send(m.chat.id, '<b>Agent Hub</b>\n\n/panel - панель\n/chats - активные чаты агентов\n/status - хаб и агенты\n/lock - заблокировать панель\n/unlock - разблокировать\n\nЧтобы написать агенту, ответьте на его уведомление (reply).', this.panelMarkup());
      case '/panel':
        return this.send(m.chat.id, this.isHttps() ? 'Панель управления:' : `Панель: ${escapeHtml(this.panelUrl())}`, this.panelMarkup());
      case '/chats':
      case '/agents':
        return this.listChats(m.chat.id);
      case '/status':
        return this.status(m.chat.id);
      case '/lock':
        this.hub.auth.lock('/lock from Telegram');
        return this.send(m.chat.id, 'Панель заблокирована, все сессии завершены. Разблокировать: /unlock');
      case '/unlock':
        this.hub.auth.unlock('telegram');
        return this.send(m.chat.id, 'Панель разблокирована.');
      default: {
        const waiting = Object.values(this.s.agents).filter((a) => a.status === 'waiting');
        if (waiting.length === 1) return this.deliver(m.chat.id, waiting[0].id, text);
        return this.send(m.chat.id, waiting.length > 1
          ? 'Ответа ждут несколько чатов. Ответьте (reply) на нужное уведомление или откройте /chats.'
          : 'Чтобы написать агенту, ответьте (reply) на его уведомление или выберите чат в /chats.');
      }
    }
  }

  panelMarkup() {
    const b = this.openButton('', 'Открыть панель');
    return b ? { reply_markup: { inline_keyboard: [[b]] } } : {};
  }

  async deliver(chatId, agentId, text) {
    const out = this.hub.sendOwnerMessage(agentId, text, 'telegram');
    const a = this.s.agents[agentId];
    if (!out.ok) return this.send(chatId, `Не отправлено: ${escapeHtml(out.error)}`);
    return this.send(chatId, `Отправлено в чат «${escapeHtml(a.title || 'чат')}»${out.nodeOnline ? '' : ' (агент офлайн, доставлю при подключении)'}.`);
  }

  async listChats(chatId) {
    const agents = Object.values(this.s.agents).sort((a, b) => (b.pinned - a.pinned) || (b.lastActivity - a.lastActivity)).slice(0, 15);
    if (!agents.length) return this.send(chatId, 'Чатов пока нет. Они появятся, когда в Cursor на подключённых машинах начнётся работа.');
    for (const a of agents.slice(0, 8)) {
      const m = await this.send(chatId, `[${STATUS[a.status] || a.status}]\n${this.agentLabel(a)}`, { reply_markup: this.agentKeyboard(a) });
      this.remember(m.message_id, a.id);
    }
    if (agents.length > 8) await this.send(chatId, `И ещё ${agents.length - 8}. Все чаты в панели.`, this.panelMarkup());
    return undefined;
  }

  async status(chatId) {
    const st = this.hub.panelState();
    const nodes = st.nodes.filter((n) => !n.revoked);
    const lines = nodes.map((n) => `${n.online ? '[online] ' : '[offline]'} ${escapeHtml(n.name)}${n.isHub ? ' <b>(хаб)</b>' : ''}${n.readOnly ? ' (только чтение)' : ''}`);
    const by = (k) => st.agents.filter((a) => a.status === k).length;
    return this.send(chatId, `<b>Agent Hub</b> · ${escapeHtml(st.hub.name)} · v${st.hub.version}\n\n<b>Агенты</b> (${nodes.filter((n) => n.online).length}/${nodes.length} в сети)\n${lines.join('\n') || '-'}\n\n<b>Чаты</b>: работают ${by('working')}, ждут ${by('waiting')}, свободны ${by('idle')}\nПанель: ${this.s.locked ? 'заблокирована' : 'доступна'}`, this.panelMarkup());
  }

  async onCallback(q) {
    const answer = (text) => this.tg.call('answerCallbackQuery', { callback_query_id: q.id, text }).catch(() => {});
    if (!this.isOwner(q.from)) return answer();
    const [kind, a1, a2] = String(q.data || '').split(':');
    const clearButtons = () => this.tg.call('editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
    if (kind === 'ap') {
      const ok = this.hub.auth.approve(a1);
      await clearButtons();
      return answer(ok ? 'Вход разрешён' : 'Запрос устарел');
    }
    if (kind === 'dn') {
      this.hub.auth.deny(a1);
      await clearButtons();
      await this.send(q.message.chat.id, '<b>Попытка входа отклонена.</b> Все сессии завершены, панель заблокирована.\nКлюч доступа мог утечь: смените его командой "agent-hub reset-key" на машине хаба. Разблокировать: /unlock');
      return answer('Панель заблокирована');
    }
    if (kind === 'ag') {
      const a = this.hub.findAgent(a2);
      if (!a) return answer('Чат не найден');
      if (a1 === 'cont') {
        const out = this.hub.sendOwnerMessage(a.id, 'Продолжай.', 'telegram');
        return answer(out.ok ? 'Отправлено' : out.error);
      }
      if (a1 === 'hold') {
        this.hub.setAgent(a.id, { hold: !a.hold }, 'telegram');
        await this.tg.call('editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: this.agentKeyboard(a) }).catch(() => {});
        return answer(a.hold ? 'Агент на связи' : 'Режим «на связи» выключен');
      }
      if (a1 === 'stop') {
        this.hub.stopAgent(a.id, 'telegram');
        return answer('Агент будет остановлен');
      }
    }
    return answer();
  }
}
