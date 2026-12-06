import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Every test worker gets a private profile before application modules load.
// Tests must never read or mutate the operator's relay, proxy or model cache.
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'opapi-test-'));
process.env.DATA_DIR = profile;
process.env.LOCAL_API_KEY = 'unit-test-key';
const localFetch = globalThis.fetch;
globalThis.fetch = (input, options) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return Promise.reject(new Error('External network is disabled in unit tests'));
  return localFetch(input, options);
};
process.on('exit', () => fs.rmSync(profile, { recursive: true, force: true }));
