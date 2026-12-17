import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SyncManager } from '../lib/sync-manager.mjs';

const sm = new SyncManager();
const old = { timestamp: '2026-01-01T00:00:00.000Z', courses: [], assignments: [] };
const latest = { ...old, timestamp: '2026-01-01T00:15:00.000Z' };
const options = { context: 'diff', savedSnapshots: true };

test('offline diff describes unchanged saved snapshots without implying a recent portal check', () => {
  const diff = sm.diffSnapshots(old, latest);
  const json = JSON.stringify(diff);
  assert.equal(diff.hasChanges, false);
  assert.equal(diff.timeElapsedMs, 15 * 60 * 1000);
  assert.equal(
    sm.formatDiffReport(diff, options).trim(),
    'No changes between saved snapshots. Latest saved capture: 2026-01-01T00:15:00.000Z. Moodle was not checked.',
  );
  assert.match(sm.formatDiffReport(diff, { context: 'diff' }), /last checked 15 minutes ago/);
  assert.equal(JSON.stringify(diff), json);
});

test('offline diff omits unavailable or invalid capture timestamps', () => {
  for (const timestamp of [undefined, 'not a date', '2026-02-30T00:00:00.000Z']) {
    const diff = sm.diffSnapshots(old, { ...latest, timestamp });
    assert.equal(
      sm.formatDiffReport(diff, options).trim(),
      'No changes between saved snapshots. Moodle was not checked.',
    );
  }
});

test('offline changes report the actual saved window, not an interval ago', () => {
  const next = { ...latest, courses: [{ id: 7, fullname: 'Demo', sections: [] }] };
  const diff = sm.diffSnapshots(old, next);
  assert.equal(diff.hasChanges, true);
  const report = sm.formatDiffReport(diff, options);
  assert.match(report, /Saved snapshots\. 2026-01-01T00:00:00\.000Z → 2026-01-01T00:15:00\.000Z\. Moodle was not checked\./);
  assert.doesNotMatch(report, /15m ago/);
  assert.match(sm.formatDiffReport(diff, { context: 'diff' }), /Window: since 15m ago/);
});
