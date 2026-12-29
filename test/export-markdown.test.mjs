import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MoodleClient } from '../lib/moodle-client.mjs';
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
  "if (process.env.CASE === 'markdown-labels') Object.assign(cases[42], {\"fullname\":\"Proof ] by **cases**\",\"shortname\":\"CS_101\\n## Injected code\"});",
  'MoodleClient.prototype.init = async function () { this.baseUrl = "https://example.invalid"; };',
  "const catalogCases = ['catalog-refused', 'catalog-login', 'catalog-authoritative-empty', 'catalog-unknown', 'catalog-invalid-id', 'catalog-fallback-hidden', 'catalog-bad-date', 'catalog-null-record', 'catalog-filter-hidden', 'catalog-primitive'];",
  "if (!catalogCases.includes(process.env.CASE)) MoodleClient.prototype.getCourses = async ({ all } = {}) => all ? Object.values(cases) : [cases[42]];",
  "MoodleClient.prototype.callAjax = async () => { if (process.env.CASE === 'catalog-authoritative-empty') return { courses: [] }; if (process.env.CASE === 'catalog-invalid-id') return { courses: [{id:42,fullname:'Visible Course'}, {fullname:'Unverified Course'}] }; if (process.env.CASE === 'catalog-bad-date') return { courses: [{id:42,fullname:'Visible Course'}, {id:43,fullname:'Hidden Course',enddate:'bad'}] }; if (process.env.CASE === 'catalog-null-record') return { courses: [{id:42,fullname:'Visible Course'}, null] }; if (process.env.CASE === 'catalog-filter-hidden') return { courses: [{id:42,fullname:'Visible Course'}, {id:43,fullname:'Hidden Course',hidden:true}] }; if (process.env.CASE === 'catalog-primitive') return { courses: [{id:[42],fullname:'Array ID'}, {id:{toString:null},fullname:'Object ID'}, {id:42,fullname:'Visible Course'}] }; throw Error('Offline synthetic catalog'); };",
  "MoodleClient.prototype.getCourseContents = async id => ({ id, title: cases[id].fullname, url: cases[id].viewurl, sections: process.env.CASE === 'markdown-labels' ? [{\"number\":1,\"name\":\"Week [one]\\r\\n# Injected section\",\"hidden\":true,\"summary\":\"Summary <tag> &entity; {x} ! | $5\",\"activities\":[{\"name\":\"Lecture 1\\n## Injected activity\",\"type\":\"resource\",\"fileType\":\"pdf\",\"completed\":true,\"description\":\"Note `literal` \\\\path\\n# Injected note\",\"availability\":\"Until *Friday*\\r\\n## Injected limit\",\"link\":\"https://example.invalid/resource\"}]}] : [] });",
  "if (process.env.CASE === 'markdown-block-summaries') MoodleClient.prototype.getCourseContents = async id => ({ id, title: cases[id].fullname, url: cases[id].viewurl, sections: [{\"number\":1,\"name\":\"Synthetic section 1\",\"summary\":\"---\",\"activities\":[]},{\"number\":2,\"name\":\"Synthetic section 2\",\"summary\":\"- item\",\"activities\":[]},{\"number\":3,\"name\":\"Synthetic section 3\",\"summary\":\"+ item\",\"activities\":[]},{\"number\":4,\"name\":\"Synthetic section 4\",\"summary\":\"1. item\",\"activities\":[]},{\"number\":5,\"name\":\"Synthetic section 5\",\"summary\":\"2) item\",\"activities\":[]},{\"number\":6,\"name\":\"Synthetic section 6\",\"summary\":\"- - -\",\"activities\":[]},{\"number\":7,\"name\":\"Synthetic section 7\",\"summary\":\"    ---\",\"activities\":[]},{\"number\":8,\"name\":\"Synthetic section 8\",\"summary\":\"A - B + C. D\",\"activities\":[]},{\"number\":9,\"name\":\"Synthetic section 9\",\"summary\":\"-5°C\",\"activities\":[]},{\"number\":10,\"name\":\"Synthetic section 10\",\"summary\":\"1.25\",\"activities\":[]}] });",
  'MoodleClient.prototype.fetchWithAuth = async function (value) {',
  '  const url = new URL(value);',
  "  if (url.pathname === '/my/') { const mode = process.env.CASE; if (mode === 'catalog-refused') return new Response('Synthetic refusal', { status: 503 }); if (mode === 'catalog-login') return new Response('<form><input name=\"logintoken\"></form>'); if (mode === 'catalog-fallback-hidden') return new Response('<template><a href=\"/course/view.php?id=43\">Hidden fallback course</a></template>'); if (mode === 'catalog-authoritative-empty') return new Response('<a href=\"/course/view.php?id=43\">Hidden fallback course</a>'); if (mode === 'catalog-unknown') return new Response('<body>Unknown catalog layout</body>'); }",
  "  if (url.origin !== 'https://example.invalid' || url.pathname !== '/mod/assign/index.php') throw Error('Unexpected fixture route');",
  "  const id = url.searchParams.get('id');",
  "  if (!cases[id]) throw Error('Unexpected fixture course');",
  "  if ((process.env.CASE === 'partial' && id === '43') || process.env.CASE === 'refusal') return new Response('Synthetic refusal', { status: 503 });",
  "  if (process.env.CASE === 'logged-out') return new Response('<form><input name=\"logintoken\"></form>');",
  "  const phrase = 'There are no Assignments in this course';",
  "  const notice = '<div class=\"alert alert-danger alert-dismissible\" role=\"alert\">' + phrase + '<button type=\"button\" class=\"btn-close\" data-dismiss=\"alert\"><span aria-hidden=\"true\">&times;</span><span class=\"sr-only\">Dismiss</span></button></div>';",
  "  const index = content => '<body id=\"page-mod-assign-index\">' + content + '</body>';",
  "  const inertRow = '<tr><td><a href=\"/mod/assign/view.php?id=99\">Invisible deadline</a></td><td>Never</td></tr>';",
  "  const pages = { empty: index(notice), unknown: '<body>Unexpected format</body>', generic: index('<table></table>'), 'wrong-page': '<body data-id=\"page-mod-assign-index\" id=\"different-page\">' + notice + '</body>', script: index('<script>' + notice + '</script>'), comment: index('<!-- ' + notice + ' -->'), template: index('<template>' + notice + '</template>'), 'global-phrase': index('<h3>' + phrase + '</h3>'), 'wrong-route': index(notice), 'wrong-origin': index(notice) };",
  "  Object.assign(pages, { 'comment-row': index('<table><!--' + inertRow + '--></table>'), 'template-row': index('<template><table>' + inertRow + '</table></template>'), 'hidden-row': index('<table>' + inertRow.replace('<tr>', '<tr hidden=\"false\">') + '</table>'), 'hidden-ancestor': index('<div aria-hidden=\"true\"><div>' + notice + '</div></div>'), 'hidden-notice': index(notice.replace('<div ', '<div hidden ')) });",
  "  const emptyTable = (section = '') => '<table class=\"generaltable\"><thead><tr>' + (section ? '<th scope=\"col\">' + section + '</th>' : '') + ['Assignments', 'Due date', 'Submission', 'Grade'].map((h, i) => '<th class=\"header c' + i + '\" style=\"text-align:left;\" scope=\"col\">' + h + '</th>').join('\\n') + '</tr></thead><tbody class=\"empty\"><tr><td colspan=\"' + (section ? 5 : 4) + '\"></td></tr></tbody></table>';",
  "  const stock = emptyTable();",
  "  Object.assign(pages, { 'stock-empty-table': index(stock + '<table><tr><td>Other table</td></tr></table>'), 'stock-empty-section-table': index(emptyTable('Week')), 'table-wrong-heading': index(stock.replace('Submission', 'Status')), 'table-wrong-order': index(stock.replace('Due date', 'TEMP').replace('Submission', 'Due date').replace('TEMP', 'Submission')), 'table-wrong-colspan': index(emptyTable('Week').replace('colspan=\"5\"', 'colspan=\"4\"')), 'table-nonempty-cell': index(stock.replace('</td>', 'Unexpected data</td>')), 'table-extra-row': index(stock.replace('</tbody>', '<tr><td>Unexpected data</td></tr></tbody>')), 'table-hidden-ancestor': index('<div hidden>' + stock + '</div>'), 'table-wrong-class': index(stock.replace('generaltable', 'nongeneraltable')), 'table-missing-empty-class': index(stock.replace(' class=\"empty\"', '')), 'table-duplicate': index(stock + stock), 'table-wrong-origin': index(stock), 'table-wrong-course': index(stock) });",
  "  const page = process.env.CASE === 'partial-format' && id === '43' ? pages.unknown : pages[process.env.CASE];",
  "  if (page) { const response = new Response(page); const responseUrl = ['wrong-route', 'table-wrong-course'].includes(process.env.CASE) ? new URL('?id=999', url).href : ['wrong-origin', 'table-wrong-origin'].includes(process.env.CASE) ? 'https://other.invalid' + url.pathname + url.search : url.href; Object.defineProperty(response, 'url', { value: responseUrl }); return response; }",
  "  const section = id === '43' ? '<td>Section X</td>' : '';",
  "  const name = id === '43' ? 'Hidden deadline' : 'Visible deadline';",
  "  const due = id === '43' ? '20 February 2027' : '7 February 2027';",
  "  const inertRows = process.env.CASE === 'mixed-inert' ? '<!--' + inertRow + '--><template><script>\"</template>\";</script><template>' + inertRow + '</template></template><div hidden><template>' + inertRow + '</template></div>' + inertRow.replace('<tr>', '<tr aria-hidden=\"true\">') : '';",
  "  const sampleTitle = process.env.CASE === 'quoted-examples' ? ' title=\"Displayed text: <script> and <!--\"' : '';",
  "  const hideDue = process.env.CASE === 'hidden-due-cell';",
  "  const dataRows = inertRows + '<tr>' + section + '<td><a' + sampleTitle + ' href=\"/mod/assign/view.php?id=' + id + '\">' + name + '</a></td><td' + (hideDue ? ' hidden' : '') + '>' + due + '</td><td>Not submitted</td><td>' + (hideDue ? 'Pending grade' : 'No grade') + '</td></tr>';",
  "  const row = (id, href, detail) => '<tr><td><a ' + href + '>Task ' + id + '</a></td>' + detail + '</tr>';",
  "  const full = '<td>March 10</td><td>Submitted</td><td>Pending grade</td>';",
  "  const list = { 'nested-hidden': row(42, 'href=\"/mod/assign/view.php?id=42\"', '<td><span hidden>Private date</span></td><td><span aria-hidden=\"true\">Private status</span></td><td><span hidden>Private grade</span></td>'), 'missing-cell': row(77, 'href=\"/mod/assign/view.php?id=77\"', '<td>Submitted</td><td>Pending grade</td>'), 'attribute-only': row(77, 'data-href=\"/mod/assign/view.php?id=77\"', full), 'unsupported-link': row(77, 'href=\"/mod/assign/view.php?id=77&amp;lang=en\"', full) };",
  "  const canonicalLink = 'href=\"/mod/assign/view.php?id=77\"';",
  "  const healthy = row(42, 'href=\"/mod/assign/view.php?id=42\"', full);",
  "  const headers = columns => '<thead><tr>' + columns.map(value => '<th>' + value + '</th>').join('') + '</tr></thead>';",
  "  const definition = ['Assignments', 'Due date', 'Submission', 'Grade'];",
  "  const misplaced = row(77, canonicalLink, '<th>March 10</th><td>Submitted</td><td>Pending grade</td><td>Comment</td>');",
  "  const table = (columns, rows) => '<table>' + headers(columns) + '<tbody>' + rows + '</tbody></table>';",
  "  const layout = { 'swapped-heading': table(definition, healthy) + table(['Assignments', 'Submission', 'Due date', 'Grade'], row(77, canonicalLink, full)), 'optional-row-end': table(definition, row(77, canonicalLink, full).replace('</tr>', '') + healthy), 'unterminated-link': table(definition, healthy + row(77, canonicalLink, full).replace('</a>', '')), 'missing-link': table(definition, healthy + row(77, '', full)), 'bad-heading-cell': table(definition, healthy + misplaced), 'hidden-merged-cell': table(definition, healthy + row(77, canonicalLink, full.replace('<td>', '<td hidden colspan=\"2\">'))), 'whitespace-important': table(definition, healthy + row(77, canonicalLink, '<td><span style=\"display:none ! important\">Private date</span></td><td>Submitted</td><td>Pending grade</td>')), 'markdown-fields': table(definition, healthy + row(77, canonicalLink, '<td>&nbsp;</td><td>Submitted | review\\n pending</td><td>Pending grade</td>')), 'inline-hidden': table(definition, healthy + row(77, canonicalLink, full).replace('<tr>', '<tr style=\"display: /* comment */ none !important; color: blue\">')) };",
  "  Object.assign(layout, { 'bare-swapped-heading': table(definition, healthy) + table(['Assignments', 'Submission', 'Due date', 'Grade'], row(77, canonicalLink, full)).replace('<thead>', '').replace('</thead>', ''), 'wrong-section-width': table(definition, healthy + row(77, canonicalLink, full).replace('<tr>', '<tr><td>Fake Section</td>')), 'headed-no-links': table(definition, healthy) + table(definition, row(77, '', full)), 'implicit-hidden-cell-end': table(definition, healthy + row(77, canonicalLink, '<td hidden>Private date<td>Submitted</td><td>Pending grade</td>')), 'entity-hidden-break': table(definition, healthy + row(77, canonicalLink, '<td><span aria-hidden=\"&#116;rue\">Private date</span></td><td>Submitted</td><td>Pending grade</td>') + row(78, 'href=\"/mod/assign/view.php?id=78\"', '<td>May 10<br>12:00 PM</td><td>Submitted</td><td>Pending grade</td>')) });",
  "  Object.assign(layout, { 'prefixed-header': table(definition, healthy) + table(['Assignments', 'Submission', 'Due date', 'Grade'], row(77, canonicalLink, full)).replace('<thead>', '<caption>Assignments</caption><!-- notes -->').replace('</thead>', ''), 'nested-withheld': table(definition, healthy + row(77, canonicalLink, '<td hidden><table>' + row(78, 'href=\"/mod/assign/view.php?id=78\"', '<td>Private date</td><td>Private status</td><td>Private grade</td>') + '</table></td><td>Submitted</td><td>Pending grade</td>')), 'hidden-row-end': table(definition, row(77, canonicalLink, full).replace('<tr>', '<tr hidden>').replace('</tr>', '') + healthy), 'unsafe-assignment-id': table(definition, healthy + row(77, 'href=\"/mod/assign/view.php?id=9007199254740993\"', full)) });",
  "  Object.assign(layout, { 'hidden-head': table(definition, healthy) + table(['Assignments', 'Submission', 'Due date', 'Grade'], row(77, canonicalLink, full)).replace('<thead>', '<thead hidden>'), 'divider-before-bare-head': table(definition, healthy) + table(['Assignments', 'Submission', 'Due date', 'Grade'], row(77, canonicalLink, full)).replace('<thead>', '<tr><td colspan=\"4\">Week divider</td></tr>').replace('</thead>', ''), 'headerless': table(definition, healthy) + '<table>' + row(77, canonicalLink, full) + '</table>' });",
  "  layout['conflicting-duplicates'] = table(definition, healthy + row(77, canonicalLink, full) + row(77, canonicalLink, full.replace('March 10', 'April 19')));",
  "  layout['stock-divider'] = table(['Week', ...definition], healthy.replace('<tr>', '<tr><td>Week 1</td>') + '<td colspan=\"5\"><div class=\"tabledivider\"></div></td>' + row(77, canonicalLink, full).replace('<tr>', '<tr><td>Week 2</td>'));",
  "  layout['hidden-body-implicit-end'] = table(definition, healthy) + '<table>' + headers(definition) + '<tbody hidden>' + row(77, canonicalLink, full) + '<tbody>' + row(78, 'href=\"/mod/assign/view.php?id=78\"', full) + '</tbody></table>';",
  "  const row78 = row(78, 'href=\"/mod/assign/view.php?id=78\"', full);",
  "  Object.assign(layout, { 'multi-heading': table(definition, healthy) + table(definition, row(77, canonicalLink, full)).replace('</thead>', '<tr><td>Alternate submission column</td></tr></thead>'), 'mixed-heading': table(definition, healthy) + table(definition, row(77, canonicalLink, full)).replace('</th><th>Due date', '</th><td>Alternate column</td><th>Due date'), 'nested-unverified': table(definition, healthy + '<tr><td colspan=\"4\"><table>' + row(77, canonicalLink, full) + '</table></td></tr>' + row78), 'missing-cell-end': table(definition, healthy + row(77, canonicalLink, full.replace('</td><td>Submitted', '<td>Submitted') + '<td>Unrelated</td>') + row78), 'implicit-hidden-header': table(definition, healthy) + table(definition, row(77, canonicalLink, full)).replace('<th>Grade</th>', '<th hidden>Grade') + table(definition, row78), 'relative-unsupported': table(definition, healthy) + table(['Assignments', 'Submission', 'Due date', 'Grade'], row(77, 'href=\"view.php?id=77\"', full)) });",
  "  const bodyHeading = '<tr><th>Assignments</th><th>Submission</th><th>Due date</th><th>Grade</th></tr>';",
  "  const wrong = row(77, canonicalLink, '<td>Submitted</td><td>April 4</td><td>Pending grade</td>');",
  "  layout['body-heading'] = table(definition, healthy + bodyHeading + wrong) + table(definition, row78);",
  "  layout['semantic-body-heading'] = table(definition, healthy + bodyHeading.replaceAll('<th>', '<td role=\"columnheader\">').replaceAll('</th>', '</td>') + wrong) + table(definition, row78);",
  "  layout['content-not-blank'] = table(definition, healthy + row(77, canonicalLink, '<td><img alt=\"Private label\" src=\"date.png\"></td><td><input value=\"Private value\"></td><td><time datetime=\"2027-04-10\"></time></td>'));",
  "  layout['cross-course-module'] = table(definition, id === '43' ? healthy + row(43, 'href=\"/mod/assign/view.php?id=43\"', full) : healthy);",
  "  layout['unrelated-link'] = table(definition, healthy) + '<table><tr><td><a href=\"/mod/forum/view.php?id=90\">Forum</a></td></tr></table>';",
  "  layout['explicit-cross-headers'] = table(definition, healthy + row(77, canonicalLink, '<td headers=\"submission\">Submitted</td><td headers=\"duedate\">April 4</td><td>Pending grade</td>'));",
  "  layout['textarea-date'] = table(definition, healthy + row(77, canonicalLink, '<td><textarea readonly>Private date</textarea></td><td>Submitted</td><td>Pending</td>') + row(78, 'href=\"/mod/assign/view.php?id=78\"', '<td><textarea hidden>Private hidden date</textarea></td><td>Submitted</td><td>Pending</td>'));",
  "  layout['ambiguous-across-courses'] = table(definition, id === '43' ? healthy + row(43, 'href=\"/mod/assign/view.php?id=43\"', full) : healthy + row(42, 'href=\"/mod/assign/view.php?id=42\"', full.replace('March 10','April 19')) + row78);",
  "  layout['semantic-date-controls'] = table(definition, healthy + row(77, canonicalLink, '<td><iframe src=\"about:blank\"></iframe></td><td><embed src=\"example.invalid\"></td><td><i role=\"img\" aria-label=\"Private label\"></i></td>'));",
  "  layout['control-descendants'] = table(definition, healthy + row(77, canonicalLink, '<td><select><option>Private wrong</option><option selected>Private selected</option></select></td><td><object><span>Private fallback</span></object></td><td><video>Private video</video></td>') + row(78, 'href=\"/mod/assign/view.php?id=78\"', '<td><time>April 1</time></td><td><svg></svg>Submitted</td><td>0</td>'));",
  "  layout['cell-label'] = table(definition, healthy + row(77, canonicalLink, '<td aria-label=\"Private date\">&nbsp;</td><td><i hidden>Private icon</i><input value=\"Private option\"></td><td title=\"Private tooltip\"></td>'));",
  "  layout['foreign-self-close'] = table(definition, healthy + row(77, canonicalLink, '<td><svg aria-label=\"Private date\"/></td><td>Submitted</td><td>Pending grade</td>') + row(78, 'href=\"/mod/assign/view.php?id=78\"', '<td><svg aria-hidden=\"true\"/>April 19</td><td>Submitted</td><td>Pending grade</td>'));",
  "  layout['bad-empty-sibling'] = table(definition, healthy) + stock.replace('colspan=\"4\"', 'colspan=\"3\"');",
  "  layout['good-empty-sibling'] = table(definition, healthy) + stock;",
  "  const unframed = row(77, canonicalLink, full).replace('<tr>', '').replace('</tr>', '');",
  "  layout['body-missing-row'] = table(definition, healthy) + table(definition, '') + table(definition, row78);",
  "  layout['unframed-sibling'] = table(definition, healthy + unframed + row78);",
  "  layout['hidden-header-icon'] = table(definition, healthy) + table(definition, row78).replace('>Assignments</th>', '><svg aria-hidden=\"true\"/>Assignments</th>');",
  "  const extra = list[process.env.CASE];",
  "  const body = layout[process.env.CASE] ?? (extra ? table(definition, (process.env.CASE === 'nested-hidden' ? '' : healthy) + extra) : table(id === '43' ? ['Week', ...definition] : definition, dataRows));",
  "  const authenticated = process.env.CASE === 'wrong-page-type' ? '<body id=\"page-mod-forum-index\" class=\"course-42\">' + body + '</body>' : process.env.CASE === 'encoded-body-course' ? '<body id=\"page-mod-assign-index\" class=\"course-&#57;&#57;\">' + body + '</body>' : process.env.CASE === 'wrong-body-course' ? '<body id=\"page-mod-assign-index\" class=\"course-99\">' + body + '</body>' : body;",
  "  const response = new Response(authenticated);",

  "  const responseUrl = process.env.CASE === 'populated-wrong-course' ? new URL('?id=999', url).href : process.env.CASE === 'populated-wrong-origin' ? 'https://other.invalid' + url.pathname + url.search : url.href;",
  "  Object.defineProperty(response, 'url', { value: responseUrl });",
  "  return response;",
  '};',
  'process.argv[1] = ' + JSON.stringify(cli) + ';',
  'await import(' + JSON.stringify(pathToFileURL(cli).href) + ');'
].join('\n');

function run(mode, args, file = false, invalid = false) {
  const dir = mkdtempSync(join(tmpdir(), 'vsuee-markdown-'));
  try {
    const preload = join(dir, 'mock.mjs');
    const out = join(dir, 'export.md');
    writeFileSync(preload, mock);
    const res = spawnSync(process.execPath, [preload, 'export', ...args, ...(file ? ['--out', out] : [])], {
      cwd: dir, env: { HOME: dir, TMPDIR: dir, CASE: mode }, encoding: 'utf8', timeout: 4000,
    });
    assert.ifError(res.error);
    if (invalid) {
      assert.equal(res.status, 1);
      assert.match(res.stderr, /Course ID must be a positive integer|Specify one course ID|Specify an export file/);
      assert.doesNotMatch(res.stdout, /deadline|Course/);
      assert.throws(() => readFileSync(out, 'utf8'), { code: 'ENOENT' });
      return '';
    }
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
test('scoped export keeps multiline Markdown labels literal', () => {
  const md = run('markdown-labels', ['--course', '42']);
  const file = run('markdown-labels', ['--course', '42'], true);
  assert.equal(file.trimEnd(), md.trimEnd());
  const lines = md.split(/\r?\n/);
  assert.ok(lines.includes("# Proof \\] by \\*\\*cases\\*\\* (ID: 42)"));
  assert.ok(lines.includes("Portal Link: [Proof \\] by \\*\\*cases\\*\\*](https://example.invalid/course/42)"));
  assert.ok(lines.includes("## Section 1: Week \\[one\\] \\# Injected section *(Hidden)*"));
  assert.ok(lines.includes("> Summary \\<tag\\> \\&entity; \\{x\\} \\! \\| \\$5"));
  assert.ok(lines.includes("- [x] **[RESOURCE:PDF]** Lecture 1 \\#\\# Injected activity ([Link](https://example.invalid/resource))"));
  assert.ok(lines.includes("  - *Note:* Note \\`literal\\` \\\\path \\# Injected note"));
  assert.ok(lines.includes("  - *Restriction:* Until \\*Friday\\* \\#\\# Injected limit"));
  assert.doesNotMatch(md, /^#{1,6} Injected/m);
  assert.match(md, /Visible deadline \| 7 February 2027 \| Not submitted/);
  assert.ok(!md.includes(warning));
});
test('scoped export keeps block-like section summaries as literal text', () => {
  const md = run('markdown-block-summaries', ['--course', '42']);
  const expected = ["> \\---","> \\- item","> \\+ item","> 1\\. item","> 2\\) item","> \\- - -","> \\---","> A - B + C. D","> -5°C","> 1.25"];
  const lines = md.split(/\r?\n/);
  assert.deepEqual(lines.filter(line => line.startsWith('> ')), expected);
  for (let n = 1; n <= expected.length; n++) {
    assert.ok(lines.includes('## Section ' + n + ': Synthetic section ' + n));
  }
  assert.match(md, /Visible deadline \| 7 February 2027 \| Not submitted/);
  assert.ok(!md.includes(warning));
});
test('catalog export keeps multiline Markdown labels and codes literal', () => {
  const md = run('markdown-labels', []);
  const lines = md.split(/\r?\n/);
  assert.ok(lines.includes("### [Proof \\] by \\*\\*cases\\*\\*](https://example.invalid/course/42)"));
  assert.ok(lines.includes("- **Code:** CS\\_101 \\#\\# Injected code"));
  assert.doesNotMatch(md, /^#{1,6} Injected/m);
  assert.match(md, /Visible deadline \| 7 February 2027/);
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
test('unrecognized successful response produces the sanitized notice', () => {
  for (const mode of ['unknown', 'generic', 'wrong-page', 'script', 'comment', 'template', 'global-phrase', 'wrong-route', 'wrong-origin']) {
    const md = run(mode, ['--course', '42']);
    assert.match(md, /Visible Course/);
    assert.equal(md.split(warning).length - 1, 1, mode);
    assert.doesNotMatch(md, /Unexpected format|There are no Assignments in this course|Unable to verify/);
  }
});
test('unrecognized catalog course preserves a successful deadline', () => {
  const md = run('partial-format', ['--all']);
  assert.match(md, /Visible deadline \| 7 February 2027/);
  assert.doesNotMatch(md, /Hidden deadline|Unexpected format/);
  assert.equal(md.split(warning).length - 1, 1);
});
test('export does not infer completeness from hidden notices or inert rows', () => {
  for (const mode of ['comment-row', 'template-row', 'hidden-row', 'hidden-ancestor', 'hidden-notice']) {
    const md = run(mode, ['--course', '42']);
    assert.equal(md.split(warning).length - 1, 1, mode);
    assert.doesNotMatch(md, /Invisible deadline|There are no Assignments/);
  }
  const md = run('mixed-inert', ['--course', '42']);
  assert.match(md, /Visible deadline \| 7 February 2027/);
  assert.doesNotMatch(md, /Invisible deadline/);
  assert.ok(!md.includes(warning));
});
test('recognizes the stock empty assignment index table with and without a section heading', () => {
  for (const mode of ['stock-empty-table', 'stock-empty-section-table']) {
    const md = run(mode, ['--course', '42']);
    assert.match(md, /Visible Course/);
    assert.doesNotMatch(md, /Assignments & Deadlines|Visible deadline/);
    assert.ok(!md.includes(warning), mode);
  }
});
test('does not confirm empty from an inexact assignment index table', () => {
  for (const mode of ['table-wrong-heading', 'table-wrong-order', 'table-wrong-colspan', 'table-nonempty-cell',
    'table-extra-row', 'table-hidden-ancestor', 'table-wrong-class', 'table-missing-empty-class',
    'table-duplicate', 'table-wrong-origin', 'table-wrong-course']) {
    const md = run(mode, ['--course', '42']);
    assert.equal(md.split(warning).length - 1, 1, mode);
    assert.doesNotMatch(md, /Unexpected data|Assignments & Deadlines/);
  }
});
test('checks the final URL before attributing populated assignment rows', () => {
  for (const mode of ['populated-wrong-course', 'populated-wrong-origin']) {
    const md = run(mode, ['--course', '42']);
    assert.equal(md.split(warning).length - 1, 1, mode);
    assert.doesNotMatch(md, /Visible deadline|other\.invalid|Unable to verify/);
  }
});
test('quoted example markup does not hide the visible assignment row', () => {
  const md = run('quoted-examples', ['--course', '42']);
  assert.match(md, /Visible deadline \| 7 February 2027/);
  assert.ok(!md.includes(warning));
});
test('keeps status and grade aligned when the due cell is hidden', () => {
  const md = run('hidden-due-cell', ['--course', '42']);
  assert.match(md, /Visible deadline \| Unavailable \| Not submitted \| Pending grade/);
  assert.doesNotMatch(md, /7 February 2027/);
  assert.ok(!md.includes(warning));
});
test('confirmed empty read does not show an incomplete notice', () => {
  const md = run('empty', ['--all'], true);
  assert.match(md, /Hidden Course/);
  assert.ok(!md.includes(warning));
  assert.doesNotMatch(md, /Visible deadline|Hidden deadline/);
});

test('nested hidden assignment cell content is unavailable, not blank', () => {
  const md = run('nested-hidden', ['--course', '42']);
  assert.match(md, /Task 42 \| Unavailable \| Unavailable \| Unavailable/);
  assert.doesNotMatch(md, /Private|No due date/);
});
test('keeps a valid row and warns once if a sibling could not be parsed', () => {
  for (const scenario of ['missing-cell', 'attribute-only', 'unsupported-link']) {
    for (const args of [[], ['--course', '42']]) {
      const md = run(scenario, args);
      assert.match(md, /Task 42 \| March 10 \| Submitted \| Pending grade/, scenario);
      assert.doesNotMatch(md, /Task 77|\/view.php\?id=77/, scenario);
      assert.equal(md.split(warning).length - 1, 1, scenario);
    }
  }
});

test('inline-hidden assignment rows do not disclose the row', () => {
  const md = run('inline-hidden', ['--course', '42']);
  assert.match(md, /Task 42 \| March 10/);
  assert.doesNotMatch(md, /Task 77|\/view.php\?id=77/);
});
test('unverified course catalog cannot masquerade as an empty catalog', () => {
  for (const scenario of ['catalog-refused', 'catalog-login', 'catalog-unknown', 'catalog-fallback-hidden']) {
    const md = run(scenario, []);
    assert.match(md, /course list unavailable/, scenario);
    assert.doesNotMatch(md, /0 courses/, scenario);
    assert.equal(md.split(warning).length - 1, 1, scenario);
  }
  const empty = run('catalog-authoritative-empty', []);
  assert.match(empty, /0 courses/);
  assert.doesNotMatch(empty, /Hidden fallback course/);
  assert.ok(!empty.includes(warning));
});

test('malformed catalog record cannot restart all-courses lookup or invent attribution', () => {
  const md = run('catalog-invalid-id', ['--all']);
  assert.match(md, /1 verified/);
  assert.equal(md.match(/Visible deadline/g)?.length, 1);
  assert.equal(md.split(warning).length - 1, 1);
  assert.doesNotMatch(md, /Unverified Course|id=undefined/);
});

test('rejects unverifiable populated columns without losing a verified sibling', () => {
  for (const scenario of ['swapped-heading', 'unterminated-link', 'missing-link', 'bad-heading-cell', 'hidden-merged-cell']) {
    const md = run(scenario, ['--course', '42']);
    assert.match(md, /Task 42 \| March 10 \| Submitted/, scenario);
    assert.doesNotMatch(md, /Task 77|\/view.php\?id=77/, scenario);
    assert.equal(md.split(warning).length - 1, 1, scenario);
  }
});
test('retains siblings when a row omits its valid closing tag', () => {
  const md = run('optional-row-end', ['--course', '42']);
  assert.match(md, /Task 77 \| March 10 \| Submitted/);
  assert.match(md, /Task 42 \| March 10 \| Submitted/);
  assert.ok(!md.includes(warning));
});
test('normalizes deadline and status text without breaking Markdown cells', () => {
  const md = run('markdown-fields', ['--course', '42']);
  assert.match(md, /Task 77 \| No due date \| Submitted \\\| review\s+pending \| Pending grade/);
  assert.ok(!md.includes(warning));
  const hidden = run('whitespace-important', ['--course', '42']);
  assert.match(hidden, /Task 77 \| Unavailable \| Submitted/);
  assert.doesNotMatch(hidden, /Private date/);
});

test('explicit headers verify the row width and flag unreadable sibling tables', () => {
  for (const scenario of ['bare-swapped-heading', 'wrong-section-width', 'headed-no-links']) {
    const md = run(scenario, ['--course', '42']);
    assert.match(md, /Task 42 \| March 10 \| Submitted/, scenario);
    assert.doesNotMatch(md, /Task 77|\/view.php\?id=77/, scenario);
    assert.equal(md.split(warning).length - 1, 1, scenario);
  }
});
test('preserves meaningful line breaks and honors encoded hidden flags', () => {
  const md = run('entity-hidden-break', ['--course', '42']);
  assert.match(md, /Task 77 \| Unavailable \| Submitted/);
  assert.match(md, /Task 78 \| May 10 12:00 PM \| Submitted/);
  assert.doesNotMatch(md, /Private date/);
});
test('keeps healthy catalog records when a sibling is invalid', () => {
  const partial = run('catalog-null-record', []);
  assert.match(partial, /Visible deadline/);
  assert.equal(partial.split(warning).length - 1, 1);
  const dates = run('catalog-bad-date', []);
  assert.match(dates, /Visible deadline/);
  assert.match(dates, /Hidden deadline/);
  const visible = run('catalog-filter-hidden', []);
  assert.match(visible, /Visible deadline/);
  assert.doesNotMatch(visible, /Hidden deadline|Hidden Course/);
  assert.match(run('catalog-filter-hidden', ['--all']), /Hidden deadline/);
});

test('implicitly closed hidden cell does not swallow subsequent columns or siblings', () => {
  const md = run('implicit-hidden-cell-end', ['--course', '42']);
  assert.match(md, /Task 42 \| March 10 \| Submitted/);
  assert.match(md, /Task 77 \| Unavailable \| Submitted \| Pending grade/);
  assert.doesNotMatch(md, /Private date/);
});

test('uses prefixed explicit headers and rejects unsafe assignment IDs', () => {
  for (const scenario of ['prefixed-header', 'unsafe-assignment-id']) {
    const md = run(scenario, ['--course', '42']);
    assert.match(md, /Task 42 \| March 10 \| Submitted/);
    assert.doesNotMatch(md, /Task 77|900719925474099[23]/);
    assert.equal(md.split(warning).length - 1, 1);
  }
});
test('withheld nested tables and implicitly ended rows cannot leak or swallow siblings', () => {
  const nested = run('nested-withheld', ['--course', '42']);
  assert.match(nested, /Task 42 \| March 10 \| Submitted/);
  assert.match(nested, /Task 77 \| Unavailable \| Submitted/);
  assert.doesNotMatch(nested, /Task 78|Private/);
  const hidden = run('hidden-row-end', ['--course', '42']);
  assert.match(hidden, /Task 42 \| March 10 \| Submitted/);
  assert.doesNotMatch(hidden, /Task 77/);
});
test('rejects nonprimitive catalog IDs before rendering or constructing links', () => {
  const md = run('catalog-primitive', ['--all']);
  assert.match(md, /Visible Course \| Visible deadline/);
  assert.doesNotMatch(md, /Array ID|Object ID/);
  assert.equal(md.split(warning).length - 1, 1);
});
test('strict course-view check cannot label a requested course using a redirect', async () => {
  const client = new MoodleClient();
  client.baseUrl = 'https://example.invalid';
  const response = (query, title = 'Wrong course') => Object.defineProperty(new Response(`<h1>${title}</h1>`), 'url', {
    value: `https://example.invalid/course/view.php?${query}`,
  });
  for (const query of ['id=99', 'id=42&name=Other', 'id=42&idnumber=Other']) {
    client.fetchWithAuth = async () => response(query);
    await assert.rejects(client.getCourseContents('42', { requireMatchingCourseView: true }), /verify the requested course/);
    assert.equal((await client.getCourseContents('42')).title, 'Wrong course');
  }
  client.fetchWithAuth = async () => response('id=42&lang=en', 'Verified course');
  assert.equal((await client.getCourseContents('42', { requireMatchingCourseView: true })).title, 'Verified course');
});

test('only visible structured headings authorize populated assignment rows', () => {
  for (const scenario of ['hidden-head', 'divider-before-bare-head', 'headerless']) {
    const md = run(scenario, ['--course', '42']);
    assert.match(md, /Task 42 \| March 10 \| Submitted/, scenario);
    assert.doesNotMatch(md, /Task 77/, scenario);
    assert.equal(md.split(warning).length - 1, 1, scenario);
  }
});
test('malformed Markdown course selector cannot silently export the catalog or create a file', () => {
  for (const args of [['--course'], ['--course='], ['--course', '-1'], ['--course=0'], ['--course','42','--course=43'], ['42','--course=43']]) {
    run('healthy', args, true, true);
  }
  assert.match(run('healthy', ['--course=00042']), /Visible deadline/);
  assert.doesNotMatch(run('healthy', ['42']), /Hidden deadline/);
});

test('contradictory course body and duplicate assignment rows are not attributed', () => {
  const body = run('wrong-body-course', ['--course', '42']);
  assert.doesNotMatch(body, /Visible deadline/);
  assert.equal(body.split(warning).length - 1, 1);
  const duplicate = run('conflicting-duplicates', ['--course', '42']);
  assert.match(duplicate, /Task 42 \| March 10/);
  assert.doesNotMatch(duplicate, /Task 77/);
  assert.equal(duplicate.split(warning).length - 1, 1);
});

test('keeps both confirmed deadlines around a stock section divider', () => {
  const md = run('stock-divider', ['--course', '42']);
  assert.match(md, /Task 42 \| March 10/);
  assert.match(md, /Task 77 \| March 10/);
  assert.ok(!md.includes(warning));
});

test('implicitly closed hidden table sections do not swallow verified siblings', () => {
  const md = run('hidden-body-implicit-end', ['--course', '42']);
  assert.match(md, /Task 42 \| March 10/);
  assert.match(md, /Task 78 \| March 10/);
  assert.doesNotMatch(md, /Task 77/);
});

test('malformed positional arguments never broaden a Markdown export', () => {
  for (const args of [[''], ['-1'], ['42', '43'], ['--unknown'], ['--out=']]) run('healthy', args, true, true);
});
test('one complete heading and cell layout are required; later siblings stay visible', () => {
  for (const scenario of ['multi-heading', 'mixed-heading', 'nested-unverified', 'missing-cell-end', 'implicit-hidden-header', 'relative-unsupported']) {
    const md = run(scenario, ['--course', '42']);
    assert.match(md, /Task 42 \| March 10/, scenario);
    assert.doesNotMatch(md, /Task 77/, scenario);
    assert.equal(md.split(warning).length - 1, 1, scenario);
    if (['nested-unverified', 'missing-cell-end', 'implicit-hidden-header'].includes(scenario)) assert.match(md, /Task 78 \| March 10/, scenario);
  }
});
test('an encoded conflicting course body is still rejected', () => {
  const md = run('encoded-body-course', ['--course', '42']);
  assert.doesNotMatch(md, /Visible deadline/);
  assert.equal(md.split(warning).length - 1, 1);
});

test('contradictory body headings do not reassign deadlines', () => {
  for (const scenario of ['body-heading', 'semantic-body-heading']) {
    const md = run(scenario, ['--course', '42']);
    assert.match(md, /Task 42 \| March 10/);
    assert.match(md, /Task 78 \| March 10/);
    assert.doesNotMatch(md, /Task 77|April 4/);
    assert.equal(md.split(warning).length - 1, 1);
  }
});
test('nontext deadline controls are unavailable, not confirmed blanks', () => {
  const md = run('content-not-blank', ['--course', '42']);
  assert.match(md, /Task 42 \| March 10/);
  assert.match(md, /Task 77 \| Unavailable \| Unavailable \| Unavailable/);
  assert.doesNotMatch(md, /Private|2027-04-10|No due date/);
  assert.equal(md.split(warning).length - 1, 1);
});
test('conflicting module IDs cannot be attributed to multiple catalog courses', () => {
  const md = run('cross-course-module', ['--all']);
  assert.match(md, /Hidden Course \| Task 43/);
  assert.doesNotMatch(md, /Task 42/);
  assert.equal(md.split(warning).length - 1, 1);
});

test('unrelated navigation does not warn, but crossed explicit header references do', () => {
  const nav = run('unrelated-link', ['--course', '42']);
  assert.match(nav, /Task 42 \| March 10/);
  assert.ok(!nav.includes(warning));
  const cross = run('explicit-cross-headers', ['--course', '42']);
  assert.match(cross, /Task 42 \| March 10/);
  assert.doesNotMatch(cross, /Task 77|April 4/);
  assert.equal(cross.split(warning).length - 1, 1);
});

test('raw textarea content is unavailable rather than a confirmed blank', () => {
  const md = run('textarea-date', ['--course', '42']);
  assert.match(md, /Task 42 \| March 10/);
  assert.match(md, /Task 77 \| Unavailable \| Submitted/);
  assert.match(md, /Task 78 \| Unavailable \| Submitted/);
  assert.doesNotMatch(md, /Private|No due date/);
  assert.equal(md.split(warning).length - 1, 1);
});
test('ambiguous module IDs are excluded across courses, not resurrected by one sibling', () => {
  const md = run('ambiguous-across-courses', ['--all']);
  assert.match(md, /Hidden Course \| Task 43/);
  assert.match(md, /Visible Course \| Task 78/);
  assert.doesNotMatch(md, /Task 42/);
  assert.equal(md.split(warning).length - 1, 1);
});
test('explicit contradictory page roles fail closed despite matching course ID', () => {
  const md = run('wrong-page-type', ['--course', '42']);
  assert.doesNotMatch(md, /Visible deadline/);
  assert.equal(md.split(warning).length - 1, 1);
});

test('nontext embedded content and accessible icon labels are not trusted as blanks', () => {
  const md = run('semantic-date-controls', ['--course', '42']);
  assert.match(md, /Task 42 \| March 10/);
  assert.match(md, /Task 77 \| Unavailable \| Unavailable \| Unavailable/);
  assert.doesNotMatch(md, /Private label|No due date/);
  assert.equal(md.split(warning).length - 1, 1);
});

test('control choices and fallback text are not date values', () => {
  const md = run('control-descendants', ['--course', '42']);
  assert.match(md, /Task 77 \| Unavailable \| Unavailable \| Unavailable/);
  assert.match(md, /Task 78 \| April 1 \| Submitted \| 0/);
  assert.doesNotMatch(md, /Private/);
  assert.equal(md.split(warning).length - 1, 1);
});

test('cell-level labels and mixed withheld and unreadable content are not blank', () => {
  const md = run('cell-label', ['--course', '42']);
  assert.match(md, /Task 42 \| March 10/);
  assert.match(md, /Task 77 \| Unavailable \| Unavailable \| Unavailable/);
  assert.doesNotMatch(md, /Private|No due date/);
  assert.equal(md.split(warning).length - 1, 1);
});

test('self-closing foreign icons do not consume subsequent cells or verified rows', () => {
  const md = run('foreign-self-close', ['--course', '42']);
  assert.match(md, /Task 42 \| March 10/);
  assert.match(md, /Task 77 \| Unavailable \| Submitted/);
  assert.match(md, /Task 78 \| April 19 \| Submitted/);
  assert.doesNotMatch(md, /Private date/);
  assert.equal(md.split(warning).length - 1, 1);
});
test('a malformed empty sibling still warns beside a verified table', () => {
  const bad = run('bad-empty-sibling', ['--course', '42']);
  assert.match(bad, /Task 42 \| March 10/);
  assert.equal(bad.split(warning).length - 1, 1);
  const good = run('good-empty-sibling', ['--course', '42']);
  assert.match(good, /Task 42 \| March 10/);
  assert.ok(!good.includes(warning));
});

test('missing and unframed rows warn without discarding independently verified siblings', () => {
  for (const scenario of ['body-missing-row', 'unframed-sibling']) {
    const md = run(scenario, ['--course', '42']);
    assert.match(md, /Task 42 \| March 10/, scenario);
    assert.match(md, /Task 78 \| March 10/, scenario);
    assert.doesNotMatch(md, /Task 77/, scenario);
    assert.equal(md.split(warning).length - 1, 1, scenario);
  }
});

test('a self-closing hidden heading icon does not erase complete sibling tables', () => {
  const md = run('hidden-header-icon', ['--course', '42']);
  assert.match(md, /Task 42 \| March 10/);
  assert.match(md, /Task 78 \| March 10/);
  assert.ok(!md.includes(warning));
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
