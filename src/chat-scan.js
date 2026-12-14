// Discovers existing Cursor / Grok Build chats on this machine and turns them into hub events.
import { createReadStream, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import os from 'node:os';
import { basename, join } from 'node:path';
import { log } from './log.js';

const MAX_LINE = 500_000;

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

function readJsonSafe(p) {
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

/** Reads a transcript jsonl fully (no event cap). Streams line-by-line for large files. */
export async function parseTranscript(file, { created = Date.now() } = {}) {
  const events = [];
  let ts = created;
  try {
    const rl = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line || line.length > MAX_LINE) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      const role = row.role || row.type;
      const rawText = contentText(row.message || row);
      const text = stripMarkup(rawText);
      if (!text) continue;
      ts = parseTimestamp(rawText, ts + 1);
      if (role === 'user') events.push({ ts, ev: { kind: 'user_prompt', text } });
      else if (role === 'assistant') events.push({ ts, ev: { kind: 'agent_response', text } });
    }
  } catch {
    return [];
  }
  return events;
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

async function fromGrokSessions() {
  const root = GROK_SESSIONS();
  if (!existsSync(root)) return [];
  const out = [];
  for (const name of readdirSync(root)) {
    const meta = readJsonSafe(join(root, name, 'meta.json'));
    if (!meta?.sessionId) continue;
    const id = String(meta.sessionId).slice(0, 120);
    const tr = findTranscript(id);
    const workspace = (Array.isArray(meta.workspacePaths) && meta.workspacePaths[0])
      || (tr ? workspaceFromSlug(tr.projectSlug) : null)
      || '';
    const created = Number(meta.createdAtMs) || Date.now();
    const updated = Number(meta.updatedAtMs) || (tr && existsSync(tr.file) ? statSync(tr.file).mtimeMs : created);
    const events = tr ? await parseTranscript(tr.file, { created }) : [];
    if (!events.length && !meta.title) continue;
    const title = String(meta.title || events.find((e) => e.ev.kind === 'user_prompt')?.ev.text || 'Чат').slice(0, 80);
    out.push({ agentKey: id, workspace, title, created, updated, events, archived: !!meta.isArchived });
  }
  return out;
}

async function fromCursorTranscriptsOnly() {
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
      let file = null;
      let id = null;
      if (c.isDirectory()) {
        id = c.name.slice(0, 120);
        file = join(trDir, id, `${id}.jsonl`);
        if (!existsSync(file)) continue;
      } else if (c.isFile() && c.name.endsWith('.jsonl')) {
        id = c.name.replace(/\.jsonl$/i, '').slice(0, 120);
        file = join(trDir, c.name);
      } else continue;
      if (!/^[0-9a-f-]{16,80}$/i.test(id)) continue;
      const st = statSync(file);
      const events = await parseTranscript(file, { created: st.birthtimeMs || st.mtimeMs });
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

/** Returns all local chats newest-first. Dedupes by agentKey (Grok meta wins). */
export async function scanLocalChats() {
  const map = new Map();
  for (const chat of await fromCursorTranscriptsOnly()) map.set(chat.agentKey, chat);
  for (const chat of await fromGrokSessions()) map.set(chat.agentKey, chat);
  const list = [...map.values()].sort((a, b) => b.updated - a.updated);
  log.info(`chat-scan: ${list.length} local chats`);
  return list;
}
