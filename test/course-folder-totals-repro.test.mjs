import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const child = String.raw`
import assert from 'node:assert/strict';
import { MoodleClient } from './lib/moodle-client.mjs';

const [mode, out, format] = process.argv.slice(1);
const host = 'https://moodle.invalid';
const folder = host + '/mod/folder/view.php?id=42';
const assignment = host + '/mod/assign/view.php?id=43';
const zip = host + '/mod/folder/download_folder.php?id=42';
const a = host + '/pluginfile.php/1/mod_folder/content/0/a.pdf';
const b = host + '/pluginfile.php/1/mod_folder/content/0/b.pdf';
const nested = host + '/pluginfile.php/1/mod_folder/content/0/subfolder';
const later = host + '/pluginfile.php/1/mod_folder/content/0/later.pdf';
const single = host + '/pluginfile.php/1/mod_resource/content/0/one.pdf';
const headerless = mode === 'late-hit' || mode === 'late-save' || mode === 'late-mixed';
const chunks = mode === 'late-save' ? ['al', 'phabets'] : ['al', 'pha'];
let pulls = 0;
let cancelled = false;
const fail = () => assert.fail('Unexpected real HTTP or authentication');
globalThis.fetch = fail;
MoodleClient.prototype.init = async function () { this.baseUrl = host; };
MoodleClient.prototype.ensureAuthenticated = fail;
MoodleClient.prototype.downloadModule = fail;
MoodleClient.prototype.getCourseContents = async id => {
  assert.equal(String(id), '71');
  return {
    title: 'Course',
    sections: [{ number: 1, name: 'Week', activities: [
      mode === 'assignment-collision'
        ? { type: 'assign', name: 'Task', id: '43' }
        : mode === 'single'
        ? { type: 'resource', name: 'One', link: single }
        : { type: 'folder', name: 'Materials', link: folder },
      ...(mode === 'empty-mixed' ? [{ type: 'resource', name: 'One', link: single }] : []),
    ] }],
  };
};
const body = (text, type, more = {}) => new Response(text, {
  headers: { 'content-type': type, ...more },
});
const entry = (url, label) => '<span class="fp-filename"><a href="' + url + '">' + label + '</a></span>';
MoodleClient.prototype.fetchWithAuth = async url => {
  if (url === assignment) return body('<h2>Task</h2><a href="' + folder + '">Handouts.pdf</a>', 'text/html');
  if (url === folder) {
    if (mode === 'empty' || mode === 'empty-mixed') {
      const reply = body('<div class="box generalbox pt-0 pb-3 foldertree"><div id="folder_tree0" class="filemanager"><ul><li><div class="fp-filename-icon"><span class="fp-icon"><img class="icon" src="/pix/f/folder.svg" alt=""></span><span class="fp-filename">.</span></div></li></ul></div></div>', 'text/html');
      Object.defineProperty(reply, 'url', { value: folder });
      return reply;
    }
    if (mode === 'nested') return body(entry(nested, 'Nested') + entry(later, 'later.pdf'), 'text/html');
    if (mode === 'nested-collision' || mode === 'assignment-collision') return body(entry(nested, 'Nested') + entry(a, 'dup.pdf') + entry(b, 'dup.pdf'), 'text/html');
    if (mode === 'collision') return body(entry(a, 'a.pdf') + entry(b, 'a.pdf') + entry(later, 'later.pdf'), 'text/html');
    if (mode === 'zip') return body('<a href="' + zip + '">Archive</a>', 'text/html');
    return body(entry(a, 'a.pdf') + (mode === 'seed' || (headerless && mode !== 'late-mixed') ? '' : entry(b, 'b.pdf')), 'text/html');
  }
  if (url === nested) return body(entry(a, 'a.pdf') + entry(b, 'b.pdf'), 'text/html');
  if (url === zip) return body('zip', 'application/zip', {
    'content-disposition': 'attachment; filename="materials.zip"',
  });
  if (url === b && mode === 'partial') return new Response(null, { status: 503 });
  if (url === a && headerless) {
    const reply = new Response(new ReadableStream({
      pull(controller) {
        if (pulls === chunks.length) controller.close();
        else controller.enqueue(new TextEncoder().encode(chunks[pulls]));
        pulls++;
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }), { headers: { 'content-type': 'application/pdf' } });
    assert.equal(reply.headers.get('content-length'), null);
    assert.equal(reply.headers.get('last-modified'), null);
    return reply;
  }
  if (url === a || url === b || url === single || url === later) {
    const payload = url === a ? 'alpha' : url === b ? 'beta' : url === later ? 'later' : mode === 'empty-mixed' ? '' : 'one';
    return body(payload, 'application/pdf', { 'content-length': String(payload.length) });
  }
  assert.fail('Unexpected fixture URL');
};
process.argv = [process.execPath, 'bin/vsuee.mjs', 'download', '71',
  '--quiet', '--dest', out, ...(mode === 'assignment-collision' ? ['--include-assign'] : []), ...(format === 'json' ? ['--json'] : [])];
if (headerless) {
  // The CLI calls main() without awaiting it, so importing is not completion.
  process.once('beforeExit', () => {
    assert.equal(pulls, chunks.length + 1, 'consume every chunk and EOF');
    assert.equal(cancelled, false, 'not a pre-stream cache hit');
  });
}
await import('./bin/vsuee.mjs');
`;

function run(root, mode, format = 'text') {
  const result = spawnSync(process.execPath,
    ['--input-type=module', '--eval', child, '--', mode, root, format], {
      cwd,
      encoding: 'utf8',
      timeout: 10_000,
      env: {
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        HOME: root,
        USERPROFILE: root,
        VSUEE_LIVE_TEST: '0',
      },
    });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  return result.stdout;
}

async function namesUnder(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const children = await Promise.all(entries.map(entry => entry.isDirectory()
    ? namesUnder(path.join(dir, entry.name))
    : [entry.name]));
  return children.flat().sort();
}

for (const [name, mode, seed, saved, skipped, failed, headline, names] of [
  ['two new files', 'folder', null, 2, 0, 0, 'Download completed', ['a.pdf', 'b.pdf']],
  ['one new and one cached', 'folder', 'seed', 1, 1, 0, 'Download completed', ['a.pdf', 'b.pdf']],
  ['both cached', 'folder', 'folder', 0, 2, 0, 'Download completed', ['a.pdf', 'b.pdf']],
  ['one saved before a refusal', 'partial', null, 1, 0, 1, 'Download incomplete', ['a.pdf']],
  ['one ZIP archive', 'zip', null, 1, 0, 0, 'Download completed', ['materials.zip']],
  ['one ordinary resource', 'single', null, 1, 0, 0, 'Download completed', ['one.pdf']],
]) {
  test('course download reports ' + name, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-course-files-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    if (seed) run(root, seed);
    const stdout = run(root, mode);
    assert.deepEqual(await namesUnder(path.join(root, 'Course')), names);
    assert.ok(stdout.includes(headline + ' for "Course"'), stdout);
    assert.match(stdout, new RegExp('^Downloaded:\\s+' + saved + ' files?$', 'm'));
    if (skipped) {
      assert.match(stdout, new RegExp('^Skipped:\\s+' + skipped + ' identical files?', 'm'));
    } else {
      assert.doesNotMatch(stdout, /^Skipped:/m);
    }
    if (failed) {
      assert.match(stdout, /^Failed items:\s+1$/m);
      assert.match(stdout, /HTTP 503/);
    } else {
      assert.doesNotMatch(stdout, /^Failed items:/m);
    }
  });
}

for (const [name, mode, seed, downloaded, skipped, partial] of [
  ['two new', 'folder', null, 1, 0, false],
  ['mixed', 'folder', 'seed', 1, 0, false],
  ['cached', 'folder', 'folder', 0, 1, false],
  ['partial refusal', 'partial', null, 0, 0, true],
]) {
  test('course folder retains the existing JSON contract: ' + name, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-course-json-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    if (seed) run(root, seed);
    const result = JSON.parse(run(root, mode, 'json'));
    const destination = path.join(root, 'Course');
    const folder = path.join(destination, '1_Week', 'Materials');
    const record = { module: 'Materials', section: 'Week' };
    const item = partial
      ? {
          ...record,
          error: 'Failed to download resource from https://moodle.invalid/pluginfile.php/1/mod_folder/content/0/b.pdf (HTTP 503)',
        }
      : { ...record, path: folder, size: 9, skipped: Boolean(skipped) };
    assert.deepEqual(result, {
      course: 'Course', destination, downloadCount: downloaded, skippedCount: skipped,
      errors: partial ? [item] : [], items: [item],
    });
    assert.deepEqual(await namesUnder(folder), partial ? ['a.pdf'] : ['a.pdf', 'b.pdf']);
  });
}

for (const hit of [true, false]) {
  test('headerless folder leaf is counted after streaming: ' + (hit ? 'cache hit' : 'replacement'), async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-course-late-cache-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    run(root, 'seed');
    const folder = path.join(root, 'Course', '1_Week', 'Materials');
    const file = path.join(folder, 'a.pdf');
    const old = new Date('2020-01-01T00:00:00Z');
    await fs.utimes(file, old, old);
    const cached = await fs.readFile(file, 'utf8');
    assert.equal(cached, 'alpha');
    const oldMtime = (await fs.stat(file)).mtimeMs;
    const stdout = run(root, hit ? 'late-hit' : 'late-save');
    assert.deepEqual(await fs.readdir(folder), ['a.pdf']);
    assert.equal(await fs.readFile(file, 'utf8'), hit ? cached : 'alphabets');
    if (hit) assert.equal((await fs.stat(file)).mtimeMs, oldMtime);
    assert.match(stdout, /^Download completed for "Course"/m);
    assert.doesNotMatch(stdout, /^Failed items:/m);
    if (hit) {
      assert.match(stdout, /^Downloaded:\s+0 files$/m);
      assert.match(stdout, /^Skipped:\s+1 identical files?\b/m);
    } else {
      assert.match(stdout, /^Downloaded:\s+1 files?$/m);
      assert.doesNotMatch(stdout, /^Skipped:/m);
    }
  });
}

test('course summary keeps the late cache hit beside a newly saved folder leaf', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-course-late-mixed-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  run(root, 'seed');
  const folder = path.join(root, 'Course', '1_Week', 'Materials');
  const cached = path.join(folder, 'a.pdf');
  const old = new Date('2020-01-01T00:00:00Z');
  await fs.utimes(cached, old, old);
  const oldMtime = (await fs.stat(cached)).mtimeMs;
  const stdout = run(root, 'late-mixed');
  assert.deepEqual(await fs.readdir(folder).then(names => names.sort()), ['a.pdf', 'b.pdf']);
  assert.equal(await fs.readFile(cached, 'utf8'), 'alpha');
  assert.equal((await fs.stat(cached)).mtimeMs, oldMtime);
  assert.equal(await fs.readFile(path.join(folder, 'b.pdf'), 'utf8'), 'beta');
  assert.match(stdout, /^Download completed for "Course"/m);
  assert.match(stdout, /^Downloaded:\s+1 files?$/m);
  assert.match(stdout, /^Skipped:\s+1 identical files?\b/m);
  assert.doesNotMatch(stdout, /^Failed items:/m);
});

test('nested HTML wrappers do not add to the leaf tally', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-course-nested-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const stdout = run(root, 'nested');
  const dir = path.join(root, 'Course', '1_Week', 'Materials');
  assert.deepEqual(await namesUnder(dir), ['a.pdf', 'b.pdf', 'later.pdf']);
  assert.equal(await fs.readFile(path.join(dir, 'Nested', 'a.pdf'), 'utf8'), 'alpha');
  assert.match(stdout, /^Downloaded:\s+3 files$/m);
  assert.doesNotMatch(stdout, /^Skipped:|^Failed items:/m);
});

for (const mode of ['empty', 'empty-mixed']) {
  test('empty directory is not a file: ' + mode, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-course-empty-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const stdout = run(root, mode);
    const course = path.join(root, 'Course');
    const dir = path.join(course, '1_Week', 'Materials');
    assert.deepEqual(await fs.readdir(dir), []);
    assert.match(stdout, /^Download completed for "Course"$/m);
    assert.match(stdout, /^Saved to:/m);
    assert.doesNotMatch(stdout, /^Skipped:|^Failed items:/m);
    if (mode === 'empty-mixed') {
      assert.match(stdout, /^Downloaded:\s+1 files$/m);
      assert.equal((await fs.stat(path.join(course, '1_Week', 'One', 'one.pdf'))).size, 0);
    } else {
      assert.match(stdout, /^Downloaded:\s+0 files$/m);
    }
  });
}

for (const [mode, savedCount, names] of [
  ['collision', 2, ['a.pdf', 'later.pdf']],
  ['nested-collision', 3, ['a.pdf', 'b.pdf', 'dup.pdf']],
  ['assignment-collision', 3, ['a.pdf', 'b.pdf', 'dup.pdf']],
]) {
  test(mode + ' reports one accurate human tally and keeps legacy JSON', async t => {
    const check = async format => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-course-collision-'));
      t.after(() => fs.rm(root, { recursive: true, force: true }));
      const stdout = run(root, mode, format);
      const course = path.join(root, 'Course');
      const dir = mode === 'assignment-collision'
        ? path.join(course, '1_Week', 'assignments', 'Task', 'Handouts.pdf')
        : path.join(course, '1_Week', 'Materials');
      assert.deepEqual(await namesUnder(dir), names);
      const nested = mode !== 'collision';
      assert.equal(await fs.readFile(path.join(dir, nested ? 'dup.pdf' : 'a.pdf'), 'utf8'), 'alpha');
      assert.equal(await fs.readFile(path.join(dir, nested ? 'Nested/b.pdf' : 'later.pdf'), 'utf8'), nested ? 'beta' : 'later');
      return { stdout, course };
    };
    const { stdout } = await check('text');
    assert.match(stdout, /^Download incomplete for "Course"$/m);
    assert.deepEqual(stdout.split(/\r?\n/).filter(line => /^(Downloaded|Skipped):/.test(line)),
      ['Downloaded:   ' + savedCount + ' files']);
    assert.match(stdout, /^Failed items:\s+1$/m);
    assert.match(stdout, /Two folder files share an output name\. Kept the first file\./);
    assert.doesNotMatch(stdout, /new file\(s\) saved/);
    const json = await check('json');
    const result = JSON.parse(json.stdout);
    const error = 'Two folder files share an output name. Kept the first file; 2 new file(s) saved. Open the folder in Moodle and save the conflicting files under different names.';
    const item = mode === 'assignment-collision'
      ? { module: 'Task (Attachment: Handouts.pdf)', section: 'Week', skipped: false, error }
      : { module: 'Materials', section: 'Week', error };
    assert.deepEqual(result, {
      course: 'Course', destination: json.course, downloadCount: 0, skippedCount: 0,
      errors: [item], items: [item],
    });
  });
}
