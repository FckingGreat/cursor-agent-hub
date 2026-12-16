import { html, render, useState, useEffect, useMemo, useRef, useCallback, createContext, useContext } from './vendor/preact-htm.mjs';
import { api, setCsrf, getCsrf, setUnauthorizedHandler, notifyUnauthorized, connectLive, markResumeGrace } from './api.js';
import { renderMarkdown, codeBlockHtml, sanitizeHtml, lineDiff } from './md.js';
import { tg } from './tg.js';

const STATE_CACHE_KEY = 'ah_state_v1';
function readStateCache() {
  try {
    const j = JSON.parse(sessionStorage.getItem(STATE_CACHE_KEY) || 'null');
    return j?.data ? j : null;
  } catch {
    return null;
  }
}
function writeStateCache(data) {
  try {
    if (data) sessionStorage.setItem(STATE_CACHE_KEY, JSON.stringify({ data, csrf: getCsrf(), ts: Date.now() }));
  } catch { /* quota / private mode */ }
}
function clearStateCache() {
  try { sessionStorage.removeItem(STATE_CACHE_KEY); } catch { /* ignore */ }
}

// ============ prefs & theme ============
const prefs = {
  theme: localStorage.getItem('pref.theme') || 'auto',
  font: Number(localStorage.getItem('pref.font')) || 15,
  wrap: localStorage.getItem('pref.wrap') === '1',
};
function applyPrefs() {
  const sys = matchMedia('(prefers-color-scheme: dark)').matches;
  const dark = prefs.theme === 'dark' || (prefs.theme === 'auto' && (tg.isDarkTheme() ?? sys));
  const root = document.documentElement;
  root.dataset.theme = dark ? 'dark' : 'light';
  root.style.setProperty('--fs', `${prefs.font}px`);
  root.classList.toggle('wrap-code', prefs.wrap);
  tg.setColors(dark ? '#0a0a0b' : '#f2f2f3');
}
function setPref(k, v) {
  prefs[k] = v;
  localStorage.setItem(`pref.${k}`, typeof v === 'boolean' ? (v ? '1' : '0') : String(v));
  applyPrefs();
}
applyPrefs();
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyPrefs);

// ============ global store ============
const store = {
  data: null,
  feeds: {},
  live: false,
  subs: new Set(),
  _notifyTimer: null,
  set(patch) {
    // live-only updates must not rebuild the whole Shell (black flash on iPhone)
    if (patch && Object.keys(patch).length === 1 && 'live' in patch) {
      this.live = patch.live;
      liveBus.forEach((f) => f(this.live));
      return;
    }
    Object.assign(this, patch);
    if ('live' in (patch || {})) liveBus.forEach((f) => f(this.live));
    // Coalesce bursts of WS events into one paint (critical on iPhone)
    if (this._notifyTimer) return;
    this._notifyTimer = setTimeout(() => {
      this._notifyTimer = null;
      this.subs.forEach((f) => f());
    }, 0);
  },
  upsertAgent(a) {
    if (!this.data || !a) return;
    const i = this.data.agents.findIndex((x) => x.id === a.id);
    if (i >= 0) this.data.agents[i] = a;
    else this.data.agents.push(a);
  },
};
const liveBus = new Set();
function useLive() {
  const [live, setLive] = useState(store.live);
  useEffect(() => {
    const f = (v) => setLive(v);
    liveBus.add(f);
    return () => liveBus.delete(f);
  }, []);
  return live;
}

// Hydrate before first paint so Safari/PWA tab resume never flashes the boot spinner
(() => {
  const cached = readStateCache();
  if (cached?.data) {
    store.data = cached.data;
    if (cached.csrf) setCsrf(cached.csrf);
  }
})();

/** Hidden mobile panes unsubscribe so keep-alive does not re-render off-screen trees. */
const TabActive = createContext(true);

function useStore() {
  const active = useContext(TabActive);
  const [, force] = useState(0);
  useEffect(() => {
    if (!active) return undefined;
    const f = () => force((x) => x + 1);
    store.subs.add(f);
    force((x) => x + 1);
    return () => store.subs.delete(f);
  }, [active]);
  return store;
}
async function refreshState() {
  try {
    const data = await api('/api/state');
    store.set({ data });
    writeStateCache(data);
  } catch {
    /* handled by 401 hook — keep previous data so Shell never flashes the boot spinner */
  }
}

// ============ toasts / copy / modal ============
const toastSubs = new Set();
function toast(text, kind = 'ok') {
  const t = { id: Math.random(), text, kind };
  toastSubs.forEach((f) => f(t));
  if (kind === 'error') tg.haptic('error');
}
async function copy(text, label = 'Скопировано') {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.className = 'offscreen';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  toast(label);
  tg.haptic('light');
}

let modalSet = null;
function prompt(opts) {
  return new Promise((resolve) => modalSet?.({ ...opts, resolve }));
}
/** Custom modal: render(close) returns the body. */
function modal(render, opts = {}) {
  return prompt({ ...opts, render });
}

/** Runs a sensitive action; asks for the access key once if the server wants fresh confirmation. */
async function withSudo(fn) {
  try {
    return await fn();
  } catch (e) {
    if (e.status !== 403 || e.message !== 'SUDO') throw e;
    const v = await prompt({
      title: 'Подтвердите ключом доступа',
      text: 'Для этого действия нужно ещё раз ввести ключ. Следующие 10 минут спрашивать не будем.',
      ok: 'Подтвердить',
      fields: [{ name: 'key', label: 'Ключ доступа', type: 'password', placeholder: 'ahk_...', autocomplete: 'current-password', max: 200 }],
    });
    if (!v) return null;
    await api('/api/auth/confirm', { key: v.key.trim() });
    return fn();
  }
}

// ============ helpers ============
const ago = (ts) => {
  if (!ts) return '—';
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 45) return 'только что';
  if (s < 3600) return `${Math.round(s / 60)} мин`;
  if (s < 86400) return `${Math.round(s / 3600)} ч`;
  return new Date(ts).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
};
const clock = (ts) => new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
const fullTime = (ts) => new Date(ts).toLocaleString('ru-RU');
const STATUS = {
  working: { label: 'работает', cls: 'st-working' },
  waiting: { label: 'ждёт ответа', cls: 'st-waiting' },
  idle: { label: 'свободен', cls: 'st-idle' },
  ended: { label: 'завершён', cls: 'st-ended' },
};
const isMobile = () => matchMedia('(max-width: 900px)').matches;

function useRoute() {
  const [r, setR] = useState(location.hash || '#/');
  useEffect(() => {
    // Coalesce rapid tab taps into one paint (spam-click was locking iPhone for seconds)
    let raf = 0;
    const f = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        setR(location.hash || '#/');
      });
    };
    addEventListener('hashchange', f);
    return () => {
      cancelAnimationFrame(raf);
      removeEventListener('hashchange', f);
    };
  }, []);
  const parts = r.replace(/^#\/?/, '').split('/').map(decodeURIComponent);
  return { view: parts[0] || 'home', id: parts[1] || null };
}
const go = (h) => {
  // Always hash-only (#/…). Path changes make iOS PWA show the Safari loading bar.
  const next = !h || h === '#' ? '#/' : h.startsWith('#') ? h : `#${h}`;
  if ((location.hash || '#/') === next) return;
  location.hash = next;
};

/** In-app hash links without Safari PWA reload chrome. */
function bindSpaNav() {
  const onClick = (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target.closest?.('a');
    if (!a || a.target === '_blank' || a.hasAttribute('download')) return;
    const href = a.getAttribute('href') || '';
    if (!href.startsWith('#') || href.startsWith('#!')) return;
    e.preventDefault();
    go(href === '#' ? '#/' : href);
  };
  // Classic iOS hack: before click, make href look like a pure hash so Safari does not show the loading bar
  const onTouchEnd = (e) => {
    const a = e.target.closest?.('a');
    if (!a) return;
    const href = a.getAttribute('href') || '';
    if (!href.startsWith('#') || href.startsWith('#!') || a.dataset.ahHref) return;
    a.dataset.ahHref = href;
    a.setAttribute('href', '#!');
    setTimeout(() => {
      if (a.dataset.ahHref) {
        a.setAttribute('href', a.dataset.ahHref);
        delete a.dataset.ahHref;
      }
    }, 500);
  };
  const onClickRestore = (e) => {
    const a = e.target.closest?.('a');
    if (a?.dataset.ahHref) {
      a.setAttribute('href', a.dataset.ahHref);
      delete a.dataset.ahHref;
    }
  };
  document.addEventListener('click', onClickRestore, true);
  document.addEventListener('click', onClick, true);
  document.addEventListener('touchend', onTouchEnd, { capture: true, passive: true });
  return () => {
    document.removeEventListener('click', onClickRestore, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('touchend', onTouchEnd, true);
  };
}

// ============ icons ============
const P = {
  home: 'M3 11.5 12 4l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z',
  bot: 'M12 3v3M7 8h10a3 3 0 0 1 3 3v6a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3v-6a3 3 0 0 1 3-3zM9 13h.01M15 13h.01M9.5 17h5',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  server: 'M4 5h16v6H4zM4 13h16v6H4zM8 8h.01M8 16h.01',
  shield: 'M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z',
  gear: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
  search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.3-4.3',
  send: 'M22 2 11 13M22 2l-7 20-4-9-9-4z',
  copy: 'M9 9h10v12H9zM5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1',
  back: 'M15 18l-6-6 6-6',
  stop: 'M6 6h12v12H6z',
  radio: 'M4.9 19.1a10 10 0 0 1 0-14.2M7.8 16.2a6 6 0 0 1 0-8.4M16.2 7.8a6 6 0 0 1 0 8.4M19.1 4.9a10 10 0 0 1 0 14.2M12 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2z',
  more: 'M12 6h.01M12 12h.01M12 18h.01',
  plus: 'M12 5v14M5 12h14',
  pin: 'M12 17v5M9 3h6l-1 6 4 4H6l4-4z',
  terminal: 'M4 17l6-6-6-6M12 19h8',
  edit: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z',
  tool: 'M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z',
  check: 'M20 6 9 17l-5-5',
  clock: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 6v6l4 2',
  lock: 'M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4',
  logout: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9',
  trash: 'M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6',
  key: 'M21 2l-2 2m-7.6 7.6a5.5 5.5 0 1 1-7.8 7.8 5.5 5.5 0 0 1 7.8-7.8zm0 0L15.5 7.5m0 0 3 3L22 7l-3-3m-3.5 3.5L19 4',
  eye: 'M1 12s4-8 11-8 11 8 11 8-4 8-11 8S1 12 1 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  cmd: 'M18 3a3 3 0 0 0-3 3v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 0 0 0-6z',
  sun: 'M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10zM12 1v2M12 21v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M1 12h2M21 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4',
  moon: 'M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z',
  bell: 'M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 0 1-3.4 0',
  arrowUR: 'M7 17 17 7M7 7h10v10',
  activity: 'M22 12h-4l-3 9L9 3l-3 9H2',
  thought: 'M9 18h6M10 22h4M12 2a7 7 0 0 0-4 12.7V17h8v-2.3A7 7 0 0 0 12 2z',
  zap: 'M13 2 3 14h9l-1 8 10-12h-9z',
  link: 'M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7',
  chat: 'M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z',
  chevR: 'M9 6l6 6-6 6',
  chevD: 'M6 9l6 6 6-6',
  grip: 'M9 6h.01M9 12h.01M9 18h.01M15 6h.01M15 12h.01M15 18h.01',
  up: 'M12 19V5M5 12l7-7 7 7',
  down: 'M12 5v14M19 12l-7 7-7-7',
  plug: 'M9 2v6M15 2v6M6 8h12v3a6 6 0 0 1-12 0zM12 17v5',
  globe: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM2 12h20M12 2a15 15 0 0 1 0 20M12 2a15 15 0 0 0 0 20',
  paper: 'M22 3 2 10.5l7 2.5 2.5 7.5L22 3zM9 13l13-10',
  alert: 'M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z',
  x: 'M18 6 6 18M6 6l12 12',
  arrowR: 'M5 12h14M13 6l6 6-6 6',
  paste: 'M9 4h6v3H9zM8 5H6a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1h-2',
  dot: 'M12 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2z',
};
const Icon = ({ n, s = 18 }) => html`<svg class="ico" width=${s} height=${s} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d=${P[n]} /></svg>`;
const Logo = ({ s = 22, cls = '' }) => html`<svg class=${`logo-mark ${cls}`} width=${s} height=${s} viewBox="0 0 24 24" fill="none" aria-hidden="true">
  <g stroke="currentColor" stroke-width="3.2" stroke-linecap="round"><path d="M12 3v18M3 12h18M6.2 6.2l11.6 11.6M17.8 6.2 6.2 17.8" /></g>
  <circle cx="12" cy="12" r="2.2" fill="var(--bg, #0a0a0a)" /></svg>`;

// ============ markdown component ============
function onRichClick(e) {
  const b = e.target.closest('[data-copy]');
  if (!b) return;
  if (b.dataset.copy === 'code') {
    copy(b.closest('.code').querySelector('code').textContent, 'Код скопирован');
    b.textContent = 'Скопировано';
    setTimeout(() => (b.textContent = 'Копировать'), 1400);
  } else if (b.dataset.copy === 'inline') copy(b.textContent);
}
function Markdown({ text }) {
  const h = useMemo(() => renderMarkdown(text), [text]);
  return html`<div class="md" onClick=${onRichClick} dangerouslySetInnerHTML=${{ __html: h }} />`;
}
function CodeBlock({ text, lang }) {
  const h = useMemo(() => sanitizeHtml(codeBlockHtml(text || '', lang)), [text, lang]);
  return html`<div class="md" onClick=${onRichClick} dangerouslySetInnerHTML=${{ __html: h }} />`;
}

// ============ login ============
function LoginArt() {
  const sats = Array.from({ length: 9 }, (_, i) => {
    const ring = i % 3;
    const r = [112, 168, 224][ring];
    const ang = (i * 40 + ring * 17) * (Math.PI / 180);
    return { x: 260 + r * Math.cos(ang), y: 260 + r * Math.sin(ang), d: (i % 4) * 0.7 };
  });
  return html`<svg class="login-art" viewBox="0 0 520 520" aria-hidden="true">
    <defs>
      <radialGradient id="la-glow" cx="50%" cy="50%" r="50%"><stop offset="0" class="la-g0" /><stop offset="1" class="la-g1" /></radialGradient>
    </defs>
    <circle cx="260" cy="260" r="250" fill="url(#la-glow)" />
    ${[112, 168, 224].map((r) => html`<circle class="la-ring" cx="260" cy="260" r=${r} />`)}
    ${sats.map((s) => html`<line class="la-link" x1="260" y1="260" x2=${s.x} y2=${s.y} style=${{ animationDelay: `${s.d}s` }} />`)}
    ${sats.map((s) => html`<g class="la-sat" style=${{ animationDelay: `${s.d}s` }}><circle cx=${s.x} cy=${s.y} r="11" /><circle class="la-sat-dot" cx=${s.x} cy=${s.y} r="3.2" /></g>`)}
    <circle class="la-core" cx="260" cy="260" r="46" />
    <g transform="translate(236 236) scale(2)" class="la-mark"><path d="M12 2.5v6M12 15.5v6M2.5 12h6M15.5 12h6M5.3 5.3l4.2 4.2M14.5 14.5l4.2 4.2M5.3 18.7l4.2-4.2M14.5 9.5l4.2-4.2" /></g>
  </svg>`;
}

function Login({ initial, onDone }) {
  const [stage, setStage] = useState(initial.stage === 'locked' || initial.stage === 'approve' ? initial.stage : 'key');
  const [key, setKey] = useState('');
  const [show, setShow] = useState(false);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const tgLogin = initial.tgLogin && tg.isMiniApp;

  const viaTelegram = async () => {
    setErr('');
    setBusy(true);
    try {
      const r = await api('/api/auth/telegram', { initData: tg.initData });
      if (r.stage === 'ok') onDone(r.csrf);
    } catch (ex) {
      if (ex.status === 423) setStage('locked');
      setErr(ex.message);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (tgLogin && stage === 'key') viaTelegram();
  }, []);

  useEffect(() => {
    if (stage !== 'approve') return undefined;
    const t = setInterval(async () => {
      const s = await api('/api/auth/state').catch(() => null);
      if (s?.stage === 'ok') {
        clearInterval(t);
        onDone(s.csrf);
      } else if (s?.stage === 'key' || s?.stage === 'locked') {
        clearInterval(t);
        setStage(s.stage);
        if (s.stage === 'key') setErr('Вход не подтверждён или запрос истёк. Попробуйте ещё раз.');
      }
    }, 2000);
    return () => clearInterval(t);
  }, [stage]);

  const submit = async (e) => {
    e.preventDefault();
    setErr('');
    setBusy(true);
    try {
      const r = await api('/api/auth/key', { key: key.trim(), ...(tg.initData ? { initData: tg.initData } : {}) });
      setKey('');
      if (r.stage === 'ok') onDone(r.csrf);
      else setStage(r.stage);
      tg.haptic('success');
    } catch (ex) {
      if (ex.status === 423) setStage('locked');
      setErr(ex.data?.retryAfterMs ? `${ex.message}. Повторите через ${Math.ceil(ex.data.retryAfterMs / 1000)} с` : ex.message);
      tg.haptic('error');
    } finally {
      setBusy(false);
    }
  };

  const paste = async () => {
    try {
      const t = (await navigator.clipboard.readText()).trim();
      if (t) setKey(t);
    } catch {
      setErr('Браузер не дал доступ к буферу обмена. Вставьте ключ вручную (Ctrl+V).');
    }
  };

  return html`
    <div class="login">
      <div class="login-left">
        <div class="login-brand"><${Logo} s=${26} /><b>Agent Hub</b></div>
        <div class="login-box">
          ${stage === 'key' && html`
            <form onSubmit=${submit}>
              <h1>Вход в панель</h1>
              <p class="login-sub">Ключ доступа выдал Cursor, когда устанавливал хаб. Он начинается с <code>ahk_</code>.</p>
              <label class="key-field">
                <span class="key-ico"><${Icon} n="key" s=${17} /></span>
                <input type=${show ? 'text' : 'password'} value=${key} onInput=${(e) => setKey(e.target.value)} placeholder="ahk_..." autocomplete="current-password"
                  spellcheck="false" autocapitalize="off" autofocus required maxlength="200" aria-label="Ключ доступа" />
                <button type="button" class="icon-btn sm" onClick=${() => setShow(!show)} title=${show ? 'Скрыть' : 'Показать'}><${Icon} n="eye" s=${16} /></button>
                <button type="button" class="icon-btn sm" onClick=${paste} title="Вставить из буфера"><${Icon} n="paste" s=${16} /></button>
              </label>
              <button class="btn primary wide login-go" disabled=${busy || key.trim().length < 10}>
                ${busy ? 'Проверяю...' : html`Войти <${Icon} n="arrowR" s=${17} />`}</button>
              ${tgLogin ? html`<button type="button" class="btn wide" disabled=${busy} onClick=${viaTelegram}><${Icon} n="paper" s=${16} /> Войти через Telegram</button>` : null}
              ${err && html`<div class="err">${err}</div>`}
              <p class="login-help">Потеряли ключ? На машине хаба выполните <code>agent-hub reset-key</code>, выдаст новый.</p>
            </form>`}
          ${stage === 'approve' && html`
            <div class="login-state">
              <div class="pulse"><${Icon} n="paper" s=${28} /></div>
              <h1>Подтвердите в Telegram</h1>
              <p class="login-sub">Ключ верный. Бот прислал запрос на вход с этого устройства. Нажмите «Разрешить», и панель откроется сама. Устройство будет запомнено.</p>
              <button type="button" class="btn ghost" onClick=${() => { setStage('key'); setErr(''); }}>Отмена</button>
            </div>`}
          ${stage === 'locked' && html`
            <div class="login-state">
              <div class="pulse danger"><${Icon} n="lock" s=${28} /></div>
              <h1>Панель заблокирована</h1>
              <p class="login-sub">Слишком много неудачных попыток входа. Разблокировать можно командой <code>/unlock</code> в Telegram-боте или <code>agent-hub unlock</code> на машине хаба.</p>
              <button type="button" class="btn" onClick=${() => location.reload()}>Проверить снова</button>
            </div>`}
        </div>
        <div class="login-foot"><${Icon} n="shield" s=${14} /><span>Ключ не сохраняется в браузере. Сессия живёт 12 часов, 30 минут без активности.</span></div>
      </div>
      <div class="login-right">
        <${LoginArt} />
        <div class="login-tagline"><b>Все агенты Cursor в одном месте</b><span>Подключайте машины по ссылке, раскладывайте проекты по папкам, отвечайте агентам из панели или Telegram.</span></div>
      </div>
    </div>`;
}

// ============ modal ============
function ModalHost() {
  const [m, setM] = useState(null);
  const [vals, setVals] = useState({});
  modalSet = (opts) => {
    setVals(Object.fromEntries((opts.fields || []).map((f) => [f.name, f.value || ''])));
    setM(opts);
  };
  useEffect(() => {
    if (!m) return undefined;
    const onKey = (e) => e.key === 'Escape' && close(null);
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [m]);
  if (!m) return null;
  function close(v) {
    m.resolve(v);
    setM(null);
  }
  if (m.render) {
    return html`<div class="overlay" onClick=${(e) => e.target === e.currentTarget && close(null)}>
      <div class=${`modal glass ${m.wide ? 'wide' : ''}`}>
        <div class="modal-head"><h3>${m.title}</h3><button class="icon-btn sm" onClick=${() => close(null)} title="Закрыть"><${Icon} n="x" s=${16} /></button></div>
        ${m.render(close)}
      </div></div>`;
  }
  return html`
    <div class="overlay" onClick=${(e) => e.target === e.currentTarget && close(null)}>
      <form class="modal glass" onSubmit=${(e) => { e.preventDefault(); close(m.fields ? vals : true); }}>
        <h3>${m.title}</h3>
        ${m.text && html`<p class="hint">${m.text}</p>`}
        ${(m.fields || []).map((f, i) => html`
          <label class="field"><span>${f.label}</span>
            ${f.type === 'select'
              ? html`<select value=${vals[f.name]} onChange=${(e) => setVals({ ...vals, [f.name]: e.target.value })}>${f.options.map((o) => html`<option value=${o.value}>${o.label}</option>`)}</select>`
              : f.type === 'colors'
                ? html`<div class="swatches">${FOLDER_COLORS.map((c) => html`<button type="button" class=${`swatch ${vals[f.name] === c ? 'on' : ''}`} style=${{ background: c }} onClick=${() => setVals({ ...vals, [f.name]: c })} title=${c}></button>`)}</div>`
                : html`<input type=${f.type || 'text'} value=${vals[f.name]} placeholder=${f.placeholder || ''} inputmode=${f.inputmode} autocomplete=${f.autocomplete || 'off'} autofocus=${i === 0} maxlength=${f.max || 200}
                  onInput=${(e) => setVals({ ...vals, [f.name]: e.target.value })} required=${f.required !== false} spellcheck="false" />`}
          </label>`)}
        <div class="row end">
          <button type="button" class="btn ghost" onClick=${() => close(null)}>Отмена</button>
          <button class=${`btn ${m.danger ? 'danger' : 'primary'}`}>${m.ok || 'OK'}</button>
        </div>
      </form>
    </div>`;
}

function Toasts() {
  const [list, setList] = useState([]);
  useEffect(() => {
    const f = (t) => {
      setList((l) => [...l, t]);
      setTimeout(() => setList((l) => l.filter((x) => x.id !== t.id)), t.kind === 'error' ? 4000 : 2400);
    };
    toastSubs.add(f);
    return () => toastSubs.delete(f);
  }, []);
  return html`<div class="toasts">${list.map((t) => html`<div class=${`toast ${t.kind}`} key=${t.id}><${Icon} n=${t.kind === 'error' ? 'alert' : 'check'} s=${15} /><span>${t.text}</span></div>`)}</div>`;
}

// ============ sidebar / folders ============
const FOLDER_COLORS = ['#ff6a3d', '#7c5cff', '#2bb673', '#2f9bff', '#f5b400', '#e0457b', '#14b8a6', '#a3a3a3'];
const FolderIcon = ({ color, s = 16 }) => html`<svg class="f-ico" width=${s} height=${s} viewBox="0 0 24 24" aria-hidden="true">
  <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" style=${{ fill: color || 'var(--faint)', opacity: 0.9 }} /></svg>`;

function folderChildren(folders, parentId) {
  return folders.filter((f) => (f.parentId || null) === parentId).sort((a, b) => a.order - b.order);
}

async function moveProject(projectId, folderId) {
  try {
    await api(`/api/projects/${encodeURIComponent(projectId)}`, { folderId: folderId === 'none' ? null : folderId });
    toast('Проект перемещён');
    tg.haptic('success');
  } catch (e) {
    toast(e.message, 'error');
  }
}

const openFolders = new Set(JSON.parse(localStorage.getItem('pref.openFolders') || '[]'));
function toggleFolder(id) {
  if (openFolders.has(id)) openFolders.delete(id);
  else openFolders.add(id);
  localStorage.setItem('pref.openFolders', JSON.stringify([...openFolders]));
  store.set({});
}

function dropHandlers(setOver, folderId) {
  return {
    onDragOver: (e) => { e.preventDefault(); setOver(true); },
    onDragLeave: () => setOver(false),
    onDrop: (e) => { e.preventDefault(); setOver(false); const id = e.dataTransfer.getData('text/project'); if (id) moveProject(id, folderId); },
  };
}

function ProjectNav({ p, route, depth }) {
  const { data } = useStore();
  const chats = data.agents.filter((a) => a.projectId === p.id);
  const working = chats.some((a) => a.status === 'working');
  const waiting = chats.some((a) => a.status === 'waiting');
  return html`<a href=${`#/project/${p.id}`} draggable="true" onDragStart=${(e) => e.dataTransfer.setData('text/project', p.id)} title=${p.path}
    class=${`nav-item proj ${route.view === 'project' && route.id === p.id ? 'active' : ''}`} style=${{ paddingLeft: `${34 + depth * 14}px` }}>
    <span class=${`p-dot ${waiting ? 'st-waiting' : working ? 'st-working' : ''}`}></span><span class="grow ellipsis">${p.name}</span>
    ${chats.length ? html`<span class="count">${chats.length}</span>` : null}</a>`;
}

function FolderNode({ f, all, route, depth }) {
  const { data } = useStore();
  const [over, setOver] = useState(false);
  const kids = folderChildren(all, f.id);
  const projects = data.projects.filter((p) => p.folderId === f.id).sort((a, b) => a.name.localeCompare(b.name));
  const open = openFolders.has(f.id);
  const active = route.view === 'folder' && route.id === f.id;
  const chats = data.agents.filter((a) => projects.some((p) => p.id === a.projectId)).length;
  const machines = data.nodes.filter((n) => n.folderId === f.id && !n.revoked);
  const live = machines.some((n) => n.online);
  return html`
    <div>
      <div class=${`nav-item folder ${active ? 'active' : ''} ${over ? 'drop' : ''}`} style=${{ paddingLeft: `${8 + depth * 14}px` }} ...${dropHandlers(setOver, f.id)}>
        <button class="chev" onClick=${() => toggleFolder(f.id)} title=${open ? 'Свернуть' : 'Развернуть'} disabled=${!kids.length && !projects.length}>
          <${Icon} n=${open ? 'chevD' : 'chevR'} s=${13} /></button>
        <a href=${`#/folder/${f.id}`} class="folder-link"><${FolderIcon} color=${f.color} /><span class="grow ellipsis">${f.name}</span></a>
        ${machines.length ? html`<span class=${`m-dot ${live ? 'on' : ''}`} title=${`Агентов в папке: ${machines.length}, в сети: ${machines.filter((n) => n.online).length}`}></span>` : null}
        ${chats ? html`<span class="count">${chats}</span>` : null}
      </div>
      ${open ? html`${projects.map((p) => html`<${ProjectNav} p=${p} route=${route} depth=${depth} key=${p.id} />`)}
        ${kids.map((k) => html`<${FolderNode} f=${k} all=${all} route=${route} depth=${depth + 1} key=${k.id} />`)}` : null}
    </div>`;
}

async function createFolder(parentId = null) {
  const v = await prompt({
    title: parentId ? 'Вложенная папка' : 'Новая папка', ok: 'Создать',
    fields: [
      { name: 'name', label: 'Название', placeholder: 'Например: Клиенты', max: 60 },
      { name: 'color', label: 'Цвет', type: 'colors', value: FOLDER_COLORS[Math.floor(Math.random() * FOLDER_COLORS.length)] },
    ],
  });
  if (!v?.name?.trim()) return null;
  try {
    const r = await api('/api/folders', { name: v.name.trim(), color: v.color, parentId });
    toast('Папка создана');
    return r.folder;
  } catch (e) {
    toast(e.message, 'error');
    return null;
  }
}

function Sidebar({ route }) {
  const { data } = useStore();
  const live = useLive();
  const folders = data.folders;
  const loose = data.projects.filter((p) => !p.folderId || !folders.some((f) => f.id === p.folderId));
  const waiting = data.agents.filter((a) => a.status === 'waiting').length;
  const working = data.agents.filter((a) => a.status === 'working').length;
  const machines = data.nodes.filter((n) => !n.revoked);
  const item = (view, href, icon, label, badge, warn, also = []) => html`
    <a href=${href} class=${`nav-item ${route.view === view || also.includes(route.view) ? 'active' : ''}`}><${Icon} n=${icon} /><span class="grow">${label}</span>${badge ? html`<span class=${`count ${warn ? 'warn' : ''}`}>${badge}</span>` : null}</a>`;
  const [overNone, setOverNone] = useState(false);
  const looseOpen = openFolders.has('none');
  return html`
    <aside class="sidebar">
      <div class="brand"><${Logo} /><b>Agent Hub</b><span class=${`live-dot ${live ? '' : 'off'}`} title=${live ? 'онлайн' : 'переподключение'}></span></div>
      <div class="side-sec">Общее</div>
      <nav>
        ${item('home', '#/', 'home', 'Обзор', waiting, true)}
        ${item('chats', '#/chats', 'chat', 'Чаты', working, false, ['chat'])}
        ${item('agents', '#/agents', 'server', 'Агенты', `${machines.filter((n) => n.online).length}/${machines.length}`)}
      </nav>
      <div class="side-sec"><span>Папки</span><button class="icon-btn xs" title="Новая папка" onClick=${() => createFolder()}><${Icon} n="plus" s=${14} /></button></div>
      <div class="folders">
        ${folderChildren(folders, null).map((f) => html`<${FolderNode} f=${f} all=${folders} route=${route} depth=${0} key=${f.id} />`)}
        ${loose.length ? html`<div>
          <div class=${`nav-item folder ${route.view === 'folder' && route.id === 'none' ? 'active' : ''} ${overNone ? 'drop' : ''}`} style=${{ paddingLeft: '8px' }} ...${dropHandlers(setOverNone, 'none')}>
            <button class="chev" onClick=${() => toggleFolder('none')}><${Icon} n=${looseOpen ? 'chevD' : 'chevR'} s=${13} /></button>
            <a href="#/folder/none" class="folder-link"><${FolderIcon} /><span class="grow">Без папки</span></a><span class="count">${loose.length}</span>
          </div>
          ${looseOpen ? loose.map((p) => html`<${ProjectNav} p=${p} route=${route} depth=${0} key=${p.id} />`) : null}</div>` : null}
        ${!folders.length && !loose.length ? html`<p class="side-empty">Папки появятся, когда вы подключите агентов.</p>` : null}
      </div>
      <div class="side-foot">
        <div class="side-sec">Система</div>
        <nav>
          ${item('security', '#/security', 'shield', 'Безопасность')}
          ${item('settings', '#/settings', 'gear', 'Настройки')}
        </nav>
        <div class="hub-card card">
          <span class="hub-ico"><${Icon} n="zap" s=${17} /></span>
          <span class="grow min0"><b class="ellipsis" title=${data.hub.url}>Хаб: ${data.hub.name}</b><small>${live ? 'онлайн' : 'офлайн'} · v${data.hub.version}</small></span>
          <button class="icon-btn sm" title="Выйти" onClick=${logout}><${Icon} n="logout" s=${15} /></button>
        </div>
      </div>
    </aside>`;
}

async function logout() {
  await api('/api/auth/logout', {}).catch(() => {});
  location.reload();
}

function BottomNav({ route }) {
  const { data } = useStore();
  const waiting = data.agents.filter((a) => a.status === 'waiting').length;
  // Buttons, not <a href> — iOS home-screen PWA shows a top loading bar on hash <a> taps
  const tab = (views, href, icon, label, badge) => html`
    <button type="button" class=${`tab ${views.includes(route.view) ? 'active' : ''}`} onClick=${() => go(href)}>
      <span class="tab-ico"><${Icon} n=${icon} s=${21} />${badge ? html`<i class="dot-badge">${badge}</i>` : null}</span>${label}</button>`;
  return html`<nav class="bottom-nav glass">
    ${tab(['home'], '#/', 'home', 'Обзор', waiting)}${tab(['chats', 'chat'], '#/chats', 'chat', 'Чаты')}${tab(['folders', 'folder', 'project'], '#/folders', 'folder', 'Папки')}${tab(['agents'], '#/agents', 'server', 'Агенты')}${tab(['settings', 'security'], '#/settings', 'gear', 'Ещё')}
  </nav>`;
}

// ============ chats list ============
const chatHref = (id) => `#/chat/${encodeURIComponent(id)}`;

function AgentCard({ a, active, lite = false }) {
  const { data } = useStore();
  const p = data.projects.find((x) => x.id === a.projectId);
  const st = STATUS[a.status] || STATUS.idle;
  return html`
    <a href=${chatHref(a.id)} class=${`agent-card ${active ? 'active' : ''}`}>
      <div class="row">
        <span class=${`status-dot ${st.cls} ${a.nodeOnline ? '' : 'offline'}`}></span>
        <b class="grow ellipsis">${a.title || 'Новый чат'}</b>
        ${a.pinned ? html`<span class="pin" title="Закреплён"><${Icon} n="pin" s=${13} /></span>` : null}
        ${a.unread ? html`<span class="badge">${a.unread}</span>` : null}
        <span class="time">${ago(a.lastActivity)}</span>
      </div>
      <div class="meta ellipsis">${p?.name || 'проект'} · ${a.nodeName}${a.nodeOnline ? '' : ' (офлайн)'} · <span class=${st.cls}>${st.label}</span></div>
      ${!lite && a.lastText ? html`<div class="preview">${a.lastText.replace(/[#*`>_]/g, '').slice(0, 140)}</div>` : null}
      ${!lite ? html`<div class="row tags">
        ${a.hold ? html`<span class="tag accent"><${Icon} n="radio" s=${12} /> на связи</span>` : null}
        ${a.queued ? html`<span class="tag"><${Icon} n="clock" s=${12} /> в очереди: ${a.queued}</span>` : null}
      </div>` : null}
    </a>`;
}

async function editProject(p) {
  const { data } = store;
  const v = await prompt({
    title: `Проект «${p.name}»`, ok: 'Сохранить',
    fields: [
      { name: 'name', label: 'Название', value: p.name, max: 80 },
      { name: 'folderId', label: 'Папка', type: 'select', value: p.folderId || 'none', options: [{ value: 'none', label: 'Без папки' }, ...data.folders.map((f) => ({ value: f.id, label: f.name }))] },
    ],
  });
  if (!v) return;
  try {
    await api(`/api/projects/${encodeURIComponent(p.id)}`, { name: v.name, folderId: v.folderId === 'none' ? null : v.folderId });
    toast('Сохранено');
  } catch (ex) {
    toast(ex.message, 'error');
  }
}

function ProjectGroup({ p, agents, activeId }) {
  const { data } = useStore();
  const node = data.nodes.find((n) => n.id === p.nodeId);
  let pressTimer;
  return html`
    <section class="project">
      <header class="project-head" draggable="true" title=${p.path}
        onDragStart=${(e) => e.dataTransfer.setData('text/project', p.id)}
        onTouchStart=${() => { pressTimer = setTimeout(() => { tg.haptic('medium'); editProject(p); }, 550); }}
        onTouchEnd=${() => clearTimeout(pressTimer)} onTouchMove=${() => clearTimeout(pressTimer)}>
        <span class="drag"><${Icon} n="grip" s=${14} /></span>
        <a class="grow ellipsis proj-link" href=${`#/project/${p.id}`}><b>${p.name}</b></a>
        <span class="muted small ellipsis">${node?.name || ''}</span>
        <button class="icon-btn sm" onClick=${(e) => { e.preventDefault(); editProject(p); }} title="Переместить или переименовать"><${Icon} n="more" s=${16} /></button>
      </header>
      ${agents.map((a) => html`<${AgentCard} a=${a} active=${a.id === activeId} lite=${isMobile()} key=${a.id} />`)}
      ${!agents.length ? html`<div class="project-empty">Чатов нет</div>` : null}
    </section>`;
}

function inFolderTree(data, folderId, fid) {
  let f = fid;
  while (f) {
    if (f === folderId) return true;
    f = data.folders.find((x) => x.id === f)?.parentId;
  }
  return false;
}

function AgentsList({ folderId, projectId, activeId }) {
  const { data } = useStore();
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState('all');
  const folder = folderId && folderId !== 'none' ? data.folders.find((f) => f.id === folderId) : null;
  const project = projectId ? data.projects.find((p) => p.id === projectId) : null;

  const [more, setMore] = useState(false);
  const groups = useMemo(() => {
    const match = (p) => {
      if (projectId) return p.id === projectId;
      if (!folderId) return true;
      if (folderId === 'none') return !p.folderId || !data.folders.some((f) => f.id === p.folderId);
      return inFolderTree(data, folderId, p.folderId);
    };
    const ql = q.toLowerCase();
    const out = [];
    for (const p of data.projects.filter(match)) {
      const agents = data.agents
        .filter((a) => a.projectId === p.id)
        .filter((a) => filter === 'all' || a.status === filter)
        .filter((a) => !ql || `${a.title} ${p.name} ${a.nodeName} ${a.lastText || ''}`.toLowerCase().includes(ql))
        .sort((a, b) => (b.pinned - a.pinned) || (b.lastActivity - a.lastActivity));
      if (agents.length || (!ql && filter === 'all')) out.push({ p, agents, last: agents[0]?.lastActivity || p.created || 0 });
    }
    return out.sort((a, b) => b.last - a.last);
  }, [data, folderId, projectId, q, filter]);
  const mobile = isMobile();
  const limit = mobile && !more && !q ? 12 : groups.length;
  const shown = groups.slice(0, limit);

  const chips = [['all', 'Все'], ['working', 'Работают'], ['waiting', 'Ждут'], ['idle', 'Свободны']];
  const title = project ? project.name : folder ? folder.name : folderId === 'none' ? 'Без папки' : 'Чаты';
  return html`
    <div class="list-col">
      <div class="list-head">
        <h2 class="row gap min0">${folder ? html`<${FolderIcon} color=${folder.color} s=${20} />` : null}<span class="ellipsis">${title}</span></h2>
        ${folder ? html`<${FolderActions} f=${folder} />` : project ? html`<button class="icon-btn" title="Переместить или переименовать" onClick=${() => editProject(project)}><${Icon} n="edit" /></button>` : null}
      </div>
      ${project ? html`<div class="list-sub mono ellipsis" title=${project.path}>${project.path}</div>` : null}
      <div class="searchbox"><${Icon} n="search" s=${16} /><input placeholder="Поиск по чатам и проектам" value=${q} onInput=${(e) => setQ(e.target.value)} /></div>
      <div class="chips">${chips.map(([k, l]) => html`<button class=${`chip ${filter === k ? 'on' : ''}`} onClick=${() => setFilter(k)}>${l}</button>`)}</div>
      <div class="list-scroll">
        ${shown.length ? shown.map((g) => html`<${ProjectGroup} p=${g.p} agents=${g.agents} activeId=${activeId} key=${g.p.id} />`)
          : html`<div class="empty"><div class="empty-ico"><${Icon} n="chat" s=${26} /></div><b>Пока пусто</b><p>${folder
            ? 'Подключите агента в эту папку или перетащите сюда проект с боковой панели.'
            : 'Чаты появятся, как только в Cursor на подключённых машинах начнётся работа.'}</p></div>`}
        ${groups.length > limit ? html`<button class="btn wide" style=${{ margin: '8px 4px' }} onClick=${() => setMore(true)}>Ещё проекты (${groups.length - limit})</button>` : null}
      </div>
    </div>`;
}

function FolderActions({ f }) {
  const edit = async () => {
    const v = await prompt({
      title: 'Папка', ok: 'Сохранить',
      fields: [{ name: 'name', label: 'Название', value: f.name, max: 60 }, { name: 'color', label: 'Цвет', type: 'colors', value: f.color }],
    });
    if (!v) return;
    await api(`/api/folders/${f.id}`, v).then(() => toast('Сохранено')).catch((e) => toast(e.message, 'error'));
  };
  const del = async () => {
    if (!(await prompt({ title: `Удалить папку «${f.name}»?`, text: 'Проекты, вложенные папки и привязанные агенты переедут на уровень выше. Чаты не удаляются.', ok: 'Удалить', danger: true }))) return;
    await api(`/api/folders/${f.id}/delete`, {}).then(() => { toast('Папка удалена'); go('#/chats'); }).catch((e) => toast(e.message, 'error'));
  };
  return html`<div class="row gap">
    <button class="icon-btn" title="Подключить агента в эту папку" onClick=${() => connectAgent(f.id)}><${Icon} n="plug" /></button>
    <button class="icon-btn" title="Вложенная папка" onClick=${() => createFolder(f.id)}><${Icon} n="plus" /></button>
    <button class="icon-btn" title="Изменить" onClick=${edit}><${Icon} n="edit" /></button>
    <button class="icon-btn" title="Удалить" onClick=${del}><${Icon} n="trash" /></button></div>`;
}

/** Right pane of a folder: who works here and how to add more. */
function FolderInfo({ id }) {
  const { data } = useStore();
  const f = data.folders.find((x) => x.id === id);
  const projects = data.projects.filter((p) => (id === 'none' ? !p.folderId : inFolderTree(data, id, p.folderId)));
  const chats = data.agents.filter((a) => projects.some((p) => p.id === a.projectId));
  const machines = data.nodes.filter((n) => !n.revoked && (id === 'none' ? !n.folderId : n.folderId === id));
  const by = (s) => chats.filter((a) => a.status === s).length;
  return html`<div class="page"><div class="folder-info">
    <div class="fi-head">
      <span class="fi-ico" style=${{ background: `${f?.color || '#888'}22` }}><${FolderIcon} color=${f?.color} s=${28} /></span>
      <div class="grow min0"><h2 class="ellipsis">${f?.name || 'Без папки'}</h2>
        <span class="muted small">${projects.length} ${plural(projects.length, ['проект', 'проекта', 'проектов'])} · ${chats.length} ${plural(chats.length, ['чат', 'чата', 'чатов'])}</span></div>
      ${f ? html`<button class="btn primary sm" onClick=${() => connectAgent(f.id)}><${Icon} n="plug" s=${15} /> Подключить агента сюда</button>` : null}
    </div>
    <div class="fi-stats">
      <div class="card card-pad"><span class="muted small">Работают</span><div class="mid">${by('working')}</div></div>
      <div class="card card-pad"><span class="muted small">Ждут ответа</span><div class="mid">${by('waiting')}</div></div>
      <div class="card card-pad"><span class="muted small">Агентов в сети</span><div class="mid">${machines.filter((n) => n.online).length}/${machines.length}</div></div>
    </div>
    <h3 class="section">Агенты этой папки</h3>
    ${machines.length ? html`<div class="table glass">${machines.map((n) => html`<div class="tr">
      <span class=${`status-dot ${n.online ? 'st-working' : 'offline'}`}></span>
      <span class="grow min0"><b>${n.name}</b>${n.isHub ? html` <span class="tag accent">хаб</span>` : null}<br/><small class="muted">${n.platform || ''} · ${n.online ? 'в сети' : `был ${ago(n.lastSeen)}`}</small></span>
      <a class="btn sm ghost" href="#/agents">Управление</a></div>`)}</div>`
      : html`<div class="glass panel"><p class="hint">${f ? 'В эту папку пока не привязан ни один агент. Новые проекты привязанного агента автоматически попадают в его папку.' : 'Здесь проекты, которые не лежат ни в одной папке.'}</p></div>`}
    <h3 class="section">Проекты</h3>
    ${projects.length ? html`<div class="table glass">${projects.map((p) => {
      const n = data.agents.filter((a) => a.projectId === p.id).length;
      return html`<a class="tr link" href=${`#/project/${p.id}`}><${Icon} n="folder" s=${16} /><span class="grow min0"><b>${p.name}</b><br/><small class="muted mono ellipsis">${p.path}</small></span><span class="muted small">${n} ${plural(n, ['чат', 'чата', 'чатов'])}</span></a>`;
    })}</div>` : html`<div class="glass panel"><p class="hint">Проектов пока нет.</p></div>`}
  </div></div>`;
}

function FoldersMobile() {
  const { data } = useStore();
  const counts = {};
  for (const p of data.projects) counts[p.folderId || 'none'] = (counts[p.folderId || 'none'] || 0) + 1;
  const render1 = (f, depth) => html`
    <a href=${`#/folder/${f.id}`} class="folder-tile" style=${{ marginLeft: `${depth * 16}px` }}>
      <span class="f-big" style=${{ background: `${f.color}22` }}><${FolderIcon} color=${f.color} s=${22} /></span>
      <span class="grow"><b>${f.name}</b><small class="muted">${counts[f.id] || 0} ${plural(counts[f.id] || 0, ['проект', 'проекта', 'проектов'])}</small></span>
      <${Icon} n="chevR" s=${16} />
    </a>
    ${folderChildren(data.folders, f.id).map((k) => render1(k, depth + 1))}`;
  return html`<div class="page">
    <div class="list-head"><h2>Папки</h2><button class="btn sm" onClick=${() => createFolder()}><${Icon} n="plus" s=${15} /> Папка</button></div>
    <div class="folder-grid">
      ${folderChildren(data.folders, null).map((f) => render1(f, 0))}
      ${counts.none ? html`<a href="#/folder/none" class="folder-tile"><span class="f-big"><${FolderIcon} s=${22} /></span><span class="grow"><b>Без папки</b><small class="muted">${counts.none} ${plural(counts.none, ['проект', 'проекта', 'проектов'])}</small></span><${Icon} n="chevR" s=${16} /></a>` : null}
    </div>
    <p class="hint">Удерживайте заголовок проекта в списке чатов, чтобы переместить его в другую папку.</p>
  </div>`;
}

// ============ chat ============
function Collapsible({ icon, title, right, children, open: initial = false, cls = '' }) {
  const [open, setOpen] = useState(initial);
  return html`<div class=${`ev-block ${cls} ${open ? 'open' : ''}`}>
    <button class="ev-sum" onClick=${() => setOpen(!open)}><${Icon} n=${icon} s=${15} /><span class="grow ellipsis mono">${title}</span>${right}<span class="chev"><${Icon} n=${open ? 'chevD' : 'chevR'} s=${14} /></span></button>
    ${open ? html`<div class="ev-body">${children}</div>` : null}
  </div>`;
}

function LongText({ text, lang = 'text' }) {
  const [all, setAll] = useState(false);
  const lines = (text || '').split('\n');
  const long = lines.length > 40;
  const shown = all || !long ? text : lines.slice(0, 40).join('\n');
  return html`<div><${CodeBlock} text=${shown} lang=${lang} />${long ? html`<button class="btn ghost sm" onClick=${() => setAll(!all)}>${all ? 'Свернуть' : `Показать всё (${lines.length} строк)`}</button>` : null}</div>`;
}

function DiffView({ edits }) {
  return html`<div class="diffs">${(edits || []).map((e) => {
    const rows = lineDiff(e.old, e.new);
    return html`<div class="diff">${rows.map((r) => html`<div class=${`dl ${r.k === '+' ? 'add' : r.k === '-' ? 'del' : ''}`}><span class="dk">${r.k}</span><span class="dt">${r.t || ' '}</span></div>`)}</div>`;
  })}</div>`;
}

function feedToMarkdown(events, a) {
  const out = [`# ${a.title || 'Агент'}\n`];
  for (const e of events) {
    if (e.kind === 'user_prompt') out.push(`**Вы (Cursor):**\n\n${e.text}\n`);
    else if (e.kind === 'owner_message') out.push(`**Вы (${e.via === 'telegram' ? 'Telegram' : 'панель'}):**\n\n${e.text}\n`);
    else if (e.kind === 'thinking') out.push(`*Размышления${e.durationMs ? ` (${Math.round(e.durationMs / 1000)} с)` : ''}:*\n\n${e.text}\n`);
    else if (e.kind === 'agent_response') out.push(`**Агент:**\n\n${e.text}\n`);
    else if (e.kind === 'shell') out.push(`\`\`\`bash\n$ ${e.command}\n${e.output || ''}\n\`\`\`\n`);
    else if (e.kind === 'file_edit') out.push(`Правка файла \`${e.file}\`\n`);
    else if (e.kind === 'progress') out.push(`> Прогресс: ${e.text}\n`);
  }
  return out.join('\n');
}

function FeedItem({ e }) {
  switch (e.kind) {
    case 'user_prompt':
      return html`<div class="msg mine"><div class="bubble"><div class="who">Вы · в Cursor <button class="icon-btn xs" onClick=${() => copy(e.text)}><${Icon} n="copy" s=${13} /></button></div><${Markdown} text=${e.text} /></div><time>${clock(e.ts)}</time></div>`;
    case 'owner_message':
      return html`<div class="msg mine owner"><div class="bubble"><div class="who">Вы · ${e.via === 'telegram' ? 'Telegram' : 'панель'} <span class=${`deliv ${e.delivered ? 'ok' : 'muted'}`}><${Icon} n=${e.delivered ? 'check' : 'clock'} s=${12} />${e.delivered ? 'доставлено' : 'ждёт доставки'}</span></div><${Markdown} text=${e.text} /></div><time>${clock(e.ts)}</time></div>`;
    case 'thinking': {
      const sec = Number.isFinite(e.durationMs) ? Math.max(1, Math.round(e.durationMs / 1000)) : null;
      return html`<${Collapsible} icon="thought" title=${sec != null ? `Размышления · ${sec} с` : 'Размышления'} cls="thought">
        <${Markdown} text=${e.text} />
      </${Collapsible}>`;
    }
    case 'agent_response':
      return html`<div class="msg agent"><div class="bubble">
        <div class="who">Агент <span class="grow"></span>
          <button class="icon-btn xs" title="Копировать текст" onClick=${() => copy(e.text, 'Ответ скопирован')}><${Icon} n="copy" s=${13} /></button></div>
        <${Markdown} text=${e.text} /></div><time>${clock(e.ts)}</time></div>`;
    case 'shell': {
      const ok = e.exitCode == null || e.exitCode === 0;
      return html`<${Collapsible} icon="terminal" title=${`$ ${e.command}`} cls=${ok ? '' : 'bad'}
        right=${html`${e.exitCode != null ? html`<span class=${`exit ${ok ? 'ok' : 'bad'}`}>exit ${e.exitCode}</span>` : null}${e.durationMs ? html`<span class="muted small">${(e.durationMs / 1000).toFixed(1)}с</span>` : null}`}>
        <div class="row gap"><button class="btn ghost sm" onClick=${() => copy(e.command, 'Команда скопирована')}><${Icon} n="copy" s=${13} /> Команда</button>
        ${e.output ? html`<button class="btn ghost sm" onClick=${() => copy(e.output, 'Вывод скопирован')}><${Icon} n="copy" s=${13} /> Вывод</button>` : null}</div>
        ${e.output ? html`<${LongText} text=${e.output} lang="bash" />` : html`<p class="muted small">Без вывода</p>`}
      </${Collapsible}>`;
    }
    case 'file_edit': {
      let add = 0;
      let del = 0;
      for (const ed of e.edits || []) for (const r of lineDiff(ed.old, ed.new)) r.k === '+' ? add++ : r.k === '-' ? del++ : 0;
      return html`<${Collapsible} icon="edit" title=${e.file} right=${html`<span class="plus">+${add}</span><span class="minus">−${del}</span>`}>
        <button class="btn ghost sm" onClick=${() => copy(e.file, 'Путь скопирован')}><${Icon} n="copy" s=${13} /> Путь</button>
        <${DiffView} edits=${e.edits} /></${Collapsible}>`;
    }
    case 'tool':
      return html`<${Collapsible} icon="tool" title=${e.tool}>
        ${e.input ? html`<div class="label">Вход</div><${LongText} text=${e.input} lang="json" />` : null}
        ${e.output ? html`<div class="label">Результат</div><${LongText} text=${e.output} />` : null}</${Collapsible}>`;
    case 'progress':
      return html`<div class="progress-line"><${Icon} n="activity" s=${14} /><span class="grow">${e.text}</span><time>${clock(e.ts)}</time></div>`;
    case 'stop':
      return html`<div class=${`divider ${e.holding ? 'warn' : e.status === 'stopped' ? 'bad' : e.status === 'completed' ? 'good' : ''}`}><span>${e.holding ? `Ждёт ответа до ${clock(e.holdUntil)}` : e.status === 'stopped' ? 'Остановлен из панели' : e.status === 'completed' ? 'Агент закончил' : `Завершено: ${e.status}`}</span></div>`;
    case 'idle':
      return html`<div class="divider"><span>Ожидание ответа завершено</span></div>`;
    case 'session_start':
      return html`<div class="divider"><span>Сессия начата · ${fullTime(e.ts)}</span></div>`;
    case 'session_end':
      return html`<div class="divider"><span>Сессия завершена${e.reason ? ` (${e.reason})` : ''}</span></div>`;
    default:
      return null;
  }
}

const QUICK = ['Продолжай', 'Кратко: что сделано и что осталось?', 'Запусти тесты и исправь ошибки', 'Закоммить изменения с понятным сообщением', 'Остановись и жди указаний'];

function Composer({ a }) {
  const key = `draft:${a.id}`;
  const [text, setText] = useState(localStorage.getItem(key) || '');
  const [busy, setBusy] = useState(false);
  const ta = useRef();
  useEffect(() => {
    setText(localStorage.getItem(key) || '');
  }, [a.id]);
  useEffect(() => {
    if (!ta.current) return;
    ta.current.style.height = 'auto';
    ta.current.style.height = `${Math.min(ta.current.scrollHeight, 220)}px`;
  }, [text]);
  const send = async (t = text) => {
    const v = t.trim();
    if (!v) return;
    setBusy(true);
    try {
      const r = await api(`/api/agents/${encodeURIComponent(a.id)}/message`, { text: v });
      if (t === text) {
        setText('');
        localStorage.removeItem(key);
      }
      toast(r.nodeOnline ? 'Отправлено агенту' : 'Агент офлайн, доставлю при подключении');
      tg.haptic('success');
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return html`<div class="composer glass">
    <div class="quick">${QUICK.map((q) => html`<button class="chip" disabled=${busy} onClick=${() => send(q)}>${q}</button>`)}</div>
    <div class="row gap end-align">
      <textarea ref=${ta} rows="1" placeholder=${a.status === 'waiting' ? 'Агент ждёт вашего ответа…' : 'Сообщение агенту…'} title="Доставится агенту в ходе работы (после ближайшего вызова инструмента) или когда он закончит ответ" value=${text}
        onInput=${(e) => { setText(e.target.value); localStorage.setItem(key, e.target.value); }}
        onKeyDown=${(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey || (!isMobile() && !e.shiftKey))) { e.preventDefault(); send(); } }} maxlength="20000"></textarea>
      <button class="btn primary send" disabled=${busy || !text.trim()} onClick=${() => send()} title="Отправить (Enter)"><${Icon} n="send" /></button>
    </div>
  </div>`;
}

function ChatView({ id }) {
  const { data, feeds } = useStore();
  const a = data.agents.find((x) => x.id === id);
  const scroller = useRef();
  const stick = useRef(true);
  const events = feeds[id];

  useEffect(() => {
    if (!a) return;
    api(`/api/agents/${encodeURIComponent(id)}/feed`).then((r) => store.set({ feeds: { ...store.feeds, [id]: r.events } })).catch(() => {});
    if (a.unread) api(`/api/agents/${encodeURIComponent(id)}/read`, {}).catch(() => {});
    stick.current = true;
  }, [id]);
  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [events?.length, id]);

  if (!a) return html`<div class="chat empty-chat"><div class="empty"><div class="empty-ico"><${Icon} n="chat" s=${26} /></div><b>Чат не найден</b><a class="btn" href="#/chats">К списку</a></div></div>`;
  const p = data.projects.find((x) => x.id === a.projectId);
  const st = STATUS[a.status] || STATUS.idle;

  const setting = (patch, msg) => api(`/api/agents/${encodeURIComponent(id)}/settings`, patch).then(() => msg && toast(msg)).catch((e) => toast(e.message, 'error'));
  const holdMenu = async () => {
    if (a.hold) return setting({ hold: false }, 'Режим «на связи» выключен');
    const v = await prompt({
      title: 'Держать агента на связи', ok: 'Включить',
      text: 'Когда агент закончит, он будет ждать вашего ответа (из панели или Telegram) указанное время, а не завершаться.',
      fields: [{ name: 'm', label: 'Ждать ответа', type: 'select', value: String(a.holdMinutes || 15), options: [5, 15, 30, 60, 120, 240].map((m) => ({ value: String(m), label: `${m} мин` })) }],
    });
    if (v) setting({ hold: true, holdMinutes: Number(v.m) }, 'Агент на связи');
    return undefined;
  };
  const stop = async () => {
    if (!(await prompt({ title: 'Остановить агента?', text: 'Следующий вызов инструмента будет запрещён, и агент завершит ответ.', ok: 'Остановить', danger: true }))) return;
    api(`/api/agents/${encodeURIComponent(id)}/stop`, {}).then(() => toast('Агент будет остановлен')).catch((e) => toast(e.message, 'error'));
  };
  const more = async () => {
    const v = await prompt({
      title: 'Чат', ok: 'Применить',
      fields: [
        { name: 'action', label: 'Действие', type: 'select', value: 'rename', options: [
          { value: 'rename', label: 'Переименовать' }, { value: 'pin', label: a.pinned ? 'Открепить' : 'Закрепить' },
          { value: 'md', label: 'Скопировать переписку как Markdown' }, { value: 'forget', label: 'Убрать из панели' }] },
        { name: 'title', label: 'Название (для переименования)', value: a.title, required: false, max: 120 },
      ],
    });
    if (!v) return;
    if (v.action === 'rename') setting({ title: v.title || '' }, 'Переименовано');
    if (v.action === 'pin') setting({ pinned: !a.pinned }, a.pinned ? 'Откреплено' : 'Закреплено');
    if (v.action === 'md') copy(feedToMarkdown(events || [], a), 'Переписка скопирована');
    if (v.action === 'forget') api(`/api/agents/${encodeURIComponent(id)}/forget`, {}).then(() => go('#/chats'));
  };

  return html`<div class="chat">
    <header class="chat-head glass">
      <button type="button" class="icon-btn mobile-only" onClick=${() => go('#/chats')} aria-label="Назад"><${Icon} n="back" /></button>
      <div class="grow min0">
        <div class="row gap"><span class=${`status-dot ${st.cls} ${a.nodeOnline ? '' : 'offline'}`}></span><b class="ellipsis">${a.title || 'Новый чат'}</b>${a.status === 'working' ? html`<span class="tag accent">думает</span>` : null}</div>
        <div class="meta ellipsis">${p?.name} · ${a.nodeName}${a.nodeOnline ? '' : ' (офлайн)'} · <span class=${st.cls}>${st.label}</span>${a.model ? ` · ${a.model}` : ''}</div>
      </div>
      <button class=${`btn sm ${a.hold ? 'accent' : 'ghost'}`} onClick=${holdMenu} title="Держать на связи"><${Icon} n="radio" s=${15} /><span class="hide-sm">${a.hold ? `На связи · ${a.holdMinutes}м` : 'На связи'}</span></button>
      <button class="btn sm ghost danger-text" onClick=${stop} title="Остановить"><${Icon} n="stop" s=${15} /><span class="hide-sm">Стоп</span></button>
      <button class="icon-btn" onClick=${() => copy(feedToMarkdown(events || [], a), 'Переписка скопирована')} title="Скопировать всю переписку"><${Icon} n="copy" /></button>
      <button class="icon-btn" onClick=${more} title="Ещё"><${Icon} n="more" /></button>
    </header>
    <div class="feed" ref=${scroller} onScroll=${(e) => { const el = e.target; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120; }}>
      ${!events ? html`<div class="skeleton"></div><div class="skeleton short"></div>` : events.length ? events.map((e) => html`<${FeedItem} e=${e} key=${e.id} />`) : html`<div class="empty"><p>Событий пока нет</p></div>`}
    </div>
    <${Composer} a=${a} />
  </div>`;
}

// ============ overview ============
const HOUR = 3600_000;
const DAY = 86400_000;
const WD = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
const fmt = (n) => Number(n || 0).toLocaleString('ru-RU');
const dayStart = (t) => { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
const nextDay = (ds) => dayStart(ds + 36 * HOUR);
const pct = (cur, prev) => (prev ? Math.round(((cur - prev) / prev) * 100) : cur ? 100 : 0);
const plural = (n, f) => {
  const a = n % 10;
  const b = n % 100;
  return f[a === 1 && b !== 11 ? 0 : a >= 2 && a <= 4 && (b < 12 || b > 14) ? 1 : 2];
};
const openPalette = () => window.dispatchEvent(new Event('palette'));

function useActivity(act) {
  return useMemo(() => {
    const m = new Map((act?.hours || []).map(([h, t, talk, work]) => [h, [t, talk, work]]));
    const at = (h) => m.get(h) || [0, 0, 0];
    const sum = (from, to) => {
      let s = 0;
      for (const [h, r] of m) if (h * HOUR >= from && h * HOUR < to) s += r[0];
      return s;
    };
    return { at, sum, nowH: Math.floor(Date.now() / HOUR) };
  }, [act]);
}

function Delta({ v }) {
  if (v == null) return null;
  const cls = v > 0 ? 'up' : v < 0 ? 'down' : '';
  return html`<span class=${`delta ${cls}`}>${v ? html`<${Icon} n=${v > 0 ? 'up' : 'down'} s=${12} />` : null}${Math.abs(v)}%</span>`;
}

function smoothPath(pts, maxY) {
  if (!pts.length) return '';
  const cy = (v) => Math.max(0, Math.min(maxY, v));
  let d = `M${pts[0][0]},${pts[0][1]}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const [x0, y0] = pts[i - 1] || pts[i];
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[i + 1];
    const [x3, y3] = pts[i + 2] || pts[i + 1];
    const t = 0.18;
    d += ` C${x1 + (x2 - x0) * t},${cy(y1 + (y2 - y0) * t)} ${x2 - (x3 - x1) * t},${cy(y2 - (y3 - y1) * t)} ${x2},${y2}`;
  }
  return d;
}

function rangeSeries(A, range) {
  const { at, nowH } = A;
  const hh = (h) => String(new Date(h * HOUR).getHours()).padStart(2, '0');
  if (range === '24h') {
    return Array.from({ length: 24 }, (_, k) => {
      const h = nowH - 23 + k;
      const r = at(h);
      return { a: r[1], b: r[2], label: `${hh(h)}:00 – ${hh(h + 1)}:00`, tick: hh(h) };
    });
  }
  if (range === '7d') {
    const start = Math.floor(dayStart(Date.now() - 6 * DAY) / HOUR);
    return Array.from({ length: 28 }, (_, k) => {
      const h0 = start + k * 6;
      let a = 0;
      let b = 0;
      for (let j = 0; j < 6; j++) {
        const r = at(h0 + j);
        a += r[1];
        b += r[2];
      }
      const d = new Date(h0 * HOUR);
      return { a, b, label: `${WD[d.getDay()]}, ${hh(h0)}:00 – ${hh(h0 + 6)}:00`, tick: WD[d.getDay()] };
    });
  }
  const today = dayStart(Date.now());
  return Array.from({ length: 14 }, (_, k) => {
    const ds = dayStart(today - (13 - k) * DAY + 2 * HOUR);
    let a = 0;
    let b = 0;
    for (let h = Math.floor(ds / HOUR); h < Math.floor(nextDay(ds) / HOUR); h++) {
      const r = at(h);
      a += r[1];
      b += r[2];
    }
    const d = new Date(ds);
    return { a, b, label: d.toLocaleDateString('ru-RU', { weekday: 'short', day: 'numeric', month: 'short' }), tick: String(d.getDate()) };
  });
}

function LineChart({ points, every }) {
  const [hover, setHover] = useState(null);
  const mobile = isMobile();
  if (!points.length) return null;
  const W = 1000;
  const H = 200;
  const pad = 14;
  const max = Math.max(4, ...points.map((p) => Math.max(p.a, p.b))) * 1.15;
  const x = (i) => (points.length === 1 ? W / 2 : (i / (points.length - 1)) * W);
  const y = (v) => H - pad - (v / max) * (H - pad * 2);
  const da = smoothPath(points.map((p, i) => [x(i), y(p.a)]), H);
  const db = smoothPath(points.map((p, i) => [x(i), y(p.b)]), H);
  const peak = points.reduce((bi, p, k, arr) => (p.b > arr[bi].b ? k : bi), 0);
  const i = hover ?? peak;
  const pick = (clientX, el) => {
    const r = el.getBoundingClientRect();
    const k = Math.round(((clientX - r.left) / r.width) * (points.length - 1));
    setHover(Math.max(0, Math.min(points.length - 1, k)));
  };
  const left = (x(i) / W) * 100;
  const top = (y(points[i].b) / H) * 100;
  const ticks = points.map((p, k) => ({ k, t: p.tick })).filter(({ k }) => k % every === 0);
  // No touch hover on phone — touchmove re-renders the whole SVG every frame
  return html`
    <div class="chart-wrap" onMouseMove=${mobile ? undefined : (e) => pick(e.clientX, e.currentTarget)} onMouseLeave=${mobile ? undefined : () => setHover(null)}>
      <svg viewBox=${`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
        <defs><linearGradient id="areaA" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" style=${{ stopColor: 'var(--line-a)', stopOpacity: 0.16 }} /><stop offset="1" style=${{ stopColor: 'var(--line-a)', stopOpacity: 0 }} />
        </linearGradient></defs>
        <g class="chart-grid">${[0.25, 0.5, 0.75].map((f) => html`<line x1="0" x2=${W} y1=${H * f} y2=${H * f} />`)}</g>
        <path class="area" d=${`${da} L${W},${H} L0,${H} Z`} fill="url(#areaA)" />
        <path class="ln a" d=${da} />
        <path class="ln b" d=${db} />
        <line class="cursor-line" x1=${x(i)} x2=${x(i)} y1="0" y2=${H} />
      </svg>
      <span class="chart-dot" style=${{ left: `${left}%`, top: `${top}%` }}></span>
      <div class=${`chart-tip ${top < 42 ? 'below' : ''}`} style=${{ left: `${Math.max(12, Math.min(88, left))}%`, top: `${top}%` }}>
        <b>${points[i].label}</b>
        <div><i style=${{ background: 'var(--accent)' }}></i>работа: ${fmt(points[i].b)}</div>
        <div><i style=${{ background: 'var(--line-a)' }}></i>диалог: ${fmt(points[i].a)}</div>
      </div>
    </div>
    <div class="x-pills">${ticks.map(({ k, t }) => html`<span class=${Math.floor(i / every) * every === k ? 'on' : ''}>${t}</span>`)}</div>`;
}

function Spark({ values, up }) {
  const W = 96;
  const H = 34;
  const max = Math.max(1, ...values);
  const pts = values.map((v, i) => [(i / Math.max(1, values.length - 1)) * W, H - 3 - (v / max) * (H - 6)]);
  const d = smoothPath(pts, H);
  const color = up ? 'var(--ok)' : 'var(--bad)';
  return html`<svg class="spark" viewBox=${`0 0 ${W} ${H}`} aria-hidden="true">
    <path d=${`${d} L${W},${H} L0,${H} Z`} style=${{ fill: color, opacity: 0.12 }} />
    <path d=${d} style=${{ fill: 'none', stroke: color, strokeWidth: 1.8, strokeLinecap: 'round' }} /></svg>`;
}

function ProjectCards({ data }) {
  const nowH = Math.floor(Date.now() / HOUR);
  const proj = data.activity?.proj || {};
  const items = data.projects.map((p) => {
    let cur = 0;
    let prev = 0;
    const spark = Array(24).fill(0);
    for (const [h, n] of proj[p.id] || []) {
      if (h > nowH - 24) {
        cur += n;
        spark[h - (nowH - 23)] += n;
      } else if (h > nowH - 48) prev += n;
    }
    const agents = data.agents.filter((a) => a.projectId === p.id).sort((a, b) => b.lastActivity - a.lastActivity);
    return { p, cur, prev, spark, agents, last: agents[0]?.lastActivity || 0 };
  }).sort((a, b) => b.cur - a.cur || b.last - a.last).slice(0, 3);
  return html`<div class="proj-row">
    ${items.map(({ p, cur, prev, spark, agents }) => html`
      <a class="card proj-card dots-bg" href=${`#/project/${p.id}`} title=${p.path}>
        <div class="proj-top"><span class="proj-ico">${(p.name || '?')[0]}</span><span class="ellipsis">${p.name}</span></div>
        <div class="proj-bottom">
          <div class="min0"><div class="mid">${fmt(cur)}</div><small><${Delta} v=${pct(cur, prev)} /> за 24 ч · ${agents.length} ${plural(agents.length, ['чат', 'чата', 'чатов'])}</small></div>
          <${Spark} values=${spark} up=${cur >= prev} />
        </div>
      </a>`)}
    <button class="add-card" onClick=${() => connectAgent()}><span class="plus-ico"><${Icon} n="plus" s=${16} /></span><span>Подключить ещё одного агента: ссылка для другой машины с Cursor.</span></button>
  </div>`;
}

function WeekBars({ A }) {
  const today = dayStart(Date.now());
  const days = Array.from({ length: 7 }, (_, k) => {
    const ds = dayStart(today - (6 - k) * DAY + 2 * HOUR);
    return { ds, v: A.sum(ds, nextDay(ds)), wd: WD[new Date(ds).getDay()] };
  });
  const max = Math.max(1, ...days.map((d) => d.v));
  const total = days.reduce((s, d) => s + d.v, 0);
  const prev = A.sum(days[0].ds - 7 * DAY, days[0].ds);
  return html`<div class="card card-pad">
    <div class="card-head"><span class="card-title">По дням</span><span class="mini-btn">7 дней</span></div>
    <div class="row gap wrap"><div class="mid">${fmt(total)}</div><${Delta} v=${pct(total, prev)} /></div>
    <div class="bars">${days.map((d) => html`
      <div class=${`bar ${d.ds === today ? 'today' : ''}`} title=${`${d.wd}: ${fmt(d.v)} ${plural(d.v, ['событие', 'события', 'событий'])}`}>
        <div class="bar-track"><div class="bar-fill" style=${{ height: `calc(${Math.max(5, (d.v / max) * 100)}% - 6px)` }}></div></div>
        <span>${d.wd}</span>
      </div>`)}</div>
  </div>`;
}

function RecentList({ data }) {
  const recent = [...data.agents].sort((a, b) => b.lastActivity - a.lastActivity).slice(0, 5);
  return html`<div class="card card-pad">
    <div class="card-head"><span class="card-title">Последняя активность</span><a class="mini-btn" href="#/agents">Все</a></div>
    <div class="act-list">${recent.length ? recent.map((a) => {
      const st = STATUS[a.status] || STATUS.idle;
      const p = data.projects.find((x) => x.id === a.projectId);
      return html`<a class="act-item" href=${chatHref(a.id)}>
        <span class="act-ico"><${Icon} n="bot" s=${17} /><span class=${`status-dot ${st.cls} ${a.nodeOnline ? '' : 'offline'}`}></span></span>
        <span class="grow min0"><b class="ellipsis">${a.title || 'Новый чат'}</b><small class="ellipsis">${p?.name || 'проект'} · ${a.nodeName}</small></span>
        <span class="act-right"><span class=${st.cls}>${st.label}</span><small class="muted">${ago(a.lastActivity)}</small></span>
      </a>`;
    }) : html`<div class="empty"><p>Чаты появятся, как только в Cursor на подключённых машинах начнётся работа.</p></div>`}</div>
  </div>`;
}

function Flow({ data }) {
  const W = 400;
  const H = 210;
  const BW = 92;
  const GAP = 10;
  const folderName = (id) => (id === 'none' ? 'Без папки' : data.folders.find((f) => f.id === id)?.name || 'Папка');
  const links = new Map();
  for (const a of data.agents) {
    const p = data.projects.find((x) => x.id === a.projectId);
    const fid = p?.folderId && data.folders.some((f) => f.id === p.folderId) ? p.folderId : 'none';
    const k = `${a.nodeId}\n${fid}`;
    links.set(k, (links.get(k) || 0) + 1);
  }
  const total = [...links.values()].reduce((s, v) => s + v, 0);
  const side = (pos) => {
    const m = new Map();
    for (const [k, v] of links) m.set(k.split('\n')[pos], (m.get(k.split('\n')[pos]) || 0) + v);
    const list = [...m].sort((a, b) => b[1] - a[1]).slice(0, 5);
    const minH = 36;
    const avail = H - GAP * (list.length - 1) - minH * list.length;
    const extra = Math.min(Math.max(0, avail), 34 * list.length + 30);
    const used = minH * list.length + extra + GAP * (list.length - 1);
    let yy = (H - used) / 2;
    return new Map(list.map(([id, v]) => {
      const h = minH + (v / total) * extra;
      const box = { id, v, y: yy, h, used: 0 };
      yy += h + GAP;
      return [id, box];
    }));
  };
  const L = side(0);
  const R = side(1);
  const hotId = [...R.values()][0]?.id;
  const nodeName = (id) => data.nodes.find((n) => n.id === id)?.name || id;
  const cut = (s, n = 12) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  const bands = [];
  for (const [k, v] of [...links].sort((a, b) => b[1] - a[1])) {
    const [nid, fid] = k.split('\n');
    const l = L.get(nid);
    const r = R.get(fid);
    if (!l || !r) continue;
    const lh = ((l.h - 8) * v) / l.v;
    const rh = ((r.h - 8) * v) / r.v;
    const y1 = l.y + 4 + l.used;
    const y2 = r.y + 4 + r.used;
    l.used += lh;
    r.used += rh;
    const x1 = BW;
    const x2 = W - BW;
    const mx = (x1 + x2) / 2;
    bands.push(html`<path class=${`band ${fid === hotId ? 'hot' : ''}`} d=${`M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2} L${x2},${y2 + rh} C${mx},${y2 + rh} ${mx},${y1 + lh} ${x1},${y1 + lh} Z`} />`);
  }
  const box = (b, x, label, hot) => html`<g>
    <rect class=${`box ${hot ? 'hot' : ''}`} x=${x} y=${b.y} width=${BW} height=${b.h} rx="9" />
    <text x=${x + 10} y=${b.y + 15}>${cut(label)}</text>
    <text class="sub" x=${x + 10} y=${b.y + 28}>${b.v} ${plural(b.v, ['чат', 'чата', 'чатов'])}</text></g>`;
  return html`<div class="card card-pad">
    <div class="card-head"><span class="card-title">Агенты и папки</span><a class="mini-btn" href="#/agents">Агенты</a></div>
    <div class="row gap wrap"><div class="mid">${fmt(total)}</div><span class="muted small">${plural(total, ['чат', 'чата', 'чатов'])} у ${L.size} ${plural(L.size, ['агента', 'агентов', 'агентов'])}</span></div>
    ${total ? html`<svg class="flow" viewBox=${`0 0 ${W} ${H}`} aria-hidden="true">
      <defs><linearGradient id="hotband" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0" style=${{ stopColor: 'var(--text)', stopOpacity: 0.12 }} /><stop offset="1" style=${{ stopColor: 'var(--accent)', stopOpacity: 0.75 }} />
      </linearGradient></defs>
      ${bands}
      ${[...L.values()].map((b) => box(b, 0, nodeName(b.id), false))}
      ${[...R.values()].map((b) => box(b, W - BW, folderName(b.id), b.id === hotId))}
    </svg>` : html`<div class="empty"><p>Пока нет агентов.</p></div>`}
  </div>`;
}

function Heatmap({ A }) {
  const today = dayStart(Date.now());
  const rows = Array.from({ length: 7 }, (_, k) => {
    const d = new Date(dayStart(today - (6 - k) * DAY + 2 * HOUR));
    return {
      wd: WD[d.getDay()],
      cells: Array.from({ length: 24 }, (_, hr) => {
        const h = Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate(), hr).getTime() / HOUR);
        return { h, hr, v: A.at(h)[0] };
      }),
    };
  });
  const max = Math.max(1, ...rows.flatMap((r) => r.cells.map((c) => c.v)));
  const byHour = Array(24).fill(0);
  rows.forEach((r) => r.cells.forEach((c) => { byHour[c.hr] += c.v; }));
  const peak = byHour.indexOf(Math.max(...byHour));
  const lvl = (v) => (v ? Math.min(4, Math.ceil((v / max) * 4)) : 0);
  return html`<div class="card card-pad">
    <div class="card-head"><span class="card-title">Карта активности</span><span class="mini-btn">7 × 24</span></div>
    <div class="row gap wrap"><div class="mid">${String(peak).padStart(2, '0')}:00</div><span class="muted small">самый активный час</span></div>
    <div class="heat">
      ${rows.map((r) => html`<span class="heat-day">${r.wd}</span><div class="heat-row">${r.cells.map((c) => html`<i class=${`l${lvl(c.v)} ${c.h === A.nowH ? 'now' : ''}`} title=${`${r.wd} ${String(c.hr).padStart(2, '0')}:00 — ${c.v}`}></i>`)}</div>`)}
      <span></span><div class="heat-hours"><span>0</span><span>6</span><span>12</span><span>18</span><span>23</span></div>
    </div>
  </div>`;
}

function Overview() {
  const { data } = useStore();
  const A = useActivity(data.activity);
  const [range, setRange] = useState('24h');
  const by = (s) => data.agents.filter((a) => a.status === s);
  const waiting = by('waiting');
  const nodes = data.nodes.filter((n) => !n.revoked);
  const online = nodes.filter((n) => n.online).length;
  const today = dayStart(Date.now());
  const todayN = A.sum(today, Date.now() + HOUR);
  const yesterdayN = A.sum(today - DAY, Date.now() - DAY + 1);
  const pts = rangeSeries(A, range);
  const totalRange = pts.reduce((s, p) => s + p.a + p.b, 0);
  const ranges = [['24h', '24 ч', 2], ['7d', '7 дней', 4], ['14d', '14 дней', 1]];
  return html`<div class="page"><div class="ov">
    <div class="m-top"><${Logo} /><b>Agent Hub</b><span class="grow"></span><button class="icon-btn" onClick=${openPalette} title="Поиск"><${Icon} n="search" /></button></div>
    <section class="ov-head">
      <span class="ov-label">Активность за сегодня</span>
      <div class="big">${fmt(todayN)} <small>${plural(todayN, ['событие', 'события', 'событий'])}</small><${Delta} v=${pct(todayN, yesterdayN)} /></div>
      <div class="ov-sub">
        <span><span class="status-dot st-working"></span>Работают: <b>${by('working').length}</b></span>
        <span><span class="status-dot st-waiting"></span>Ждут ответа: <b>${waiting.length}</b></span>
        <span><${Icon} n="server" s=${14} />Агентов в сети: <b>${online}/${nodes.length}</b></span>
      </div>
      <div class="ov-actions">
        <button class="btn primary sm" onClick=${() => connectAgent()}><${Icon} n="plug" s=${15} /> Подключить агента</button>
        <a class="btn sm" href="#/chats"><${Icon} n="arrowUR" s=${15} /> Все чаты</a>
        <button class="btn sm" onClick=${() => copy(data.hub.url, 'Адрес панели скопирован')}><${Icon} n="link" s=${15} /> Адрес панели</button>
      </div>
    </section>
    ${waiting.length ? html`<div class="card card-pad waiting-card">
      <div class="card-head"><span class="card-title">Ждут вашего ответа</span><span class="count warn">${waiting.length}</span></div>
      <div class="cards">${waiting.map((a) => html`<${AgentCard} a=${a} key=${a.id} />`)}</div></div>` : null}
    <${ProjectCards} data=${data} />
    <div class="ov-row2">
      <div class="card card-pad">
        <div class="card-head"><span class="card-title">Активность агентов</span>
          <div class="seg-mini">${ranges.map(([k, l]) => html`<button class=${`mini-btn ${range === k ? 'on' : ''}`} onClick=${() => setRange(k)}>${l}</button>`)}</div></div>
        <div class="row gap wrap"><div class="mid">${fmt(totalRange)}</div>
          <div class="legend"><span title="Команды, правки файлов и вызовы инструментов"><i style=${{ background: 'var(--accent)' }}></i>работа</span><span><i style=${{ background: 'var(--line-a)' }}></i>диалог</span></div></div>
        <${LineChart} points=${pts} every=${ranges.find((r) => r[0] === range)[2]} />
      </div>
      <${WeekBars} A=${A} />
    </div>
    <div class="ov-row3">
      <${RecentList} data=${data} />
      <${Flow} data=${data} />
      <${Heatmap} A=${A} />
    </div>
  </div></div>`;
}

// ============ topbar ============
const CRUMB = { home: 'Обзор', chats: 'Чаты', agents: 'Агенты', folders: 'Папки', security: 'Безопасность', settings: 'Настройки' };
function Topbar({ route }) {
  const { data } = useStore();
  const [, force] = useState(0);
  const crumbs = [];
  let last = CRUMB[route.view] || 'Обзор';
  if (route.view === 'chat') {
    crumbs.push(['Чаты', '#/chats']);
    last = data.agents.find((x) => x.id === route.id)?.title || 'Чат';
  } else if (route.view === 'folder') {
    crumbs.push(['Папки', '#/folders']);
    last = route.id === 'none' ? 'Без папки' : data.folders.find((x) => x.id === route.id)?.name || 'Папка';
  } else if (route.view === 'project') {
    const p = data.projects.find((x) => x.id === route.id);
    const f = data.folders.find((x) => x.id === p?.folderId);
    crumbs.push(['Папки', '#/folders']);
    if (f) crumbs.push([f.name, `#/folder/${f.id}`]);
    last = p?.name || 'Проект';
  }
  const waiting = data.agents.filter((a) => a.status === 'waiting');
  const dark = document.documentElement.dataset.theme === 'dark';
  return html`<header class="topbar">
    <div class="crumbs"><span>Панель</span>${crumbs.map(([t, h]) => html`<span>/</span><a href=${h}>${t}</a>`)}<span>/</span><b class="ellipsis">${last}</b></div>
    <button class="search-pill" onClick=${openPalette}><${Icon} n="search" s=${16} /><span>Поиск чата, папки или команды</span><kbd>Ctrl K</kbd></button>
    <div class="top-actions">
      <button class="icon-btn" title=${dark ? 'Светлая тема' : 'Тёмная тема'} onClick=${() => { setPref('theme', dark ? 'light' : 'dark'); force((x) => x + 1); }}><${Icon} n=${dark ? 'sun' : 'moon'} /></button>
      <button class="icon-btn" title=${waiting.length ? 'Агенты ждут ответа' : 'Никто не ждёт ответа'}
        onClick=${() => (waiting[0] ? go(chatHref(waiting[0].id)) : toast('Никто из агентов не ждёт ответа'))}>
        <${Icon} n="bell" />${waiting.length ? html`<i>${waiting.length}</i>` : null}</button>
      <a class="avatar" href="#/settings" title="Настройки">${(data.hub.name || 'A')[0].toUpperCase()}</a>
    </div>
  </header>`;
}

// ============ connect agent ============
function installCommands(repo, link) {
  const raw = `https://raw.githubusercontent.com/${repo}/main`;
  return {
    windows: `& ([scriptblock]::Create((irm ${raw}/install.ps1))) -Join '${link}'`,
    unix: `curl -fsSL ${raw}/install.sh | bash -s -- --join '${link}'`,
    joined: `agent-hub join '${link}' --yes`,
  };
}

function cursorInstruction(repo, link, hubName) {
  const t = installCommands(repo, '<LINK>');
  return [
    `Подключи эту машину к моему Agent Hub (хаб "${hubName}") как агента.`,
    '',
    `LINK = ${link}`,
    '',
    'Подставь LINK вместо <LINK> и выполни в терминале одну команду:',
    `- agent-hub уже установлен: ${t.joined}`,
    `- Windows (PowerShell): ${t.windows}`,
    `- Linux / macOS: ${t.unix}`,
    '',
    'Потом проверь "agent-hub status": mode должен быть connected.',
    'LINK секретная: не сохраняй её в файлы проекта и не коммить.',
  ].join('\n');
}

function CopyRow({ label, text, primary }) {
  return html`<div class=${`copy-row ${primary ? 'primary' : ''}`}>
    <div class="copy-label">${label}</div>
    <div class="copy-box"><code>${text}</code><button class="icon-btn sm" title="Копировать" onClick=${() => copy(text)}><${Icon} n="copy" s=${15} /></button></div>
  </div>`;
}

function ConnectAgent({ close, folderId }) {
  const { data } = useStore();
  const [folder, setFolder] = useState(folderId || 'new');
  const [folderName, setFolderName] = useState('');
  const [uses, setUses] = useState('1');
  const [ttl, setTtl] = useState('24');
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState(null);
  const [tab, setTab] = useState('cursor');

  const create = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      const body = { label: label.trim(), maxUses: Number(uses), ttlHours: Number(ttl) };
      if (folder === 'create') body.folderName = folderName.trim() || 'Новая папка';
      else body.folder = folder === 'none' ? null : folder;
      setRes(await api('/api/links', body));
      tg.haptic('success');
    } catch (ex) {
      toast(ex.message, 'error');
    } finally {
      setBusy(false);
    }
  };

  if (res) {
    const cmds = installCommands(data.hub.repo, res.link);
    const instr = cursorInstruction(data.hub.repo, res.link, data.hub.name);
    const usesText = Number(uses) === 0 ? 'любое число машин' : `${uses} ${plural(Number(uses), ['машина', 'машины', 'машин'])}`;
    return html`<div class="connect">
      <div class="notice"><${Icon} n="shield" s=${16} /><span>Ссылка секретная: кто её получит, сможет подключить машину к хабу. Действует до <b>${fullTime(res.exp)}</b>, ${usesText}. Отозвать можно в разделе «Агенты».</span></div>
      <div class="seg tabs">${[['cursor', 'Через Cursor'], ['cmd', 'Командой'], ['link', 'Только ссылка']].map(([k, l]) => html`<button class=${tab === k ? 'on' : ''} onClick=${() => setTab(k)}>${l}</button>`)}</div>
      ${tab === 'cursor' ? html`<p class="hint">Вставьте этот текст в чат Cursor на машине, которую подключаете. Агент сам установит Agent Hub и подключится.</p>
        <div class="instr"><pre>${instr}</pre></div>
        <button class="btn primary" onClick=${() => copy(instr, 'Инструкция скопирована')}><${Icon} n="copy" s=${15} /> Скопировать инструкцию для Cursor</button>` : null}
      ${tab === 'cmd' ? html`
        <${CopyRow} label="Windows (PowerShell)" text=${cmds.windows} primary />
        <${CopyRow} label="Linux / macOS" text=${cmds.unix} />
        <${CopyRow} label="Agent Hub уже установлен" text=${cmds.joined} />` : null}
      ${tab === 'link' ? html`<${CopyRow} label="Ссылка подключения" text=${res.link} primary />` : null}
      <div class="row end"><button class="btn" onClick=${() => setRes(null)}>Ещё ссылку</button><button class="btn primary" onClick=${() => close(true)}>Готово</button></div>
    </div>`;
  }

  return html`<form class="connect" onSubmit=${create}>
    <p class="hint">Агент - это машина с Cursor. Хаб выдаст одноразовую ссылку; по ней машина получит собственный ключ и привяжется к выбранной папке. Новые проекты этого агента сами попадут в его папку.</p>
    <label class="field"><span>Папка агента</span>
      <select value=${folder} onChange=${(e) => setFolder(e.target.value)}>
        <option value="new">Новая папка для каждой машины (по имени машины)</option>
        <option value="create">Одна новая папка...</option>
        ${data.folders.map((f) => html`<option value=${f.id}>${f.name}</option>`)}
        <option value="none">Без папки</option>
      </select></label>
    ${folder === 'create' ? html`<label class="field"><span>Название новой папки</span><input value=${folderName} onInput=${(e) => setFolderName(e.target.value)} placeholder="Например: Продакшн" maxlength="60" autofocus /></label>` : null}
    <div class="grid2">
      <label class="field"><span>Сколько машин подключится</span>
        <select value=${uses} onChange=${(e) => setUses(e.target.value)}>${[['1', 'Одна'], ['5', 'До 5'], ['20', 'До 20'], ['0', 'Без ограничения']].map(([v, l]) => html`<option value=${v}>${l}</option>`)}</select></label>
      <label class="field"><span>Срок действия</span>
        <select value=${ttl} onChange=${(e) => setTtl(e.target.value)}>${[['1', '1 час'], ['24', '24 часа'], ['168', '7 дней']].map(([v, l]) => html`<option value=${v}>${l}</option>`)}</select></label>
    </div>
    <label class="field"><span>Метка (необязательно)</span><input value=${label} onInput=${(e) => setLabel(e.target.value)} placeholder="Например: серверы клиентов" maxlength="60" /></label>
    <div class="row end"><button type="button" class="btn ghost" onClick=${() => close(null)}>Отмена</button>
      <button class="btn primary" disabled=${busy}><${Icon} n="link" s=${15} /> ${busy ? 'Создаю...' : 'Создать ссылку'}</button></div>
  </form>`;
}

function connectAgent(folderId = null) {
  return modal((close) => html`<${ConnectAgent} close=${close} folderId=${folderId} />`, { title: 'Подключить агента', wide: true });
}

// ============ agents (machines) ============
function linkStatus(l) {
  if (l.revoked) return ['отозвана', 'muted'];
  if (l.maxUses && l.uses >= l.maxUses) return ['использована', 'muted'];
  if (l.exp < Date.now()) return ['истекла', 'muted'];
  return ['активна', 'ok'];
}

function Agents() {
  const { data } = useStore();
  const folderName = (id) => data.folders.find((f) => f.id === id)?.name || 'Без папки';
  const upd = (n, patch, msg) => api(`/api/nodes/${n.id}`, patch).then(() => msg && toast(msg)).catch((e) => toast(e.message, 'error'));
  const setFolder = async (n, folderId) => {
    await upd(n, { folderId: folderId === 'none' ? null : folderId });
    const own = data.projects.filter((p) => p.nodeId === n.id && p.folderId !== folderId).length;
    if (folderId !== 'none' && own && (await prompt({ title: 'Перенести проекты?', text: `У агента «${n.name}» ${own} ${plural(own, ['проект', 'проекта', 'проектов'])} в других папках. Перенести их в «${folderName(folderId)}»?`, ok: 'Перенести' }))) {
      upd(n, { folderId, moveProjects: true }, 'Проекты перенесены');
    } else toast('Папка агента изменена');
  };
  const rename = async (n) => {
    const v = await prompt({ title: 'Имя агента', ok: 'Сохранить', fields: [{ name: 'name', label: 'Имя в панели', value: n.name, max: 60 }] });
    if (v?.name) upd(n, { name: v.name }, 'Сохранено');
  };
  const revoke = async (n) => {
    if (!(await prompt({ title: `Отключить агента «${n.name}»?`, text: 'Машина будет немедленно отключена, её ключ уничтожен. Подключить её снова можно только новой ссылкой. История чатов останется.', danger: true, ok: 'Отключить' }))) return;
    withSudo(() => api(`/api/nodes/${n.id}/revoke`, {})).then((r) => r && toast('Агент отключён')).catch((e) => toast(e.message, 'error'));
  };
  const forget = async (n) => {
    if (!(await prompt({ title: `Удалить «${n.name}» из панели?`, text: 'Будут удалены все чаты и проекты этого агента.', danger: true, ok: 'Удалить' }))) return;
    api(`/api/nodes/${n.id}/forget`, {}).then(() => toast('Удалено')).catch((e) => toast(e.message, 'error'));
  };
  const nodes = [...data.nodes].sort((a, b) => b.isHub - a.isHub || a.revoked - b.revoked || b.online - a.online || a.name.localeCompare(b.name));
  const links = [...data.links].sort((a, b) => b.created - a.created);
  return html`<div class="page">
    <div class="list-head"><h2>Агенты</h2><button class="btn primary sm" onClick=${() => connectAgent()}><${Icon} n="plug" s=${15} /> Подключить агента</button></div>
    <p class="hint page-hint">Агент - это машина с Cursor, подключённая к хабу. У каждой свой ключ и своя папка: новые проекты агента сами попадают в неё.</p>
    <div class="cards">${nodes.map((n) => {
      const chats = data.agents.filter((a) => a.nodeId === n.id).length;
      return html`
      <div class=${`node-card glass ${n.revoked ? 'revoked' : ''}`} key=${n.id}>
        <div class="row gap"><span class=${`status-dot ${n.online ? 'st-working' : 'offline'}`}></span><b class="grow ellipsis">${n.name}</b>
          ${n.isHub ? html`<span class="tag accent">хаб</span>` : null}${n.revoked ? html`<span class="tag danger">отключён</span>` : null}
          ${n.readOnly ? html`<span class="tag">только чтение</span>` : null}${n.paused ? html`<span class="tag">пауза</span>` : null}</div>
        <div class="kv">
          <span>Папка</span>${n.revoked ? html`<b>${folderName(n.folderId)}</b>` : html`<select class="inline" value=${n.folderId || 'none'} onChange=${(e) => setFolder(n, e.target.value)}>
            ${data.folders.map((f) => html`<option value=${f.id}>${f.name}</option>`)}<option value="none">Без папки</option></select>`}
          <span>Чатов</span><b>${chats}</b>
          <span>${n.online ? 'В сети с' : 'Был в сети'}</span><b>${n.online ? clock(n.connectedAt) : ago(n.lastSeen)}</b>
          <span>Система</span><b>${n.platform || '-'} · v${n.version || '-'}</b>
          ${n.ip && n.ip !== 'local' ? html`<span>IP</span><b class="mono small">${n.ip}</b>` : null}
        </div>
        <div class="row gap wrap">
          ${!n.revoked ? html`
            <button class="btn sm ghost" onClick=${() => rename(n)}><${Icon} n="edit" s=${14} /> Имя</button>
            <button class="btn sm ghost" onClick=${() => upd(n, { readOnly: !n.readOnly }, n.readOnly ? 'Сообщения разрешены' : 'Только чтение')}><${Icon} n="eye" s=${14} /> ${n.readOnly ? 'Разрешить сообщения' : 'Только чтение'}</button>
            ${!n.isHub ? html`<button class="btn sm ghost danger-text" onClick=${() => revoke(n)}><${Icon} n="x" s=${14} /> Отключить</button>` : null}`
            : html`<button class="btn sm ghost danger-text" onClick=${() => forget(n)}><${Icon} n="trash" s=${14} /> Удалить из панели</button>`}
        </div>
      </div>`;
    })}
      <button class="node-card add" onClick=${() => connectAgent()}><span class="plus-ico"><${Icon} n="plus" s=${18} /></span><b>Подключить агента</b><span class="muted small">Ссылка для другой машины с Cursor</span></button>
    </div>
    <h3 class="section">Ссылки подключения</h3>
    ${links.length ? html`<div class="table glass">${links.map((l) => {
      const [st, cls] = linkStatus(l);
      return html`<div class="tr">
        <span class="grow min0"><b>${l.label || `Ссылка ${l.id.slice(0, 6)}`}</b> <span class=${`tag ${cls}`}>${st}</span><br/>
          <small class="muted">Папка: ${l.folder === 'new' ? 'новая на каждую машину' : folderName(l.folder)} · подключено ${l.uses}${l.maxUses ? ` из ${l.maxUses}` : ''} · до ${fullTime(l.exp)}</small></span>
        ${st === 'активна' ? html`<button class="btn sm ghost danger-text" onClick=${() => api(`/api/links/${l.id}/revoke`, {}).then(() => toast('Ссылка отозвана')).catch((e) => toast(e.message, 'error'))}>Отозвать</button>` : null}
      </div>`;
    })}</div>` : html`<div class="glass panel"><p class="hint">Ссылок ещё не создавали.</p></div>`}
  </div>`;
}

// ============ security ============
let securityCache = null;
function Security() {
  const { data } = useStore();
  const [sec, setSec] = useState(securityCache);
  const load = () => api('/api/security').then((s) => { securityCache = s; setSec(s); }).catch((e) => toast(e.message, 'error'));
  useEffect(() => {
    load();
  }, []);
  // Always paint chrome first — empty .skeleton on #0a0a0b reads as a black screen
  if (!sec) return html`<div class="page">
    <div class="list-head"><h2>Безопасность</h2></div>
    <p class="hint page-hint">Загружаю сессии и журнал…</p>
    <div class="skeleton"></div><div class="skeleton"></div>
  </div>`;
  const act = (path, body, msg) => api(path, body).then(() => { toast(msg); load(); }).catch((e) => toast(e.message, 'error'));
  const resetKey = async () => {
    if (!(await prompt({ title: 'Выпустить новый ключ доступа?', text: 'Старый ключ сразу перестанет работать, все сессии и запомненные устройства будут сброшены. Новый ключ покажем один раз.', danger: true, ok: 'Выпустить' }))) return;
    try {
      const r = await withSudo(() => api('/api/auth/reset-key', {}));
      if (!r) return;
      await modal((close) => html`<div class="connect">
        <div class="notice"><${Icon} n="key" s=${16} /><span>Сохраните ключ в менеджере паролей. После закрытия окна его нельзя будет посмотреть снова.</span></div>
        <${CopyRow} label="Новый ключ доступа" text=${r.key} primary />
        <div class="row end"><button class="btn primary" onClick=${() => close(true)}>Я сохранил ключ</button></div></div>`, { title: 'Новый ключ доступа' });
      location.reload();
    } catch (e) {
      toast(e.message, 'error');
    }
  };
  return html`<div class="page">
    <div class="list-head"><h2>Безопасность</h2></div>
    <div class="cards two">
      <div class="glass panel">
        <h3><${Icon} n="key" /> Ключ доступа</h3>
        <p class="hint">Текущий ключ: <code>ahk_...${data.hub.keyHint || ''}</code>, выпущен ${data.hub.keyCreatedAt ? fullTime(data.hub.keyCreatedAt) : '-'}. Хранится только его хеш. Потерянный ключ восстанавливается командой <code>agent-hub reset-key</code> на машине хаба.</p>
        <div class="row gap wrap"><button class="btn sm ghost danger-text" onClick=${resetKey}><${Icon} n="key" s=${14} /> Выпустить новый ключ</button></div>
      </div>
      <div class="glass panel">
        <h3><${Icon} n="lock" /> Сессии и журнал</h3>
        <p class="hint">Журнал аудита: ${sec.auditOk ? html`<b class="ok">цепочка цела</b>` : html`<b class="danger-text">нарушена целостность</b>`}.
          ${data.telegram.bound && data.telegram.approveLogins ? ' Вход с новых устройств подтверждается в Telegram.' : ' Подтверждение входа в Telegram выключено (Настройки).'}</p>
        <div class="row gap wrap"><button class="btn sm ghost danger-text" onClick=${() => act('/api/sessions/revoke-all', {}, 'Все сессии завершены')}>Выйти на всех устройствах</button></div>
      </div>
    </div>

    <h3 class="section">Активные сессии</h3>
    <div class="table glass">${sec.sessions.map((x) => html`<div class="tr">
      <span class="grow"><b>${x.ua}</b>${x.current ? html` <span class="tag accent">это устройство</span>` : null}${x.via && x.via !== 'key' ? html` <span class="tag">${x.via}</span>` : null}<br/><small class="muted">${x.ip} · вход ${fullTime(x.created)}</small></span>
      ${!x.current ? html`<button class="btn sm ghost danger-text" onClick=${() => act(`/api/sessions/${x.id}/revoke`, {}, 'Сессия завершена')}>Завершить</button>` : null}</div>`)}</div>

    <h3 class="section">Запомненные устройства</h3>
    <div class="table glass">${sec.devices.length ? sec.devices.map((d) => html`<div class="tr">
      <span class="grow"><b>${d.name}</b><br/><small class="muted">${d.ip} · добавлено ${fullTime(d.created)} · последний вход ${ago(d.lastUsed)}</small></span>
      <button class="btn sm ghost danger-text" onClick=${() => act(`/api/devices/${d.id}/revoke`, {}, 'Устройство удалено')}>Удалить</button></div>`) : html`<div class="tr muted">Нет</div>`}</div>

    <h3 class="section">Журнал аудита</h3>
    <div class="table glass audit">${sec.audit.map((e) => html`<div class="tr">
      <span class="mono small muted">${fullTime(e.ts)}</span><b class="mono small">${e.type}</b><span class="small muted ellipsis grow">${e.actor} ${Object.keys(e.details || {}).length ? JSON.stringify(e.details) : ''}</span></div>`)}</div>
  </div>`;
}

// ============ settings ============
function TelegramSettings() {
  const { data } = useStore();
  const t = data.telegram;
  const [token, setToken] = useState('');
  const [bindUrl, setBindUrl] = useState(null);
  const [busy, setBusy] = useState(false);
  const run = async (fn) => {
    setBusy(true);
    try {
      return await withSudo(fn);
    } catch (e) {
      toast(e.message, 'error');
      return null;
    } finally {
      setBusy(false);
    }
  };
  const connect = async (e) => {
    e.preventDefault();
    const r = await run(() => api('/api/telegram/connect', { botToken: token.trim() }));
    if (r) {
      setToken('');
      setBindUrl(r.bindUrl);
      refreshState();
    }
  };
  const newBind = async () => {
    const r = await run(() => api('/api/telegram/bind-link', {}));
    if (r) setBindUrl(r.bindUrl);
  };
  const disconnect = async () => {
    if (!(await prompt({ title: 'Отвязать Telegram?', text: 'Уведомления и подтверждение входа через бота перестанут работать.', danger: true, ok: 'Отвязать' }))) return;
    const r = await run(() => api('/api/telegram/disconnect', {}));
    if (r) toast('Telegram отвязан');
  };
  const opt = (patch) => run(() => api('/api/telegram/settings', patch)).then((r) => r && toast('Сохранено'));

  if (!t.connected) {
    return html`<div class="glass panel settings">
      <h3><${Icon} n="paper" /> Telegram <span class="tag">необязательно</span></h3>
      <p class="hint">Бот присылает уведомления, когда агент закончил или ждёт ответа. На них можно ответить прямо из Telegram. Ещё бот подтверждает вход с новых устройств и открывает панель как Mini App.</p>
      <ol class="steps-list"><li>Откройте <a href="https://t.me/BotFather" target="_blank" rel="noopener noreferrer">@BotFather</a> и создайте бота командой <code>/newbot</code>.</li><li>Вставьте сюда токен, который он выдаст.</li><li>Откройте ссылку привязки и нажмите Start.</li></ol>
      <form class="row gap" onSubmit=${connect}>
        <input class="grow mono" type="password" value=${token} onInput=${(e) => setToken(e.target.value)} placeholder="123456789:AA..." autocomplete="off" spellcheck="false" maxlength="100" />
        <button class="btn primary" disabled=${busy || token.trim().length < 20}>Подключить</button>
      </form>
    </div>`;
  }
  return html`<div class="glass panel settings">
    <h3><${Icon} n="paper" /> Telegram ${t.bound ? html`<span class="tag ok">привязан</span>` : html`<span class="tag warn">ждёт привязки</span>`}</h3>
    ${!t.bound ? html`
      <p class="hint">Бот <b>@${t.username}</b> подключён. Откройте ссылку со своего аккаунта Telegram и нажмите Start. Ссылка действует 15 минут, привязать можно только один аккаунт.</p>
      <div class="row gap wrap">
        ${bindUrl ? html`<a class="btn primary" href=${bindUrl} target="_blank" rel="noopener noreferrer"><${Icon} n="paper" s=${15} /> Открыть @${t.username}</a><button class="btn ghost" onClick=${() => copy(bindUrl, 'Ссылка скопирована')}><${Icon} n="copy" s=${15} /> Скопировать</button>`
          : html`<button class="btn primary" disabled=${busy} onClick=${newBind}><${Icon} n="link" s=${15} /> Получить ссылку привязки</button>`}
        <button class="btn ghost danger-text" onClick=${disconnect}>Отключить бота</button>
      </div>`
    : html`
      <p class="hint">Бот <b>@${t.username}</b> привязан к аккаунту <b>${t.userName}</b>. Он отвечает только этому аккаунту.</p>
      <div class="set-row"><span>Уведомлять, когда агент закончил</span><label class="switch"><input type="checkbox" checked=${t.notify} onChange=${(e) => opt({ notify: e.target.checked })} /><i></i></label></div>
      <div class="set-row"><span>Подтверждать вход с новых устройств<small>Ключа мало: новый браузер ждёт кнопки «Разрешить» в Telegram</small></span><label class="switch"><input type="checkbox" checked=${t.approveLogins} onChange=${(e) => opt({ approveLogins: e.target.checked })} /><i></i></label></div>
      <div class="set-row"><span>Вход из Mini App без ключа<small>Telegram сам подтверждает, что это вы</small></span><label class="switch"><input type="checkbox" checked=${t.miniAppLogin} onChange=${(e) => opt({ miniAppLogin: e.target.checked })} /><i></i></label></div>
      <div class="row gap"><button class="btn sm ghost danger-text" onClick=${disconnect}>Отвязать Telegram</button></div>`}
  </div>`;
}

function NetworkSettings() {
  const { data } = useStore();
  const n = data.hub.network || {};
  const [host, setHost] = useState(n.publicHost || '');
  const [url, setUrl] = useState(n.publicUrl || '');
  const [mode, setMode] = useState(data.hub.tunnelMode || 'none');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const saveNet = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await withSudo(() => api('/api/network', { publicHost: host.trim() || null, publicUrl: url.trim().replace(/\/$/, '') || null }));
      if (r) toast('Адреса сохранены. Подключённые агенты получили обновление');
    } catch (ex) {
      toast(ex.message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const saveTunnel = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      const body = { mode };
      if (token.trim()) body.token = token.trim();
      const r = await withSudo(() => api('/api/tunnel', body));
      if (r) {
        setToken('');
        toast('Туннель сохранён. На машине хаба выполните: agent-hub restart');
        refreshState();
      }
    } catch (ex) {
      toast(ex.message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const stable = !!(n.publicHost || n.publicUrl || data.hub.tunnelMode === 'named');
  const links = data.hub.panelLinks || [];
  return html`<div class="glass panel settings">
    <h3><${Icon} n="globe" /> Адреса хаба</h3>
    <div class="set-row"><span>Панель</span><span class="row gap min0"><code class="ellipsis">${data.hub.url}</code><button class="icon-btn sm" onClick=${() => copy(data.hub.url, 'Адрес скопирован')}><${Icon} n="copy" s=${14} /></button></span></div>
    <div class="set-row"><span>Порты</span><span class="muted">панель <code>${data.hub.hubPort || 47822}</code> · агенты <code>${data.hub.gatewayPort}</code></span></div>
    ${links.length ? html`<div class="set-row top"><span>Секретные ссылки<small>Без них с телефона/другой машины панель отдаёт 404. С localhost открывается и так.</small></span><span class="ep-list">${links.map((e) => html`<code class="ellipsis" title=${e}>${e}</code>`)}</span></div>` : null}
    <div class="set-row top"><span>Для агентов</span><span class="ep-list">${data.hub.endpoints.map((e) => html`<code>${e}</code>`)}</span></div>
    ${!stable && data.hub.tunnelUrl ? html`<div class="notice warn"><${Icon} n="alert" s=${16} /><span>Сейчас временный trycloudflare. После перезагрузки машины домен сменится. Для постоянства: именованный Cloudflare Tunnel или прямой IP ниже.</span></div>` : null}
    ${!stable && !data.hub.tunnelUrl ? html`<div class="notice warn"><${Icon} n="alert" s=${16} /><span>Хаб доступен только с этой машины. Укажите IP/домен или настройте именованный туннель Cloudflare.</span></div>` : null}
    <form onSubmit=${saveNet}>
      <label class="field"><span>Прямой адрес для агентов (IP или домен машины хаба)<small>Хаб откроет порт ${data.hub.gatewayPort} только для агентов. Канал со своим шифрованием, панель на этом порту закрыта.</small></span>
        <input value=${host} onInput=${(e) => setHost(e.target.value)} placeholder="203.0.113.10 или hub.example.com" spellcheck="false" maxlength="255" /></label>
      <label class="field"><span>Постоянный HTTPS-адрес панели<small>Свой домен или hostname именованного Cloudflare Tunnel, направленный на 127.0.0.1:47822</small></span>
        <input value=${url} onInput=${(e) => setUrl(e.target.value)} placeholder="https://hub.example.com" spellcheck="false" maxlength="255" /></label>
      <div class="row end"><button class="btn primary sm" disabled=${busy}>Сохранить адреса</button></div>
    </form>
    <form class="tunnel-form" onSubmit=${saveTunnel}>
      <label class="field"><span>Туннель Cloudflare<small>named - постоянный домен (нужен аккаунт Cloudflare). quick - trycloudflare, домен плывёт. none - без туннеля.</small></span>
        <select value=${mode} onChange=${(e) => setMode(e.target.value)}>
          <option value="none">none - выключен</option>
          <option value="named">named - постоянный hostname</option>
          <option value="quick">quick - временный trycloudflare</option>
        </select></label>
      ${mode === 'named' ? html`<label class="field"><span>Tunnel token${data.hub.tunnelHasToken ? ' (сохранён)' : ''}<small>Cloudflare Zero Trust → Networks → Tunnels → ваш туннель → token. В маршруте: HTTP → 127.0.0.1:47822</small></span>
        <input type="password" value=${token} onInput=${(e) => setToken(e.target.value)} placeholder=${data.hub.tunnelHasToken ? 'оставьте пустым, чтобы не менять' : 'eyJ...'} spellcheck="false" autocomplete="off" maxlength="2048" /></label>` : null}
      <div class="row end"><button class="btn sm" disabled=${busy}>Сохранить туннель</button></div>
    </form>
  </div>`;
}

function Settings() {
  const { data } = useStore();
  const [, force] = useState(0);
  const pref = (k, v) => { setPref(k, v); force((x) => x + 1); };
  const srv = (patch) => api('/api/settings', patch).then(() => { toast('Сохранено'); refreshState(); }).catch((e) => toast(e.message, 'error'));
  return html`<div class="page">
    <div class="list-head"><h2>Настройки</h2></div>
    <div class="settings-grid">
      <${TelegramSettings} />
      <${NetworkSettings} />
      <div class="glass panel settings">
        <h3><${Icon} n="eye" /> Внешний вид</h3>
        <div class="set-row"><span>Тема</span><div class="seg">${[['auto', 'Авто'], ['dark', 'Тёмная'], ['light', 'Светлая']].map(([k, l]) => html`<button class=${prefs.theme === k ? 'on' : ''} onClick=${() => pref('theme', k)}>${l}</button>`)}</div></div>
        <div class="set-row"><span>Размер текста: ${prefs.font}px</span><input type="range" min="12" max="20" value=${prefs.font} onInput=${(e) => pref('font', Number(e.target.value))} /></div>
        <div class="set-row"><span>Перенос строк в коде</span><label class="switch"><input type="checkbox" checked=${prefs.wrap} onChange=${(e) => pref('wrap', e.target.checked)} /><i></i></label></div>
      </div>
      <div class="glass panel settings">
        <h3><${Icon} n="chat" /> Чаты</h3>
        <div class="set-row"><span>«На связи» по умолчанию<small>Сколько минут агент ждёт ответа после завершения</small></span><select value=${data.settings.holdDefaultMinutes} onChange=${(e) => srv({ holdDefaultMinutes: Number(e.target.value) })}>${[5, 15, 30, 60, 120, 240].map((m) => html`<option value=${m}>${m} мин</option>`)}</select></div>
        <div class="set-row"><span>Безопасность<small>Ключ доступа, сессии, устройства, журнал</small></span><a class="btn sm ghost" href="#/security"><${Icon} n="shield" s=${14} /> Открыть</a></div>
        <div class="set-row"><span>Версия хаба</span><b>v${data.hub.version}</b></div>
        <div class="set-row"><span>Выйти из панели</span><button class="btn sm ghost" onClick=${logout}><${Icon} n="logout" s=${14} /> Выйти</button></div>
      </div>
    </div>
  </div>`;
}

// ============ command palette ============
function Palette() {
  const { data } = useStore();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  useEffect(() => {
    const onKey = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setOpen((o) => !o); setQ(''); setSel(0); }
      if (e.key === 'Escape') setOpen(false);
    };
    const onEv = () => { setOpen(true); setQ(''); setSel(0); };
    addEventListener('keydown', onKey);
    addEventListener('palette', onEv);
    return () => { removeEventListener('keydown', onKey); removeEventListener('palette', onEv); };
  }, []);
  const items = useMemo(() => {
    const base = [
      ...data.agents.map((a) => ({ label: a.title || 'Чат', sub: `${data.projects.find((p) => p.id === a.projectId)?.name || ''} · ${a.nodeName}`, icon: 'chat', run: () => go(chatHref(a.id)) })),
      ...data.folders.map((f) => ({ label: f.name, sub: 'папка', icon: 'folder', run: () => go(`#/folder/${f.id}`) })),
      ...data.projects.map((p) => ({ label: p.name, sub: 'проект', icon: 'terminal', run: () => go(`#/project/${p.id}`) })),
      ...data.nodes.filter((n) => !n.revoked).map((n) => ({ label: n.name, sub: n.online ? 'агент в сети' : 'агент офлайн', icon: 'server', run: () => go('#/agents') })),
      { label: 'Подключить агента', sub: 'действие', icon: 'plug', run: () => connectAgent() },
      { label: 'Новая папка', sub: 'действие', icon: 'plus', run: () => createFolder() },
      { label: 'Обзор', sub: 'раздел', icon: 'home', run: () => go('#/') },
      { label: 'Чаты', sub: 'раздел', icon: 'chat', run: () => go('#/chats') },
      { label: 'Агенты', sub: 'раздел', icon: 'server', run: () => go('#/agents') },
      { label: 'Безопасность', sub: 'раздел', icon: 'shield', run: () => go('#/security') },
      { label: 'Настройки', sub: 'раздел', icon: 'gear', run: () => go('#/settings') },
      { label: 'Переключить тему', sub: 'действие', icon: 'moon', run: () => setPref('theme', document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark') },
      { label: 'Выйти', sub: 'действие', icon: 'logout', run: logout },
    ];
    const ql = q.toLowerCase();
    return base.filter((i) => !ql || `${i.label} ${i.sub}`.toLowerCase().includes(ql)).slice(0, 12);
  }, [q, data]);
  if (!open) return null;
  const run = (i) => { setOpen(false); i?.run(); };
  return html`<div class="overlay top" onClick=${(e) => e.target === e.currentTarget && setOpen(false)}>
    <div class="palette glass">
      <div class="searchbox"><${Icon} n="search" /><input autofocus placeholder="Чат, папка, проект или команда" value=${q}
        onInput=${(e) => { setQ(e.target.value); setSel(0); }}
        onKeyDown=${(e) => { if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(s + 1, items.length - 1)); } if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(s - 1, 0)); } if (e.key === 'Enter') run(items[sel]); }} /></div>
      <div class="pal-list">${items.map((i, k) => html`<button class=${`pal-item ${k === sel ? 'on' : ''}`} onMouseEnter=${() => setSel(k)} onClick=${() => run(i)}><${Icon} n=${i.icon} s=${16} /><span class="grow ellipsis">${i.label}</span><small class="muted ellipsis">${i.sub}</small></button>`)}</div>
    </div></div>`;
}

function useMobile() {
  const [m, setM] = useState(() => matchMedia('(max-width: 900px)').matches);
  useEffect(() => {
    const mq = matchMedia('(max-width: 900px)');
    const f = () => setM(mq.matches);
    mq.addEventListener?.('change', f);
    return () => mq.removeEventListener?.('change', f);
  }, []);
  return m;
}

// ============ shell ============
function mobileRootKey(route) {
  const v = route.view;
  if (v === 'security') return 'security';
  if (v === 'settings') return 'settings';
  if (v === 'agents') return 'agents';
  if (v === 'folders' || v === 'folder' || v === 'project') return 'folders';
  if (v === 'chats') return 'chats';
  return 'home';
}

/** Keep root tabs mounted with HTML hidden (no transform/GPU) — zero flash, no spam-tap freeze. */
function FrozenPane({ show, children }) {
  const seen = useRef(false);
  const cache = useRef(children);
  if (show) {
    seen.current = true;
    cache.current = children;
  }
  if (!seen.current) return null;
  return html`<div class="m-pane" hidden=${!show}>
    <${TabActive.Provider} value=${show}>${show ? children : cache.current}</${TabActive.Provider}>
  </div>`;
}

function MobilePanes({ route }) {
  const root = mobileRootKey(route);
  const visited = useRef(new Set(['home']));
  visited.current.add(root);
  // Nested folder/project lists are separate from the folders root tab
  const nestKey = route.view === 'folder' ? `folder:${route.id || ''}`
    : route.view === 'project' ? `project:${route.id || ''}`
      : null;
  if (nestKey) visited.current.add(nestKey);
  const keys = [...visited.current];
  return html`${keys.map((k) => {
    const on = nestKey
      ? k === nestKey
      : (k === root && !k.startsWith('folder:') && !k.startsWith('project:'));
    let child = null;
    if (k === 'home') child = html`<${Overview} />`;
    else if (k === 'chats') child = html`<${AgentsList} folderId=${null} projectId=${null} activeId=${null} />`;
    else if (k === 'folders') child = html`<${FoldersMobile} />`;
    else if (k === 'agents') child = html`<${Agents} />`;
    else if (k === 'settings') child = html`<${Settings} />`;
    else if (k === 'security') child = html`<${Security} />`;
    else if (k.startsWith('folder:')) child = html`<${AgentsList} folderId=${k.slice(7) || null} projectId=${null} activeId=${null} />`;
    else if (k.startsWith('project:')) child = html`<${AgentsList} folderId=${null} projectId=${k.slice(8) || null} activeId=${null} />`;
    return html`<${FrozenPane} key=${k} show=${on}>${child}</${FrozenPane}>`;
  })}`;
}

function MobileShell({ route }) {
  const scrollRef = useRef(null);
  const key = `${route.view}:${route.id || ''}`;
  useEffect(() => {
    scrollRef.current?.scrollTo?.(0, 0);
  }, [key]);
  return html`<div class="m-shell">
    <div class="m-scroll" ref=${scrollRef}><${MobilePanes} route=${route} /></div>
    <${BottomNav} route=${route} />
    <${Palette} />
  </div>`;
}

function Shell() {
  const { data } = useStore();
  const route = useRoute();
  const mobile = useMobile();
  useEffect(() => {
    const stop = connectLive((m) => {
      if (m.type === 'live') return store.set({ live: m.online });
      if (m.type === 'state') return refreshState();
      if (m.type === 'event') {
        store.upsertAgent(m.agent);
        const f = store.feeds[m.agentId];
        if (f && !f.some((x) => x.id === m.event.id)) store.feeds[m.agentId] = [...f, m.event];
        if (location.hash === chatHref(m.agentId) && m.agent?.unread) api(`/api/agents/${encodeURIComponent(m.agentId)}/read`, {}).catch(() => {});
        if (store.data && !store.data.projects.some((p) => p.id === m.agent?.projectId)) refreshState();
        return store.set({});
      }
      if (m.type === 'delivered') {
        store.upsertAgent(m.agent);
        const f = store.feeds[m.agentId];
        if (f) store.feeds[m.agentId] = f.map((x) => (m.ids.includes(x.id) ? { ...x, delivered: true } : x));
        return store.set({});
      }
      if (m.type === 'agent') {
        store.upsertAgent(m.agent);
        return store.set({});
      }
      return undefined;
    }, () => {
      store.set({ live: false });
      notifyUnauthorized();
    });
    return stop;
  }, []);

  if (!data) return html`<div class="boot"><${Logo} s=${40} /></div>`;
  const v = route.view;
  const chat = v === 'chat';
  const showList = chat || v === 'chats' || v === 'folder' || v === 'project';

  // Mobile chat: fullscreen over the shell (back returns to list)
  if (mobile && chat) {
    return html`<div class="m-shell chat-open">
      <${ChatView} id=${route.id} />
      <${Palette} />
    </div>`;
  }
  if (mobile) return html`<${MobileShell} route=${route} />`;

  let main;
  if (chat) main = html`<${ChatView} id=${route.id} />`;
  else if (v === 'folder') main = html`<${FolderInfo} id=${route.id} />`;
  else if (v === 'chats' || v === 'project') main = null;
  else if (v === 'agents') main = html`<${Agents} />`;
  else if (v === 'security') main = html`<${Security} />`;
  else if (v === 'settings') main = html`<${Settings} />`;
  else if (v === 'folders') main = html`<${FoldersMobile} />`;
  else main = html`<${Overview} />`;
  return html`<div class=${`layout ${chat ? 'with-chat' : ''} ${showList ? 'with-list' : ''} ${v === 'folder' ? 'folder-view' : ''}`}>
    <${Sidebar} route=${route} />
    <div class="content">
      <${Topbar} route=${route} />
      <div class="body">
        ${showList ? html`<${AgentsList} folderId=${v === 'folder' ? route.id : null} projectId=${v === 'project' ? route.id : null} activeId=${chat ? route.id : null} />` : null}
        ${main ? html`<main class="main">${main}</main>` : html`<main class="main desktop-only"><div class="empty center"><div class="empty-ico"><${Icon} n="chat" s=${26} /></div><b>Выберите чат</b><p>Слева проекты и их чаты. Проекты можно перетаскивать между папками на боковой панели.</p></div></main>`}
      </div>
    </div>
    <${Palette} />
  </div>`;
}

/** iPhone PWA: 100dvh lies — pin shell height to visualViewport. */
function syncAppHeight() {
  const h = window.visualViewport?.height || window.innerHeight || document.documentElement.clientHeight;
  if (h > 0) document.documentElement.style.setProperty('--app-h', `${Math.round(h)}px`);
}

function App() {
  // Resume from session cache immediately (no boot spinner after iOS tab/PWA switch)
  const [auth, setAuth] = useState(() => (store.data ? { stage: 'ok' } : null));
  useEffect(() => bindSpaNav(), []);
  useEffect(() => {
    syncAppHeight();
    const vv = window.visualViewport;
    vv?.addEventListener('resize', syncAppHeight);
    vv?.addEventListener('scroll', syncAppHeight);
    addEventListener('resize', syncAppHeight);
    addEventListener('orientationchange', () => setTimeout(syncAppHeight, 100));
    return () => {
      vv?.removeEventListener('resize', syncAppHeight);
      vv?.removeEventListener('scroll', syncAppHeight);
      removeEventListener('resize', syncAppHeight);
    };
  }, []);
  useEffect(() => {
    tg.ready();
    markResumeGrace(5000);
    setUnauthorizedHandler(() => {
      clearStateCache();
      store.set({ data: null });
      setAuth({ stage: 'key' });
    });
    api('/api/auth/state').then((s) => {
      if (s.stage === 'ok') {
        setCsrf(s.csrf);
        refreshState();
        setAuth(s);
        return;
      }
      clearStateCache();
      store.set({ data: null });
      setAuth(s);
    }).catch(() => {
      // Network blip on resume: keep cached session UI if we have it
      if (!store.data) setAuth({ stage: 'key' });
    });
  }, []);
  if (!auth) return html`<div class="boot"><${Logo} s=${40} /></div>`;
  return html`
    ${auth.stage === 'ok' ? html`<${Shell} />` : html`<${Login} initial=${auth} onDone=${(csrf) => { setCsrf(csrf); refreshState(); setAuth({ stage: 'ok' }); }} />`}
    <${ModalHost} /><${Toasts} />`;
}

render(html`<${App} />`, document.getElementById('app'));
