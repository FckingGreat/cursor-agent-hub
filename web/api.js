let csrf = '';
let onUnauthorized = () => {};

export function setCsrf(v) {
  csrf = v || '';
}

export function setUnauthorizedHandler(fn) {
  onUnauthorized = fn;
}

/** Soft logout without location.reload() — avoids endless boot spinner on mobile tab switches. */
export function notifyUnauthorized() {
  onUnauthorized();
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

/** Live updates with automatic reconnect. Does not reload the page on tab switches. */
export function connectLive(onMessage, onAuthLost) {
  let ws;
  let closed = false;
  let delay = 1000;
  let timer = null;
  let authFails = 0;
  const open = () => {
    if (closed) return;
    // iOS/Safari freeze WS when backgrounded; wait until visible again
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      timer = setTimeout(open, 1500);
      return;
    }
    try {
      ws?.close();
    } catch { /* ignore */ }
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/api/live`);
    ws.onopen = () => {
      delay = 1000;
      authFails = 0;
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
      // While backgrounded (iOS/Safari), WS dies often — just reconnect, never soft-logout from a blip
      const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      if (!hidden) {
        fetch('/api/auth/state', { credentials: 'same-origin', cache: 'no-store' })
          .then((r) => r.json())
          .then((s) => {
            if (s.stage === 'ok') {
              authFails = 0;
              return;
            }
            if (s.stage === 'key' || s.stage === 'locked' || s.stage === 'approve') {
              authFails += 1;
              if (authFails >= 3) {
                closed = true;
                onAuthLost();
              }
            }
          })
          .catch(() => { /* network blip — keep UI, reconnect */ });
      }
      timer = setTimeout(() => !closed && open(), delay);
      delay = Math.min(delay * 2, 15000);
    };
  };
  const onVis = () => {
    if (document.visibilityState === 'visible' && !closed && (!ws || ws.readyState > 1)) {
      delay = 1000;
      open();
    }
  };
  document.addEventListener('visibilitychange', onVis);
  open();
  return () => {
    closed = true;
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', onVis);
    try { ws?.close(); } catch { /* ignore */ }
  };
}
