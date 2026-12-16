// Discovers existing Cursor / Grok Build chats on this machine and turns them into hub events.
import {
  copyFileSync, createReadStream, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync,
} from 'node:fs';
import { createInterface } from 'node:readline';
import os, { tmpdir } from 'node:os';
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
  if (parts.length >= 2 && /^[A-Za-z]$/.test(parts[0])) {
    return `${parts[0].toUpperCase()}:\\${parts.slice(1).join('\\')}`;
  }
  if (parts[0] === 'Users' || parts[0] === 'home') return `/${parts.join('/')}`;
  return null;
}

function normWorkspace(p) {
  const s = String(p || '').trim();
  if (!s) return '';
  return s.replace(/\//g, '\\').replace(/\\+$/, '');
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
    const workspace = normWorkspace(
      (Array.isArray(meta.workspacePaths) && meta.workspacePaths[0])
      || (tr ? workspaceFromSlug(tr.projectSlug) : null)
      || '',
    );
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
    const workspace = normWorkspace(workspaceFromSlug(d.name) || '') || d.name;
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

function cursorAppRoots() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const appdata = process.env.APPDATA || join(home, 'AppData', 'Roaming');
    return [join(appdata, 'Cursor'), join(appdata, 'Cursor Nightly')];
  }
  if (process.platform === 'darwin') {
    return [
      join(home, 'Library', 'Application Support', 'Cursor'),
      join(home, 'Library', 'Application Support', 'Cursor Nightly'),
    ];
  }
  return [join(home, '.config', 'Cursor'), join(home, '.config', 'Cursor Nightly')];
}

function kvJson(raw) {
  if (raw == null) return null;
  try {
    if (typeof raw === 'string') return JSON.parse(raw);
    if (Buffer.isBuffer(raw)) return JSON.parse(raw.toString('utf8'));
    if (raw instanceof Uint8Array) return JSON.parse(Buffer.from(raw).toString('utf8'));
    if (typeof raw === 'object') return raw;
    return JSON.parse(String(raw));
  } catch {
    return null;
  }
}

function fileUrlToPath(u) {
  try {
    const s = String(u || '');
    if (!s.startsWith('file:')) return null;
    const url = new URL(s);
    let p = decodeURIComponent(url.pathname || '');
    if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(p)) p = p.slice(1);
    return p.replace(/\//g, process.platform === 'win32' ? '\\' : '/');
  } catch {
    return null;
  }
}

function workspaceMapFor(cursorRoot) {
  const map = new Map();
  const root = join(cursorRoot, 'User', 'workspaceStorage');
  if (!existsSync(root)) return map;
  let dirs;
  try {
    dirs = readdirSync(root, { withFileTypes: true });
  } catch {
    return map;
  }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const meta = readJsonSafe(join(root, d.name, 'workspace.json'));
    const folder = fileUrlToPath(meta?.folder) || fileUrlToPath(meta?.workspace);
    if (folder) map.set(d.name, folder);
  }
  return map;
}

function resolveComposerWorkspace(data, header, wsMap) {
  const id = data?.workspaceIdentifier?.id
    || header?.workspaceIdentifier?.id
    || header?.workspaceId
    || '';
  if (!id || id === 'empty-window') return '';
  if (wsMap.has(id)) return wsMap.get(id);
  return workspaceFromSlug(id) || '';
}

function pmText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (typeof node.text === 'string') return node.text;
  if (Array.isArray(node.content)) return node.content.map(pmText).join('');
  if (node.root) return pmText(node.root);
  return '';
}

function bubbleText(bubble) {
  let t = bubble?.text || '';
  if (!t && bubble?.richText) {
    if (typeof bubble.richText === 'string') {
      try {
        t = pmText(JSON.parse(bubble.richText)) || bubble.richText;
      } catch {
        t = bubble.richText;
      }
    } else {
      t = pmText(bubble.richText);
    }
  }
  return stripMarkup(t);
}

/** Long/old chats paginate history into composerConvHeaders:id:NNNNNN chunks (256 each). */
function loadComposerHeaders(db, composerId) {
  const chunks = [];
  try {
    const rows = db.prepare('SELECT key, value FROM cursorDiskKV WHERE key LIKE ? ORDER BY key')
      .all(`composerConvHeaders:${composerId}:%`);
    for (const r of rows) {
      const arr = kvJson(r.value);
      if (Array.isArray(arr)) chunks.push(...arr);
    }
  } catch { /* ignore */ }
  if (chunks.length) return chunks;
  try {
    const row = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get(`composerData:${composerId}`);
    const data = kvJson(row?.value);
    if (Array.isArray(data?.fullConversationHeadersOnly)) return data.fullConversationHeadersOnly;
  } catch { /* ignore */ }
  return [];
}

function eventsFromComposer(db, composerId, created) {
  const events = [];
  let ts = Number(created) || Date.now();
  const headers = loadComposerHeaders(db, composerId);
  const seen = new Set();
  const pushBubble = (bid, typeHint, preview, createdHint) => {
    if (!bid || seen.has(bid)) return;
    seen.add(bid);
    let bubble = null;
    try {
      const row = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get(`bubbleId:${composerId}:${bid}`);
      bubble = kvJson(row?.value);
    } catch { /* ignore */ }
    let text = bubble ? bubbleText(bubble) : '';
    // Bubbles for old chats are often GC'd — fall back to header textPreview
    if (!text && preview) text = stripMarkup(preview);
    if (!text) return;
    const createdAt = Date.parse(bubble?.createdAt || createdHint || '') || Number(bubble?.createdAt) || 0;
    if (createdAt) ts = createdAt;
    else ts += 1;
    const type = bubble?.type ?? typeHint;
    const thinking = bubble?.thinking || bubble?.thinkingText || bubble?.reasoning || bubble?.thought;
    if (thinking && typeof thinking === 'string' && thinking.trim()) {
      events.push({ ts: Math.max(0, ts - 1), ev: { kind: 'thinking', text: stripMarkup(thinking) } });
    }
    if (type === 1) events.push({ ts, ev: { kind: 'user_prompt', text } });
    else if (type === 2) events.push({ ts, ev: { kind: 'agent_response', text } });
  };

  if (headers.length) {
    for (const h of headers) {
      pushBubble(h?.bubbleId, h?.type, h?.grouping?.textPreview || h?.textPreview, h?.createdAt);
    }
    return events;
  }

  // Last resort: any leftover bubble rows without headers
  try {
    const rows = db.prepare('SELECT key FROM cursorDiskKV WHERE key LIKE ?').all(`bubbleId:${composerId}:%`);
    for (const r of rows) {
      const parts = String(r.key).split(':');
      if (parts[2]) pushBubble(parts[2], null, null, null);
    }
  } catch { /* ignore */ }
  return events;
}

/** Copy DB (+ WAL) so we can read while Cursor has the original open. */
function openCursorDbCopy(DatabaseSync, dbPath) {
  const dir = mkdtempSync(join(tmpdir(), 'ah-cdb-'));
  const dst = join(dir, 'state.vscdb');
  copyFileSync(dbPath, dst);
  for (const suf of ['-wal', '-shm']) {
    try { if (existsSync(dbPath + suf)) copyFileSync(dbPath + suf, dst + suf); } catch { /* ignore */ }
  }
  const db = new DatabaseSync(dst, { readOnly: true });
  return {
    db,
    close() {
      try { db.close(); } catch { /* ignore */ }
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

/** Composer chats live in Cursor's state.vscdb — many never get a jsonl transcript. */
async function fromCursorComposerDb() {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch (e) {
    log.warn('chat-scan: node:sqlite unavailable', e.message);
    return [];
  }
  const out = [];
  const seen = new Set();
  for (const root of cursorAppRoots()) {
    const dbPath = join(root, 'User', 'globalStorage', 'state.vscdb');
    if (!existsSync(dbPath)) continue;
    let handle;
    try {
      handle = openCursorDbCopy(DatabaseSync, dbPath);
    } catch (e) {
      log.warn(`chat-scan: cannot open ${dbPath}`, e.message);
      continue;
    }
    const { db } = handle;
    const wsMap = workspaceMapFor(root);
    const byId = new Map();
    try {
      for (const row of db.prepare('SELECT composerId, value FROM composerHeaders').all()) {
        byId.set(String(row.composerId), { header: kvJson(row.value) || {}, data: null });
      }
    } catch (e) {
      log.warn('chat-scan: composerHeaders missing', e.message);
    }
    try {
      for (const row of db.prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%'").all()) {
        const id = String(row.key).slice('composerData:'.length);
        const data = kvJson(row.value);
        const cur = byId.get(id) || { header: {}, data: null };
        cur.data = data;
        byId.set(id, cur);
      }
    } catch { /* ignore */ }

    for (const [rawId, { header, data }] of byId) {
      const id = String(rawId || '').slice(0, 120);
      if (!/^[0-9a-f-]{16,80}$/i.test(id) || seen.has(id)) continue;
      if (data?.isDraft && !(data?.fullConversationHeadersOnly?.length) && !(data?.name || header.name)) continue;
      const created = Number(data?.createdAt || header.createdAt) || Date.now();
      const updated = Number(data?.lastUpdatedAt || header.lastUpdatedAt || created) || created;
      const events = eventsFromComposer(db, id, created);
      const named = String(data?.name || header.name || '').trim();
      if (!events.length && !named) continue;
      const title = String(
        named || header.subtitle || data?.subtitle
        || events.find((e) => e.ev.kind === 'user_prompt')?.ev.text
        || 'Чат',
      ).slice(0, 80);
      let workspace = normWorkspace(resolveComposerWorkspace(data, header, wsMap));
      if (!workspace) {
        const tr = findTranscript(id);
        if (tr) workspace = normWorkspace(workspaceFromSlug(tr.projectSlug) || '');
      }
      seen.add(id);
      out.push({ agentKey: id, workspace, title, created, updated, events, source: 'composer' });
    }
    handle.close();
  }
  return out;
}

function preferChat(a, b) {
  // Prefer the richer transcript; keep better title/workspace when tying.
  if (!a) return b;
  if (!b) return a;
  const ae = a.events?.length || 0;
  const be = b.events?.length || 0;
  const base = be > ae ? { ...b } : { ...a };
  const other = be > ae ? a : b;
  if ((!base.title || base.title === 'Чат') && other.title) base.title = other.title;
  base.workspace = normWorkspace(base.workspace) || normWorkspace(other.workspace);
  if ((other.updated || 0) > (base.updated || 0)) base.updated = other.updated;
  return base;
}

/** Returns all local chats newest-first. Merges transcripts, Cursor DB composers, and Grok sessions. */
export async function scanLocalChats() {
  const map = new Map();
  for (const chat of await fromCursorTranscriptsOnly()) map.set(chat.agentKey, preferChat(map.get(chat.agentKey), chat));
  for (const chat of await fromCursorComposerDb()) map.set(chat.agentKey, preferChat(map.get(chat.agentKey), chat));
  for (const chat of await fromGrokSessions()) map.set(chat.agentKey, preferChat(map.get(chat.agentKey), chat));
  const list = [...map.values()].sort((a, b) => b.updated - a.updated);
  log.info(`chat-scan: ${list.length} local chats`);
  return list;
}
