export class TelegramError extends Error {
  constructor(method, code, description) {
    super(`Telegram ${method}: ${code} ${description}`);
    this.code = code;
    this.description = description;
  }
}

/** Minimal Bot API client. The token never appears in errors or logs. */
export class Telegram {
  constructor(token, base = 'https://api.telegram.org') {
    Object.defineProperty(this, 'token', { value: token, enumerable: false });
    this.base = base.replace(/\/$/, '');
  }

  async call(method, params = {}, { timeoutMs = 30_000, signal } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const onAbort = () => ctrl.abort();
    signal?.addEventListener('abort', onAbort);
    try {
      const res = await fetch(`${this.base}/bot${this.token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal: ctrl.signal,
      });
      const data = await res.json().catch(() => ({ ok: false, error_code: res.status, description: 'bad json' }));
      if (!data.ok) throw new TelegramError(method, data.error_code, data.description);
      return data.result;
    } catch (e) {
      if (e instanceof TelegramError) throw e;
      throw new TelegramError(method, 0, e.name === 'AbortError' ? 'timeout' : 'network error');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
}

export const escapeHtml = (s) =>
  String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
