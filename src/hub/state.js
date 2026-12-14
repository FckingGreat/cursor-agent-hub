import { existsSync, readFileSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';
import { paths, writeSecureFile } from '../config.js';
import { open, randomId, seal, sha256 } from '../crypto.js';

export const LIMITS = {
  feedPerAgent: 8000,
  audit: 3000,
  notifyMap: 400,
  agentsOfflineDays: 30,
  statsHours: 24 * 35,
  projStatsHours: 48,
};

const TALK = new Set(['user_prompt', 'agent_response', 'owner_message']);
const WORK = new Set(['shell', 'file_edit', 'tool']);

/** Hourly activity counters: hours[h] = [total, talk, work], proj[pid][h] = n (h = epoch hour). */
export function bumpStats(s, projectId, kind, ts) {
  if (!TALK.has(kind) && !WORK.has(kind)) return;
  const st = (s.stats ||= { hours: {}, proj: {} });
  const h = Math.floor(ts / 3600_000);
  const row = (st.hours[h] ||= [0, 0, 0]);
  row[0] += 1;
  row[TALK.has(kind) ? 1 : 2] += 1;
  if (projectId) {
    const p = (st.proj[projectId] ||= {});
    p[h] = (p[h] || 0) + 1;
  }
  if (row[0] === 1) {
    for (const k of Object.keys(st.hours)) if (k < h - LIMITS.statsHours) delete st.hours[k];
    for (const [pid, p] of Object.entries(st.proj)) {
      for (const k of Object.keys(p)) if (k < h - LIMITS.projStatsHours) delete p[k];
      if (!Object.keys(p).length) delete st.proj[pid];
    }
  }
}

export function emptyState() {
  return {
    v: 0,
    hubId: randomId(9),
    admin: { keySalt: null, keyHash: null, keyHint: '', keyCreatedAt: 0 },
    locked: false,
    failStreak: 0,
    sessions: {},
    devices: {},
    nodes: {},
    links: {},
    folders: {},
    projects: {},
    agents: {},
    feeds: {},
    queues: {},
    telegram: {
      botToken: null, username: null, chatId: null, userId: null, userName: null,
      bindCode: null, bindExp: 0, offset: 0, notifyMap: {},
      approveLogins: true, miniAppLogin: true, notify: true,
    },
    audit: [],
    settings: { holdDefaultMinutes: 15 },
    stats: { hours: {}, proj: {} },
  };
}

export function encodeState(key, state) {
  return seal(key, gzipSync(JSON.stringify(state)), 'hub-state');
}

export function decodeState(key, blob) {
  return JSON.parse(gunzipSync(open(key, blob, 'hub-state')).toString('utf8'));
}

export function readState(key) {
  if (!existsSync(paths.state)) return null;
  return decodeState(key, readFileSync(paths.state, 'utf8'));
}

export function writeState(key, state) {
  writeSecureFile(paths.state, encodeState(key, state));
}

export class Store {
  constructor(key, initial) {
    this.key = key;
    const base = emptyState();
    this.s = { ...base, ...(initial || {}) };
    this.s.telegram = { ...base.telegram, ...(initial?.telegram || {}) };
    this.listeners = new Set();
    this.saveTimer = null;
  }

  get state() {
    return this.s;
  }

  /** Apply a mutation; bumps version, schedules persistence and notifies listeners. */
  mutate(fn, { silent = false } = {}) {
    const r = fn(this.s);
    this.s.v += 1;
    this.scheduleSave();
    if (!silent) for (const l of this.listeners) l();
    return r;
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, 1500);
  }

  flush() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    writeState(this.key, this.s);
  }

  audit(type, actor, details = {}) {
    this.mutate((s) => {
      const prev = s.audit.length ? s.audit[s.audit.length - 1].hash : 'genesis';
      const entry = { ts: Date.now(), type, actor, details };
      entry.hash = sha256(prev + JSON.stringify(entry));
      entry.prev = prev;
      s.audit.push(entry);
      if (s.audit.length > LIMITS.audit) s.audit.splice(0, s.audit.length - LIMITS.audit);
    });
  }

  /** Verifies the audit hash chain; returns index of first broken entry or -1. */
  verifyAudit() {
    const a = this.s.audit;
    for (let i = 0; i < a.length; i++) {
      const { hash, prev, ...rest } = a[i];
      if (i > 0 && prev !== a[i - 1].hash) return i;
      if (sha256(prev + JSON.stringify(rest)) !== hash) return i;
    }
    return -1;
  }
}
