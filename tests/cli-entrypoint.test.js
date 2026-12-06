import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const entry = path.join(root, 'src', 'cli.js');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

function invoke(args, options = {}) {
  const result = spawnSync(process.execPath, args, {
    encoding: 'utf8', timeout: 10000, ...options,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null, result.stderr);
  return result;
}

test('the CLI entrypoint is executable and prints help from outside the checkout', () => {
  fs.accessSync(entry, fs.constants.X_OK);
  const result = invoke([entry, '--help'], { cwd: os.tmpdir() });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Usage: opapi /);
  assert.equal(result.stderr, '');
});

for (const [name, relativeEntry] of Object.entries(manifest.bin)) {
  test(`package bin ${name} executes through an npm-style symlink`, (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'opapi-bin-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const link = path.join(directory, name);
    fs.symlinkSync(path.resolve(root, relativeEntry), link);
    const result = invoke([link, '--help'], { cwd: directory });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^Usage: opapi /);
    assert.equal(result.stderr, '');
    const executable = spawnSync(link, ['--help'], {
      encoding: 'utf8', cwd: directory, timeout: 10000,
    });
    assert.ifError(executable.error);
    assert.equal(executable.status, 0, executable.stderr);
    assert.match(executable.stdout, /^Usage: opapi /);
    assert.equal(executable.stderr, '');
    const invalid = invoke([link, 'unknown-command'], { cwd: directory });
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /^Usage: opapi /);
  });
}

test('importing the CLI exposes main without running it', () => {
  const url = new URL('../src/cli.js', import.meta.url).href;
  const result = invoke(['--input-type=module', '-e',
    `const cli = await import(${JSON.stringify(url)}); console.log(typeof cli.main);`]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'function\n');
  assert.equal(result.stderr, '');
});
