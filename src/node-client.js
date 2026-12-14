import os from 'node:os';
import WebSocket from 'ws';
import { VERSION } from './config.js';
import { clientFinish, clientHello, SecureLink } from './protocol.js';
import { unb64u } from './crypto.js';

const platform = () => `${os.platform()}-${os.arch()}`;

/**
 * Opens an authenticated, encrypted link to one hub endpoint.
 * Resolves { link, ws, hubId } once the hub has proven it knows the same key.
 */
function open({ endpoint, kind, id, psk, name, onMessage, onClose }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${endpoint.replace(/\/$/, '')}/node`, { handshakeTimeout: 15_000, maxPayload: 32 * 1024 * 1024 });
    const hello = clientHello({ kind, id, psk, name, platform: platform(), version: VERSION });
    let link = null;
    let settled = false;
    let pinger = null;
    const fail = (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
      ws.terminate();
    };
    const timer = setTimeout(() => fail(new Error('handshake timeout')), 20_000);

    ws.on('open', () => ws.send(JSON.stringify(hello.msg)));
    ws.on('message', (raw) => {
      try {
        if (!link) {
          const keys = clientFinish(hello, JSON.parse(raw));
          if (!keys) return fail(new Error('hub failed authentication'));
          link = new SecureLink(ws, keys, 'node');
          clearTimeout(timer);
          settled = true;
          pinger = setInterval(() => link.send({ t: 'ping', ts: Date.now() }), 20_000);
          resolve({ link, ws });
          return undefined;
        }
        onMessage?.(link.receive(raw.toString()), link);
      } catch (e) {
        fail(e);
      }
      return undefined;
    });
    ws.on('error', (e) => fail(e));
    ws.on('close', (code) => {
      clearTimeout(timer);
      clearInterval(pinger);
      if (!settled) {
        const e = new Error(code === 4401 ? 'hub rejected credentials' : `closed ${code}`);
        e.rejected = code === 4401;
        fail(e);
      } else onClose?.(code);
    });
  });
}

/** Tries every known endpoint in order; returns the first link that authenticates. */
export async function connectHub({ endpoints, nodeId, nodeKey, name, onMessage, onClose }) {
  let lastErr = new Error('no endpoints');
  let rejected = 0;
  for (const endpoint of endpoints) {
    try {
      const r = await open({ endpoint, kind: 'hello', id: nodeId, psk: nodeKey, name, onMessage, onClose });
      return { ...r, endpoint };
    } catch (e) {
      lastErr = e;
      if (e.rejected) rejected += 1;
    }
  }
  if (rejected && rejected === endpoints.length) lastErr.rejected = true;
  throw lastErr;
}

/** Uses a connection link once: the hub answers with this machine's own id and key. */
export async function enroll({ link, name }) {
  let lastErr = new Error('no endpoints');
  for (const endpoint of link.endpoints) {
    try {
      const result = await new Promise((resolve, reject) => {
        let done = false;
        open({
          endpoint, kind: 'join', id: link.id, psk: link.secret, name,
          onMessage: (m) => {
            if (m.t === 'enrolled' && !done) {
              done = true;
              resolve(m);
            }
          },
          onClose: () => !done && reject(new Error('hub closed the link before enrolment')),
        }).then(({ ws }) => setTimeout(() => !done && (ws.terminate(), reject(new Error('enrolment timeout'))), 15_000), reject);
      });
      if (!/^[A-Za-z0-9_-]{6,40}$/.test(result.nodeId) || !result.nodeKey) throw new Error('bad enrolment');
      return { nodeId: result.nodeId, nodeKey: unb64u(result.nodeKey), hubId: result.hubId, hubName: result.hubName, endpoints: result.endpoints || link.endpoints };
    } catch (e) {
      lastErr = e.rejected ? new Error('Хаб не принял ссылку: она истекла, отозвана или уже использована') : e;
      if (e.rejected) break;
    }
  }
  throw lastErr;
}
