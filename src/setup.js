import { DEFAULT_REPO, hasConfig, saveConfig } from './config.js';
import { b64u, rand, randomId } from './crypto.js';
import { newAccessKey } from './hub/auth.js';
import { emptyState, writeState } from './hub/state.js';
import { primaryLanIP } from './net-util.js';
import { enroll } from './node-client.js';
import { decodeLink } from './protocol.js';

/** Makes this machine the hub. Returns the access key (shown once, only its hash is stored). */
export function initHub({ nodeName, repo, force = false, cfg = {}, network = {} }) {
  if (network.publicHost && !/^[A-Za-z0-9.-]{1,255}$|^\[[0-9a-fA-F:]+\]$/.test(network.publicHost)) throw new Error('Некорректный --public-host');
  if (network.publicUrl && !/^https:\/\/[A-Za-z0-9.-]+(?::\d{2,5})?\/?$/.test(network.publicUrl)) throw new Error('--public-url должен быть https://домен');
  if (hasConfig() && !force) throw new Error('Agent Hub уже настроен на этой машине. Используйте --force, чтобы создать хаб заново (все данные будут потеряны).');
  const stateKey = rand(32);
  const nodeId = randomId(9);
  const panelGate = b64u(rand(24));
  const lan = network.publicHost || primaryLanIP();
  const saved = saveConfig({ role: 'hub', nodeId, nodeName, repo: repo || DEFAULT_REPO, ...cfg }, { stateKey, panelGate });
  const st = emptyState();
  const { key, admin } = newAccessKey();
  st.admin = admin;
  st.settings.network = {
    publicHost: lan || null,
    publicUrl: network.publicUrl?.replace(/\/$/, '') || null,
  };
  st.v = 1;
  writeState(stateKey, st);
  return { key, cfg: saved, panelGate, lan };
}

/** Connects this machine to a hub with a link generated in the panel. */
export async function joinHub({ link, nodeName, repo, force = false, cfg = {} }) {
  if (hasConfig() && !force) throw new Error('Эта машина уже подключена. Используйте --force, чтобы подключить её заново.');
  const parsed = decodeLink(link);
  const r = await enroll({ link: parsed, name: nodeName });
  const saved = saveConfig(
    { role: 'node', nodeId: r.nodeId, nodeName, hubId: r.hubId, hubName: r.hubName || parsed.hub, endpoints: r.endpoints, repo: repo || DEFAULT_REPO, ...cfg },
    { nodeKey: r.nodeKey },
  );
  return saved;
}
