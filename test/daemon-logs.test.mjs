import test from 'node:test';
import assert from 'node:assert/strict';
import { readDaemonLogs } from '../lib/daemon-logs.mjs';

function fixture(contents) {
  const reads = [];
  return {
    reads,
    stdoutPath: 'synthetic-stdout',
    stderrPath: 'synthetic-stderr',
    async readFile(file, encoding) {
      reads.push([file, encoding]);
      if (!Object.hasOwn(contents, file)) throw new Error('Missing synthetic log');
      return contents[file];
    },
  };
}

test('daemon logs returns the newest line with or without a final separator', async () => {
  const logs = fixture({
    'synthetic-stdout': 'older\nmiddle\nlatest\n',
    'synthetic-stderr': 'older\nwarning',
  });
  assert.deepEqual(await readDaemonLogs(['daemon', 'logs', '--limit', '1'], logs), {
    stdout: 'latest', stderr: 'warning',
  });
  assert.deepEqual(logs.reads, [['synthetic-stdout', 'utf8'], ['synthetic-stderr', 'utf8']]);
});

test('daemon logs ignores one separator but keeps real blank lines', async () => {
  const logs = fixture({
    'synthetic-stdout': 'older\r\n\r\nlatest\r\n',
    'synthetic-stderr': 'older\nwarning\n\n',
  });
  assert.deepEqual(await readDaemonLogs(['--limit=2'], logs), {
    stdout: '\nlatest', stderr: 'warning\n',
  });
});

test('daemon logs defaults to thirty lines and preserves the missing-log message', async () => {
  const lines = Array.from({ length: 31 }, (_, index) => 'entry ' + index);
  assert.deepEqual(await readDaemonLogs([], fixture({
    'synthetic-stdout': lines.join('\n') + '\n',
  })), {
    stdout: lines.slice(1).join('\n'), stderr: '(No stderr logs found)',
  });
});

test('daemon logs rejects malformed and duplicate limits before reading logs', async () => {
  const logs = fixture({});
  for (const args of [
    ['--limit'], ['--limit='], ['--limit', '--json'], ['--limit', '0'],
    ['--limit', '-1'], ['--limit', '1.5'], ['--limit', 'x'], ['--limit', '2junk'],
    ['--limit', '1e2'], ['--limit', '9007199254740992'], ['--limit', '1\n'],
  ]) await assert.rejects(readDaemonLogs(args, logs), /--limit must be a positive integer/);
  await assert.rejects(readDaemonLogs(['--limit=1', '--limit', '2'], logs), /Specify --limit at most once/);
  assert.deepEqual(logs.reads, []);
});
