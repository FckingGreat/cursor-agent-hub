// Tiny Telegram Mini App shim (no external script, so the CSP can stay 'self'-only).
function parseLaunch() {
  const hash = location.hash || '';
  const i = hash.indexOf('tgWebAppData=');
  let route = hash;
  let params = null;
  if (i >= 0) {
    const before = hash.slice(0, i).replace(/[?&#]+$/, '');
    route = before.startsWith('#/') ? before : '#/';
    params = new URLSearchParams(hash.slice(i));
  }
  return { route, params };
}

const { route, params } = parseLaunch();
if (params) {
  sessionStorage.setItem('tg.initData', params.get('tgWebAppData') || '');
  sessionStorage.setItem('tg.theme', params.get('tgWebAppThemeParams') || '');
  sessionStorage.setItem('tg.platform', params.get('tgWebAppPlatform') || '');
  history.replaceState(null, '', `${location.pathname}${route}`);
}

function postEvent(type, data = {}) {
  try {
    if (window.TelegramWebviewProxy?.postEvent) window.TelegramWebviewProxy.postEvent(type, JSON.stringify(data));
    else if (window.external && 'notify' in window.external) window.external.notify(JSON.stringify({ eventType: type, eventData: data }));
    else if (window.parent !== window) window.parent.postMessage(JSON.stringify({ eventType: type, eventData: data }), 'https://web.telegram.org');
  } catch {
    /* not inside telegram */
  }
}

let theme = {};
try {
  theme = JSON.parse(sessionStorage.getItem('tg.theme') || '{}') || {};
} catch {
  theme = {};
}

export const tg = {
  initData: sessionStorage.getItem('tg.initData') || '',
  get isMiniApp() {
    return !!this.initData;
  },
  theme,
  isDarkTheme() {
    const bg = theme.bg_color;
    if (!bg || !/^#[0-9a-f]{6}$/i.test(bg)) return null;
    const n = parseInt(bg.slice(1), 16);
    const lum = (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
    return lum < 0.5;
  },
  ready() {
    postEvent('web_app_ready');
    postEvent('web_app_expand');
  },
  haptic(kind = 'light') {
    if (!this.isMiniApp) return;
    if (kind === 'success' || kind === 'error' || kind === 'warning') postEvent('web_app_trigger_haptic_feedback', { type: 'notification', notification_type: kind });
    else postEvent('web_app_trigger_haptic_feedback', { type: 'impact', impact_style: kind });
  },
  setColors(bg) {
    postEvent('web_app_set_header_color', { color: bg });
    postEvent('web_app_set_background_color', { color: bg });
  },
};
