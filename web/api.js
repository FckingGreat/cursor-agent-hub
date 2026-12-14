let csrf = '';
let onUnauthorized = () => {};

export function setCsrf(v) {
  csrf = v || '';
}

export function setUnauthorizedHandler(fn) {
  onUnauthorized = fn;
}

export class ApiError extends Error {
  constructor(status, message, data) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

export async function api(path, body, { method } = {}) {
  const m = method || (body === undefined ? 'GET' : 'POST');
  const res = await fetch(path, {
    method: m,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: m === 'GET' ? {} : { 'content-type': 'application/json', 'x-csrf-token': csrf },
    body: m === 'GET' ? undefined : JSON.stringify(body || {}),
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  if (res.status === 401 && !path.startsWith('/api/auth/')) onUnauthorized();
  if (!res.ok) throw new ApiError(res.status, data.error || `Ошибка ${res.status}`, data);
  return data;
}

/** Live updates with automatic reconnect. */
export function connectLive(onMessage, onAuthLost) {
  let ws;
  let closed = false;
  let delay = 1000;
  const open = () => {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/api/live`);
    ws.onopen = () => {
      delay = 1000;
      onMessage({ type: 'live', online: true });
    };
    ws.onmessage = (e) => {
      try {
        onMessage(JSON.parse(e.data));
      } catch {
        /* ignore */
      }
    };
    ws.onclose = (e) => {
      onMessage({ type: 'live', online: false });
      if (closed) return;
      if (e.code === 4001) {
        onAuthLost();
        return;
      }
      fetch('/api/auth/state', { credentials: 'same-origin', cache: 'no-store' })
        .then((r) => r.json())
        .then((s) => {
          if (s.stage !== 'ok') {
            closed = true;
            onAuthLost();
          }
        })
        .catch(() => {});
      setTimeout(() => !closed && open(), delay);
      delay = Math.min(delay * 2, 15000);
    };
  };
  open();
  return () => {
    closed = true;
    ws?.close();
  };
}
