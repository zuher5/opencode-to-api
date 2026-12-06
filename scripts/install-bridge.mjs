#!/usr/bin/env node
// Copy a local bridge tree only. Never execute its installer or register services.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { ALLOWED, REQUIRED, MANIFEST, sha256, privateDir, writePrivate, readJson, validatePin, defaultStateDir, ownership, acquireLock, releaseLock } from './bridge-check.mjs';

export function installBridge(source, destination, stateDir = defaultStateDir()) {
  if (!source) throw new Error('Provide an offline source directory: node scripts/install-bridge.mjs --source /path/to/bridge');
  const src = fs.realpathSync(source);
  const target = path.resolve(destination);
  const entry = path.join(target, 'server.js');
  const parent = path.dirname(target);
  const releases = path.join(parent, `.${path.basename(target)}-releases`);
  if (target === src || target.startsWith(`${src}${path.sep}`) || src.startsWith(`${target}${path.sep}`)) throw new Error('Source and destination must be separate directories');
  acquireLock(stateDir);
  let stage;
  let pointer;
  let published;
  let committed = false;
  try {
    const own = ownership(path.join(stateDir, 'ofb.pid'), entry);
    if (own.state === 'owned' || own.state === 'unverifiable') throw new Error('Refusing to replace a running or unverifiable owned bridge; stop it with the widget first');
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    privateDir(releases);
    if (fs.existsSync(target) || (() => { try { fs.lstatSync(target); return true; } catch { return false; } })()) {
      const info = fs.lstatSync(target);
      if (!info.isSymbolicLink() || path.dirname(fs.realpathSync(target)) !== fs.realpathSync(releases)) throw new Error('Destination exists outside this helper\'s managed releases; choose a new empty bridge path');
    }
    stage = fs.mkdtempSync(path.join(releases, '.stage-'));
    fs.chmodSync(stage, 0o700);
    const files = {};
    for (const file of ALLOWED) {
      const from = path.join(src, file);
      let stat;
      try { stat = fs.lstatSync(from); } catch (error) {
        if (error.code === 'ENOENT' && !REQUIRED.includes(file)) continue;
        throw new Error(`Missing required bridge file: ${file}`);
      }
      if (!stat.isFile()) throw new Error(`Source file must be a regular file, not a symlink: ${file}`);
      const bytes = fs.readFileSync(from);
      if (file.endsWith('.json')) JSON.parse(bytes.toString('utf8'));
      if (file.endsWith('.js')) new vm.Script(bytes.toString('utf8'), { filename: file });
      fs.writeFileSync(path.join(stage, file), bytes, { mode: 0o600, flag: 'wx' });
      files[file] = sha256(bytes);
    }
    const pkg = readJson(path.join(stage, 'package.json'));
    if (pkg.name !== 'opencode-free-bridge' || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(pkg.version || '')) throw new Error('Source is not a versioned opencode-free-bridge package');
    if (Object.keys(pkg.dependencies || {}).length || Object.keys(pkg.optionalDependencies || {}).length) throw new Error('Bridge must run without external packages');
    // Refuse a new runtime dependency until it has been reviewed and added to
    // the whitelist. UPDATE_FILES also includes deployment shell tools, which
    // are intentionally excluded; AUTO_UPDATE is always disabled by launchers.
    for (const file of Object.keys(files).filter((f) => f.endsWith('.js'))) {
      const text = fs.readFileSync(path.join(stage, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
      const imports = [...text.matchAll(/\brequire\(\s*["'](\.\/[^"']+)["']\s*\)/g)].map((m) => m[1]);
      for (const relative of imports) {
        const name = relative.slice(2);
        const resolved = path.extname(name) ? name : `${name}.js`;
        if (!Object.hasOwn(files, resolved)) throw new Error(`${file} requires unlisted runtime asset ${relative}`);
      }
    }
    const pin = { schemaVersion: 1, provider: pkg.name, version: pkg.version, entry: 'server.js', files };
    writePrivate(path.join(stage, MANIFEST), pin);
    validatePin(path.join(stage, 'server.js'));
    const suffix = `${pkg.version}-${sha256(JSON.stringify(files)).slice(0, 12)}-${crypto.randomBytes(4).toString('hex')}`;
    published = path.join(releases, suffix);
    fs.renameSync(stage, published);
    stage = null;
    pointer = path.join(parent, `.${path.basename(target)}.next-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    fs.symlinkSync(path.relative(parent, published), pointer, 'dir');
    // POSIX rename replaces the symlink in one operation. Readers see either
    // the complete previous release or the complete new release, never a gap.
    fs.renameSync(pointer, target);
    pointer = null;
    committed = true;
    return { entry, version: pkg.version, manifest: path.join(target, MANIFEST), files: Object.keys(files).length };
  } finally {
    if (pointer) fs.rmSync(pointer, { force: true });
    if (stage) fs.rmSync(stage, { recursive: true, force: true });
    if (published && !committed) fs.rmSync(published, { recursive: true, force: true });
    releaseLock(stateDir);
  }
}

function main(args) {
  const options = {};
  while (args.length) {
    const key = args.shift();
    if (!['--source', '--dest', '--state-dir'].includes(key) || !args.length) throw new Error('Usage: install-bridge.mjs --source DIRECTORY [--dest DIRECTORY] [--state-dir DIRECTORY]');
    options[key] = args.shift();
  }
  const destination = options['--dest'] || (process.env.OPENCODE_BRIDGE_ENTRY ? path.dirname(path.resolve(process.env.OPENCODE_BRIDGE_ENTRY)) : process.env.OPENCODE_BRIDGE_DIR || path.join(os.homedir(), '.opencode-to-api', 'bridge'));
  const result = installBridge(options['--source'], destination, options['--state-dir'] || defaultStateDir());
  console.log(`Pinned opencode-free-bridge ${result.version}: ${result.files} files\nEntry: ${result.entry}\nManifest: ${result.manifest}\nNo service was started or changed.`);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
