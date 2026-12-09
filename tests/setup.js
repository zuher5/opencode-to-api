import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Tests must never read or mutate the operator's relay, proxy, model cache,
// dashboard key or service state.
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'opapi-test-'));
process.env.DATA_DIR = profile;
process.env.OPAPI_CONFIG_FILE = path.join(profile, 'config.json');
fs.writeFileSync(process.env.OPAPI_CONFIG_FILE, '{}', { mode: 0o600 });
process.env.LOCAL_API_KEY = 'unit-test-key';
const localFetch = globalThis.fetch;
globalThis.fetch = (input, options) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname)) {
    return Promise.reject(new Error('External network is disabled in unit tests'));
  }
  return localFetch(input, options);
};

// The catalog is bridge-only, so fixtures seed the exact bridge snapshot instead
// of relying on removed static bootstrap models.
export function seedBridgeCatalog(entries, { fetchedAt = Date.now(), verification = {} } = {}) {
  const models = entries.map((entry) => (typeof entry === 'string'
    ? { id: entry, name: entry }
    : { ...entry })).map((entry) => ({ source: 'opencode', free: true, advertised: true, ...entry }));
  fs.writeFileSync(path.join(profile, 'models-cache.json'), JSON.stringify({
    version: 3, fetchedAt, lastAttemptAt: fetchedAt, lastError: null, models, verification,
  }), { mode: 0o600 });
}

export function clearBridgeCatalog() {
  fs.rmSync(path.join(profile, 'models-cache.json'), { force: true });
}

export const testProfile = profile;
