import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { MoodleClient } from '../lib/moodle-client.mjs';

function barrier() {
  let open;
  const ready = new Promise(resolve => { open = resolve; });
  return { open, ready };
}

for (const [failSecond, observerThrows, label] of [
  [false, false, 'complete'], [true, false, 'partial'], [false, 'sync', 'throwing observer'],
  [false, 'async', 'rejecting observer'],
]) {
  test('course counts wait for the folder after a cached sibling (' + label + ')', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-course-barrier-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const host = 'https://moodle.invalid';
    const folder = host + '/mod/folder/view.php?id=42';
    const a = host + '/pluginfile.php/1/mod_folder/content/0/a.pdf';
    const b = host + '/pluginfile.php/1/mod_folder/content/0/b.pdf';
    const cached = host + '/pluginfile.php/1/mod_resource/content/0/cached.pdf';
    const destination = path.join(root, 'Course', '1_Week');
    const cachedDir = path.join(destination, 'Cached');
    await fs.mkdir(cachedDir, { recursive: true });
    await fs.writeFile(path.join(cachedDir, 'cached.pdf'), 'cached');

    const folderBlocked = barrier();
    const cacheFinished = barrier();
    const releaseFolder = barrier();
    const events = [];
    const snapshots = [];
    const client = new MoodleClient({ baseUrl: host, sessionFile: path.join(root, 'unused-session.json') });
    client.init = () => assert.fail('Unexpected session setup');
    client.ensureAuthenticated = () => assert.fail('Unexpected real authentication');
    client.getCourseContents = async () => ({
      title: 'Course',
      sections: [{ number: 1, name: 'Week', activities: [
        { type: 'folder', name: 'Materials', link: folder },
        { type: 'resource', name: 'Cached', link: cached },
      ] }],
    });
    const response = (content, kind) => new Response(content, {
      headers: { 'content-type': kind, 'content-length': String(content.length) },
    });
    const entry = (url, name) => '<span class="fp-filename"><a href="' + url + '">' + name + '</a></span>';
    client.fetchWithAuth = async url => {
      if (url === folder) return response(entry(a, 'a.pdf') + entry(b, 'b.pdf'), 'text/html');
      if (url === a) return response('alpha', 'application/pdf');
      if (url === b) {
        folderBlocked.open();
        await releaseFolder.ready;
        return failSecond ? new Response(null, { status: 503 }) : response('beta', 'application/pdf');
      }
      if (url === cached) {
        await folderBlocked.ready;
        return response('cached', 'application/pdf');
      }
      assert.fail('Unexpected fixture URL: ' + url);
    };
    const job = client.downloadCourseMaterials('71', root, {
      concurrency: 2,
      onCourseFileCounts(counts) {
        snapshots.push({ counts: { ...counts }, completed: events.map(event => event.name) });
        if (observerThrows === 'sync') throw new Error('synthetic summary observer failure');
        if (observerThrows === 'async') return Promise.reject(new Error('synthetic async observer failure'));
      },
      onProgress(event) {
        events.push({ name: event.item.name, skipped: event.result?.[0]?.skipped });
        if (event.item.name === 'Cached') cacheFinished.open();
      },
    }).then(result => ({ result }), error => ({ error }));
    let watchdog;
    try {
      const ready = await Promise.race([
        cacheFinished.ready.then(() => true),
        job.then(() => false),
        new Promise(resolve => { watchdog = setTimeout(() => resolve(false), 3000); }),
      ]);
      assert.equal(ready, true, 'fixture did not establish a completed cache hit while folder was held');
      assert.deepEqual(events, [{ name: 'Cached', skipped: true }]);
      assert.deepEqual(snapshots, []);
      assert.equal(await fs.readFile(path.join(destination, 'Materials', 'a.pdf'), 'utf8'), 'alpha');
    } finally {
      clearTimeout(watchdog);
      folderBlocked.open();
      releaseFolder.open();
      await job;
    }
    const { result, error } = await job;
    assert.ifError(error);
    assert.deepEqual(events.map(e => e.name), ['Cached', 'Materials']);
    assert.deepEqual(JSON.parse(JSON.stringify(result)).items.map(row => row.module), ['Materials', 'Cached']);
    assert.equal(result.errors.length, failSecond ? 1 : 0);
    if (failSecond) assert.match(result.errors[0].error, /HTTP 503/);
    assert.deepEqual(snapshots, [{
      counts: { downloaded: failSecond ? 1 : 2, skipped: 1 },
      completed: ['Cached', 'Materials'],
    }]);
  });
}
