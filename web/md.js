// Markdown -> sanitized TrustedHTML. Everything agents print is untrusted.
import { Marked } from './vendor/marked.mjs';
import DOMPurify from './vendor/purify.mjs';
import hljs from './vendor/highlight.mjs';

// Default Trusted Types policy: only allows clearing nodes; any other string -> innerHTML is blocked.
if (window.trustedTypes?.createPolicy) {
  try {
    window.trustedTypes.createPolicy('default', {
      createHTML: (s) => {
        if (s === '') return '';
        throw new TypeError('Blocked by Trusted Types policy');
      },
    });
  } catch {
    /* already created */
  }
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function highlight(text, lang) {
  try {
    if (lang && hljs.getLanguage(lang)) return hljs.highlight(text, { language: lang, ignoreIllegals: true }).value;
    if (text.length < 15000) return hljs.highlightAuto(text).value;
  } catch {
    /* fall through */
  }
  return esc(text);
}

export function codeBlockHtml(text, lang) {
  const body = text.replace(/\n$/, '');
  const n = body.split('\n').length;
  const nums = Array.from({ length: n }, (_, i) => i + 1).join('\n');
  return `<div class="code"><div class="code-head"><span class="code-lang">${esc(lang || 'text')}</span><button type="button" class="copy-btn" data-copy="code">Копировать</button></div><div class="code-body"><pre class="code-ln" aria-hidden="true">${nums}</pre><pre class="code-pre"><code class="hljs">${highlight(body, lang)}</code></pre></div></div>`;
}

const marked = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    code({ text, lang }) {
      return codeBlockHtml(text, (lang || '').split(/\s/)[0]);
    },
    codespan({ text }) {
      return `<code class="inline" data-copy="inline" title="Нажмите, чтобы скопировать">${esc(text)}</code>`;
    },
    html({ text }) {
      return esc(text);
    },
  },
});

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer nofollow');
  }
});

const PURIFY = {
  RETURN_TRUSTED_TYPE: true,
  FORBID_TAGS: ['style', 'form', 'input', 'textarea', 'select', 'iframe', 'object', 'embed', 'svg', 'math'],
  FORBID_ATTR: ['style', 'srcset'],
  ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|#)/i,
};

export function renderMarkdown(src) {
  const html = marked.parse(String(src || ''), { async: false });
  return DOMPurify.sanitize(html, PURIFY);
}

export function sanitizeHtml(html) {
  return DOMPurify.sanitize(html, PURIFY);
}

// ---------- line diff ----------
export function lineDiff(a, b) {
  const A = String(a || '').split('\n');
  const B = String(b || '').split('\n');
  if (A.length * B.length > 250000) {
    return [...A.map((t) => ({ t, k: '-' })), ...B.map((t) => ({ t, k: '+' }))];
  }
  const m = A.length;
  const n = B.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (A[i] === B[j]) { out.push({ t: A[i], k: ' ' }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ t: A[i++], k: '-' });
    else out.push({ t: B[j++], k: '+' });
  }
  while (i < m) out.push({ t: A[i++], k: '-' });
  while (j < n) out.push({ t: B[j++], k: '+' });
  return out;
}
