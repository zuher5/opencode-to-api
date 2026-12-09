import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const bash = execFileSync('bash', ['-c', 'printf %s "$BASH"'], { encoding: 'utf8' });
const tools = ['termux-toast', 'termux-notification', 'termux-notification-remove', 'termux-open-url', 'termux-wake-lock'];

function fixture(t, { optional = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opapi-shortcut-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "checkout's widgets with spaces");
  const bin = path.join(dir, 'bin');
  const events = path.join(dir, 'events');
  fs.mkdirSync(path.join(root, 'widgets'), { recursive: true });
  fs.mkdirSync(path.join(root, 'src'));
  fs.mkdirSync(bin);
  for (const name of ['opapi-common.sh', 'opapi-task.sh', 'opapi-start.sh', 'opapi-stop.sh']) {
    fs.copyFileSync(path.join(ROOT, 'widgets', name), path.join(root, 'widgets', name));
  }
  for (const name of ['readlink', 'dirname']) {
    const target = execFileSync(bash, ['-c', 'command -v "$1"', 'test', name], { encoding: 'utf8' }).trim();
    fs.symlinkSync(target, path.join(bin, name));
  }
  // This CLI only records arguments and prints fixture responses. No lifecycle
  // modules or services are loaded, even if production startup changes.
  fs.writeFileSync(path.join(root, 'src', 'cli.js'), `
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    fs.appendFileSync(process.env.EVENTS, JSON.stringify({ command: 'cli', args }) + '\\n');
    if (args[0] === 'start') {
      (process.env.START_EXIT ? process.stderr : process.stdout).write(process.env.RESPONSE);
      process.exitCode = Number(process.env.START_EXIT || 0);
    } else if (args[0] === 'stop') process.exitCode = Number(process.env.STOP_EXIT || 0);
    else process.exitCode = 90;
  `);
  if (optional) {
    for (const name of tools) {
      fs.writeFileSync(path.join(bin, name), `#!${process.execPath}\n` + `
        const fs = require('node:fs');
        fs.appendFileSync(process.env.EVENTS, JSON.stringify({ command: ${JSON.stringify(name)}, args: process.argv.slice(2) }) + '\\n');
        process.exitCode = Number(process.env.TOOL_EXIT || 0);
      `, { mode: 0o700 });
    }
  }
  const env = { ...process.env, HOME: dir, PATH: bin, OPAPI_NODE_BIN: process.execPath, EVENTS: events,
    RESPONSE: JSON.stringify({ ready: true, url: 'http://127.0.0.1:18083', reused: false }),
    START_EXIT: '', STOP_EXIT: '', TOOL_EXIT: '', LOCAL_API_KEY: 'private-widget-test-key' };
  return {
    dir, root, bin, env,
    run(name = 'opapi-task.sh') {
      return spawnSync(bash, [path.join(root, 'widgets', name)], { cwd: dir, env, encoding: 'utf8', timeout: 10000 });
    },
    events: () => fs.existsSync(events) ? fs.readFileSync(events, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [],
  };
}

for (const name of ['opapi-task.sh', 'opapi-start.sh']) {
  for (const reused of [false, true]) {
    test(`${name} opens the actual fallback URL only after ready, reused=${reused}`, (t) => {
      const f = fixture(t);
      const url = 'http://127.0.0.1:18087';
      f.env.RESPONSE = JSON.stringify({ ready: true, url, reused, key: f.env.LOCAL_API_KEY });
      const result = f.run(name);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /ready at http:\/\/127\.0\.0\.1:18087/);
      assert.ok(!result.stdout.includes(f.env.LOCAL_API_KEY));
      const events = f.events();
      assert.deepEqual(events[0], { command: 'cli', args: ['start', '--json'] });
      assert.deepEqual(events.find(e => e.command === 'termux-open-url').args, [url]);
      assert.equal(events.filter(e => e.command === 'cli').length, 1);
      assert.equal(events.some(e => e.command === 'termux-notification-remove'), false);
    });
  }
}

for (const response of ['startup error with private-widget-test-key', 'Lifecycle is locked: /private/lock']) {
  test(`startup failure reports ${response.startsWith('Lifecycle') ? 'busy' : 'logs'} without opening browser`, (t) => {
    const f = fixture(t);
    f.env.RESPONSE = response;
    f.env.START_EXIT = '1';
    const result = f.run();
    assert.equal(result.status, 1);
    assert.match(result.stdout, /opapi logs/);
    if (response.startsWith('Lifecycle')) assert.match(result.stdout, /startup busy/);
    assert.ok(!`${result.stdout}${result.stderr}`.includes(f.env.LOCAL_API_KEY));
    assert.deepEqual(f.events().filter(e => e.command === 'termux-notification-remove').map(e => e.args), [['opapi']]);
    assert.equal(f.events().some(e => ['termux-open-url', 'termux-notification', 'termux-wake-lock'].includes(e.command)), false);
  });
}

for (const response of [
  'not JSON: private-widget-test-key', '{', '{}', 'null',
  JSON.stringify({ ready: false, url: 'http://127.0.0.1:18080' }),
  JSON.stringify({ ready: 'true', url: 'http://127.0.0.1:18080' }),
  ...['javascript:alert(1)', 'file:///tmp/file', 'http://user:secret@localhost',
    'http://localhost/?key=private-widget-test-key', 'http://localhost/#secret',
    'http://localhost/key/private-widget-test-key', 'http://localhost\n', 'http://['].map(url => JSON.stringify({ ready: true, url })),
]) {
  test(`invalid readiness response never opens browser (${response.slice(0, 60)})`, (t) => {
    const f = fixture(t);
    f.env.RESPONSE = response;
    const result = f.run();
    assert.equal(result.status, 1);
    assert.match(result.stdout, /readiness response invalid.*opapi logs/);
    assert.ok(!`${result.stdout}${result.stderr}`.includes(f.env.LOCAL_API_KEY));
    assert.equal(f.events().some(e => ['termux-open-url', 'termux-notification'].includes(e.command)), false);
    assert.deepEqual(f.events().at(-2), { command: 'termux-notification-remove', args: ['opapi'] });
  });
}

for (const optional of [false, true]) {
  test(`optional tools ${optional ? 'failing' : 'missing'} do not fail start or stop`, (t) => {
    const f = fixture(t, { optional });
    f.env.TOOL_EXIT = '17';
    let result = f.run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /http:\/\/127\.0\.0\.1:18083/);
    result = f.run('opapi-stop.sh');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(f.events().filter(e => e.command === 'cli').map(e => e.args), [['start', '--json'], ['stop']]);
  });
}

test('notification uses separate label/action arguments and stop action safely quotes checkout path', (t) => {
  const f = fixture(t);
  assert.equal(f.run().status, 0);
  const notification = f.events().find(e => e.command === 'termux-notification');
  assert.deepEqual(notification.args.slice(0, 3), ['--id', 'opapi', '--ongoing']);
  assert.equal(notification.args[notification.args.indexOf('--button1') + 1], 'Stop');
  const action = notification.args[notification.args.indexOf('--button1-action') + 1];
  assert.ok(action.includes('opapi-stop.sh'));
  const stopped = spawnSync(bash, ['-c', action], { env: f.env, cwd: f.dir, encoding: 'utf8', timeout: 10000 });
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.deepEqual(f.events().slice(-2), [
    { command: 'cli', args: ['stop'] },
    { command: 'termux-notification-remove', args: ['opapi'] },
  ]);
  assert.equal(f.events().some(e => e.command === 'termux-wake-unlock'), false);
});

test('failed CLI stop retains notification and propagates failure', (t) => {
  const f = fixture(t);
  f.env.STOP_EXIT = '8';
  const result = f.run('opapi-stop.sh');
  assert.equal(result.status, 8);
  assert.deepEqual(f.events(), [{ command: 'cli', args: ['stop'] }]);
});

test('a symlinked task resolves the checkout without depending on caller cwd', (t) => {
  const f = fixture(t);
  const link = path.join(f.dir, 'linked task');
  fs.symlinkSync(path.join(f.root, 'widgets', 'opapi-task.sh'), link);
  const result = spawnSync(bash, [link], { env: f.env, cwd: f.dir, encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(f.events()[0], { command: 'cli', args: ['start', '--json'] });
});
