import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { installBridge } from '../scripts/install-bridge.mjs';
import { REQUIRED, MANIFEST, validatePin, ownership, stopOwned, processSnapshot } from '../scripts/bridge-check.mjs';
import { lifecycleConfig } from '../src/lifecycle.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLI = path.join(ROOT, 'src', 'cli.js');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function runCli(args, env, { timeout = 40000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, cwd: env.HOME, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (bytes) => { output += bytes; });
    child.stderr.on('data', (bytes) => { output += bytes; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`CLI timed out: ${output}`)); }, timeout);
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, output }); });
  });
}

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opapi-lifecycle-'));
  const source = path.join(dir, 'source');
  const dest = path.join(dir, 'bridge');
  const state = path.join(dir, 'state');
  const app = path.join(dir, 'app');
  const bin = path.join(dir, 'bin');
  for (const name of ['termux-toast', 'termux-notification', 'termux-open-url']) {
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, name), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  }

  fs.mkdirSync(source);
  for (const file of REQUIRED) fs.writeFileSync(path.join(source, file), file.endsWith('.json') ? '{}' : '');
  fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ name: 'opencode-free-bridge', version: '2.4.0' }));
  fs.writeFileSync(path.join(source, 'transport-fingerprint.js'), 'process.exit(0);\n');
  fs.writeFileSync(path.join(source, 'server.js'), `
    const http = require('http');
    http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ status: 'ok', provider: 'opencode-free-bridge', version: '2.4.0', runtime: 'bun/1.4.2' }));
    }).listen(Number(process.env.PORT), process.env.HOST);
  `);

  // A runtime double: never contacts an upstream, only proves the launcher
  // rejects Node and keeps AUTO_UPDATE disabled for the real Bun path.
  const bun = path.join(dir, 'mock-bun');
  fs.writeFileSync(bun, `#!/bin/sh
if [ "$1" = "-e" ]; then printf '1.4.2\\n'; exit 0; fi
exec '${process.execPath}' "$@"
`, { mode: 0o700 });

  fs.mkdirSync(path.join(app, 'src'), { recursive: true });
  fs.writeFileSync(path.join(app, 'src', 'index.js'), `
    import http from 'node:http';
    const port = Number(process.env.PORT);
    const bridge = process.env.OPENCODE_BRIDGE_URL.replace(/\\/v1$/, '') + '/health';
    let lastBridgeOk = true;
    async function bridgeReady() {
      try {
        const response = await fetch(bridge, { signal: AbortSignal.timeout(500) });
        const body = await response.json();
        lastBridgeOk = response.ok && body.provider === 'opencode-free-bridge';
      } catch { lastBridgeOk = false; }
      return lastBridgeOk;
    }
    const server = http.createServer(async (req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/health') return res.end(JSON.stringify({ status: 'ok', provider: 'opencode-to-api', pid: process.pid, modelsCount: 2 }));
      if (req.url === '/health/ready') {
        const ready = await bridgeReady();
        res.statusCode = ready ? 200 : 503;
        return res.end(JSON.stringify({ status: ready ? 'ready' : 'degraded', ready, modelsCount: ready ? 2 : 0 }));
      }
      res.statusCode = 404; res.end('{}');
    });
    server.listen(port, '127.0.0.1', () => {
      if (process.connected) process.send({ type: 'opapi-listening', pid: process.pid, host: '127.0.0.1', port });
    });
  `);

  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    HOME: dir,
    OPAPI_ROOT: app,
    OPAPI_STATE_DIR: state,
    OPENCODE_BRIDGE_ENTRY: path.join(dest, 'server.js'),
    OPENCODE_BRIDGE_URL: `http://127.0.0.1:${await freePort()}/v1`,
    BUN_BIN: bun,
    OPAPI_NODE_BIN: process.execPath,
    PORT: String(await freePort()),
    HOST: '127.0.0.1',
    LOCAL_API_KEY: 'lifecycle-test-key',
    OPAPI_CHECK_TIMEOUT_MS: '3000',
    OPAPI_START_TIMEOUT_MS: '25000',
    DEBUG: '0',
  };
  t.after(async () => {
    for (const [file, entry] of [['opapi.pid', path.join(app, 'src', 'index.js')], ['ofb.pid', env.OPENCODE_BRIDGE_ENTRY]]) {
      try { await stopOwned(path.join(state, file), entry); } catch {}
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, source, dest, state, app, env, install: () => installBridge(source, dest, state) };
}

test('offline installer pins whitelisted files and swaps complete releases', async (t) => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.source, 'proxy.json'), 'private proxy credentials');
  fs.writeFileSync(path.join(f.source, 'install.sh'), 'exit 99');
  const result = f.install();
  assert.equal(result.version, '2.4.0');
  assert.equal(validatePin(f.env.OPENCODE_BRIDGE_ENTRY).version, '2.4.0');
  assert.equal(fs.existsSync(path.join(f.dest, 'proxy.json')), false);
  assert.equal(fs.existsSync(path.join(f.dest, 'install.sh')), false);
  const previous = fs.realpathSync(f.dest);
  fs.appendFileSync(path.join(f.source, 'server.js'), '\n// changed\n');
  f.install();
  assert.notEqual(fs.realpathSync(f.dest), previous);
  assert.equal(fs.statSync(path.join(f.dest, MANIFEST)).mode & 0o777, 0o600);
});

test('installer refuses unlisted runtime assets and a damaged pin', async (t) => {
  const f = await fixture(t);
  f.install();
  const previous = fs.realpathSync(f.dest);
  fs.appendFileSync(path.join(f.source, 'server.js'), '\nrequire("./unreviewed");\n');
  assert.throws(() => f.install(), /unlisted runtime asset/);
  assert.equal(fs.realpathSync(f.dest), previous);
  fs.writeFileSync(path.join(f.source, 'server.js'), '');
  fs.appendFileSync(path.join(f.dest, 'server.js'), '\n// edited after pin\n');
  assert.throws(() => validatePin(f.env.OPENCODE_BRIDGE_ENTRY), /checksum mismatch/);
});

test('start from outside the checkout launches the pinned bridge, publishes readiness and is idempotent', async (t) => {
  const f = await fixture(t);
  f.install();
  f.env.OPAPI_STATE_DIR = 'relative-run';
  let result = await runCli(['start', '--json'], f.env);
  assert.equal(result.code, 0, result.output);
  const first = JSON.parse(result.output.trim());
  assert.equal(first.ready, true);
  assert.equal(first.reused, false);
  const state = path.join(f.dir, 'relative-run');
  assert.equal(fs.existsSync(path.join(state, 'lifecycle.lock')), false, 'lock must be released');
  const apiPid = JSON.parse(fs.readFileSync(path.join(state, 'opapi.pid'))).pid;
  assert.equal(ownership(path.join(state, 'opapi.pid'), path.join(f.app, 'src', 'index.js')).state, 'owned');
  assert.equal(ownership(path.join(state, 'ofb.pid'), f.env.OPENCODE_BRIDGE_ENTRY).state, 'owned');

  result = await runCli(['status', '--json'], { ...f.env, OPAPI_STATE_DIR: state });
  assert.equal(result.code, 0, result.output);
  assert.equal(JSON.parse(result.output.trim()).pid, apiPid);

  result = await runCli(['start', '--json'], { ...f.env, OPAPI_STATE_DIR: state });
  assert.equal(result.code, 0, result.output);
  assert.equal(JSON.parse(result.output.trim()).reused, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(state, 'opapi.pid'))).pid, apiPid);

  result = await runCli(['stop'], { ...f.env, OPAPI_STATE_DIR: state });
  assert.equal(result.code, 0, result.output);
  assert.throws(() => processSnapshot(apiPid));
  assert.equal(fs.existsSync(path.join(state, 'ofb.pid')), false);
});

test('start restores a missing bridge before judging a surviving api as degraded', async (t) => {
  const f = await fixture(t);
  f.install();
  let result = await runCli(['start', '--json'], f.env);
  assert.equal(result.code, 0, result.output);
  const apiPid = JSON.parse(fs.readFileSync(path.join(f.state, 'opapi.pid'))).pid;
  const bridgePid = JSON.parse(fs.readFileSync(path.join(f.state, 'ofb.pid'))).pid;
  assert.equal(await stopOwned(path.join(f.state, 'ofb.pid'), f.env.OPENCODE_BRIDGE_ENTRY), 'stopped');
  await sleep(200);

  result = await runCli(['start', '--json'], f.env);
  assert.equal(result.code, 0, result.output);
  const second = JSON.parse(result.output.trim());
  assert.equal(second.reused, true);
  assert.equal(second.ready, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.state, 'opapi.pid'))).pid, apiPid, 'api must not be restarted');
  const newBridge = JSON.parse(fs.readFileSync(path.join(f.state, 'ofb.pid'))).pid;
  assert.notEqual(newBridge, bridgePid);
  assert.equal(ownership(path.join(f.state, 'ofb.pid'), f.env.OPENCODE_BRIDGE_ENTRY).state, 'owned');
});

test('a healthy external bridge is reused and never stopped by opapi', async (t) => {
  const f = await fixture(t);
  f.install();
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ status: 'ok', provider: 'opencode-free-bridge', version: '2.4.0', runtime: 'bun/1.4.2' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  f.env.OPENCODE_BRIDGE_URL = `http://127.0.0.1:${server.address().port}/v1`;
  const result = await runCli(['start', '--json'], f.env);
  assert.equal(result.code, 0, result.output);
  assert.equal(fs.existsSync(path.join(f.state, 'ofb.pid')), false);
  assert.equal((await runCli(['stop'], f.env)).code, 0);
  assert.ok(server.listening);
});

test('a bridge with a non-Bun runtime is rejected instead of launched', async (t) => {
  const f = await fixture(t);
  f.install();
  f.env.BUN_BIN = process.execPath;
  const result = await runCli(['start'], f.env);
  assert.notEqual(result.code, 0, result.output);
  assert.match(result.output, /must execute Bun/);
  assert.equal(fs.existsSync(path.join(f.state, 'ofb.pid')), false);
  assert.equal(fs.existsSync(path.join(f.state, 'opapi.pid')), false);
});

test('a missing pin explains setup and starts nothing', async (t) => {
  const f = await fixture(t);
  const result = await runCli(['start'], f.env);
  assert.notEqual(result.code, 0, result.output);
  assert.match(result.output, /setup --bridge-source/);
  assert.equal(fs.existsSync(path.join(f.state, 'opapi.pid')), false);
  assert.equal(fs.existsSync(path.join(f.state, 'lifecycle.lock')), false);
});

test('a malformed key profile blocks startup but does not block owned cleanup', async (t) => {
  const f = await fixture(t);
  f.install();
  const profile = path.join(f.dir, 'runtime-config.json');
  fs.writeFileSync(profile, JSON.stringify({ localApiKey: 'saved-fixture-key' }));
  f.env.OPAPI_CONFIG_FILE = profile;
  const started = await runCli(['start', '--json'], f.env);
  assert.equal(started.code, 0, started.output);
  const pid = JSON.parse(fs.readFileSync(path.join(f.state, 'opapi.pid'))).pid;
  fs.writeFileSync(profile, '{"localApiKey":"private-profile-content" broken}');
  const rejected = await runCli(['start', '--json'], f.env);
  assert.equal(rejected.code, 1, rejected.output);
  assert.match(rejected.output, /Invalid JSON in runtime configuration/);
  assert.doesNotMatch(rejected.output, /private-profile-content/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.state, 'opapi.pid'))).pid, pid);
  assert.equal(fs.existsSync(path.join(f.state, 'lifecycle.lock')), false);
  const stopped = await runCli(['stop'], f.env);
  assert.equal(stopped.code, 0, stopped.output);
  assert.throws(() => processSnapshot(pid));
  assert.equal(fs.existsSync(path.join(f.state, 'ofb.pid')), false);
});

test('foreground run cleans up only the processes it created on SIGINT', async (t) => {
  const f = await fixture(t);
  f.install();
  const child = spawn(process.execPath, [CLI], { env: f.env, cwd: f.dir, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (bytes) => { output += bytes; });
  child.stderr.on('data', (bytes) => { output += bytes; });
  const deadline = Date.now() + 25000;
  try {
    while (!/ready at http/.test(output) && Date.now() < deadline && child.exitCode === null) await sleep(100);
    assert.match(output, /ready at http/);
    const api = JSON.parse(fs.readFileSync(path.join(f.state, 'opapi.pid')));
    child.kill('SIGINT');
    await new Promise((resolve) => child.once('close', resolve));
    await sleep(300);
    assert.throws(() => processSnapshot(api.pid), 'owned api must be stopped');
    assert.equal(fs.existsSync(path.join(f.state, 'opapi.pid')), false);
    assert.equal(fs.existsSync(path.join(f.state, 'ofb.pid')), false);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
});

test('address validation refuses non-loopback hosts and a shared gateway/bridge port', () => {
  const base = { OPENCODE_BRIDGE_URL: 'http://127.0.0.1:20130/v1', PORT: '20129', HOST: '127.0.0.1' };
  assert.doesNotThrow(() => lifecycleConfig(base, process.cwd()));
  assert.throws(() => lifecycleConfig({ ...base, HOST: '0.0.0.0' }, process.cwd()), /loopback/);
  assert.throws(() => lifecycleConfig({ ...base, HOST: '192.168.1.9' }, process.cwd()), /loopback/);
  assert.throws(() => lifecycleConfig({ ...base, PORT: '20130' }, process.cwd()), /different loopback ports/);
  assert.throws(() => lifecycleConfig({ ...base, OPENCODE_BRIDGE_URL: 'http://10.0.0.2:20130/v1' }, process.cwd()), /loopback/);
});

test('a public port conflict fails startup and leaves the external listener untouched', async (t) => {
  const f = await fixture(t);
  f.install();
  const external = http.createServer((req, res) => { res.end('external'); });
  await new Promise((resolve) => external.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { external.closeAllConnections(); external.close(resolve); }));
  f.env.PORT = String(external.address().port);
  const result = await runCli(['start', '--json'], f.env);
  assert.notEqual(result.code, 0, result.output);
  assert.doesNotMatch(result.output, /ready at http/);
  assert.equal(external.listening, true, 'the non-owned listener must survive');
  assert.equal(fs.existsSync(path.join(f.state, 'opapi.pid')), false);
  assert.equal(fs.existsSync(path.join(f.state, 'lifecycle.lock')), false);
  const probe = await fetch(`http://127.0.0.1:${external.address().port}/`);
  assert.equal(await probe.text(), 'external');
});
