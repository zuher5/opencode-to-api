import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveRuntimeConfig } from '../src/runtime-config.js';
import { lifecycleConfig } from '../src/lifecycle.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opapi-config-'));
  const configFile = path.join(dir, '.opencode-to-api', 'config.json');
  fs.mkdirSync(path.dirname(configFile));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, configFile, save: value => fs.writeFileSync(configFile, JSON.stringify(value)) };
}

test('saved key wins across shell environments; optional profile falls back consistently', t => {
  const f = fixture(t);
  const env = { HOME: f.dir, LOCAL_API_KEY: 'shell-key', BANSOS_API_KEY: 'legacy-key', OPENAI_API_KEY: 'unrelated-key' };
  assert.equal(resolveRuntimeConfig({ env }).localApiKey, 'shell-key');
  delete env.LOCAL_API_KEY;
  assert.equal(resolveRuntimeConfig({ env }).localApiKey, 'legacy-key');
  delete env.BANSOS_API_KEY;
  assert.equal(resolveRuntimeConfig({ env }).localApiKey, 'sk-2004');
  f.save({ localApiKey: 'permanent-test-key', unrelated: true });
  env.LOCAL_API_KEY = 'override-must-not-win';
  assert.equal(resolveRuntimeConfig({ env }).localApiKey, 'permanent-test-key');
  assert.equal(resolveRuntimeConfig({ env: { HOME: f.dir } }).localApiKey, 'permanent-test-key');
});

test('explicit profiles are resolved from caller cwd and kept absolute for children', t => {
  const f = fixture(t);
  f.save({ localApiKey: 'profile-key' });
  const env = { OPAPI_ROOT: ROOT, OPAPI_CONFIG_FILE: '.opencode-to-api/config.json' };
  assert.equal(resolveRuntimeConfig({ env, cwd: f.dir }).localApiKey, 'profile-key');
  const cfg = lifecycleConfig(env, f.dir);
  assert.equal(cfg.env.OPAPI_CONFIG_FILE, f.configFile);
  assert.equal(resolveRuntimeConfig({ env: cfg.env, cwd: ROOT }).localApiKey, 'profile-key');
});

test('broken or explicitly missing configuration fails without quoting credentials', t => {
  const f = fixture(t);
  const env = { HOME: f.dir, LOCAL_API_KEY: 'fallback-must-not-hide-error' };
  fs.writeFileSync(f.configFile, '{"localApiKey":"private-syntax-secret" broken}');
  assert.throws(() => resolveRuntimeConfig({ env }), error => {
    assert.match(error.message, /Invalid JSON/);
    assert.doesNotMatch(error.message, /private-syntax-secret|fallback-must-not-hide-error/);
    return true;
  });
  for (const saved of [null, [], 'private-scalar', { localApiKey: '' }, { localApiKey: 42 }, { localApiKey: '   ' }, { localApiKey: 'private\nsecret' }]) {
    f.save(saved);
    assert.throws(() => resolveRuntimeConfig({ env }), /must (be|contain)/);
  }
  fs.rmSync(f.configFile);
  assert.throws(() => resolveRuntimeConfig({ env: { OPAPI_CONFIG_FILE: f.configFile } }), /Cannot read runtime configuration/);
  assert.throws(() => resolveRuntimeConfig({ env: { OPAPI_CONFIG_FILE: '' } }), /must name/);
  assert.throws(() => resolveRuntimeConfig({ env: { HOME: f.dir, LOCAL_API_KEY: ' ' } }), /nonempty/);
});

test('gateway config and real verifier HTTP use saved key despite competing environment keys', async t => {
  const f = fixture(t);
  f.save({ localApiKey: 'saved-integration-key' });
  const observed = [];
  const server = http.createServer((req, res) => {
    observed.push({ path: req.url, authorized: req.headers.authorization === 'Bearer saved-integration-key' });
    if (req.url === '/health/ready') {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ status: 'ready', dependencies: { opencode: { ready: true } } }));
    }
    if (req.headers.authorization !== 'Bearer saved-integration-key') { res.writeHead(401); return res.end('{}'); }
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'fixture-model' }] }));
    res.setHeader('content-type', 'text/event-stream');
    res.end('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const env = { ...process.env, OPAPI_CONFIG_FILE: f.configFile, LOCAL_API_KEY: 'wrong-shell-key', BANSOS_API_KEY: 'wrong-legacy-key', OPENAI_API_KEY: 'wrong-openai-key', HOST: '127.0.0.1', PORT: String(server.address().port) };
  const run = args => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, cwd: f.dir, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('fixture child timeout')); }, 15000);
    child.stdout.on('data', b => { output += b; });
    child.stderr.on('data', b => { output += b; });
    child.on('error', reject);
    child.on('close', code => { clearTimeout(timer); resolve({ code, output }); });
  });
  const check = await run(['--input-type=module', '-e', `import {config} from ${JSON.stringify(path.join(ROOT, 'src/config.js'))}; if(config.localApiKey!=='saved-integration-key') process.exit(1);`]);
  assert.equal(check.code, 0, check.output);
  const verified = await run([path.join(ROOT, 'src/verify.js'), '--quick']);
  assert.equal(verified.code, 0, verified.output);
  assert.match(verified.output, /1 passed/);
  assert.deepEqual(observed.map(r => r.path), ['/health/ready', '/v1/models', '/v1/chat/completions']);
  assert.ok(observed.every(r => r.authorized));
  assert.doesNotMatch(verified.output, /saved-integration-key|wrong-shell-key|wrong-openai-key/);
});
