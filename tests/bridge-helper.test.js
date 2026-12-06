import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { checkBridge } from '../src/bridge.js';
import { isBridgeHealth } from '../src/bridge-identity.js';
import { healthJson, checkBridgeHealth, checkOpapiHealth, defaultStateDir, recordProcess, stopOwned, processSnapshot } from '../scripts/bridge-check.mjs';

const HEALTH = { status: 'ok', provider: 'opencode-free-bridge', version: '2.4.0', runtime: 'bun/1.4.2' };

function environment(t, values) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
}

async function localServer(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function ownedChild(t, { exitOnTerm = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opapi-helper-'));
  const entry = path.join(dir, 'child.cjs');
  const recordFile = path.join(dir, 'child.pid');
  fs.writeFileSync(entry, `
    process.on('SIGTERM', () => { ${exitOnTerm ? 'setTimeout(() => process.exit(0), 250);' : ''} });
    setInterval(() => {}, 1000);
    process.send('ready');
  `);
  const child = spawn(process.execPath, [entry], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await once(child, 'message');
  const record = await recordProcess(recordFile, child.pid, entry);
  return { child, entry, recordFile, record };
}

function signalTracker(t, pid) {
  const kill = process.kill.bind(process);
  const signals = [];
  t.mock.method(process, 'kill', (target, signal) => {
    if (target === pid) signals.push(signal);
    return kill(target, signal);
  });
  return signals;
}

test('stop rechecks a live-stat/empty-cmdline race after a real SIGTERM', async (t) => {
  const { child, entry, recordFile } = await ownedChild(t);
  const signals = signalTracker(t, child.pid);
  const read = fs.readFileSync.bind(fs);
  let injected = false;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (!injected && signals.includes('SIGTERM') && file === `/proc/${child.pid}/cmdline`) {
      injected = true;
      return '';
    }
    return read(file, ...args);
  });
  assert.equal(await stopOwned(recordFile, entry), 'stopped');
  assert.equal(injected, true, 'the partial snapshot was exercised');
  assert.deepEqual(signals, ['SIGTERM']);
  assert.equal(fs.existsSync(recordFile), false);
  assert.throws(() => processSnapshot(child.pid));
});

test('empty cmdline never grants permission to signal before SIGTERM', async (t) => {
  const { child, entry, recordFile } = await ownedChild(t);
  const signals = signalTracker(t, child.pid);
  const read = fs.readFileSync.bind(fs);
  t.mock.method(fs, 'readFileSync', (file, ...args) => file === `/proc/${child.pid}/cmdline` ? '' : read(file, ...args));
  await assert.rejects(stopOwned(recordFile, entry), /no signal sent/);
  assert.deepEqual(signals, []);
  assert.equal(fs.existsSync(recordFile), true);
});

test('empty cmdline recheck is bounded and retains a process that ignores SIGTERM', async (t) => {
  const { child, entry, recordFile } = await ownedChild(t, { exitOnTerm: false });
  const signals = signalTracker(t, child.pid);
  const read = fs.readFileSync.bind(fs);
  let emptyReads = 0;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (signals.includes('SIGTERM') && file === `/proc/${child.pid}/cmdline`) { emptyReads++; return ''; }
    return read(file, ...args);
  });
  await assert.rejects(stopOwned(recordFile, entry), /command remained unavailable.*no further signal sent/);
  assert.equal(emptyReads, 6);
  assert.deepEqual(signals, ['SIGTERM']);
  assert.equal(fs.existsSync(recordFile), true);
});

test('changed start time with empty cmdline is refused immediately after SIGTERM', async (t) => {
  const { child, entry, recordFile } = await ownedChild(t, { exitOnTerm: false });
  const signals = signalTracker(t, child.pid);
  const read = fs.readFileSync.bind(fs);
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    const value = read(file, ...args);
    if (!signals.includes('SIGTERM')) return value;
    if (file === `/proc/${child.pid}/cmdline`) return '';
    if (file === `/proc/${child.pid}/stat`) {
      const offset = value.lastIndexOf(') ') + 2;
      const fields = value.slice(offset).trim().split(/\s+/);
      fields[19] = String(BigInt(fields[19]) + 1n);
      return `${value.slice(0, offset)}${fields.join(' ')}\n`;
    }
    return value;
  });
  await assert.rejects(stopOwned(recordFile, entry), /PID changed after SIGTERM/);
  assert.deepEqual(signals, ['SIGTERM']);
  assert.equal(fs.existsSync(recordFile), true);
});

test('a forged start time or entry is refused without sending a signal', async (t) => {
  const { child, entry, recordFile, record } = await ownedChild(t);
  const signals = signalTracker(t, child.pid);
  // PID plus start time identify the live process; a changed start time means
  // the record describes another process and must never authorize a signal.
  fs.writeFileSync(recordFile, JSON.stringify({ ...record, startTime: String(BigInt(record.startTime) + 1n) }));
  await assert.rejects(stopOwned(recordFile, entry), /no signal sent/);
  fs.writeFileSync(recordFile, JSON.stringify({ ...record, entry: path.join(path.dirname(entry), 'other.js') }));
  await assert.rejects(stopOwned(recordFile, entry), /no signal sent/);
  assert.deepEqual(signals, []);
  assert.equal(fs.existsSync(recordFile), true);
});

test('launcher and application enforce the same identity and optional expected version', async (t) => {
  environment(t, { OPENCODE_BRIDGE_VERSION: undefined });
  const cases = [
    [HEALTH, undefined, true],
    [{ ...HEALTH, version: '2.4.0-rc.1+build.8', runtime: 'bun/1.4.2-canary.3' }, undefined, true],
    [HEALTH, '2.4.0', true],
    [HEALTH, '2.5.0', false],
    [{ ...HEALTH, status: 'starting' }, undefined, false],
    [{ ...HEALTH, provider: 'other' }, undefined, false],
    [{ ...HEALTH, runtime: 'bun/garbage' }, undefined, false],
    [{ ...HEALTH, runtime: 'bun/1.4.' }, undefined, false],
    [{ ...HEALTH, runtime: 'bun/1.4.2garbage' }, undefined, false],
    [{ ...HEALTH, runtime: 'node/22.0.0' }, undefined, false],
    [{ ...HEALTH, version: '' }, undefined, false],
    [{ ...HEALTH, version: 'latest' }, undefined, false],
    [{ ...HEALTH, version: '02.4.0' }, undefined, false],
    [{ ...HEALTH, version: '2.4.0-01' }, undefined, false],
    [null, undefined, false],
  ];
  let body;
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } }));
  for (const [health, expected, valid] of cases) {
    body = health;
    if (expected === undefined) delete process.env.OPENCODE_BRIDGE_VERSION; else process.env.OPENCODE_BRIDGE_VERSION = expected;
    assert.equal(isBridgeHealth(health, expected), valid);
    if (valid) assert.deepEqual(await checkBridgeHealth('http://127.0.0.1/v1', expected), health);
    else await assert.rejects(checkBridgeHealth('http://127.0.0.1/v1', expected), /identity/);
    assert.equal((await checkBridge()).ready, valid, JSON.stringify({ health, expected }));
  }
});

test('numeric health timeout covers response bodies and never authorizes autolaunch', async (t) => {
  const { base } = await localServer(t, (req, res) => {
    assert.equal(req.method, 'GET');
    assert.ok(['/health', '/headers'].includes(req.url));
    if (req.url === '/headers') return;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.flushHeaders();
    res.write('{');
  });
  await assert.rejects(healthJson(`${base}/headers`, 75), (error) => error.code === 'HEALTH_TIMEOUT' && error.exitCode === 1);
  await assert.rejects(healthJson(`${base}/health`, 75), (error) => error.code === 'HEALTH_TIMEOUT' && error.exitCode === 1);
  await assert.rejects(checkBridgeHealth(`${base}/v1`, undefined, 75), (error) => error.code === 'HEALTH_TIMEOUT' && error.exitCode !== 2);
});

test('refused connection is unavailable, while wrong identity and HTTP errors are not', async (t) => {
  const { base } = await localServer(t, (req, res) => {
    if (req.url === '/error') { res.writeHead(503); res.end(); return; }
    res.end(JSON.stringify({ ...HEALTH, runtime: 'node/22.0.0' }));
  });
  await assert.rejects(checkBridgeHealth(`${base}/v1`), (error) => /identity/.test(error.message) && error.exitCode !== 2);
  await assert.rejects(healthJson(`${base}/error`), (error) => /HTTP 503/.test(error.message) && error.exitCode !== 2);
  // Use an untouched port so a pooled connection reset cannot be mistaken for
  // an actual connection refusal (which is the only safe launch indication).
  const { server: closed, base: unavailable } = await localServer(t, () => {});
  await new Promise((resolve) => closed.close(resolve));
  await assert.rejects(healthJson(`${unavailable}/health`, 500), (error) => error.exitCode === 2);
});

test('default health timeout includes bridge timeout plus margin and honors override', async (t) => {
  environment(t, { OPAPI_CHECK_TIMEOUT_MS: undefined, BRIDGE_TIMEOUT_MS: undefined });
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const values = [];
  t.mock.method(AbortSignal, 'timeout', (ms) => { values.push(ms); return timeout(ms); });
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(HEALTH)));
  await healthJson('http://localhost/health');
  process.env.BRIDGE_TIMEOUT_MS = '7000';
  await healthJson('http://localhost/health');
  process.env.OPAPI_CHECK_TIMEOUT_MS = '230';
  await healthJson('http://localhost/health');
  await healthJson('http://localhost/health', 42);
  assert.deepEqual(values, [5000, 9000, 230, 42]);
});

test('opapi numeric timeout applies to both liveness and readiness checks', async (t) => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const values = [];
  t.mock.method(AbortSignal, 'timeout', (ms) => { values.push(ms); return timeout(ms); });
  const { base } = await localServer(t, (req, res) => {
    assert.equal(req.method, 'GET');
    res.end(JSON.stringify(req.url === '/health/ready' ? { ready: true } : { status: 'ok', provider: 'opencode-to-api' }));
  });
  assert.equal((await checkOpapiHealth(base, null, 1000)).ready, true);
  assert.deepEqual(values, [1000, 1000]);
});

test('relative state directory resolves to an absolute path', (t) => {
  environment(t, { OPAPI_STATE_DIR: 'relative-state' });
  assert.equal(defaultStateDir(), path.resolve('relative-state'));
});
