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
      if (!Object.hasOwn(contents, file)) throw Object.assign(new Error('Missing synthetic log'), { code: 'ENOENT' });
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

test('daemon logs keeps available streams and distinguishes unreadable from missing', async () => {
  for (const unavailable of ['stdout', 'stderr']) {
    const readable = unavailable === 'stdout' ? 'stderr' : 'stdout';
    const reads = [];
    const result = await readDaemonLogs([], {
      stdoutPath: 'synthetic-stdout', stderrPath: 'synthetic-stderr',
      async readFile(file, encoding) {
        reads.push([file, encoding]);
        if (file === `synthetic-${unavailable}`) throw Object.assign(new Error('private fixture detail'), {code: 'EACCES'});
        return 'latest\n';
      },
    });
    assert.equal(result[readable], 'latest');
    assert.equal(result[unavailable], `(Could not read ${unavailable} logs)`);
    assert.equal(JSON.stringify(result).includes('private fixture detail'), false);
    assert.deepEqual(reads, [['synthetic-stdout', 'utf8'], ['synthetic-stderr', 'utf8']]);
  }
});

test('daemon logs retains true missing labels and handles unknown read failures neutrally', async () => {
  assert.deepEqual(await readDaemonLogs([], fixture({})), {
    stdout: '(No stdout logs found)', stderr: '(No stderr logs found)',
  });
  assert.deepEqual(await readDaemonLogs([], {
    stdoutPath: 'synthetic-stdout', stderrPath: 'synthetic-stderr',
    async readFile(file) {
      if (file === 'synthetic-stdout') throw Object.assign(new Error('private fixture'), {code: 'EIO'});
      throw new Error('private fixture');
    },
  }), {
    stdout: '(Could not read stdout logs)', stderr: '(Could not read stderr logs)',
  });
});

test('daemon log errors keep independent stream outcomes and the newest-line limit', async () => {
  for (const problem of [
    Object.assign(new Error('private path detail'), { code: 'ENOTDIR' }),
    Object.assign(new Error('private path detail'), { code: 'EIO' }),
    null,
    'private thrown text',
  ]) {
    for (const unavailable of ['stdout', 'stderr']) {
      const reads = [];
      const readable = unavailable === 'stdout' ? 'stderr' : 'stdout';
      const result = await readDaemonLogs(['--limit=1'], {
        stdoutPath: 'synthetic-stdout', stderrPath: 'synthetic-stderr',
        async readFile(file, encoding) {
          reads.push([file, encoding]);
          if (file === 'synthetic-' + unavailable) throw problem;
          return 'older\nlatest\n';
        },
      });
      assert.equal(result[unavailable], '(Could not read ' + unavailable + ' logs)');
      assert.equal(result[readable], 'latest');
      assert.doesNotMatch(JSON.stringify(result), /private path detail|private thrown text/);
      assert.deepEqual(reads, [['synthetic-stdout', 'utf8'], ['synthetic-stderr', 'utf8']]);
    }
  }
  assert.deepEqual(await readDaemonLogs([], fixture({ 'synthetic-stdout': '', 'synthetic-stderr': '' })), { stdout: '', stderr: '' });
  for (const missing of ['stdout', 'stderr']) {
    const readable = missing === 'stdout' ? 'stderr' : 'stdout';
    const result = await readDaemonLogs(['--limit=1'], fixture({ ['synthetic-' + readable]: 'older\nlatest\n' }));
    assert.equal(result[missing], '(No ' + missing + ' logs found)');
    assert.equal(result[readable], 'latest');
  }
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
