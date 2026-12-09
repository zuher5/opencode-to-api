#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;

// Install only the task wrapper. Service lifecycle belongs to the repo widget.
export function installShortcuts({ root = defaultRoot, destination, home = os.homedir(), fs: io = fs } = {}) {
  root = path.resolve(root);
  destination = path.resolve(destination ?? path.join(home, '.shortcuts', 'tasks', 'opapi'));
  const task = path.join(root, 'widgets', 'opapi-task.sh');
  if (!io.statSync(task).isFile()) throw new Error(`Task entrypoint is not a file: ${task}`);
  if (destination === task) throw new Error('Shortcut and task entrypoint must be distinct');
  const siblingBash = path.join(path.dirname(process.execPath), 'bash');
  const bash = io.existsSync(siblingBash) ? siblingBash : '/bin/bash';
  if (!io.statSync(bash).isFile()) throw new Error(`Bash is not a file: ${bash}`);
  if (/[\r\n]/.test(bash)) throw new Error('Bash path cannot contain newlines');
  const wrapper = Buffer.from(`#!${bash}\nexec ${quote(bash)} ${quote(task)} "$@"\n`);
  let previous;
  try {
    const stat = io.lstatSync(destination);
    if (!stat.isFile()) throw new Error(`Refusing to replace a non-regular file: ${destination}`);
    previous = { bytes: io.readFileSync(destination), mode: stat.mode & 0o777 };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (previous?.bytes.equals(wrapper) && previous.mode === 0o700) {
    return { changed: false, root, destination, backups: {} };
  }

  const createdDirs = [];
  let work;
  function ensureDirectory(directory) {
    try {
      if (!io.statSync(directory).isDirectory()) throw new Error(`Not a directory: ${directory}`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      ensureDirectory(path.dirname(directory));
      io.mkdirSync(directory, { mode: 0o700 });
      createdDirs.push(directory);
    }
  }
  const backups = {};
  try {
    ensureDirectory(path.dirname(destination));
    work = io.mkdtempSync(path.join(path.dirname(destination), `.${path.basename(destination)}.install-`));
    io.chmodSync(work, 0o700);
    const staged = path.join(work, 'next');
    io.writeFileSync(staged, wrapper, { flag: 'wx', mode: 0o600 });
    io.chmodSync(staged, 0o700);
    if (previous) {
      const original = path.join(work, 'original');
      io.writeFileSync(original, previous.bytes, { flag: 'wx', mode: 0o600 });
      io.chmodSync(original, 0o600);
      backups.destination = original;
    }
    // The stage is on the same filesystem as the destination. The old task
    // stays intact until every write and permission change has succeeded.
    io.renameSync(staged, destination);
  } catch (error) {
    if (work) io.rmSync(work, { recursive: true, force: true });
    for (const directory of createdDirs.reverse()) io.rmdirSync(directory);
    throw error;
  }
  if (!previous) io.rmdirSync(work);
  return { changed: true, root, destination, backups };
}

function main(args) {
  const options = {};
  const flags = { '--root': 'root', '--dest': 'destination' };
  const usage = 'Usage: node scripts/install-shortcuts.mjs [--root DIRECTORY] [--dest FILE]';
  while (args.length) {
    const flag = args.shift();
    if (flag === '--help' && args.length === 0) { console.log(usage); return; }
    if (!Object.hasOwn(flags, flag) || !args.length || args[0].startsWith('--')) throw new Error(usage);
    options[flags[flag]] = args.shift();
  }
  const result = installShortcuts(options);
  console.log(`${result.changed ? 'Installed' : 'Already installed'}: ${result.destination}`);
  if (result.backups.destination) console.log(`Backup: ${result.backups.destination}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
