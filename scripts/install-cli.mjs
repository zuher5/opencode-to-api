#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shellQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

// Decode literal shell words only. Never evaluate the user's startup file.
function literalWords(text, allowDynamic = false) {
  const words = [];
  let word = '';
  let started = false;
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = '';
      else word += ch;
    } else if (ch === '\\') {
      const next = text[++i];
      if (next === undefined) return null;
      if (next === '\n') continue;
      if (quote === '"' && !['$', '`', '"', '\\'].includes(next)) word += '\\';
      word += next;
      started = true;
    } else if (ch === quote && quote) {
      quote = '';
    } else if (!quote && (ch === "'" || ch === '"')) {
      quote = ch;
      started = true;
    } else if ((!allowDynamic && (ch === '$' || ch === '`')) || (!quote && /[;&|<>()]/.test(ch))) {
      return null;
    } else if (!quote && ch === '#' && !started) {
      break;
    } else if (!quote && /\s/.test(ch)) {
      if (started) words.push(word);
      word = '';
      started = false;
    } else {
      word += ch;
      started = true;
    }
  }
  if (quote) return null;
  if (started) words.push(word);
  return words;
}

function removeLegacyAliases(text, root) {
  const entries = new Set(['index.js', 'cli.js'].map((name) => path.join(root, 'src', name)));
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) || [];
  let result = '';
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    while (/\\\r?\n$/.test(line) && i + 1 < lines.length) line += lines[++i];
    if (/^\s*#/.test(line) || !/\balias\b/.test(line) || !/\bopapi\b/.test(line)) {
      result += line;
      continue;
    }
    const words = literalWords(line, true);
    // An unparseable alias may contain expansion, shell operators or several
    // commands. Refuse it rather than guessing which bytes are safe to remove.
    if (!words) throw new Error('Unrecognized opapi alias; startup file was not changed');
    const aliasIndex = words.indexOf('alias');
    const assignments = words.slice(aliasIndex + 1);
    if (aliasIndex < 0 || !assignments.some((word) => word.startsWith('opapi='))) {
      result += line;
      continue;
    }
    const args = assignments[0] === '--' ? assignments.slice(1) : assignments;
    const command = args.length === 1 ? literalWords(args[0].slice('opapi='.length)) : null;
    if (!literalWords(line) || aliasIndex !== 0 || args.length !== 1 || !args[0].startsWith('opapi=') ||
        !command || command.length !== 2 ||
        !['node', process.execPath].includes(command[0]) || !entries.has(command[1])) {
      throw new Error('Unrecognized opapi alias; startup file was not changed');
    }
    // Delete the complete standalone alias line, preserving every other byte.
  }
  return result;
}

function snapshot(io, target) {
  try {
    const stat = io.lstatSync(target);
    if (!stat.isFile()) throw new Error(`Refusing to replace a non-regular file: ${target}`);
    return { bytes: io.readFileSync(target), mode: stat.mode & 0o777 };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Install the opapi shell wrapper and remove this checkout's legacy alias.
 * Returns { changed, root, destination, rcFile, backups: { destination?, rcFile? } }.
 * Backups contain original bytes with mode 0600 inside mode-0700 directories.
 * Existing target modes are retained (the wrapper gains owner execute).
 * fs, env and home may be supplied for isolated tests; execPath is always Node's.
 */
export function installCli({
  root = defaultRoot,
  destination,
  rcFile,
  env = process.env,
  home = os.homedir(),
  fs: io = fs,
} = {}) {
  root = path.resolve(root);
  destination = path.resolve(destination ?? (env.PREFIX
    ? path.join(env.PREFIX, 'bin', 'opapi')
    : path.join(home, '.local', 'bin', 'opapi')));
  rcFile = path.resolve(rcFile ?? path.join(home, '.bashrc'));
  const entry = path.join(root, 'src', 'cli.js');
  if (!io.statSync(entry).isFile()) throw new Error(`CLI entrypoint is not a file: ${entry}`);
  if (destination === rcFile || destination === entry || rcFile === entry ||
      destination === path.join(root, 'src', 'index.js') || rcFile === path.join(root, 'src', 'index.js')) {
    throw new Error('Executable, startup file and source paths must be distinct');
  }

  const executable = snapshot(io, destination);
  const startup = snapshot(io, rcFile);
  const oldRc = startup?.bytes ?? Buffer.alloc(0);
  const rcText = oldRc.toString('utf8');
  if (!Buffer.from(rcText).equals(oldRc)) throw new Error('Startup file must be valid UTF-8; no files were changed');
  const newRc = Buffer.from(removeLegacyAliases(rcText, root));
  // Termux provides its own shell beside Node; other systems may use /bin/sh.
  const siblingShell = path.join(path.dirname(process.execPath), 'sh');
  const shell = io.existsSync(siblingShell) ? siblingShell : '/bin/sh';
  const wrapper = Buffer.from(`#!${shell}\nexec ${shellQuote(process.execPath)} ${shellQuote(entry)} "$@"\n`);
  const changes = [];
  const mode = executable ? executable.mode | 0o100 : 0o755;
  if (!executable || !wrapper.equals(executable.bytes) || executable.mode !== mode) {
    changes.push({ key: 'destination', target: destination, before: executable, bytes: wrapper, mode });
  }
  if (!newRc.equals(oldRc)) {
    changes.push({ key: 'rcFile', target: rcFile, before: startup, bytes: newRc, mode: startup?.mode ?? 0o600 });
  }

  const backups = {};
  const createdDirs = [];
  const workDirs = [];
  const committed = [];
  function ensureParent(directory) {
    try {
      if (!io.statSync(directory).isDirectory()) throw new Error(`Not a directory: ${directory}`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      ensureParent(path.dirname(directory));
      io.mkdirSync(directory, { mode: 0o755 });
      createdDirs.push(directory);
    }
  }
  function writePrivate(file, bytes, fileMode) {
    const staged = `${file}.tmp`;
    io.writeFileSync(staged, bytes, { flag: 'wx', mode: 0o600 });
    io.chmodSync(staged, fileMode);
    io.renameSync(staged, file);
  }
  try {
    // Complete all staging and backup writes before publishing either target.
    for (const change of changes) {
      ensureParent(path.dirname(change.target));
      change.work = io.mkdtempSync(path.join(path.dirname(change.target), `.${path.basename(change.target)}.install-`));
      workDirs.push(change.work);
      io.chmodSync(change.work, 0o700);
      change.staged = path.join(change.work, 'next');
      writePrivate(change.staged, change.bytes, change.mode);
      if (change.before) {
        change.backup = path.join(change.work, 'original');
        writePrivate(change.backup, change.before.bytes, 0o600);
        // A separate original with its original mode makes rollback a rename.
        change.restore = path.join(change.work, 'restore');
        writePrivate(change.restore, change.before.bytes, change.before.mode);
        backups[change.key] = change.backup;
      }
    }
    for (const change of changes) {
      io.renameSync(change.staged, change.target);
      committed.push(change);
    }
  } catch (error) {
    const rollbackErrors = [];
    for (const change of committed.reverse()) {
      try {
        if (change.before) io.renameSync(change.restore, change.target);
        else io.unlinkSync(change.target);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (rollbackErrors.length) {
      // Retain recovery data if restoration itself failed. Never print contents.
      const failure = new AggregateError([error, ...rollbackErrors],
        `Install failed and rollback was incomplete. Recovery paths: ${workDirs.join(', ')}`);
      failure.backups = backups;
      throw failure;
    }
    for (const directory of workDirs.reverse()) io.rmSync(directory, { recursive: true, force: true });
    for (const directory of createdDirs.reverse()) io.rmdirSync(directory);
    throw error;
  }
  // Retain only private original backups on success. No-op runs create nothing.
  for (const change of changes) {
    if (change.restore) io.unlinkSync(change.restore);
    if (!change.backup) io.rmdirSync(change.work);
  }
  return { changed: changes.length > 0, root, destination, rcFile, backups };
}

function main(args) {
  const options = {};
  const flags = { '--root': 'root', '--dest': 'destination', '--rc': 'rcFile' };
  const usage = 'Usage: node scripts/install-cli.mjs [--root DIRECTORY] [--dest FILE] [--rc FILE]';
  while (args.length) {
    const flag = args.shift();
    if (flag === '--help' && args.length === 0) {
      console.log(usage);
      return;
    }
    if (!Object.hasOwn(flags, flag) || !args.length || args[0].startsWith('--')) throw new Error(usage);
    options[flags[flag]] = args.shift();
  }
  const result = installCli(options);
  console.log(`${result.changed ? 'Installed' : 'Already installed'}: ${result.destination}`);
  console.log(`Startup file: ${result.rcFile}`);
  for (const [key, backup] of Object.entries(result.backups)) console.log(`Backup (${key}): ${backup}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
