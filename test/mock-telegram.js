// Minimal in-memory Telegram Bot API for local tests (same getUpdates conflict semantics as the real API).
import http from 'node:http';

export function startMockTelegram({ port = 0, autoApprove = false } = {}) {
  const chats = new Map(); // chatId -> { messages: Map, pinned: [] }
  const updates = [];
  let updateId = 1;
  let nextMsgId = 100;
  let poller = null; // { res, timer, offset }
  const sent = [];

  const chat = (id) => {
    if (!chats.has(id)) chats.set(id, { messages: new Map(), pinned: [] });
    return chats.get(id);
  };

  const flushPoller = () => {
    if (!poller) return;
    const list = updates.filter((u) => u.update_id >= poller.offset);
    if (!list.length) return;
    const p = poller;
    poller = null;
    clearTimeout(p.timer);
    p.res.end(JSON.stringify({ ok: true, result: list }));
  };

  const inject = (u) => {
    updates.push({ update_id: updateId++, ...u });
    flushPoller();
  };

  const methods = {
    getMe: () => ({ id: 1, is_bot: true, username: 'mock_hub_bot', first_name: 'Mock' }),
    getChat: ({ chat_id }) => {
      const c = chat(chat_id);
      const pid = c.pinned.at(-1);
      return { id: chat_id, type: 'private', pinned_message: pid ? c.messages.get(pid) : undefined };
    },
    sendMessage: ({ chat_id, text, reply_markup }) => {
      const m = { message_id: nextMsgId++, chat: { id: chat_id, type: 'private' }, date: Math.floor(Date.now() / 1000), text, reply_markup };
      chat(chat_id).messages.set(m.message_id, m);
      sent.push(m);
      const ap = reply_markup?.inline_keyboard?.flat().find((b) => String(b.callback_data || '').startsWith('ap:'));
      if (ap && autoApprove) setTimeout(() => press(chat_id, m.message_id, ap.callback_data), 300);
      return m;
    },
    editMessageText: ({ chat_id, message_id, text }) => {
      const m = chat(chat_id).messages.get(message_id);
      if (!m) throw Object.assign(new Error('Bad Request: message to edit not found'), { code: 400 });
      if (m.text === text) throw Object.assign(new Error('Bad Request: message is not modified'), { code: 400 });
      m.text = text;
      m.edit_date = Math.floor(Date.now() / 1000);
      return m;
    },
    editMessageReplyMarkup: ({ chat_id, message_id, reply_markup }) => {
      const m = chat(chat_id).messages.get(message_id);
      if (m) m.reply_markup = reply_markup;
      return true;
    },
    pinChatMessage: ({ chat_id, message_id }) => {
      const c = chat(chat_id);
      if (!c.messages.has(message_id)) throw Object.assign(new Error('Bad Request: message not found'), { code: 400 });
      c.pinned = c.pinned.filter((x) => x !== message_id);
      c.pinned.push(message_id);
      return true;
    },
    unpinAllChatMessages: ({ chat_id }) => {
      chat(chat_id).pinned = [];
      return true;
    },
    deleteMessage: ({ chat_id, message_id }) => {
      const c = chat(chat_id);
      c.messages.delete(message_id);
      c.pinned = c.pinned.filter((x) => x !== message_id);
      return true;
    },
    answerCallbackQuery: () => true,
    setMyCommands: () => true,
    deleteWebhook: () => true,
    setChatMenuButton: () => true,
  };

  function press(chatId, messageId, data, fromId = chatId) {
    inject({ callback_query: { id: String(Math.random()), from: { id: fromId }, data, message: { message_id: messageId, chat: { id: chatId, type: 'private' } } } });
  }

  function text(chatId, txt, { replyTo, fromId = chatId } = {}) {
    inject({
      message: {
        message_id: nextMsgId++, from: { id: fromId }, chat: { id: chatId, type: 'private' }, date: Math.floor(Date.now() / 1000), text: txt,
        reply_to_message: replyTo ? { message_id: replyTo } : undefined,
      },
    });
  }

  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const params = body ? JSON.parse(body) : {};
    const m = /^\/bot([^/]+)\/(\w+)$/.exec(req.url);
    res.setHeader('content-type', 'application/json');
    if (!m) return res.end(JSON.stringify({ ok: false, error_code: 404, description: 'Not Found' }));
    const method = m[2];
    if (m[1].includes('BAD')) return res.end(JSON.stringify({ ok: false, error_code: 401, description: 'Unauthorized' }));
    if (method === 'getUpdates') {
      if (poller) {
        const old = poller;
        poller = null;
        clearTimeout(old.timer);
        old.res.end(JSON.stringify({ ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request' }));
      }
      const offset = params.offset || 0;
      for (let i = updates.length - 1; i >= 0; i--) if (updates[i].update_id < offset) updates.splice(i, 1);
      poller = { res, offset, timer: null };
      poller.timer = setTimeout(() => {
        if (poller?.res === res) {
          poller = null;
          res.end(JSON.stringify({ ok: true, result: [] }));
        }
      }, Math.min(params.timeout || 0, 3) * 1000);
      req.on('close', () => { if (poller?.res === res) poller = null; });
      flushPoller();
      return undefined;
    }
    const fn = methods[method];
    if (!fn) return res.end(JSON.stringify({ ok: false, error_code: 404, description: `no method ${method}` }));
    try {
      return res.end(JSON.stringify({ ok: true, result: fn(params) }));
    } catch (e) {
      return res.end(JSON.stringify({ ok: false, error_code: e.code || 400, description: e.message }));
    }
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        sent,
        chats,
        press,
        text,
        lastWithButton: (prefix) => [...sent].reverse().find((m) => m.reply_markup?.inline_keyboard?.flat().some((b) => String(b.callback_data || '').startsWith(prefix))),
        close: () => new Promise((r) => server.close(r)),
        server,
      });
    });
  });
}
