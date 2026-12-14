// Strips likely secrets from agent output before it leaves the machine.
const PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{40,}\b/g,
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g, // Telegram bot token
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, // JWT
  /\b(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s:@/]+:[^\s@/]+@/gi,
];

const KV = /\b([A-Za-z0-9_.-]*(?:pass(?:word|wd)?|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|auth|credential)[A-Za-z0-9_.-]*)(\s*[:=]\s*)(["']?)([^\s"'`,;]{4,})\3/gi;

export function redact(text) {
  if (text == null) return text;
  let s = String(text);
  for (const re of PATTERNS) s = s.replace(re, '[скрыто]');
  s = s.replace(KV, (_m, k, sep, q) => `${k}${sep}${q}[скрыто]${q}`);
  return s;
}

export function clip(text, max = 8000) {
  if (text == null) return '';
  const s = String(text);
  return s.length > max ? `${s.slice(0, max)}\n… [обрезано ${s.length - max} симв.]` : s;
}

export const safe = (text, max) => clip(redact(text), max);
