import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
