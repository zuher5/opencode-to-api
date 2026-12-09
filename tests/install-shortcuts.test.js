import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { installShortcuts } from '../scripts/install-shortcuts.mjs';

const installer = fileURLToPath(new URL('../scripts/install-shortcuts.mjs', import.meta.url));
const mode = file => fs.statSync(file).mode & 0o777;
const text = file => fs.readFileSync(file, 'utf8');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opapi-shortcut-install-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "checkout ' with $HOME `false` ; spaces");
  const home = path.join(dir, 'home');
  const destination = path.join(home, '.shortcuts', 'tasks', 'opapi');
  fs.mkdirSync(path.join(root, 'widgets'), { recursive: true });
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(root, 'widgets', 'opapi-task.sh'),
    'printf "%s\\0" "$PWD" "$@"\n', { mode: 0o600 });
  return { dir, root, home, destination };
}

function tree(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).map(e => {
    const file = path.join(dir, e.name);
    const stat = fs.lstatSync(file);
    return [e.name, stat.mode, e.isDirectory() ? tree(file) : e.isSymbolicLink() ? fs.readlinkSync(file) : fs.readFileSync(file)];
  });
}

test('regular shortcut is atomically replaced with private backup and reruns create no artifacts', (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.destination), { recursive: true });
  const original = '#!/bin/sh\n# private legacy task\n';
  fs.writeFileSync(f.destination, original, { mode: 0o755 });
  const other = path.join(path.dirname(f.destination), 'other-shortcut');
  fs.writeFileSync(other, 'unchanged', { mode: 0o740 });
  fs.chmodSync(other, 0o740);
  const beforeOther = fs.readFileSync(other);
  let publications = 0;
  const io = { ...fs, renameSync(from, to) {
    assert.equal(text(f.destination), original, 'old shortcut remains intact until publication');
    assert.equal(mode(from), 0o700);
    assert.equal(to, f.destination);
    assert.equal(path.dirname(path.dirname(from)), path.dirname(to));
    publications++;
    return fs.renameSync(from, to);
  } };
  const result = installShortcuts({ ...f, fs: io });
  assert.equal(result.changed, true);
  assert.equal(publications, 1);
  assert.equal(mode(f.destination), 0o700);
  assert.equal(text(result.backups.destination), original);
  assert.equal(mode(result.backups.destination), 0o600);
  assert.equal(mode(path.dirname(result.backups.destination)), 0o700);
  assert.deepEqual(fs.readdirSync(path.dirname(result.backups.destination)), ['original']);
  assert.deepEqual(fs.readFileSync(other), beforeOther);
  assert.equal(mode(other), 0o740);
  const installed = tree(f.dir);
  const rerun = installShortcuts(f);
  assert.equal(rerun.changed, false);
  assert.deepEqual(rerun.backups, {});
  assert.deepEqual(tree(f.dir), installed);
});

test('new default shortcut is a thin executable Bash wrapper and quotes paths and arguments', (t) => {
  const f = fixture(t);
  const result = installShortcuts({ root: f.root, home: f.home });
  assert.equal(result.destination, f.destination);
  assert.deepEqual(result.backups, {});
  assert.equal(mode(f.destination), 0o700);
  assert.deepEqual(fs.readdirSync(path.dirname(f.destination)), ['opapi']);
  const wrapper = text(f.destination);
  assert.match(wrapper, /^#!\/[^\n]*bash\nexec /);
  assert.equal(wrapper.split('\n').length, 3);
  assert.ok(wrapper.includes('widgets/opapi-task.sh'));
  assert.ok(wrapper.endsWith(' "$@"\n'));
  assert.doesNotMatch(wrapper, /src\/index|nohup|API_KEY|\bkill\b|\bcd\b/);
  const args = ['', 'two words', "an'apostrophe", '$HOME', '$(false)', 'line\nbreak'];
  const executed = spawnSync(f.destination, args, { cwd: f.home, encoding: 'utf8', timeout: 10000 });
  assert.equal(executed.status, 0, executed.stderr);
  assert.deepEqual(executed.stdout.split('\0').slice(0, -1), [f.home, ...args]);
  const installed = tree(f.dir);
  assert.equal(installShortcuts(f).changed, false);
  assert.deepEqual(tree(f.dir), installed);
});

for (const kind of ['symlink', 'dangling symlink', 'directory']) {
  test(`existing ${kind} destination is refused without changes`, (t) => {
    const f = fixture(t);
    fs.mkdirSync(path.dirname(f.destination), { recursive: true });
    if (kind === 'directory') fs.mkdirSync(f.destination);
    else fs.symlinkSync(kind === 'symlink' ? path.join(f.root, 'widgets', 'opapi-task.sh') : path.join(f.dir, 'missing'), f.destination);
    const before = tree(f.dir);
    assert.throws(() => installShortcuts(f), /non-regular file/);
    assert.deepEqual(tree(f.dir), before);
  });
}

for (const kind of ['missing', 'directory']) {
  test(`${kind} source task fails before creating shortcut directories`, (t) => {
    const f = fixture(t);
    const source = path.join(f.root, 'widgets', 'opapi-task.sh');
    fs.unlinkSync(source);
    if (kind === 'directory') fs.mkdirSync(source);
    const before = tree(f.dir);
    assert.throws(() => installShortcuts(f), /ENOENT|entrypoint/);
    assert.deepEqual(tree(f.dir), before);
  });
}

test('destination cannot overwrite task source', (t) => {
  const f = fixture(t);
  const before = tree(f.dir);
  assert.throws(() => installShortcuts({ ...f, destination: path.join(f.root, 'widgets', 'opapi-task.sh') }), /distinct/);
  assert.deepEqual(tree(f.dir), before);
});

for (const existing of [false, true]) {
  for (const failure of ['stage', 'backup', 'chmod', 'rename']) {
    if (!existing && failure === 'backup') continue;
    test(`${failure} failure preserves ${existing ? 'existing task' : 'missing task and parent directories'} without artifacts`, (t) => {
      const f = fixture(t);
      if (existing) {
        fs.mkdirSync(path.dirname(f.destination), { recursive: true });
        fs.writeFileSync(f.destination, 'original private bytes', { mode: 0o750 });
      }
      const before = tree(f.dir);
      const io = { ...fs,
        writeFileSync(file, ...args) {
          if ((failure === 'stage' && path.basename(file) === 'next') ||
              (failure === 'backup' && path.basename(file) === 'original')) throw new Error('injected write failure');
          return fs.writeFileSync(file, ...args);
        },
        chmodSync(file, value) {
          if (failure === 'chmod' && path.basename(file) === 'next') throw new Error('injected chmod failure');
          return fs.chmodSync(file, value);
        },
        renameSync(from, to) {
          if (failure === 'rename') throw new Error('injected rename failure');
          return fs.renameSync(from, to);
        },
      };
      assert.throws(() => installShortcuts({ ...f, fs: io }), /injected/);
      assert.deepEqual(tree(f.dir), before);
    });
  }
}

test('wrapper with incorrect permissions is replaced with owner-only executable mode', (t) => {
  const f = fixture(t);
  installShortcuts(f);
  const original = text(f.destination);
  fs.chmodSync(f.destination, 0o755);
  const result = installShortcuts(f);
  assert.equal(result.changed, true);
  assert.equal(mode(f.destination), 0o700);
  assert.equal(text(result.backups.destination), original);
  assert.equal(installShortcuts(f).changed, false);
});

test('CLI help, root and dest work only on isolated targets; invalid flags fail', (t) => {
  const f = fixture(t);
  let result = spawnSync(process.execPath, [installer, '--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--root DIRECTORY.*--dest FILE/);
  assert.equal(fs.existsSync(f.destination), false);
  result = spawnSync(process.execPath, [installer, '--root', f.root, '--dest', f.destination], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Installed:/);
  assert.equal(mode(f.destination), 0o700);
  result = spawnSync(process.execPath, [installer, '--root', f.root, '--dest', f.destination], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Already installed:/);
  for (const args of [['--unknown'], ['--dest'], ['--root', '--dest', f.destination]]) {
    result = spawnSync(process.execPath, [installer, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage:/);
  }
});
