// Discovers existing Cursor / Grok Build chats on this machine and turns them into hub events.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import { basename, join } from 'node:path';
import { log } from './log.js';

const MAX_CHATS = 80;
const MAX_EVENTS = 48;
const MAX_LINE = 120_000;

const GROK_SESSIONS = () => join(os.homedir(), '.grok', 'agent-host-daemon', 'sessions');
const GROK_PROJECTS = () => join(os.homedir(), '.grok', 'agent-host-daemon', 'projects');
const CURSOR_PROJECTS = () => join(os.homedir(), '.cursor', 'projects');

/** Best-effort: C-Users-IT-Desktop-si -> C:\Users\IT\Desktop\si (hyphens in folder names are ambiguous). */
function workspaceFromSlug(slug) {
  const raw = String(slug || '');
  if (!raw || raw.startsWith('.') || raw === 'empty-window') return null;
  const parts = raw.split('-');
  if (parts.length >= 2 && parts[0].length === 1) {
    return `${parts[0].toUpperCase()}:\\${parts.slice(1).join('\\')}`;
  }
  if (parts[0] === 'Users' || parts[0] === 'home') return `/${parts.join('/')}`;
  return null;
}

function readJson(p) {
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function stripMarkup(text) {
  let t = String(text || '');
  const q = /<user_query>\s*([\s\S]*?)\s*<\/user_query>/i.exec(t);
  if (q) t = q[1];
  t = t.replace(/<timestamp>[\s\S]*?<\/timestamp>/gi, '');
  t = t.replace(/<\/?[a-zA-Z][^>]*>/g, ' ');
  return t.replace(/\s+/g, ' ').trim();
}

function contentText(message) {
  const c = message?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.map((p) => (typeof p === 'string' ? p : p?.text || '')).filter(Boolean).join('\n');
  }
  return '';
}

function parseTimestamp(line, fallback) {
  const m = /<timestamp>\s*([^<]+)\s*<\/timestamp>/i.exec(line);
  if (m) {
    const d = Date.parse(m[1]);
    if (Number.isFinite(d)) return d;
  }
  return fallback;
}

/** Reads a transcript jsonl and returns [{ts, ev}] capped. */
export function parseTranscript(file, { created = Date.now(), maxEvents = MAX_EVENTS } = {}) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const events = [];
  let ts = created;
  for (const line of raw.split('\n')) {
    if (!line || line.length > MAX_LINE) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const role = row.role || row.type;
    const text = stripMarkup(contentText(row.message || row));
    if (!text) continue;
    ts = parseTimestamp(contentText(row.message || row), ts + 1);
    if (role === 'user') events.push({ ts, ev: { kind: 'user_prompt', text } });
    else if (role === 'assistant') events.push({ ts, ev: { kind: 'agent_response', text } });
  }
  if (events.length <= maxEvents) return events;
  // keep the first prompt and the most recent tail
  const first = events.find((e) => e.ev.kind === 'user_prompt') || events[0];
  const rest = events.filter((e) => e !== first).slice(-(maxEvents - 1));
  return [first, ...rest];
}

function findTranscript(sessionId) {
  const id = String(sessionId || '');
  if (!/^[0-9a-f-]{16,80}$/i.test(id)) return null;
  for (const root of [GROK_PROJECTS(), CURSOR_PROJECTS()]) {
    if (!existsSync(root)) continue;
    let dirs;
    try {
      dirs = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const p = join(root, d.name, 'agent-transcripts', id, `${id}.jsonl`);
      if (existsSync(p)) return { file: p, projectSlug: d.name };
      const flat = join(root, d.name, 'agent-transcripts', `${id}.jsonl`);
      if (existsSync(flat)) return { file: flat, projectSlug: d.name };
    }
  }
  return null;
}

function fromGrokSessions() {
  const root = GROK_SESSIONS();
  if (!existsSync(root)) return [];
  const out = [];
  for (const name of readdirSync(root)) {
    const meta = readJson(join(root, name, 'meta.json'));
    if (!meta?.sessionId || meta.isArchived) continue;
    const id = String(meta.sessionId).slice(0, 120);
    const tr = findTranscript(id);
    const workspace = (Array.isArray(meta.workspacePaths) && meta.workspacePaths[0])
      || (tr ? workspaceFromSlug(tr.projectSlug) : null)
      || '';
    const created = Number(meta.createdAtMs) || Date.now();
    const updated = Number(meta.updatedAtMs) || (tr && existsSync(tr.file) ? statSync(tr.file).mtimeMs : created);
    const events = tr ? parseTranscript(tr.file, { created, maxEvents: MAX_EVENTS }) : [];
    if (!events.length && !meta.title) continue; // skip empty subagent shells
    const title = String(meta.title || events.find((e) => e.ev.kind === 'user_prompt')?.ev.text || 'Чат').slice(0, 80);
    out.push({ agentKey: id, workspace, title, created, updated, events });
  }
  return out;
}

function fromCursorTranscriptsOnly() {
  // Sessions without Grok meta (older Cursor installs)
  const root = CURSOR_PROJECTS();
  if (!existsSync(root)) return [];
  const out = [];
  let dirs;
  try {
    dirs = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const d of dirs) {
    if (!d.isDirectory() || d.name.startsWith('.')) continue;
    const trDir = join(root, d.name, 'agent-transcripts');
    if (!existsSync(trDir)) continue;
    let chats;
    try {
      chats = readdirSync(trDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const workspace = workspaceFromSlug(d.name) || d.name;
    for (const c of chats) {
      if (!c.isDirectory()) continue;
      const id = c.name.slice(0, 120);
      if (!/^[0-9a-f-]{16,80}$/i.test(id)) continue;
      const file = join(trDir, id, `${id}.jsonl`);
      if (!existsSync(file)) continue;
      const st = statSync(file);
      const events = parseTranscript(file, { created: st.birthtimeMs || st.mtimeMs, maxEvents: MAX_EVENTS });
      if (!events.length) continue;
      out.push({
        agentKey: id,
        workspace,
        title: String(events.find((e) => e.ev.kind === 'user_prompt')?.ev.text || basename(workspace) || 'Чат').slice(0, 80),
        created: st.birthtimeMs || st.mtimeMs,
        updated: st.mtimeMs,
        events,
      });
    }
  }
  return out;
}

/** Returns chats newest-first, capped. Dedupes by agentKey (Grok meta wins). */
export function scanLocalChats({ limit = MAX_CHATS } = {}) {
  const map = new Map();
  for (const chat of fromCursorTranscriptsOnly()) map.set(chat.agentKey, chat);
  for (const chat of fromGrokSessions()) map.set(chat.agentKey, chat);
  const list = [...map.values()].sort((a, b) => b.updated - a.updated).slice(0, limit);
  log.info(`chat-scan: ${list.length} local chats`);
  return list;
}
