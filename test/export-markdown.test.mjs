import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const cli = fileURLToPath(new URL('../bin/vsuee.mjs', import.meta.url));
const clientUrl = new URL('../lib/moodle-client.mjs', import.meta.url).href;
const warning = 'Some assignment deadlines could not be loaded. This list may be incomplete.';
const mock = [
  'import { MoodleClient } from ' + JSON.stringify(clientUrl) + ';',
  "globalThis.fetch = async () => { throw Error('Unexpected network'); };",
  "const cases = { '42': { id: 42, fullname: 'Visible Course', viewurl: 'https://example.invalid/course/42' }, '43': { id: 43, fullname: 'Hidden Course', viewurl: 'https://example.invalid/course/43', hidden: true } };",
  'MoodleClient.prototype.init = async function () { this.baseUrl = "https://example.invalid"; };',
  'MoodleClient.prototype.getCourses = async ({ all } = {}) => all ? Object.values(cases) : [cases[42]];',
  "MoodleClient.prototype.getCourseContents = async id => ({ id, title: cases[id].fullname, url: cases[id].viewurl, sections: [] });",
  'MoodleClient.prototype.fetchWithAuth = async function (value) {',
  '  const url = new URL(value);',
  "  if (url.origin !== 'https://example.invalid' || url.pathname !== '/mod/assign/index.php') throw Error('Unexpected fixture route');",
  "  const id = url.searchParams.get('id');",
  "  if (!cases[id]) throw Error('Unexpected fixture course');",
  "  if ((process.env.CASE === 'partial' && id === '43') || process.env.CASE === 'refusal') return new Response('Synthetic refusal', { status: 503 });",
  "  if (process.env.CASE === 'logged-out') return new Response('<form><input name=\"logintoken\"></form>');",
  "  if (process.env.CASE === 'empty') return new Response('<table></table>');",
  "  const section = id === '43' ? '<td>Section X</td>' : '';",
  "  const name = id === '43' ? 'Hidden deadline' : 'Visible deadline';",
  "  const due = id === '43' ? '20 February 2027' : '7 February 2027';",
  "  return new Response('<table><tr>' + section + '<td><a href=\"/mod/assign/view.php?id=' + id + '\">' + name + '</a></td><td>' + due + '</td><td>Not submitted</td><td>No grade</td></tr></table>');",
  '};',
  'process.argv[1] = ' + JSON.stringify(cli) + ';',
  'await import(' + JSON.stringify(pathToFileURL(cli).href) + ');'
].join('\n');

function run(mode, args, file = false) {
  const dir = mkdtempSync(join(tmpdir(), 'vsuee-markdown-'));
  try {
    const preload = join(dir, 'mock.mjs');
    const out = join(dir, 'export.md');
    writeFileSync(preload, mock);
    const res = spawnSync(process.execPath, [preload, 'export', ...args, ...(file ? ['--out', out] : [])], {
      cwd: dir, env: { HOME: dir, TMPDIR: dir, CASE: mode }, encoding: 'utf8', timeout: 4000,
    });
    assert.ifError(res.error);
    assert.equal(res.status, 0, res.stderr);
    const md = file ? readFileSync(out, 'utf8') : res.stdout;
    assert.doesNotMatch(md, /Synthetic refusal|Session expired/);
    return md;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('scoped export keeps the due date when Section is absent', () => {
  const md = run('healthy', ['--course', '42']);
  assert.match(md, /Visible deadline \| 7 February 2027 \| Not submitted/);
  assert.ok(!md.includes(warning));
});
test('default catalog includes only the visible course and deadline', () => {
  const md = run('healthy', []);
  assert.match(md, /Visible deadline \| 7 February 2027/);
  assert.doesNotMatch(md, /Hidden Course|Hidden deadline/);
  assert.ok(!md.includes(warning));
});
test('all catalog includes both course deadlines once', () => {
  const md = run('healthy', ['--all']);
  assert.match(md, /Visible deadline \| 7 February 2027/);
  assert.match(md, /Hidden deadline \| 20 February 2027/);
  assert.equal(md.match(/Visible deadline/g)?.length, 1);
  assert.equal(md.match(/Hidden deadline/g)?.length, 1);
  assert.ok(!md.includes(warning));
});
test('partial catalog retains the healthy deadline and writes one notice', () => {
  const md = run('partial', ['--all'], true);
  assert.match(md, /Visible deadline \| 7 February 2027/);
  assert.match(md, /Hidden Course/);
  assert.doesNotMatch(md, /Hidden deadline/);
  assert.equal(md.split(warning).length - 1, 1);
});
test('refused and signed-out assignment reads give a notice in a scoped export', () => {
  for (const mode of ['refusal', 'logged-out']) {
    const md = run(mode, ['--course', '42']);
    assert.match(md, /Visible Course/);
    assert.ok(md.includes(warning));
    assert.doesNotMatch(md, /Visible deadline/);
  }
});
test('confirmed empty read does not show an incomplete notice', () => {
  const md = run('empty', ['--all'], true);
  assert.match(md, /Hidden Course/);
  assert.ok(!md.includes(warning));
  assert.doesNotMatch(md, /Visible deadline|Hidden deadline/);
});

test('hidden-course flag aliases retain both catalog deadlines', () => {
  const all = run('healthy', ['--all']);
  assert.equal(all.match(/Visible deadline \| 7 February 2027/g)?.length, 1);
  assert.equal(all.match(/Hidden deadline \| 20 February 2027/g)?.length, 1);
  assert.equal(run('healthy', ['-a']), all);
  assert.equal(run('healthy', ['--include-hidden']), all);
});

test('include-hidden does not change an explicitly selected course export', () => {
  const visible = run('healthy', ['--course', '42']);
  assert.match(visible, /Visible deadline \| 7 February 2027/);
  assert.doesNotMatch(visible, /Hidden deadline/);
  assert.equal(run('healthy', ['--course', '42', '--include-hidden']), visible);
});
