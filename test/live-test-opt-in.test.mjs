import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

const probe = `
  import assert from 'node:assert/strict';
  import { MoodleClient } from './lib/moodle-client.mjs';

  const calls = [];
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    throw new Error('No real requests in this test');
  };
  MoodleClient.prototype.init = async function () {
    calls.push('init');
  };
  MoodleClient.prototype.checkStatus = async function (options) {
    calls.push(['status', options?.allowAutoRelogin]);
    return { authenticated: false };
  };

  await import('./test/integration.test.mjs');
  const expected = process.argv[1] === 'probe' ? ['init', ['status', false]] : [];
  assert.deepEqual(calls, expected);
  assert.equal(requests, 0);
`;

for (const [name, flags, expected] of [
  ['unset live flag', {}, 'skip'],
  ['explicit zero', { VSUEE_LIVE_TEST: '0' }, 'skip'],
  ['skip flag overrides opt-in', { VSUEE_LIVE_TEST: '1', VSUEE_SKIP_LIVE: '1' }, 'skip'],
  ['explicit opt-in', { VSUEE_LIVE_TEST: '1' }, 'probe'],
]) {
  test(`integration session preflight: ${name}`, () => {
    const env = { ...process.env };
    delete env.VSUEE_LIVE_TEST;
    delete env.VSUEE_SKIP_LIVE;
    delete env.NODE_OPTIONS;
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe, expected], {
      cwd: root,
      env: { ...env, ...flags },
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  });
}

test('test:all launches only explicit top-level fixture paths and relays failure', async t => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), 'vsuee test-all '));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const scripts = path.join(fixture, 'scripts');
  const suite = path.join(fixture, 'test');
  await mkdir(scripts);
  await mkdir(path.join(suite, 'nested'), { recursive: true });
  await mkdir(path.join(suite, 'folder.test.mjs'));
  const runner = path.join(scripts, 'run-all-tests.mjs');
  await copyFile(new URL('../scripts/run-all-tests.mjs', import.meta.url), runner);
  const selected = path.join(suite, 'space in name.test.mjs');
  const hidden = ['helper.mjs', '.hidden.test.mjs', 'nested/no.test.mjs'];
  await Promise.all(hidden.map(name => writeFile(path.join(suite, name), "throw new Error('unexpected test discovery')\n")));
  await writeFile(selected, `
    import test from 'node:test';
    import assert from 'node:assert/strict';
    test('selected portable fixture', () => assert.equal(process.env.VSUEE_LIVE_TEST, '0'));
  `);
  const env = { ...process.env, VSUEE_LIVE_TEST: '0', VSUEE_SKIP_LIVE: '1' };
  delete env.NODE_OPTIONS;
  delete env.NODE_TEST_CONTEXT;
  const run = () => {
    const child = spawnSync(process.execPath, [runner], {
      cwd: fixture, env, encoding: 'utf8', timeout: 15000,
    });
    assert.ifError(child.error);
    return child;
  };
  const passed = run();
  assert.equal(passed.status, 0, passed.stderr + passed.stdout);
  assert.match(passed.stdout, /selected portable fixture/);

  await writeFile(selected, "throw new Error('selected deliberate failure')\n");
  const failed = run();
  assert.equal(failed.status, 1);
  assert.match(failed.stdout + failed.stderr, /selected deliberate failure/);

  await rm(selected);
  const empty = run();
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /No test\/\*\.test\.mjs files were found\./);
});
