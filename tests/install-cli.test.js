import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { installCli } from '../scripts/install-cli.mjs';

const installer = fileURLToPath(new URL('../scripts/install-cli.mjs', import.meta.url));
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
const mode = (file) => fs.statSync(file).mode & 0o777;
const bytes = (file) => fs.readFileSync(file, 'utf8');

function fixture(t, name = 'checkout with spaces') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'opapi-install-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const root = path.join(directory, name);
  const destination = path.join(directory, 'private bin', 'opapi');
  const rcFile = path.join(directory, 'shell home', '.bashrc');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.mkdirSync(path.dirname(rcFile), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'cli.js'),
    'process.stdout.write(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), execPath: process.execPath }));\n');
  return { directory, root, destination, rcFile };
}

function legacy(root, entry = 'index.js') {
  return `alias opapi=${quote(`node ${quote(path.join(root, 'src', entry))}`)}\n`;
}

function tree(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).map((entry) => {
    const file = path.join(directory, entry.name);
    return [entry.name, fs.lstatSync(file).mode, entry.isDirectory() ? tree(file) : fs.readFileSync(file)];
  });
}

for (const entry of ['index.js', 'cli.js']) {
  test(`installer removes only this root's ${entry} alias and keeps private originals`, (t) => {
    const f = fixture(t);
    const previous = '#!/bin/sh\nprintf old\n';
    const before = '# API_KEY=private-test-value\r\nexport KEEP=yes\r\n' + legacy(f.root, entry) +
      'alias other="printf hello"\r\n# final comment without newline';
    fs.writeFileSync(f.destination, previous, { mode: 0o750 });
    fs.chmodSync(f.destination, 0o750);
    fs.writeFileSync(f.rcFile, before, { mode: 0o640 });
    fs.chmodSync(f.rcFile, 0o640);
    const result = installCli(f);
    assert.equal(result.changed, true);
    assert.equal(bytes(f.rcFile), before.replace(legacy(f.root, entry), ''));
    assert.equal(mode(f.destination), 0o750);
    assert.equal(mode(f.rcFile), 0o640);
    assert.equal(bytes(result.backups.destination), previous);
    assert.equal(bytes(result.backups.rcFile), before);
    for (const backup of Object.values(result.backups)) {
      assert.equal(mode(backup), 0o600);
      assert.equal(mode(path.dirname(backup)), 0o700);
      assert.deepEqual(fs.readdirSync(path.dirname(backup)), ['original']);
    }
    const installedTree = tree(f.directory);
    const second = installCli(f);
    assert.equal(second.changed, false);
    assert.deepEqual(second.backups, {});
    assert.deepEqual(tree(f.directory), installedTree, 'no duplicate backups or temporary files on rerun');
  });
}

test('installer recognizes the reported double-quoted legacy alias exactly', (t) => {
  const f = fixture(t, 'checkout');
  fs.writeFileSync(f.rcFile, `before\n  alias opapi="node ${f.root}/src/index.js" # old launcher\nafter\n`);
  installCli(f);
  assert.equal(bytes(f.rcFile), 'before\nafter\n');
});

test('wrapper quotes shell metacharacters, forwards every argument and keeps the caller directory', (t) => {
  const f = fixture(t, "checkout spaces ' $HOME `false` ; #");
  fs.writeFileSync(f.rcFile, legacy(f.root));
  installCli(f);
  const args = ['status', '', 'two words', "single'quote", '$(false)', '$HOME', '*', '--value=semi;colon', 'line\nbreak'];
  const result = JSON.parse(execFileSync(f.destination, args, { cwd: f.directory, encoding: 'utf8' }));
  assert.deepEqual(result, { args, cwd: f.directory, execPath: process.execPath });
  const wrapper = bytes(f.destination);
  assert.match(wrapper, new RegExp(`^#![^\\n]+\\nexec `));
  assert.ok(wrapper.includes(quote(process.execPath)));
  assert.ok(wrapper.includes(quote(path.join(f.root, 'src', 'cli.js'))));
  assert.ok(wrapper.endsWith(' "$@"\n'));
  assert.equal(wrapper.split('\n').length, 3);
  assert.doesNotMatch(wrapper, /\bcd\b|API_KEY|export /);
  assert.equal(mode(f.destination), 0o755);
});

for (const alias of [
  () => 'alias opapi="node /some/other/root/src/index.js"\n',
  (f) => `alias opapi=${quote(`node ${quote(path.join(f.root, 'src', 'index.js'))} --port 1234`)}\n`,
  () => 'alias opapi="my-custom-server"\n',
  () => 'alias opapi="$CUSTOM_COMMAND"\n',
  (f) => `alias opapi=${quote(`node ${quote(path.join(f.root, 'src', 'index.js'))}`)}; echo extra\n`,
  (f) => `alias other=hello opapi=${quote(`node ${quote(path.join(f.root, 'src', 'index.js'))}`)}\n`,
  () => 'alias \\\n  opapi="my-custom-server"\n',
  () => 'if true; then alias opapi="my-custom-server"; fi\n',
]) {
  test(`unknown opapi alias refuses without changing any files (${alias({ root: '/root' }).trim()})`, (t) => {
    const f = fixture(t);
    fs.writeFileSync(f.destination, 'original command\n', { mode: 0o700 });
    fs.writeFileSync(f.rcFile, legacy(f.root) + alias(f), { mode: 0o600 });
    const before = tree(f.directory);
    assert.throws(() => installCli(f), /Unrecognized opapi alias/);
    assert.deepEqual(tree(f.directory), before);
  });
}

test('unrelated aliases, comments and alias queries are preserved byte for byte', (t) => {
  const f = fixture(t);
  const startup = '# alias opapi="custom"\n' +
    'alias other="opapi status"\n' +
    'alias dynamic="opapi $ARG"\n' +
    'alias equals="opapi=$ARG"\n' +
    'alias unrelated="node /other/src/index.js"\n' +
    'alias opapi\n' +
    'printf "alias opapi=example"\n';
  fs.writeFileSync(f.rcFile, startup, { mode: 0o600 });
  const result = installCli(f);
  assert.equal(bytes(f.rcFile), startup);
  assert.deepEqual(result.backups, {});
});

test('missing entrypoint fails before creating destination directories or backups', (t) => {
  const f = fixture(t);
  fs.unlinkSync(path.join(f.root, 'src', 'cli.js'));
  fs.writeFileSync(f.rcFile, legacy(f.root));
  f.destination = path.join(f.directory, 'missing', 'nested', 'opapi');
  const before = tree(f.directory);
  assert.throws(() => installCli(f), /ENOENT|entrypoint/);
  assert.deepEqual(tree(f.directory), before);
});

test('defaults use PREFIX/bin or home/.local/bin and home/.bashrc without creating a missing rc', (t) => {
  const f = fixture(t);
  const home = path.join(f.directory, 'isolated home');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, '.bashrc'), legacy(f.root));
  const prefix = path.join(f.directory, 'isolated prefix');
  const prefixed = installCli({ root: f.root, env: { PREFIX: prefix }, home });
  assert.equal(prefixed.destination, path.join(prefix, 'bin', 'opapi'));
  assert.equal(prefixed.rcFile, path.join(home, '.bashrc'));
  assert.equal(bytes(prefixed.rcFile), '');
  fs.unlinkSync(prefixed.rcFile);
  const fallback = installCli({ root: f.root, env: {}, home });
  assert.equal(fallback.destination, path.join(home, '.local', 'bin', 'opapi'));
  assert.equal(fs.existsSync(fallback.rcFile), false);
  assert.deepEqual(fallback.backups, {});
});

test('an existing non-executable wrapper gains owner execute while preserving other permission bits', (t) => {
  const f = fixture(t);
  installCli(f);
  fs.chmodSync(f.destination, 0o640);
  const original = bytes(f.destination);
  const result = installCli(f);
  assert.equal(result.changed, true);
  assert.equal(mode(f.destination), 0o740);
  assert.equal(bytes(result.backups.destination), original);
  assert.equal(installCli(f).changed, false);
});

for (const hadExecutable of [true, false]) {
  test(`failed second publication rolls back ${hadExecutable ? 'existing executable and its mode' : 'new executable and created parent directories'}`, (t) => {
    const f = fixture(t);
    fs.writeFileSync(f.rcFile, legacy(f.root), { mode: 0o640 });
    if (hadExecutable) fs.writeFileSync(f.destination, 'old executable\n', { mode: 0o711 });
    else f.destination = path.join(f.directory, 'new directories', 'nested', 'opapi');
    const before = tree(f.directory);
    let failed = false;
    let sawPublishedWrapper = false;
    const io = {
      ...fs,
      renameSync(from, to) {
        if (to === f.rcFile && !failed) {
          failed = true;
          sawPublishedWrapper = bytes(f.destination).includes('cli.js');
          throw new Error('injected publication failure');
        }
        return fs.renameSync(from, to);
      },
    };
    assert.throws(() => installCli({ ...f, fs: io }), /injected publication failure/);
    assert.equal(sawPublishedWrapper, true, 'failure occurs after replacing the executable');
    assert.deepEqual(tree(f.directory), before, 'original contents, modes and directory structure restored');
  });
}

test('staging write failure leaves both targets and directory structure untouched', (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.destination, 'old executable\n', { mode: 0o750 });
  fs.writeFileSync(f.rcFile, legacy(f.root), { mode: 0o640 });
  const before = tree(f.directory);
  const io = {
    ...fs,
    writeFileSync(file, ...args) {
      if (path.dirname(file).startsWith(path.join(path.dirname(f.rcFile), `.${path.basename(f.rcFile)}.install-`))) {
        throw new Error('injected write failure');
      }
      return fs.writeFileSync(file, ...args);
    },
  };
  assert.throws(() => installCli({ ...f, fs: io }), /injected write failure/);
  assert.deepEqual(tree(f.directory), before);
});

test('incomplete rollback retains private recovery backups and reports paths without contents', (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.destination, 'private-original-command', { mode: 0o700 });
  fs.writeFileSync(f.rcFile, legacy(f.root));
  const io = {
    ...fs,
    renameSync(from, to) {
      if (to === f.rcFile || (to === f.destination && path.basename(from) === 'restore')) {
        throw new Error('injected rename failure');
      }
      return fs.renameSync(from, to);
    },
  };
  assert.throws(() => installCli({ ...f, fs: io }), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.message, /rollback was incomplete.*Recovery paths:/);
    assert.doesNotMatch(error.message, /private-original-command/);
    assert.equal(bytes(error.backups.destination), 'private-original-command');
    assert.equal(mode(error.backups.destination), 0o600);
    return true;
  });
});

for (const target of ['destination', 'rcFile']) {
  test(`symlink ${target} is refused without following or modifying it`, (t) => {
    const f = fixture(t);
    const original = path.join(f.directory, 'original');
    fs.writeFileSync(original, 'keep me');
    fs.symlinkSync(original, f[target]);
    assert.throws(() => installCli(f), /non-regular file/);
    assert.equal(bytes(original), 'keep me');
    assert.equal(fs.lstatSync(f[target]).isSymbolicLink(), true);
  });
}

test('invalid UTF-8 in a startup file is refused without changing any bytes', (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.rcFile, Buffer.from([0xff, 0xfe, 0x0a]));
  const before = tree(f.directory);
  assert.throws(() => installCli(f), /valid UTF-8/);
  assert.deepEqual(tree(f.directory), before);
});

test('CLI accepts explicit paths, prints backup paths only and is idempotent', (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.destination, '# secret-command-test-value\n', { mode: 0o700 });
  fs.writeFileSync(f.rcFile, '# secret-rc-test-value\n' + legacy(f.root));
  const args = [installer, '--dest', f.destination, '--rc', f.rcFile, '--root', f.root];
  const output = execFileSync(process.execPath, args, { encoding: 'utf8' });
  assert.ok(output.includes(`Installed: ${f.destination}`));
  assert.ok(output.includes(`Startup file: ${f.rcFile}`));
  const backups = [...output.matchAll(/^Backup \((?:destination|rcFile)\): (.+)$/gm)].map((match) => match[1]);
  assert.equal(backups.length, 2);
  assert.ok(backups.every((file) => fs.existsSync(file) && mode(file) === 0o600));
  assert.doesNotMatch(output, /secret-command-test-value|secret-rc-test-value/);
  const again = execFileSync(process.execPath, args, { encoding: 'utf8' });
  assert.match(again, /^Already installed:/);
  assert.doesNotMatch(again, /Backup/);
  const before = tree(f.directory);
  const invalid = spawnSync(process.execPath, [installer, '--dest'], { encoding: 'utf8' });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Usage:/);
  assert.deepEqual(tree(f.directory), before);
});
