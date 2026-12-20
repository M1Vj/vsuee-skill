import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDaemonLogLimit, tailDaemonLog } from '../lib/daemon-log-tail.mjs';

test('daemon log tail counts entries, not the final separator', () => {
  assert.equal(tailDaemonLog('older\nmid\nlatest\n', 1), 'latest');
  assert.equal(tailDaemonLog('older\nmid\nlatest', 2), 'mid\nlatest');
  assert.equal(tailDaemonLog('older\r\nlatest\r\n', 1), 'latest');
  assert.equal(tailDaemonLog('older\n\nlatest\n', 2), '\nlatest');
  assert.equal(tailDaemonLog('older\nlatest\n\n', 2), 'latest\n');
  assert.equal(tailDaemonLog('', 30), '');
});

test('daemon log limit defaults only when absent', () => {
  assert.equal(parseDaemonLogLimit(['daemon', 'logs', '--json']), 30);
  assert.equal(parseDaemonLogLimit(['daemon', 'logs', '--limit', '2']), 2);
  assert.equal(parseDaemonLogLimit(['daemon', 'logs', '--limit=001']), 1);
  for (const args of [
    ['--limit'], ['--limit', '--json'], ['--limit', '-1'],
    ['--limit='], ['--limit=0'], ['--limit=2.1'], ['--limit=2junk'],
    ['--limit=9007199254740992'],
  ]) {
    assert.throws(() => parseDaemonLogLimit(args), /positive integer/);
  }
  assert.throws(() => parseDaemonLogLimit(['--limit', '1', '--limit=2']), /at most once/);
});
