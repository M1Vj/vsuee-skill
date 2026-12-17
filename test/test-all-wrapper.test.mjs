import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'vsuee [checkout] & '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scripts = path.join(root, 'scripts');
  const testDir = path.join(root, 'test');
  mkdirSync(scripts);
  mkdirSync(testDir);
  writeFileSync(path.join(root, 'fixture-root.txt'), 'fictional project root');
  const wrapper = path.join(scripts, 'run-all-tests.mjs');
  copyFileSync(new URL('../scripts/run-all-tests.mjs', import.meta.url), wrapper);
  const env = { ...process.env, VSUEE_SKIP_LIVE: '1' };
  delete env.NODE_OPTIONS;
  delete env.NODE_TEST_CONTEXT;
  delete env.VSUEE_LIVE_TEST;
  return {
    testDir,
    write(name, source) {
      writeFileSync(path.join(testDir, name), source);
    },
    run() {
      return spawnSync(process.execPath, [wrapper], {
        cwd: scripts,
        env,
        encoding: 'utf8',
        timeout: 30_000,
        shell: false,
      });
    },
  };
}

test('test:all discovers only top-level test files and passes test files from a bracketed root', (t) => {
  const files = fixture(t);
  files.write('z space.test.mjs',
    "import test from 'node:test'; test('offline z fixture', () => {});");
  files.write('a space.test.mjs', [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { readFileSync } from 'node:fs';",
    "test('offline a fixture', () => {",
    "  assert.equal(readFileSync('fixture-root.txt', 'utf8'), 'fictional project root');",
    "});",
  ].join('\n'));
  files.write('.hidden.test.mjs', "throw new Error('unexpected hidden execution');");
  files.write('literal [x].test.mjs',
    "import test from 'node:test'; test('offline bracket fixture', () => {}); test('offline todo fixture', { todo: true }, () => { throw new Error('intentional todo'); });");
  files.write('literal x.test.mjs',
    "import test from 'node:test'; test('offline neighbor fixture', () => {});");
  files.write('helper.mjs', "throw new Error('unexpected helper execution');");
  mkdirSync(path.join(files.testDir, 'nested.test.mjs'));
  files.write('nested.test.mjs/inner.test.mjs', "throw new Error('unexpected nested execution');");

  const result = files.run();
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /offline a fixture/u);
  assert.match(result.stdout, /offline z fixture/u);
  assert.equal(result.stdout.match(/^[ \t]*ok \d+ - offline bracket fixture[ \t]*$/gmu)?.length, 1);
  assert.equal(result.stdout.match(/^[ \t]*ok \d+ - offline neighbor fixture[ \t]*$/gmu)?.length, 1);
  assert.doesNotMatch(result.stdout + result.stderr, /unexpected (helper|nested|hidden) execution/u);
});

test('test:all propagates the Node test failure exit status', (t) => {
  const files = fixture(t);
  files.write('failing [literal].test.mjs',
    "import test from 'node:test'; test('offline failure fixture', () => { throw new Error('intentional fixture failure'); });");
  const result = files.run();
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /offline failure fixture/u);
});

test('test:all fails explicitly if there are no matching files', (t) => {
  const files = fixture(t);
  files.write('helper.mjs', "throw new Error('unexpected helper execution');");
  const result = files.run();
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stderr.trim(), 'No test/*.test.mjs files found.');
});
