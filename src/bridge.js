import { config } from './config.js';
import { isBridgeHealth } from './bridge-identity.js';

export function bridgeUrl(endpoint) {
  const base = new URL(config.opencodeBridgeUrl);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new Error('OPENCODE_BRIDGE_URL must be an HTTP(S) API base URL without credentials, query, or fragment');
  }
  const path = base.pathname.replace(/\/+$/, '');
  base.pathname = endpoint === 'health'
    ? `${path.replace(/\/v1$/, '')}/health`
    : `${path}/${endpoint.replace(/^\/+/, '')}`;
  return base.href;
}

// Bridge traffic must bypass opapi's relay/proxy pools. The Bun bridge owns
// OpenCode egress and the request fingerprint, including internal protocol choice.
export function bridgeFetch(endpoint, options = {}) {
  return fetch(bridgeUrl(endpoint), { ...options, redirect: 'error' });
}

export async function checkBridge() {
  try {
    const response = await bridgeFetch('health', { signal: AbortSignal.timeout(config.bridgeTimeoutMs) });
    if (!response.ok) throw new Error(`Bridge health returned HTTP ${response.status}`);
    const health = await response.json();
    if (!isBridgeHealth(health, process.env.OPENCODE_BRIDGE_VERSION)) throw new Error('Expected a healthy OpenCode bridge running on Bun with the expected version');
    return { ready: true, version: health.version, runtime: health.runtime, checkedAt: Date.now() };
  } catch {
    return { ready: false, reason: 'OpenCode Bun bridge is unavailable or has an invalid health identity', checkedAt: Date.now() };
  }
}
