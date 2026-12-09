import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { processSnapshot } from '../scripts/bridge-check.mjs';
import { fileURLToPath } from 'node:url';
import { resolveRuntimeConfig } from './runtime-config.js';
import {
  privateDir, writePrivate, validatePin, checkFingerprint, ownership, recordProcess,
  stopOwned, acquireLock, releaseLock, checkBridgeHealth, checkOpapiHealth, bridgeAddress, pause,
} from '../scripts/bridge-check.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
function number(value, fallback, name) {
  const result = value === undefined || value === '' ? fallback : Number(value);
  if (!Number.isSafeInteger(result) || result <= 0) throw new Error(`${name} must be a positive integer`);
  return result;
}
export function lifecycleConfig(env = process.env, cwd = process.cwd()) {
  const root = fs.realpathSync(path.resolve(cwd, env.OPAPI_ROOT || ROOT));
  const stateDir = path.resolve(cwd, env.OPAPI_STATE_DIR || path.join(os.homedir(), '.opencode-to-api', 'run'));
  const bridgeEntry = path.resolve(cwd, env.OPENCODE_BRIDGE_ENTRY || path.join(env.OPENCODE_BRIDGE_DIR || path.join(os.homedir(), '.opencode-to-api', 'bridge'), 'server.js'));
  const bridgeUrl = env.OPENCODE_BRIDGE_URL || 'http://127.0.0.1:20130/v1';
  bridgeAddress(bridgeUrl);
  const bridge = new URL(bridgeUrl);
  const host = env.HOST || env.BANSOS_HOST || '127.0.0.1';
  // The dashboard is intentionally unauthenticated, so neither process may be
  // exposed beyond this device. The two servers also need distinct ports.
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(String(host).toLowerCase())) throw new Error('HOST must be a loopback address because the dashboard has no login');
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(bridge.hostname)) throw new Error('OPENCODE_BRIDGE_URL must use a loopback host');
  const apiPort = Number(env.PORT || env.BANSOS_PORT || 20129);
  if (apiPort === Number(bridge.port || 80)) throw new Error('Gateway and Bun bridge must listen on different loopback ports');
  const bridgeTimeout = number(env.BRIDGE_TIMEOUT_MS, 3000, 'BRIDGE_TIMEOUT_MS');
  const checkTimeout = Math.max(number(env.OPAPI_CHECK_TIMEOUT_MS, 5000, 'OPAPI_CHECK_TIMEOUT_MS'), bridgeTimeout + 2000);
  return {
    root, stateDir, bridgeEntry, bridgeUrl, bridgeTimeout, checkTimeout,
    startTimeout: number(env.OPAPI_START_TIMEOUT_MS, 45000, 'OPAPI_START_TIMEOUT_MS'),
    apiEntry: path.join(root, 'src', 'index.js'), node: env.OPAPI_NODE_BIN || process.execPath,
    env: { ...env, ...(env.OPAPI_CONFIG_FILE?.trim() ? { OPAPI_CONFIG_FILE: path.resolve(cwd, env.OPAPI_CONFIG_FILE) } : {}), ...(env.DATA_DIR ? { DATA_DIR: path.resolve(cwd, env.DATA_DIR) } : {}), ...(env.BANSOS_DATA_DIR ? { BANSOS_DATA_DIR: path.resolve(cwd, env.BANSOS_DATA_DIR) } : {}), OPAPI_ROOT: root, OPAPI_STATE_DIR: stateDir, OPENCODE_BRIDGE_ENTRY: bridgeEntry, OPENCODE_BRIDGE_URL: bridgeUrl },
  };
}
export function findBun(env = process.env) {
  const choices = env.BUN_BIN ? [env.BUN_BIN] : ['bun.real', 'bun', path.join(os.homedir(), '.bun', 'bin', 'bun')];
  for (const choice of choices) {
    const candidates = choice.includes('/') ? [path.resolve(choice)] : (env.PATH || '').split(path.delimiter).map(dir => path.join(dir, choice));
    for (const candidate of candidates) {
      try { fs.accessSync(candidate, fs.constants.X_OK); if (fs.statSync(candidate).isFile()) return candidate; } catch {}
    }
  }
  throw new Error('Bun is required. Set BUN_BIN to an existing Bun executable (bun.real on Termux).');
}
const files = cfg => ({ api: path.join(cfg.stateDir, 'opapi.pid'), bridge: path.join(cfg.stateDir, 'ofb.pid') });
function usableRecord(file, entry) {
  const own = ownership(file, entry);
  if (own.state === 'unverifiable') throw new Error(`${file}: ${own.reason}; no process was signalled`);
  if (own.state === 'dead') fs.rmSync(file, { force: true });
  return own;
}
function remaining(deadline, maximum) {
  const ms = deadline - Date.now();
  if (ms <= 0) throw new Error('Startup deadline exceeded');
  return Math.max(1, Math.min(ms, maximum));
}
function checkAbort(signal) { signal?.throwIfAborted(); }
async function waitFor(check, cfg, deadline, signal, child = null) {
  let last;
  do {
    checkAbort(signal);
    if (child && (child.exitCode !== null || child.signalCode !== null)) throw new Error('Child exited before readiness; inspect private logs');
    try { return await check(remaining(deadline, cfg.checkTimeout)); }
    catch (error) { last = error; }
    checkAbort(signal);
    await pause(Math.min(150, remaining(deadline, 150)));
  } while (Date.now() < deadline);
  throw new Error(`Startup readiness failed: ${last?.message || 'deadline exceeded'}`);
}
function spawnChild(cfg, command, entry, env, name, ipc = false) {
  const logFile = path.join(cfg.stateDir, `${name}.log`);
  const log = fs.openSync(logFile, 'a', 0o600);
  fs.chmodSync(logFile, 0o600);
  let child;
  try { child = spawn(command, [entry], { cwd: cfg.root, env, detached: true, stdio: ipc ? ['ignore', log, log, 'ipc'] : ['ignore', log, log] }); }
  finally { fs.closeSync(log); }
  const info = { child, entry, file: path.join(cfg.stateDir, name === 'opapi' ? 'opapi.pid' : 'ofb.pid'), error: null, endpoint: null };
  child.on('error', error => { info.error = error; });
  if (ipc) child.on('message', message => {
    if (message?.type !== 'opapi-listening' || message.pid !== child.pid || !Number.isInteger(message.port) || message.port < 1 || message.port > 65535 || typeof message.host !== 'string') return;
    const host = ['0.0.0.0', '::'].includes(message.host) ? '127.0.0.1' : message.host;
    info.endpoint = `http://${host.includes(':') ? `[${host}]` : host}:${message.port}`;
  });
  return info;
}
async function remember(info) {
  if (!info.child.pid) throw info.error || new Error('Could not spawn child process');
  info.record = await recordProcess(info.file, info.child.pid, info.entry);
  if (info.error) throw info.error;
}
async function waitForExit(child, deadline) {
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) return true;
    try { processSnapshot(child.pid); }
    catch (error) { if (['ENOENT', 'ESRCH'].includes(error.code)) return true; }
    await pause(50);
  }
  return false;
}
async function stopChild(info) {
  const child = info.child;
  // A retained ChildProcess handle identifies our direct child even when writing
  // its ownership record failed. It cannot refer to a reaped/reused PID.
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    // /proc absence is authoritative; the 'close' event can lag when an IPC
    // channel is open, so it is not the only completion signal.
    if (!await waitForExit(child, Date.now() + 6000)) throw new Error('Owned child did not stop within 6 seconds');
    if (child.exitCode === null && child.signalCode === null) await pause(100);
  }
  const own = ownership(info.file, info.entry);
  if (own.state === 'dead') fs.rmSync(info.file, { force: true });
  // The ChildProcess handle proves this exact child has been reaped, so its
  // record can be removed even if /proc is already empty or reused.
  if (child.pid && own.record?.pid === child.pid && own.state !== 'owned') fs.rmSync(info.file, { force: true });
  if (child.connected) child.disconnect();
}
export async function stopCreated(created) {
  const errors = [];
  for (const info of [...created].reverse()) { try { await stopChild(info); } catch (error) { errors.push(error.message); } }
  if (errors.length) throw new Error(errors.join('; '));
}
export async function startServices(cfg = lifecycleConfig(), { signal } = {}) {
  acquireLock(cfg.stateDir);
  const created = [];
  const deadline = Date.now() + cfg.startTimeout;
  try {
    checkAbort(signal);
    const runtime = resolveRuntimeConfig({ env: cfg.env, cwd: cfg.root });
    const apiEnv = { ...cfg.env, LOCAL_API_KEY: runtime.localApiKey, ...(runtime.configExists ? { OPAPI_CONFIG_FILE: runtime.configFile } : {}) };
    const file = files(cfg);
    const apiOwn = usableRecord(file.api, cfg.apiEntry);
    const bridgeOwn = usableRecord(file.bridge, cfg.bridgeEntry);
    let pin;
    try { pin = validatePin(cfg.bridgeEntry); }
    catch (error) { throw new Error(`Bridge pin missing or invalid (${error.message}). Run: node ${path.join(ROOT, 'src', 'cli.js')} setup --bridge-source /path/to/opencode-free-bridge`); }
    let bridgeReady = false;
    try { await checkBridgeHealth(cfg.bridgeUrl, pin.version, remaining(deadline, cfg.checkTimeout)); bridgeReady = true; }
    catch (error) {
      // Only a refused connection permits launching a replacement. A timeout or
      // mismatched service may still be alive, and must never be overwritten.
      if (error.exitCode !== 2) throw error;
      if (bridgeOwn.state === 'owned') {
        await waitFor(ms => checkBridgeHealth(cfg.bridgeUrl, pin.version, ms), cfg, deadline, signal);
        bridgeReady = true;
      }
    }
    if (!bridgeReady) {
      const url = new URL(cfg.bridgeUrl);
      if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.pathname.replace(/\/+$/, '') !== '/v1') throw new Error('Automatic bridge launch requires a loopback http://host:port/v1 URL');
      const bun = findBun(cfg.env);
      checkFingerprint(cfg.bridgeEntry, bun);
      checkAbort(signal);
      remaining(deadline, cfg.checkTimeout);
      const env = { ...cfg.env, AUTO_UPDATE: '0', HOST: url.hostname.replace(/^\[|\]$/g, ''), PORT: url.port || '80', OPENCODE_BRIDGE_STATE_DIR: path.resolve(cfg.env.OPENCODE_BRIDGE_STATE_DIR || path.join(cfg.stateDir, 'bridge-state')), OPENCODE_CACHE_DIR: path.resolve(cfg.env.OPENCODE_CACHE_DIR || path.join(cfg.stateDir, 'bridge-cache')) };
      delete env.LD_PRELOAD; delete env.LD_LIBRARY_PATH; delete env.ALLOW_NODE;
      const info = spawnChild(cfg, bun, cfg.bridgeEntry, env, 'ofb'); created.push(info);
      await remember(info);
      await waitFor(ms => checkBridgeHealth(cfg.bridgeUrl, pin.version, ms), cfg, deadline, signal, info.child);
    }
    // Restoring the bridge precedes readiness checks on a surviving API.
    if (apiOwn.state === 'owned') {
      if (!apiOwn.record.url) throw new Error('Owned opapi has no published endpoint; stop it with opapi stop before retrying');
      const health = await waitFor(ms => checkOpapiHealth(apiOwn.record.url, apiOwn.record, ms), cfg, deadline, signal);
      for (const info of created) info.child.unref();
      return { url: apiOwn.record.url, health, created, reused: true };
    }
    const info = spawnChild(cfg, cfg.node, cfg.apiEntry, { ...apiEnv, OPENCODE_BRIDGE_VERSION: pin.version }, 'opapi', true); created.push(info);
    await remember(info);
    const health = await waitFor(async ms => {
      if (info.error) throw info.error;
      if (!info.endpoint) throw new Error('Waiting for the owned opapi process to publish its bound endpoint');
      if (ownership(info.file, info.entry).state !== 'owned') throw new Error('opapi ownership changed during startup');
      if (!info.record.url) { info.record = { ...info.record, url: info.endpoint }; writePrivate(info.file, info.record); }
      return checkOpapiHealth(info.endpoint, info.record, ms);
    }, cfg, deadline, signal, info.child);
    if (info.child.connected) info.child.disconnect();
    for (const child of created) child.child.unref();
    return { url: info.endpoint, health, created, reused: false, apiChild: info.child };
  } catch (error) {
    try { await stopCreated(created); } catch (cleanup) { error.message += `; cleanup: ${cleanup.message}`; }
    throw error;
  } finally { releaseLock(cfg.stateDir); }
}
export async function statusServices(cfg = lifecycleConfig()) {
  const own = ownership(files(cfg).api, cfg.apiEntry);
  if (own.state !== 'owned') throw new Error(`opapi is ${own.state}${own.reason ? `: ${own.reason}` : ''}`);
  if (!own.record.url) throw new Error('opapi is starting; no endpoint has been published');
  const pin = validatePin(cfg.bridgeEntry);
  await checkBridgeHealth(cfg.bridgeUrl, pin.version, cfg.checkTimeout);
  const health = await checkOpapiHealth(own.record.url, own.record, cfg.checkTimeout);
  return { url: own.record.url, pid: own.record.pid, ready: true, health };
}
export async function stopServices(cfg = lifecycleConfig()) {
  acquireLock(cfg.stateDir);
  try {
    const file = files(cfg);
    await stopOwned(file.api, cfg.apiEntry);
    await stopOwned(file.bridge, cfg.bridgeEntry);
  } finally { releaseLock(cfg.stateDir); }
}
export async function foregroundServices(cfg = lifecycleConfig(), { signal } = {}) {
  const result = await startServices(cfg, { signal });
  return result;
}
