import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const fixture = String.raw`
import assert from 'node:assert/strict';
import { MoodleClient } from './lib/moodle-client.mjs';
const [, root, arg] = process.argv;
const { json, legacy, counts } = JSON.parse(arg);
const forbidden = () => assert.fail('Unexpected real HTTP or authentication');
globalThis.fetch = forbidden;
MoodleClient.prototype.init = async () => {};
MoodleClient.prototype.ensureAuthenticated = forbidden;
MoodleClient.prototype.fetchWithAuth = forbidden;
MoodleClient.prototype.downloadModule = forbidden;
MoodleClient.prototype.downloadCourseMaterials = async (_, destination, options) => {
  assert.equal(destination, root);
  if (json) {
    assert.equal(Object.hasOwn(options, 'onCourseFileCounts'), false);
  } else {
    assert.equal(typeof options.onCourseFileCounts, 'function');
    for (const value of counts) options.onCourseFileCounts(value);
  }
  return legacy;
};
process.argv = [process.execPath, 'bin/vsuee.mjs', 'download', '71',
  '--quiet', '--dest', root, ...(json ? ['--json'] : [])];
await import('./bin/vsuee.mjs');
`;

test('course summary consumes exact human totals without altering JSON', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-summary-consumer-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const legacy = {
    course: 'Fictional course', destination: root,
    downloadCount: 1, skippedCount: 0, errors: [], items: [],
  };
  const run = (counts, json = false, result = legacy) => {
    const run = spawnSync(process.execPath, ['--input-type=module', '--eval', fixture,
      '--', root, JSON.stringify({ json, legacy: result, counts })], {
      cwd, encoding: 'utf8', timeout: 10_000,
      env: {
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        HOME: root, USERPROFILE: root, VSUEE_LIVE_TEST: '0',
      },
    });
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr, '');
    return run.stdout;
  };

  assert.match(run([]), /^Downloaded:\s+1 files$/m);
  const mixed = run([{ downloaded: 1, skipped: 2 }]);
  assert.match(mixed, /^Downloaded:\s+1 files$/m);
  assert.match(mixed, /^Skipped:\s+2 identical files/m);
  const emptyFolder = { ...legacy, items: [{ module: 'Empty', path: root, size: 0, skipped: false }] };
  const empty = run([{ downloaded: 0, skipped: 0 }], false, emptyFolder);
  assert.match(empty, /Download completed/);
  assert.match(empty, /^Saved to:/m);
  assert.match(empty, /^Downloaded:\s+0 files$/m);
  assert.doesNotMatch(empty, /^Skipped:/m);
  const emptyWithError = run([{ downloaded: 0, skipped: 0 }], false, {
    ...emptyFolder, errors: [{ module: 'Unreachable', error: 'Synthetic refusal' }],
  });
  assert.match(emptyWithError, /Download incomplete/);
  assert.match(emptyWithError, /^Saved to:/m);
  assert.match(emptyWithError, /^Downloaded:\s+0 files$/m);
  const noMatch = run([{ downloaded: 0, skipped: 0 }], false, {
    ...legacy, downloadCount: 0,
  });
  assert.match(noMatch, /No matching course materials/);
  assert.doesNotMatch(noMatch, /^Saved to:/m);
  const allFailed = run([{ downloaded: 0, skipped: 0 }], false, {
    ...legacy, downloadCount: 0, errors: [{ module: 'Unreachable', error: 'Synthetic refusal' }],
  });
  assert.match(allFailed, /Download failed/);
  assert.doesNotMatch(allFailed, /^Saved to:/m);
  assert.deepEqual(JSON.parse(run([], true, emptyFolder)), emptyFolder);
  const partial = run([{ downloaded: 1, skipped: 0 }], false, {
    ...legacy, downloadCount: 0, errors: [{ module: 'Folder', error: 'Synthetic refusal' }],
  });
  assert.match(partial, /Download incomplete/);
  assert.match(partial, /^Downloaded:\s+1 files$/m);
  assert.match(partial, /Folder: Synthetic refusal/);
  assert.match(run([{ downloaded: 2, skipped: 0 }, { downloaded: -1, skipped: 0 }]),
    /^Downloaded:\s+1 files$/m);
  assert.deepEqual(JSON.parse(run([], true)), legacy);
});
