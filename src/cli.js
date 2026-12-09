#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { lifecycleConfig, startServices, stopServices, statusServices, stopCreated } from './lifecycle.js';
import { installBridge } from '../scripts/install-bridge.mjs';
import { resolveRuntimeConfig } from './runtime-config.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const help = `Usage: opapi [start|status|stop|logs|verify|setup]\n  opapi                         Start in foreground (Ctrl+C stops this invocation)\n  opapi start [--json]           Start in background or reuse the owned instance\n  opapi status [--json]          Check the owned endpoint and its Bun dependency\n  opapi stop                    Stop only recorded owned processes\n  opapi logs                    Show the latest private service logs\n  opapi verify [--quick]         Run inference against the owned ready endpoint\n  opapi setup --bridge-source DIR  Install a pinned bridge from a local source\n`;
function printReady(result, json = false) {
  if (json) console.log(JSON.stringify({ url: result.url, ready: true, reused: Boolean(result.reused) }));
  else console.log(`opencode-to-api ready at ${result.url}${result.reused ? ' (existing instance)' : ''}`);
}
async function childCommand(command, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}
export async function main(args = process.argv.slice(2)) {
  const [command = 'run', ...options] = args;
  if (['help', '--help', '-h'].includes(command)) { console.log(help); return; }
  const allowed = { run: [], start: ['--json'], status: ['--json'], stop: [], logs: [], verify: ['--quick'] };
  if (command !== 'setup' && (!allowed[command] || options.some(option => !allowed[command].includes(option)))) throw new Error(help.trim());
  const cfg = lifecycleConfig();
  if (command === 'setup') {
    if (options.length !== 2 || options[0] !== '--bridge-source') throw new Error('Usage: opapi setup --bridge-source DIRECTORY');
    const result = installBridge(options[1], path.dirname(cfg.bridgeEntry), cfg.stateDir);
    console.log(`Pinned Bun bridge ${result.version} at ${result.entry}. No service was started.`);
    return;
  }
  if (command === 'stop') { await stopServices(cfg); console.log('Owned opapi processes stopped. External services were left untouched.'); return; }
  if (command === 'status') {
    const result = await statusServices(cfg);
    if (options.includes('--json')) console.log(JSON.stringify({ url: result.url, pid: result.pid, ready: true, models: result.health.modelsCount ?? 0 }));
    else console.log(`${result.url} | ready | PID ${result.pid} | ${result.health.modelsCount ?? 0} models`);
    return;
  }
  if (command === 'logs') {
    for (const name of ['opapi', 'ofb']) {
      const file = path.join(cfg.stateDir, `${name}.log`);
      console.log(`${name}: ${file}`);
      if (!fs.existsSync(file)) { console.log('(no log yet)'); continue; }
      const fd = fs.openSync(file, 'r');
      try { const size = fs.fstatSync(fd).size; const bytes = Buffer.alloc(Math.min(size, 65536)); fs.readSync(fd, bytes, 0, bytes.length, Math.max(0, size - bytes.length)); console.log(bytes.toString('utf8').split('\n').slice(-60).join('\n')); }
      finally { fs.closeSync(fd); }
    }
    return;
  }
  if (command === 'verify') {
    const runtime = resolveRuntimeConfig({ env: cfg.env, cwd: cfg.root });
    const result = await statusServices(cfg);
    const url = new URL(result.url);
    process.exitCode = await childCommand(cfg.node, [path.join(ROOT, 'src', 'verify.js'), ...options], { ...cfg.env, LOCAL_API_KEY: runtime.localApiKey, ...(runtime.configExists ? { OPAPI_CONFIG_FILE: runtime.configFile } : {}), PORT: url.port, HOST: url.hostname.replace(/^\[|\]$/g, '') });
    return;
  }
  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error('Startup interrupted'));
  process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
  let result;
  try {
    result = await startServices(cfg, { signal: controller.signal });
    printReady(result, options.includes('--json'));
    if (command === 'start' || !result.apiChild) return;
    result.apiChild.ref();
    await new Promise(resolve => {
      const finish = () => { controller.signal.removeEventListener('abort', finish); result.apiChild.off('close', finish); resolve(); };
      controller.signal.addEventListener('abort', finish, { once: true });
      result.apiChild.once('close', finish);
      if (controller.signal.aborted || result.apiChild.exitCode !== null || result.apiChild.signalCode !== null) finish();
    });
    const failed = result.apiChild.exitCode !== null && result.apiChild.exitCode !== 0;
    await stopCreated(result.created);
    if (failed) throw new Error('opapi server exited unexpectedly; inspect opapi logs');
  } finally {
    process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt);
  }
}
function isMainModule() {
  if (!process.argv[1]) return false;
  // npm bins are symlinks; compare their resolved targets with this module.
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}
if (isMainModule()) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
