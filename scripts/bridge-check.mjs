#!/usr/bin/env node
// Offline pin validation, local readiness and conservative process ownership.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isBridgeHealth } from '../src/bridge-identity.js';

export const MANIFEST = 'bridge-pin.json';
export const REQUIRED = ['package.json', 'server.js', 'identity.js', 'token-budget.js', 'anthropic.js', 'proxy.js', 'panel.js', 'transport-fingerprint.js', 'transport-baseline.json', 'LICENSE'];
export const ALLOWED = new Set([...REQUIRED, 'verify.js', 'gate-drill.js', 'egress-proxy.js', 'THIRD_PARTY_NOTICES.md']);
export const defaultStateDir = () => path.resolve(process.env.OPAPI_STATE_DIR || path.join(os.homedir(), '.opencode-to-api', 'run'));
export const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
export const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}
export function writePrivate(file, value) {
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}
export function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

// /proc is deliberately required for signalling. kill(pid, 0) proves liveness,
// but cannot establish ownership or protect against PID reuse.
export function processSnapshot(pid) {
  if (!Number.isSafeInteger(Number(pid)) || Number(pid) <= 1) throw new Error('Invalid PID');
  const base = `/proc/${pid}`;
  const stat = fs.readFileSync(`${base}/stat`, 'utf8');
  const fields = stat.slice(stat.lastIndexOf(') ') + 2).trim().split(/\s+/);
  if (fields[0] === 'Z' || fields[0] === 'X') throw Object.assign(new Error('Process exited'), { code: 'ESRCH' });
  const cmdline = fs.readFileSync(`${base}/cmdline`, 'utf8').split('\0').filter(Boolean);
  const uid = fs.statSync(base).uid;
  if (process.getuid && uid !== process.getuid()) throw new Error('Process belongs to another user');
  if (!cmdline.length) throw Object.assign(new Error('Process command is unavailable'), {
    code: 'EEMPTYCMDLINE', identity: { pid: Number(pid), startTime: fields[19], uid },
  });
  return { pid: Number(pid), startTime: fields[19], cmdline, exe: fs.readlinkSync(`${base}/exe`), cwd: fs.readlinkSync(`${base}/cwd`), uid };
}
// Linux identifies a process by PID plus start time. argv, cwd and even the
// executable may change through exec without becoming another process, so those
// fields prove ownership but are not identity. A reused PID has a new startTime.
function sameProcess(a, b) {
  return a.pid === b.pid && a.startTime === b.startTime && a.uid === b.uid;
}
function runsEntry(record, live) {
  return Array.isArray(live.cmdline) && live.cmdline.includes(record.entry);
}
function isAbsent(error) { return ['ENOENT', 'ESRCH'].includes(error.code); }
export function ownership(file, entry) {
  if (!fs.existsSync(file)) return { state: 'absent' };
  let record;
  try {
    if (!fs.lstatSync(file).isFile()) throw new Error('Not a regular ownership file');
    record = readJson(file);
    if (record.schemaVersion !== 1 || record.entry !== path.resolve(entry) || !record.cmdline?.includes(record.entry) || !record.startTime) throw new Error('Unrecognized ownership record');
    const live = processSnapshot(record.pid);
    if (!sameProcess(record, live)) return { state: 'unverifiable', record, reason: 'PID identity changed; leaving it untouched' };
    if (!runsEntry(record, live)) return { state: 'unverifiable', record, reason: 'Process no longer runs the recorded entrypoint; leaving it untouched' };
    return { state: 'owned', record, live };
  } catch (error) {
    return { state: record?.pid && isAbsent(error) ? 'dead' : 'unverifiable', record, reason: error.message,
      ...(error.code === 'EEMPTYCMDLINE' ? { emptyCommandIdentity: error.identity } : {}) };
  }
}
export async function recordProcess(file, pid, entry) {
  const expected = path.resolve(entry);
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const snapshot = processSnapshot(Number(pid));
      if (snapshot.cmdline.includes(expected)) {
        // Re-read once so a launcher shell that is about to exec its real binary
        // is recorded with the stable identity, not the transient wrapper.
        await pause(60);
        const stable = processSnapshot(Number(pid));
        if (stable.startTime === snapshot.startTime && stable.cmdline.includes(expected)) {
          const record = { schemaVersion: 1, ...stable, entry: expected };
          writePrivate(file, record);
          return record;
        }
      }
    } catch (error) { if (attempt > 1 && isAbsent(error)) throw error; }
    await pause(50);
  }
  throw new Error('Cannot establish process ownership; command did not match the entrypoint');
}
export async function stopOwned(file, entry) {
  let current = ownership(file, entry);
  if (['absent', 'dead'].includes(current.state)) {
    if (current.state === 'dead') fs.rmSync(file, { force: true });
    return current.state;
  }
  if (current.state !== 'owned') throw new Error(`${file}: ${current.reason || 'ownership is unverifiable'}; no signal sent`);
  // Check again immediately before signalling, including start time and argv.
  current = ownership(file, entry);
  if (current.state !== 'owned') throw new Error('Process ownership changed; no signal sent');
  const signalled = current.record;
  try { process.kill(signalled.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  let emptyCommandRechecks = 0;
  for (let attempt = 0; attempt < 50; attempt++) {
    const after = ownership(file, entry);
    if (after.state === 'dead' || after.state === 'absent') {
      fs.rmSync(file, { force: true });
      return 'stopped';
    }
    if (after.state !== 'owned') {
      // Linux can expose a live stat followed by an empty cmdline while the
      // signalled process exits. Recheck briefly, but never treat this partial
      // identity as permission to signal (or accept a reused PID).
      const identity = after.emptyCommandIdentity;
      if (!identity || identity.pid !== signalled.pid || identity.startTime !== signalled.startTime || identity.uid !== signalled.uid) {
        throw new Error('PID changed after SIGTERM; no further signal sent');
      }
      if (++emptyCommandRechecks > 5) throw new Error('Process command remained unavailable after SIGTERM; ownership record retained (no further signal sent)');
    } else if (!sameProcess(signalled, after.record) || !runsEntry(signalled, after.live)) {
      throw new Error('PID changed after SIGTERM; no further signal sent');
    }
    await pause(100);
  }
  throw new Error('Owned process has not stopped after 5s; ownership record retained (no forced kill)');
}

export function acquireLock(stateDir, pid = process.pid) {
  privateDir(stateDir);
  const lock = path.join(stateDir, 'lifecycle.lock');
  try { fs.mkdirSync(lock, { mode: 0o700 }); }
  catch (error) { if (error.code === 'EEXIST') throw new Error(`Lifecycle is locked: ${lock}. If a launcher crashed, inspect owner.json and remove the stale lock only after confirming its owner exited.`); throw error; }
  try { writePrivate(path.join(lock, 'owner.json'), processSnapshot(pid)); }
  catch (error) { fs.rmSync(lock, { recursive: true, force: true }); throw error; }
}
export function releaseLock(stateDir, pid = process.pid) {
  const lock = path.join(stateDir, 'lifecycle.lock');
  const owner = readJson(path.join(lock, 'owner.json'));
  const live = processSnapshot(pid);
  // Launchers may cd after acquiring the lock; their PID/start time and
  // executable/argv still identify the same lock owner.
  if (!sameProcess({ ...owner, cwd: live.cwd }, live)) throw new Error('Refusing to release a lock owned by another process');
  fs.unlinkSync(path.join(lock, 'owner.json'));
  fs.rmdirSync(lock);
}

export function validatePin(entry) {
  const dir = path.dirname(path.resolve(entry));
  const pin = readJson(path.join(dir, MANIFEST));
  if (pin.schemaVersion !== 1 || pin.provider !== 'opencode-free-bridge' || pin.entry !== path.basename(entry) || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(pin.version || '')) throw new Error('Invalid bridge pin manifest');
  if (!pin.files || typeof pin.files !== 'object') throw new Error('Manifest has no file hashes');
  for (const file of REQUIRED) if (!Object.hasOwn(pin.files, file)) throw new Error(`Manifest is missing ${file}`);
  for (const [file, hash] of Object.entries(pin.files)) {
    if (!ALLOWED.has(file) || !/^[a-f0-9]{64}$/.test(hash)) throw new Error(`Invalid manifest file: ${file}`);
    const target = path.join(dir, file);
    if (!fs.lstatSync(target).isFile() || sha256(fs.readFileSync(target)) !== hash) throw new Error(`Bridge checksum mismatch: ${file}`);
  }
  for (const file of fs.readdirSync(dir)) {
    if (file !== MANIFEST && !Object.hasOwn(pin.files, file)) throw new Error(`Unexpected file in pinned bridge: ${file}`);
  }
  const pkg = readJson(path.join(dir, 'package.json'));
  if (pkg.name !== pin.provider || pkg.version !== pin.version) throw new Error('Bridge package version does not match the pin');
  return pin;
}
export function checkFingerprint(entry, bun) {
  validatePin(entry);
  const env = { ...process.env, AUTO_UPDATE: '0' };
  delete env.LD_PRELOAD;
  delete env.LD_LIBRARY_PATH;
  delete env.ALLOW_NODE;
  const runtime = spawnSync(bun, ['-e', 'if (!process.versions.bun) process.exit(1); console.log(process.versions.bun)'], { env, encoding: 'utf8', timeout: 5000 });
  if (runtime.status !== 0 || !/^\d+\.\d+\./.test(runtime.stdout?.trim() || '')) throw new Error('BUN_BIN must execute Bun; Node is not allowed for a live bridge');
  const result = spawnSync(bun, [path.join(path.dirname(entry), 'transport-fingerprint.js'), '--check'], { env, cwd: path.dirname(entry), encoding: 'utf8', timeout: 10000 });
  if (result.status !== 0) throw new Error('Bun TLS fingerprint does not match the pinned transport baseline');
  return runtime.stdout.trim();
}

export function bridgeAddress(base) {
  const url = new URL(base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Invalid OPENCODE_BRIDGE_URL');
  url.pathname = `${url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '')}/health`;
  return url;
}
function positiveTimeout(value, fallback) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}
function healthTimeout() {
  return positiveTimeout(process.env.OPAPI_CHECK_TIMEOUT_MS, Math.max(positiveTimeout(process.env.BRIDGE_TIMEOUT_MS, 3000) + 2000, 5000));
}
function healthFailure(url, error, signal) {
  const causes = [];
  for (let cause = error; cause && !causes.includes(cause); cause = cause.cause) causes.push(cause);
  const timedOut = signal.aborted || causes.some((cause) => ['TimeoutError', 'AbortError'].includes(cause.name) || cause.code === 'UND_ERR_CONNECT_TIMEOUT' || cause.code === 'ETIMEDOUT');
  if (timedOut) return Object.assign(new Error(`Readiness timed out at ${url}; service availability is unknown`, { cause: error }), { exitCode: 1, code: 'HEALTH_TIMEOUT' });
  const unavailable = causes.some((cause) => ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH'].includes(cause.code));
  return Object.assign(new Error(`${unavailable ? 'Service unavailable' : 'Cannot verify service'} at ${url}`, { cause: error }), { exitCode: unavailable ? 2 : 1 });
}
export async function healthJson(url, timeoutMs = healthTimeout()) {
  const signal = AbortSignal.timeout(positiveTimeout(timeoutMs, healthTimeout()));
  let response;
  try { response = await fetch(url, { signal, redirect: 'error' }); }
  catch (error) { throw healthFailure(url, error, signal); }
  if (!response.ok) throw new Error(`Readiness returned HTTP ${response.status}`);
  try { return await response.json(); }
  catch (error) {
    if (signal.aborted) throw healthFailure(url, error, signal);
    throw new Error('Readiness response is not JSON', { cause: error });
  }
}
export async function checkBridgeHealth(base, version, timeoutMs) {
  const health = await healthJson(bridgeAddress(base), timeoutMs);
  if (!isBridgeHealth(health, version)) throw new Error('Bridge health identity, Bun runtime, or pinned version does not match');
  return health;
}
function pidOwnsPort(pid, port) {
  try {
    const sockets = new Set(fs.readdirSync(`/proc/${pid}/fd`).flatMap((fd) => {
      try { const m = fs.readlinkSync(`/proc/${pid}/fd/${fd}`).match(/^socket:\[(\d+)\]$/); return m ? [m[1]] : []; } catch { return []; }
    }));
    for (const table of ['tcp', 'tcp6']) {
      let text;
      try { text = fs.readFileSync(`/proc/${pid}/net/${table}`, 'utf8'); } catch { continue; }
      for (const line of text.trim().split('\n').slice(1)) {
        const fields = line.trim().split(/\s+/);
        if (fields[3] === '0A' && Number.parseInt(fields[1].split(':').at(-1), 16) === port && sockets.has(fields[9])) return true;
      }
    }
  } catch {}
  return false;
}
export async function checkOpapiHealth(base, record = null, timeoutMs) {
  const health = await healthJson(new URL('/health', base), timeoutMs);
  const identified = health.provider === 'opencode-to-api' || health.service === 'opencode-to-api' ||
    (!health.provider && !health.service && health.check === 'liveness' && health.readiness === '/health/ready' && /^node\//.test(health.runtime || '') && typeof health.version === 'string');
  if (health.status !== 'ok' || !identified) throw new Error('Wrong opencode-to-api health identity');
  if (record && !(health.pid === record.pid || pidOwnsPort(record.pid, Number(new URL(base).port || 80)))) throw new Error('Health endpoint does not belong to the owned opapi process');
  const ready = await healthJson(new URL('/health/ready', base), timeoutMs);
  if (ready.ready === false || !(ready.ready === true || ready.status === 'ready')) throw new Error('opencode-to-api is not ready');
  return { ...health, ready: true };
}
export async function ownedEndpoint(stateDir, entry) {
  const own = ownership(path.join(stateDir, 'opapi.pid'), entry);
  if (own.state !== 'owned') throw new Error(`opapi is ${own.state}; ${own.reason || 'no running owned process'}`);
  if (!own.record.url) throw new Error('Owned opapi has not published a ready endpoint');
  const health = await checkOpapiHealth(own.record.url, own.record);
  return { url: own.record.url, health };
}
async function waitOpapi(file, entry, host, basePort, attempts) {
  const probeHost = ['0.0.0.0', '::'].includes(host) ? '127.0.0.1' : host;
  const hostname = probeHost.includes(':') ? `[${probeHost}]` : probeHost;
  let last = 'no ready endpoint';
  const deadline = Date.now() + (Number(process.env.OPAPI_START_TIMEOUT_MS) || 30000);
  for (let attempt = 0; attempt < attempts && Date.now() < deadline; attempt++) {
    const own = ownership(file, entry);
    if (own.state !== 'owned') throw new Error(`opapi exited or ownership changed before readiness (${own.state})`);
    for (let port = basePort; port <= basePort + 20 && Date.now() < deadline; port++) {
      if (ownership(file, entry).state !== 'owned') throw new Error('opapi exited before readiness');
      try {
        const url = `http://${hostname}:${port}`;
        const health = await checkOpapiHealth(url, own.record);
        if (!health.ready) continue;
        // Do not overwrite a record if the child exited while probing.
        if (ownership(file, entry).state !== 'owned') throw new Error('opapi exited during readiness');
        writePrivate(file, { ...own.record, url });
        return url;
      } catch (error) { last = error.message; }
    }
    await pause(200);
  }
  throw new Error(`opapi readiness timed out: ${last}`);
}

async function main([command, ...args]) {
  switch (command) {
    case 'pin': console.log(validatePin(args[0]).version); break;
    case 'fingerprint': console.log(checkFingerprint(args[0], args[1])); break;
    case 'bridge-health': { const h = await checkBridgeHealth(args[0], args[1]); console.log(`${h.provider} ${h.version} ${h.runtime}`); break; }
    case 'bridge-bind': {
      const url = new URL(args[0]); bridgeAddress(args[0]);
      if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.pathname.replace(/\/+$/, '') !== '/v1') throw new Error('Automatic bridge launch requires a loopback http://host:port/v1 URL');
      console.log(`${url.hostname.replace(/^\[|\]$/g, '')} ${url.port || '80'}`); break;
    }
    case 'lock': acquireLock(args[0], process.ppid); break;
    case 'unlock': releaseLock(args[0], process.ppid); break;
    case 'record': await recordProcess(args[0], args[1], args[2]); break;
    case 'owned': console.log(ownership(args[0], args[1]).state); break;
    case 'stop': console.log(await stopOwned(args[0], args[1])); break;
    case 'opapi-wait': console.log(await waitOpapi(args[0], args[1], args[2], Number(args[3]), Number(args[4]))); break;
    case 'opapi-check': {
      const { url, health } = await ownedEndpoint(args[0], args[1]);
      console.log(`${url} | ready | ${health.modelsCount ?? health.models ?? 0} models | ${Math.floor(health.uptime || 0)}s uptime`); break;
    }
    case 'opapi-url': console.log((await ownedEndpoint(args[0], args[1])).url); break;
    default: throw new Error('Usage: bridge-check.mjs pin|fingerprint|bridge-health|bridge-bind|lock|unlock|record|owned|stop|opapi-wait|opapi-check|opapi-url ...');
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => { console.error(error.message); process.exitCode = error.exitCode || 1; });
}
