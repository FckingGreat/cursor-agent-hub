let csrf = '';
let onUnauthorized = () => {};
/** After becoming visible again, ignore transient 401s briefly (iOS tab/PWA resume). */
let resumeGraceUntil = 0;

export function setCsrf(v) {
  csrf = v || '';
}

export function getCsrf() {
  return csrf;
}

export function setUnauthorizedHandler(fn) {
  onUnauthorized = fn;
}

/** Soft logout without location.reload() — avoids endless boot spinner on mobile tab switches. */
export function notifyUnauthorized() {
  onUnauthorized();
}

export function markResumeGrace(ms = 4000) {
  resumeGraceUntil = Date.now() + ms;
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
  if (res.status === 401 && !path.startsWith('/api/auth/')) {
    // Don't kick to login on the first 401s while iOS is waking the WebView
    if (Date.now() >= resumeGraceUntil) onUnauthorized();
  }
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
  let intentionalClose = false;

  const open = () => {
    if (closed) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      timer = setTimeout(open, 2000);
      return;
    }
    intentionalClose = false;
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
      // Our own hide/close — just wait for visibilitychange to reopen
      if (intentionalClose) return;
      const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      if (hidden) return;

      // 4001 = server ended session — still verify; iOS sometimes surfaces weird codes after freeze
      const checkAuth = e.code === 4001 || e.code === 1008;
      if (checkAuth || authFails > 0) {
        fetch('/api/auth/state', { credentials: 'same-origin', cache: 'no-store' })
          .then((r) => r.json())
          .then((s) => {
            if (s.stage === 'ok') {
              authFails = 0;
              if (s.csrf) setCsrf(s.csrf);
              return;
            }
            if (s.stage === 'key' || s.stage === 'locked' || s.stage === 'approve') {
              authFails += 1;
              // Need repeated confirmation while visible — never logout on a single blip
              if (authFails >= 5 && Date.now() >= resumeGraceUntil) {
                closed = true;
                onAuthLost();
              }
            }
          })
          .catch(() => { /* network blip */ });
      }
      timer = setTimeout(() => !closed && open(), delay);
      delay = Math.min(delay * 2, 15000);
    };
  };

  const onVis = () => {
    if (typeof document === 'undefined') return;
    if (document.visibilityState === 'hidden') {
      intentionalClose = true;
      clearTimeout(timer);
      try { ws?.close(1000, 'hidden'); } catch { /* ignore */ }
      return;
    }
    // Back to foreground: grace period + immediate reconnect, keep UI mounted
    markResumeGrace(5000);
    authFails = 0;
    delay = 1000;
    intentionalClose = false;
    if (!closed && (!ws || ws.readyState > 1)) open();
  };

  document.addEventListener('visibilitychange', onVis);
  // iOS pageshow after bfcache / PWA resume
  window.addEventListener('pageshow', (ev) => {
    markResumeGrace(5000);
    if (ev.persisted) onVis();
  });
  open();
  return () => {
    closed = true;
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', onVis);
    try { ws?.close(); } catch { /* ignore */ }
  };
}
