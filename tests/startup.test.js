import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

async function stubServer(t) {
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/health') {
      return res.end(JSON.stringify({ status: 'ok', provider: 'opencode-free-bridge', version: '2.4.0', runtime: 'bun/1.4.2' }));
    }
    // One valid but empty catalog retires every advertised model; this is
    // different from an unreachable source, which keeps last-known-good rows.
    if (req.url === '/metadata') return res.end(JSON.stringify({ opencode: { models: {} } }));
    if (req.url.endsWith('/models')) return res.end(JSON.stringify({ data: [] }));
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return `http://127.0.0.1:${server.address().port}`;
}

function startIndex(env) {
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (bytes) => { output += bytes; });
  child.stderr.on('data', (bytes) => { output += bytes; });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`index timed out: ${output}`)); }, 30000);
    child.on('error', reject);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, output }); });
  });
}

test('the server never announces readiness when the live catalog has no routable model', async (t) => {
  const stub = await stubServer(t);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opapi-index-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const result = await startIndex({
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    DATA_DIR: dataDir,
    LOCAL_API_KEY: 'index-test-key',
    OPENCODE_BRIDGE_URL: `${stub}/v1`,
    OPENCODE_CATALOG_URL: `${stub}/metadata`,
    UPSTREAM_OPENCODE_CATALOG: `${stub}/zen/v1`,
    KILO_MODELS_URL: `${stub}/kilo/models`,
    CATALOG_TIMEOUT_MS: '2000',
    OPAPI_START_TIMEOUT_MS: '15000',
    DEBUG: '0',
  });
  assert.notEqual(result.code, 0, result.output);
  assert.doesNotMatch(result.output, /ready at http/);
  assert.match(result.output, /No routable OpenCode models|Startup failed/);
  // The listening process must not survive a failed readiness contract.
  await assert.rejects(fetch(`http://127.0.0.1:${port}/health`));
});
