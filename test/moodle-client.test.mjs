import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fsSync from 'node:fs';
import { MoodleClient, expandHome, getMimeType } from '../lib/moodle-client.mjs';
import { installSubmissionFixture, assertSubmissionReport } from './submission-report-fixture.mjs';

const forumFixtureRow = '<tr class="discussion fixture"><td class="topic"><a href="/mod/forum/discuss.php?d=7&amp;x=1">Fixture &amp; Topic</a></td><td class="author"><a>Fixture author</a></td><td class="replies"><a>2</a></td><td class="lastpost"><a>Fixture last post</a></td></tr>';
const forumFixturePager = '<a href="/mod/forum/view.php?id=77&amp;page=2">Next page</a>';
const forumFixtureHeader = '<h2>Fixture forum</h2><div id="intro">Fixture intro</div>';
const forumFixtureUrl = 'https://example.invalid/mod/forum/view.php?id=77';
const forumFixturePages = {
  paged: { status: 200, html: forumFixtureHeader + '<table>' + forumFixtureRow + '</table>' + forumFixturePager, count: 1 },
  emptyPager: { status: 200, html: forumFixtureHeader + '<table></table>' + forumFixturePager, count: 0 },
  unknown: { status: 200, html: forumFixtureHeader + '<section>Unrecognized synthetic listing</section>', count: 0 },
  single: { status: 200, html: forumFixtureHeader + '<table>' + forumFixtureRow + '</table>', count: 1 },
  loggedOut: { status: 200, html: '<form><input name="logintoken"></form>', error: 'Session expired while fetching snapshot data.' },
  refused: { status: 503, html: 'Synthetic refusal', error: 'Failed to load forum 77 (HTTP 503)' },
};
for (const [fixtureName, fixture] of Object.entries(forumFixturePages)) {
  for (const json of [false, true]) {
    test(`forum ${fixtureName}: ${json ? 'JSON' : 'text'} reports retrieved-page coverage without another request`, async () => {
      const {spawnSync} = await import('node:child_process');
      const {fileURLToPath} = await import('node:url');
      const home = fsSync.mkdtempSync(path.join(os.tmpdir(), 'vsuee-forum-coverage-'));
      try {
        const cli = new URL('../bin/vsuee.mjs', import.meta.url);
        const client = new URL('../lib/moodle-client.mjs', import.meta.url);
        const argv = [process.execPath, fileURLToPath(cli), 'forum', '--id', '77', ...(json ? ['--json'] : [])];
        const code = [
          "import {writeSync} from 'node:fs'; import net from 'node:net';",
          "let calls=0, unexpected=0; const deny=()=>{unexpected++;throw Error('Unexpected fixture network');};",
          "globalThis.fetch=deny; net.Socket.prototype.connect=deny;",
          "process.on('exit',()=>writeSync(2,'\\nFORUM_FIXTURE_CALLS='+calls+';UNEXPECTED='+unexpected+'\\n'));",
          'const {MoodleClient}=await import('+JSON.stringify(client.href)+');',
          "MoodleClient.prototype.init=async function(){this.baseUrl='https://example.invalid';};",
          'MoodleClient.prototype.fetchWithAuth=async url=>{calls++;if(url!=='+JSON.stringify(forumFixtureUrl)+'){unexpected++;throw Error(\'Unexpected fixture route\');}return new Response('+JSON.stringify(fixture.html)+',{status:'+fixture.status+'});};',
          'process.argv='+JSON.stringify(argv)+'; await import('+JSON.stringify(cli.href)+');',
        ].join('\n');
        const env={HOME:home,USERPROFILE:home,TMPDIR:home,VSUEE_SKIP_LIVE:'1'};
        for(const k of ['PATH','Path','SystemRoot','ComSpec'])if(process.env[k]!==undefined)env[k]=process.env[k];
        const result=spawnSync(process.execPath,['--input-type=module','--eval',code],{cwd:home,env,encoding:'utf8',timeout:10000});
        assert.ifError(result.error); assert.equal(result.signal,null);
        assert.equal((result.stderr.match(/FORUM_FIXTURE_CALLS=1;UNEXPECTED=0/g)||[]).length,1,result.stderr);
        const stderr=result.stderr.replace(/\nFORUM_FIXTURE_CALLS=1;UNEXPECTED=0\n/,'').trim();
        assert.doesNotMatch(stderr,/Unexpected fixture|Synthetic refusal/);
        if(fixture.error){
          assert.equal(result.status,1,stderr); assert.equal(result.stdout.trim(),'');
          if(json) assert.deepEqual(JSON.parse(stderr),{error:true,message:fixture.error});
          else assert.equal(stderr,'[VSUEE Error] '+fixture.error);
          return;
        }
        assert.equal(result.status,0,stderr); assert.equal(stderr,'');
        const expected=fixture.count?[{topic:'Fixture & Topic',link:'/mod/forum/discuss.php?d=7&x=1',author:'Fixture author',replies:'2',lastPost:'Fixture last post'}]:[];
        if(json){
          assert.deepEqual(JSON.parse(result.stdout),{id:'77',title:'Fixture forum',url:forumFixtureUrl,intro:'Fixture intro',discussions:expected,coverage:{scope:'retrieved_page',pagesFetched:1,complete:null}});
        }else{
          assert.match(result.stdout,/Forum coverage: retrieved page only; completeness unknown\./);
          assert.match(result.stdout,/Fixture forum \(ID: 77\)/); assert.match(result.stdout,/Fixture intro/);
          assert.doesNotMatch(result.stdout,/No discussion topics or announcements posted yet\.|Discussions \(/);
          if(fixture.count){
            assert.match(result.stdout,/Discussions parsed on retrieved page \(1\):/);
            assert.match(result.stdout,/Fixture & Topic/); assert.match(result.stdout,/Author:\s+Fixture author/);
            assert.match(result.stdout,/Replies:\s+2/); assert.match(result.stdout,/Last:\s+Fixture last post/);
            assert.match(result.stdout,/Link:\s+\/mod\/forum\/discuss\.php\?d=7&x=1/);
          }else{
            assert.match(result.stdout,/No discussion rows were parsed on the retrieved page\./);
            assert.doesNotMatch(result.stdout,/Fixture & Topic|Next page/);
          }
        }
      } finally { fsSync.rmSync(home,{recursive:true,force:true}); }
    });
  }
}

for (const mode of ['mixed', 'failed', 'healthy']) {
  test('submission report keeps exact inspected and unavailable rows (' + mode + ')', async () => {
    const client = new MoodleClient({ baseUrl: 'https://example.invalid' });
    const { ids, inspected, forbidden } = installSubmissionFixture(client, mode);
    assertSubmissionReport(await client.getCourseSubmissions(42, { concurrency: 2 }), mode);
    assert.deepEqual(inspected.sort((a, b) => a - b), ids);
    assert.deepEqual(forbidden, []);
  });
}

test('MoodleClient session management and headers', async () => {
  const client = new MoodleClient();
  client.sessionCookie = 'testcookie123';
  const headers = client.getHeaders();
  assert.equal(headers['Cookie'], 'MoodleSession=testcookie123');
  assert.equal(typeof headers['User-Agent'], 'string');
});

test('MoodleClient extractCookieFromResponse handles various headers', () => {
  const client = new MoodleClient();

  const mockRes1 = {
    headers: {
      getSetCookie: () => ['MoodleSession=abc456def; path=/; secure; HttpOnly'],
    },
  };
  assert.equal(client.extractCookieFromResponse(mockRes1), 'abc456def');

  const mockRes2 = {
    headers: {
      get: (h) => (h === 'set-cookie' ? 'MoodleSession=xyz789; path=/' : null),
    },
  };
  assert.equal(client.extractCookieFromResponse(mockRes2), 'xyz789');

  const mockResEmpty = { headers: null };
  assert.equal(client.extractCookieFromResponse(mockResEmpty), null);
});

test('MoodleClient extractSesskey parses sesskey patterns', () => {
  const client = new MoodleClient();

  const html1 = '<script>var M = {"sesskey":"AbCdEf1234"};</script>';
  assert.equal(client.extractSesskey(html1), 'AbCdEf1234');

  const html2 = '<a href="https://elearning.vsu.edu.ph/login/logout.php?sesskey=XyZ987">Logout</a>';
  assert.equal(client.extractSesskey(html2), 'XyZ987');

  const html3 = '<input type="hidden" name="sesskey" value="Tok12345" />';
  assert.equal(client.extractSesskey(html3), 'Tok12345');

  assert.equal(client.extractSesskey(''), null);
  assert.equal(client.extractSesskey(null), null);
});

test('MoodleClient extractUserInfo extracts fullname and userid', () => {
  const client = new MoodleClient();

  const html = `
    <div class="usermenu">
      <span class="usertext mr-1">Student User</span>
      <a href="https://elearning.vsu.edu.ph/user/profile.php?id=12345" title="View profile">Profile</a>
    </div>
  `;
  const info = client.extractUserInfo(html);
  assert.equal(info.fullname, 'Student User');
  assert.equal(info.id, '12345');

  const emptyInfo = client.extractUserInfo('');
  assert.equal(emptyInfo, null);
});

test('MoodleClient checkStatus identifies network error cleanly', async () => {
  const client = new MoodleClient({ baseUrl: 'http://127.0.0.1:59999' });
  client.sessionCookie = 'anycookie';
  const status = await client.checkStatus();
  assert.equal(status.authenticated, false);
  assert.equal(status.isNetworkError, true);
  assert.match(status.reason, /Network error/);
});

test('MoodleClient downloadResource handles HTML responses without crashing streams', async () => {
  const client = new MoodleClient();
  const origFetch = globalThis.fetch;
  try {
    // Mock fetch returning HTML page with no embedded files
    globalThis.fetch = async () => ({
      ok: true,
      headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
      text: async () => '<html><body><h1>No files here</h1></body></html>',
    });

    await assert.rejects(
      async () => {
        await client.downloadResource('https://elearning.vsu.edu.ph/mod/resource/view.php?id=999', '/tmp/test_download.pdf');
      },
      /Resource URL returned an HTML page with no downloadable file/
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('expandHome expands ~, ~/path, and safely returns non-string or absolute paths', () => {
  assert.equal(expandHome('~'), os.homedir());
  assert.equal(expandHome('~/Downloads/VSUEE'), path.join(os.homedir(), 'Downloads', 'VSUEE'));
  assert.equal(expandHome('/tmp/file.txt'), '/tmp/file.txt');
  assert.equal(expandHome('relative/path.txt'), 'relative/path.txt');
  assert.equal(expandHome(null), null);
  assert.equal(expandHome(undefined), undefined);
  assert.equal(expandHome(12345), 12345);
});

test('MoodleClient getCourseContents parses persistent section IDs, cleans accesshide, and extracts details', async () => {
  const client = new MoodleClient();
  const mockHtml = `
    <html>
      <head><title>Course: CSci 144</title></head>
      <body>
        <h1>CSci 144 - Parallel Computing</h1>
        <ul class="topics">
          <li id="section-0" class="section main clearfix" aria-labelledby="sectionid-45678-title">
            <h3 class="sectionname" id="sectionid-45678-title"><span>General Syllabus</span></h3>
            <div class="summary"><p>General course notes and overview</p></div>
            <ul class="section img-text">
              <li class="activity forum modtype_forum" id="module-1001">
                <div class="activityinstance">
                  <a class="aalink" href="https://elearning.vsu.edu.ph/mod/forum/view.php?id=1001">
                    <span class="instancename">Announcements<span class="accesshide "> Forum</span></span>
                  </a>
                </div>
              </li>
              <li class="activity resource modtype_resource" id="module-1002">
                <div class="activityinstance">
                  <a class="aalink" href="https://elearning.vsu.edu.ph/mod/resource/view.php?id=1002">
                    <span class="instancename">Lecture 1 Slides<span class="accesshide"> File</span></span>
                  </a>
                  <span class="resourcedetails">1.4 MB PDF document uploaded 01/09/26, 10:00</span>
                </div>
              </li>
            </ul>
          </li>
        </ul>
      </body>
    </html>
  `;

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({
      ok: true,
      text: async () => mockHtml,
    });

    const course = await client.getCourseContents(1610);
    assert.equal(course.id, 1610);
    assert.equal(course.title, 'CSci 144 - Parallel Computing');
    assert.equal(course.sections.length, 1);

    const sec0 = course.sections[0];
    assert.equal(sec0.id, 45678); // parsed from aria-labelledby sectionid-45678-title
    assert.equal(sec0.number, 0);
    assert.equal(sec0.name, 'General Syllabus');
    assert.match(sec0.summary, /General course notes/);
    assert.equal(sec0.activities.length, 2);

    // Verify screen reader text is stripped
    const act0 = sec0.activities[0];
    assert.equal(act0.name, 'Announcements'); // Not 'Announcements Forum'
    assert.equal(act0.type, 'forum');

    const act1 = sec0.activities[1];
    assert.equal(act1.name, 'Lecture 1 Slides'); // Not 'Lecture 1 Slides File'
    assert.equal(act1.fileType, 'pdf');
    assert.equal(act1.details, '1.4 MB PDF document uploaded 01/09/26, 10:00');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('MoodleClient getUrlDetails extracts embedded video and target link', async () => {
  const client = new MoodleClient();
  const mockHtml = `
    <html>
      <body>
        <h2>OpenCL Architecture Video</h2>
        <div class="urlworkaround">
          <a href="https://www.youtube.com/watch?v=sample123">Click here to view video</a>
        </div>
      </body>
    </html>
  `;

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({
      ok: true,
      text: async () => mockHtml,
    });

    const details = await client.getUrlDetails(262927);
    assert.equal(details.id, 262927);
    assert.equal(details.title, 'OpenCL Architecture Video');
    assert.equal(details.targetUrl, 'https://www.youtube.com/watch?v=sample123');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('MoodleClient setCourseHidden calls core_user_update_user_preferences', async () => {
  const client = new MoodleClient();
  client.sessionCookie = 'test-session';
  client.sesskey = 'test-sesskey';

  let calledMethod = null;
  let calledArgs = null;
  client.callAjax = async (method, args) => {
    calledMethod = method;
    calledArgs = args;
    return null;
  };

  const res = await client.setCourseHidden(1610, true);
  assert.equal(res.success, true);
  assert.equal(res.courseId, 1610);
  assert.equal(res.hidden, true);
  assert.equal(calledMethod, 'core_user_update_user_preferences');
  assert.deepEqual(calledArgs, {
    preferences: [{ type: 'block_myoverview_hidden_course_1610', value: 1 }],
  });

  const resUnhide = await client.setCourseHidden(1610, false);
  assert.equal(resUnhide.hidden, false);
  assert.deepEqual(calledArgs, {
    preferences: [{ type: 'block_myoverview_hidden_course_1610', value: 0 }],
  });
});

test('getMimeType returns correct MIME types', () => {
  assert.equal(getMimeType('document.pdf'), 'application/pdf');
  assert.equal(getMimeType('paper.docx'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  assert.equal(getMimeType('archive.zip'), 'application/zip');
  assert.equal(getMimeType('presentation.pptx'), 'application/vnd.openxmlformats-officedocument.presentationml.presentation');
  assert.equal(getMimeType('spreadsheet.xlsx'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.equal(getMimeType('sheet.xls'), 'application/vnd.ms-excel');
  assert.equal(getMimeType('image.png'), 'image/png');
  assert.equal(getMimeType('unknown.xyz123'), 'application/octet-stream');
  assert.equal(getMimeType(null), 'application/octet-stream');
});

test('MoodleClient submitAssignment validation checks', async () => {
  const client = new MoodleClient();
  client.sessionCookie = 'mock-cookie';
  client.sesskey = 'mock-sesskey';

  // Requires assignId
  await assert.rejects(
    async () => client.submitAssignment(null),
    /Assignment ID is required/
  );

  // Requires either file or online text
  await assert.rejects(
    async () => client.submitAssignment(12345, {}),
    /Must provide either a file/
  );

  // Requires valid existing file
  await assert.rejects(
    async () => client.submitAssignment(12345, { filePath: '/non/existent/file.pdf' }),
    /File not found/
  );

  // Requires non-empty file
  const tmpFile = path.join(os.tmpdir(), `vsuee_test_empty_${Date.now()}.txt`);
  fsSync.writeFileSync(tmpFile, '');
  try {
    await assert.rejects(
      async () => client.submitAssignment(12345, { filePath: tmpFile }),
      /Target file is empty/
    );
  } finally {
    if (fsSync.existsSync(tmpFile)) fsSync.unlinkSync(tmpFile);
  }
});

test('MoodleClient submitAssignment end-to-end mock flow', async () => {
  const client = new MoodleClient();
  client.sessionCookie = 'mock-cookie';
  client.sesskey = 'mock-sesskey';

  const testFile = path.join(os.tmpdir(), `vsuee_sub_${Date.now()}.pdf`);
  fsSync.writeFileSync(testFile, '%PDF-1.4 mock pdf content for submission');

  const mockEditHtml = `
    <!DOCTYPE html>
    <html>
      <body>
        <form action="https://elearning.vsu.edu.ph/mod/assign/view.php" method="post">
          <input type="hidden" name="lastmodified" value="1700000000" />
          <input type="hidden" name="id" value="12345" />
          <input type="hidden" name="userid" value="27467" />
          <input type="hidden" name="action" value="savesubmission" />
          <input type="hidden" name="sesskey" value="mock-sesskey" />
          <input type="hidden" name="_qf__mod_assign_submission_form" value="1" />
        </form>
        <script>
          M.form_filemanager.init(Y, {
            "itemid": 987654321,
            "maxbytes": 20971520,
            "maxfiles": 10,
            "client_id": "client_abc123",
            "accepted_types": [".pdf", ".docx"],
            "repositories": {
              "4": { "id": "4", "name": "Upload a file", "type": "upload" }
            }
          });
        </script>
      </body>
    </html>
  `;

  const mockViewHtml = `
    <!DOCTYPE html>
    <html>
      <body>
        <h2>Midterm Project Report</h2>
        <div id="intro">Submit your midterm project report here.</div>
        <table class="generaltable">
          <tr><th>Submission status</th><td>Submitted for grading</td></tr>
          <tr><th>Grading status</th><td>Not graded</td></tr>
          <tr><th>Due date</th><td>Friday, 15 May 2026, 11:59 PM</td></tr>
          <tr><th>File submissions</th><td><a href="https://elearning.vsu.edu.ph/pluginfile.php/1/mod_assign/submission_files/test.pdf">${path.basename(testFile)}</a></td></tr>
        </table>
      </body>
    </html>
  `;

  const requests = [];

  client.fetchWithAuth = async (url, opts = {}) => {
    requests.push({ url, method: opts.method || 'GET', body: opts.body });

    if (url.includes('action=editsubmission')) {
      return {
        ok: true,
        status: 200,
        text: async () => mockEditHtml,
      };
    }

    if (url.includes('repository_ajax.php?action=upload')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ event: 'upload', id: 98765, file: path.basename(testFile) }),
      };
    }

    if (url.includes('mod/assign/view.php') && opts.method === 'POST') {
      return {
        ok: true,
        status: 200,
        text: async () => mockViewHtml,
      };
    }

    if (url.includes('mod/assign/view.php?id=12345')) {
      return {
        ok: true,
        status: 200,
        text: async () => mockViewHtml,
      };
    }

    return { ok: true, status: 200, text: async () => '' };
  };

  try {
    const result = await client.submitAssignment(12345, {
      filePath: testFile,
      final: false,
    });

    assert.equal(result.success, true);
    assert.equal(result.assignId, 12345);
    assert.equal(result.mode, 'draft');
    assert.equal(result.verified, true);
    assert.equal(result.file.name, path.basename(testFile));
    assert.ok(result.file.sha256);
    assert.equal(result.file.size > 0, true);

    // Verify upload request occurred
    const uploadReq = requests.find(r => r.url.includes('repository_ajax.php?action=upload'));
    assert.ok(uploadReq, 'Repository upload request should have been made');
    assert.equal(uploadReq.method, 'POST');

    // Verify form save request occurred
    const saveReq = requests.find(r => r.url.includes('mod/assign/view.php') && r.method === 'POST');
    assert.ok(saveReq, 'Save submission form request should have been made');
  } finally {
    if (fsSync.existsSync(testFile)) fsSync.unlinkSync(testFile);
  }
});

// Snapshot consumers require complete collections; ordinary listing remains best-effort.
for (const [method, payload] of [
  ['getCourses', { courses: [] }],
  ['getTimeline', { events: [] }],
]) {
  const read = (client, strict) => method === 'getCourses'
    ? client.getCourses({ strict })
    : client.getTimeline(30, { strict });

  test(`${method} strict accepts an authoritative empty AJAX collection without HTML fallback`, async () => {
    const client = new MoodleClient();
    client.callAjax = async () => payload;
    let fallbackCalls = 0;
    client.fetchWithAuth = async () => {
      fallbackCalls++;
      return { ok: true, text: async () => '<html></html>' };
    };
    assert.deepEqual(await read(client, true), []);
    assert.equal(fallbackCalls, 0);
    // Preserve the historical fallback for existing non-strict callers.
    assert.deepEqual(await read(client, false), []);
    assert.equal(fallbackCalls, 1);
  });

  test(`${method} strict rejects an unsuccessful HTML fallback rather than returning empty`, async () => {
    const client = new MoodleClient();
    for (const ajaxResult of [null, { unexpected: [] }]) {
      client.callAjax = async () => ajaxResult;
      client.fetchWithAuth = async () => ({ ok: false, status: 503, text: async () => '' });
      await assert.rejects(read(client, true), /Unable to fetch/);
      assert.deepEqual(await read(client, false), []);
    }
    client.callAjax = async () => { throw new Error('synthetic AJAX failure'); };
    await assert.rejects(read(client, true), /Unable to fetch/);
  });

  test(`${method} strict still permits a successful empty HTML fallback`, async () => {
    const client = new MoodleClient();
    client.callAjax = async () => { throw new Error('synthetic AJAX unavailable'); };
    client.fetchWithAuth = async () => ({ ok: true, text: async () => '<html><body>No items</body></html>' });
    assert.deepEqual(await read(client, true), []);
  });
}

test('strict collections reject recognized logged-out HTML, not an empty collection', async () => {
  const client = new MoodleClient();
  client.callAjax = async () => { throw new Error('synthetic AJAX unavailable'); };
  for (const html of [
    '<form><input name="logintoken" value="synthetic-placeholder"></form>',
    '<a href="/login/index.php">Login</a>You are not logged in',
  ]) {
    client.fetchWithAuth = async () => ({ ok: true, text: async () => html });
    await assert.rejects(client.getCourses({ strict: true }), /Session expired/);
    await assert.rejects(client.getTimeline(30, { strict: true }), /Session expired/);
    await assert.rejects(client.getAssignments(10, { strict: true }), /Session expired/);
    assert.deepEqual(await client.getAssignments(10), []);
  }
});

const snapshotAssignmentHtml = '<table><tr class="assignment"><td>Topic</td><td><a href="https://elearning.vsu.edu.ph/mod/assign/view.php?id=51">Synthetic assignment</a></td><td>Tomorrow</td><td>No attempt</td><td>No grade</td></tr></table>';

test('getAssignments strict rejects a partial collection after one course succeeds', async () => {
  const client = new MoodleClient();
  const optionsSeen = [];
  client.getCourses = async options => {
    optionsSeen.push(options);
    return [{ id: 10, fullname: 'Synthetic 10' }, { id: 20, fullname: 'Synthetic 20' }];
  };
  for (const failure of ['http', 'network', 'body']) {
    client.fetchWithAuth = async url => {
      if (url.endsWith('id=10')) return { ok: true, text: async () => snapshotAssignmentHtml };
      if (failure === 'network') throw new Error('synthetic network failure');
      if (failure === 'body') return { ok: true, text: async () => { throw new Error('synthetic body failure'); } };
      return { ok: false, status: 503, text: async () => '' };
    };
    await assert.rejects(client.getAssignments(null, { strict: true }), /Unable to fetch all assignments/);
    const partial = await client.getAssignments();
    assert.deepEqual(partial.map(a => a.id), [51]);
    assert.equal(partial[0].coursename, 'Synthetic 10');
  }
  assert.deepEqual(optionsSeen.filter(options => options.strict), [
    { strict: true }, { strict: true }, { strict: true },
  ]);
});

test('getAssignments strict distinguishes a failed course from successful empty courses', async () => {
  const client = new MoodleClient();
  client.fetchWithAuth = async () => ({ ok: false, status: 403, text: async () => '' });
  await assert.rejects(client.getAssignments(10, { strict: true }), /Unable to fetch assignments/);
  assert.deepEqual(await client.getAssignments(10), []);
  client.getCourses = async () => [{ id: 10, fullname: 'Synthetic 10' }, { id: 20, fullname: 'Synthetic 20' }];
  client.fetchWithAuth = async url => ({ ok: true, text: async () => url.endsWith('id=10') ? snapshotAssignmentHtml : '<table></table>' });
  assert.deepEqual((await client.getAssignments(null, { strict: true })).map(a => a.id), [51]);
  assert.deepEqual(await client.getAssignments(20, { strict: true }), []);
  client.fetchWithAuth = async () => ({ ok: true, text: async () => '<table></table>' });
  assert.deepEqual(await client.getAssignments(null, { strict: true }), []);
});

test('strict assignment catalog failure cannot masquerade as zero enrolled courses', async () => {
  const client = new MoodleClient();
  client.callAjax = async () => { throw new Error('synthetic AJAX unavailable'); };
  client.fetchWithAuth = async () => ({ ok: false, status: 503, text: async () => '' });
  await assert.rejects(client.getAssignments(null, { strict: true }), /Unable to fetch the course catalog/);
  assert.deepEqual(await client.getAssignments(), []);
});

test('strict AJAX reads retain nonempty course and timeline normalization', async () => {
  const client = new MoodleClient();
  client.callAjax = async method => method.includes('course_get')
    ? { courses: [{ id: 10, fullname: 'Synthetic 10', hidden: true }] }
    : { events: [{ id: 71, name: 'Synthetic deadline', course: { id: 10, fullname: 'Synthetic 10' }, action: { url: 'https://synthetic.invalid/event' } }] };
  client.fetchWithAuth = async () => assert.fail('Nonempty AJAX results must not use fallback');
  assert.deepEqual(await client.getCourses({ strict: true }), await client.getCourses());
  assert.deepEqual(await client.getTimeline(30, { strict: true }), await client.getTimeline(30));
});

test('getCourses discards malformed course cards and preserves safe fallback URLs', async () => {
  const client = new MoodleClient({ baseUrl: 'https://moodle.custom.edu' });
  client.callAjax = async () => ({
    courses: [
      null,
      { id: 0, fullname: 'Invalid ID' },
      { id: '12abc', fullname: 'Invalid partial ID' },
      { id: 12, fullname: '  CS &amp; IT 101  ', viewurl: 'https://external.invalid/course/view.php?id=12', startdate: 'bad' },
      { id: 13, fullname: '', viewurl: '/course/view.php?id=13' },
      { id: 14, fullname: 'Valid', viewurl: '/course/view.php?id=14' },
    ],
  });
  const courses = await client.getCourses();
  assert.deepEqual(courses.map(course => course.id), [12, 14]);
  assert.equal(courses[0].fullname, 'CS & IT 101');
  assert.equal(courses[0].startdate, null);
  assert.equal(courses[0].viewurl, 'https://moodle.custom.edu/course/view.php?id=12');
  assert.equal(courses[1].viewurl, 'https://moodle.custom.edu/course/view.php?id=14');
});

test('ordinary AJAX course catalogs reject duplicate IDs and hide hidden entries', async () => {
  const client = new MoodleClient({ baseUrl: 'https://moodle.custom.edu' });
  client.callAjax = async () => ({ courses: [
    { id: 12, fullname: 'Alpha' },
    { id: '12', fullname: 'Conflicting label' },
    { id: 13, fullname: 'Hidden', hidden: true },
    { id: 14, fullname: 'Visible' },
  ] });
  assert.deepEqual((await client.getCourses()).map(course => course.id), [14]);
  assert.deepEqual((await client.getCourses({ includeHidden: true })).map(course => course.id), [13, 14]);
});

test('getCourses HTML fallback filters malformed, hidden, and ambiguous cards', async () => {
  const client = new MoodleClient({ baseUrl: 'https://moodle.custom.edu' });
  client.callAjax = async () => { throw new Error('force fallback'); };
  client.fetchWithAuth = async () => ({
    ok: true,
    text: async () => [
      '<a href="/course/view.php?id=1">Alpha</a>',
      '<a href="/course/view.php?id=1">Other title</a>',
      '<a href="/course/view.php?id=2" hidden>Hidden</a>',
      '<a href="/course/view.php?id=3">View course</a>',
      '<a href="https://external.invalid/course/view.php?id=4">External</a>',
      '<a href="/course/view.php?id=5"><span>Clean &amp; Course</span></a>',
    ].join(''),
  });
  const courses = await client.getCourses();
  assert.deepEqual(courses, [{ id: 5, fullname: 'Clean & Course', viewurl: 'https://moodle.custom.edu/course/view.php?id=5' }]);
});


test('course-scoped timeline requires structured events and never elects anonymous HTML fallback', async () => {
  const client = new MoodleClient();
  let fallbackCalls = 0;
  client.fetchWithAuth = async () => {
    fallbackCalls++;
    return { ok: true, text: async () => '<article class="event" data-event-title="Synthetic anonymous event"></article>' };
  };
  const readScoped = () => client.getTimeline(30, { strict: true, requireStructured: true });
  const invalid = [null, {}, { events: [{ name: 'No identity' }] }];
  for (const id of [0, -1, 1.5, '11later', '', true]) invalid.push({ events: [{ id }] });
  for (const course of [{}, { fullname: 'Unknown' }, { id: 0 }, { id: '11later' }, 'unknown']) {
    invalid.push({ events: [{ id: 21, course }] });
  }
  for (const response of invalid) {
    client.callAjax = async () => response;
    await assert.rejects(readScoped, /Structured timeline unavailable/);
  }
  client.callAjax = async () => { throw new Error('Synthetic AJAX unavailable'); };
  await assert.rejects(readScoped, /Structured timeline unavailable/);
  assert.equal(fallbackCalls, 0);
  assert.equal((await client.getTimeline(30, { strict: true }))[0].name, 'Synthetic anonymous event');
  client.callAjax = async () => ({ events: [] });
  assert.deepEqual(await readScoped(), []);
  client.callAjax = async () => ({ events: [{ id: 1, course: { id: 10 } }, { id: 2 }, { id: '3', course: { id: '20' } }] });
  assert.deepEqual((await readScoped()).map(event => [event.id, event.courseid]), [[1, 10], [2, null], ['3', '20']]);
  assert.equal(fallbackCalls, 1);
});

test('extractCookieFromResponse skips deleted cookies and prefix-contaminated names', () => {
  const client = new MoodleClient();
  const multiHeaderRes = {
    headers: {
      getSetCookie: () => [
        'MoodleSession=deleted; expires=Thu, 01-Jan-1970 00:00:01 GMT; Max-Age=0; path=/',
        'FakeMoodleSession=attacker_val; path=/',
        'MoodleSession=fresh_session_123; path=/; HttpOnly; Secure',
      ],
    },
  };
  assert.equal(client.extractCookieFromResponse(multiHeaderRes), 'fresh_session_123');

  const onlyBadRes = {
    headers: {
      getSetCookie: () => [
        'FakeMoodleSession=attacker_val; path=/',
        'MoodleSession=deleted; Max-Age=0; path=/',
      ],
    },
  };
  assert.equal(client.extractCookieFromResponse(onlyBadRes), null);

  const combinedHeaderRes = {
    headers: {
      get: (name) => name.toLowerCase() === 'set-cookie'
        ? 'FakeMoodleSession=bad, MoodleSession=deleted; Max-Age=0, MoodleSession=real_combined_456; Path=/'
        : null,
    },
  };
  assert.equal(client.extractCookieFromResponse(combinedHeaderRes), 'real_combined_456');

  // PHP hyphenated Expires + Max-Age=0 in combined header, negative Max-Age, and valid-then-deleted must return null
  const phpDeletedCombined = {
    headers: {
      get: (name) => name.toLowerCase() === 'set-cookie'
        ? 'MoodleSession=stale_token; expires=Thu, 01-Jan-1970 00:00:01 GMT; Max-Age=0; path=/'
        : null,
    },
  };
  assert.equal(client.extractCookieFromResponse(phpDeletedCombined), null);

  const validThenDeleted = {
    headers: {
      getSetCookie: () => [
        'MoodleSession=old_valid_token; Path=/',
        'MoodleSession=old_valid_token; Max-Age=-1; Path=/',
      ],
    },
  };
  assert.equal(client.extractCookieFromResponse(validThenDeleted), null);
});

test('callAjax recovers from stale sesskey / 303 relogin / invalidsesskey and deduplicates concurrent autoLogin', async (t) => {
  const tmpDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'vsuee-ajax-relog-'));
  t.after(() => fsSync.rmSync(tmpDir, { recursive: true, force: true }));
  const client = new MoodleClient({
    baseUrl: 'https://elearning.vsu.edu.ph',
    sessionFile: path.join(tmpDir, 'session.json'),
  });
  await client.saveCredentials('student', 'synthetic-pass');
  client.sessionCookie = 'old-cookie';
  client.sesskey = 'OLD_KEY';

  let loginCalls = 0;
  client.login = async () => {
    loginCalls++;
    await new Promise(r => setTimeout(r, 20));
    client.sessionCookie = 'new-cookie';
    client.sesskey = 'NEW_KEY';
    return { success: true };
  };

  // Deduplicate concurrent autoLogin() calls
  const relogResults = await Promise.all([
    client.autoLogin(),
    client.autoLogin(),
    client.autoLogin(),
  ]);
  assert.equal(loginCalls, 1);
  assert.ok(relogResults.every(r => r.success));

  // Stale sesskey triggers 303 -> /login/ -> autoLogin -> retries with NEW_KEY
  client.sesskey = 'STALE_KEY';
  const seenUrls = [];
  client.fetchWithAuth = async (url) => {
    seenUrls.push(url);
    if (url.includes('sesskey=STALE_KEY')) {
      return {
        ok: false,
        status: 303,
        headers: new Headers({ location: 'https://elearning.vsu.edu.ph/login/index.php' }),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => [{ error: false, data: { recovered: true } }],
    };
  };
  const data = await client.callAjax('core_test_method', {});
  assert.deepEqual(data, { recovered: true });
  assert.equal(seenUrls.length, 2);
  assert.match(seenUrls[1], /sesskey=NEW_KEY/);

  // invalidsesskey refreshes via checkStatus and retries with refreshed sesskey
  client.sesskey = 'EXPIRED_KEY';
  client.checkStatus = async () => {
    client.sesskey = 'REFRESHED_KEY';
    return { authenticated: true };
  };
  client.fetchWithAuth = async (url) => {
    if (url.includes('sesskey=EXPIRED_KEY')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => [{ error: true, exception: { errorcode: 'invalidsesskey', message: 'Invalid sesskey' } }],
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => [{ error: false, data: { ok: 1 } }],
    };
  };
  assert.deepEqual(await client.callAjax('core_test_method', {}), { ok: 1 });

  // HTML login response when autoRelogin is off produces clear auth error instead of SyntaxError
  client.canAutoRelogin = () => false;
  client.fetchWithAuth = async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'text/html' }),
    text: async () => '<form action="/login/index.php"><input name="logintoken" value="x" /></form>',
  });
  await assert.rejects(client.callAjax('core_test_method', {}), /Session expired or non-JSON/);
});

test('touch and HTML scrapers reject login pages containing logintoken', async () => {
  const client = new MoodleClient();
  client.sessionCookie = 'expired-cookie';
  const loginRes = {
    ok: true,
    status: 200,
    text: async () => '<form action="/login/index.php"><input name="logintoken" value="abc" /></form>',
  };
  client.fetchWithAuth = async () => loginRes;

  await assert.rejects(client.touch(), /Session is not authenticated/);
  await assert.rejects(client.getAssignmentDetails(1), /Session expired/);
  await assert.rejects(client.getPageContent(1), /Session expired/);
  await assert.rejects(client.getQuizDetails(1), /Session expired/);
  await assert.rejects(client.getForumDiscussions(1), /Session expired/);
  await assert.rejects(client.getUrlDetails(1), /Session expired/);
  await assert.rejects(client.getGrades(1), /Session expired/);
});

test('gradebook zero recognized data rows disclose unverified coverage without guessing emptiness', async () => {
  const client = new MoodleClient({ baseUrl: 'https://grades-fixture.invalid' });
  const warning = "No recognizable grade rows were returned. The gradebook may be unavailable or its layout may have changed; try again or check Moodle directly.";
  let html = '<h1>Grade report temporarily unavailable</h1>';
  const calls = [];
  client.fetchWithAuth = async url => { calls.push(url); return { ok: true, status: 200, text: async () => html }; };
  const overview = 'https://grades-fixture.invalid/grade/report/overview/index.php';
  const course = 'https://grades-fixture.invalid/grade/report/user/index.php?id=8121';
  for (const [courseId, url] of [[null, overview], [8121, course]]) {
    assert.deepEqual(await client.getGrades(courseId), { courseId, url, table: [], coverage: 'unverified', warning });
    assert.equal(calls.at(-1), url);
  }
  html = '<table><tr><th>Course</th><th>Grade</th></tr><tr><td> </td><td> </td></tr></table>';
  assert.deepEqual(await client.getGrades(), { courseId: null, url: overview, table: [['Course','Grade']], coverage: 'unverified', warning });
  html = '<table><tr><th>Course</th><th>Grade</th></tr><tr><TH>Fictional assignment</TH><TD>Recorded</TD></tr></table>';
  assert.deepEqual(await client.getGrades(8121), { courseId: 8121, url: course, table: [['Course','Grade'],['Fictional assignment','Recorded']] });
  html = '<table><tr><th>Course</th><th>Grade</th></tr><tr><th scope="row">Fictional pending</th><td>&nbsp;</td></tr></table>';
  assert.deepEqual(await client.getGrades(), { courseId: null, url: overview, table: [['Course','Grade'],['Fictional pending','&nbsp;']], coverage: 'unverified', warning });
  for (const entity of ['&emsp;', '&ensp;', '&thinsp;', '&NonBreakingSpace;', '&Tab;', '&#160;', '&#x2003;', '&nbsp', '&#160', '&#xA0', '&#x2003', '&#9']) {
    html = '<table><tr><th scope="row">Fictional pending</th><td>' + entity + '</td></tr></table>';
    assert.deepEqual(await client.getGrades(8121), { courseId: 8121, url: course, table: [['Fictional pending', entity]], coverage: 'unverified', warning });
  }
  html = '<table><tr><th scope="row">Fictional literal</th><td>&amp;emsp;</td></tr></table>';
  assert.deepEqual(await client.getGrades(), { courseId: null, url: overview, table: [['Fictional literal','&amp;emsp;']] });
  for (const entity of ['&amp;nbsp', '&amp;#160', '&nbspish', '&#1600', '&#xA0B', '&emsp', '0']) {
    html = '<table><tr><th scope="row">Fictional literal</th><td>' + entity + '</td></tr></table>';
    assert.deepEqual(await client.getGrades(), { courseId: null, url: overview, table: [['Fictional literal', entity]] });
  }
  html = '<table><tr><th>Course</th><th>Grade</th></tr><tr><TH scope="row">Fictional zero</TH><TD>0</TD></tr></table>';
  assert.deepEqual(await client.getGrades(8121), { courseId: 8121, url: course, table: [['Course','Grade'],['Fictional zero','0']] });
  client.fetchWithAuth = async () => ({ ok: false, status: 503 });
  await assert.rejects(client.getGrades(), /Failed to fetch grades \(HTTP 503\)/);
  client.fetchWithAuth = async () => ({ ok: true, status: 200, text: async () => '<form action="/login/index.php"><input name="logintoken" value="synthetic" /></form>' });
  await assert.rejects(client.getGrades(8121), /Session expired/);
});

test('HTML parsers decode entities/&amp;, scope section hidden flag to header, and support custom baseUrl', async () => {
  const client = new MoodleClient({ baseUrl: 'https://moodle.custom.edu' });
  client.callAjax = async () => { throw new Error('force fallback'); };

  // Course contents: activity restriction inside visible section does not mark section hidden; &amp; decoded
  client.fetchWithAuth = async (url) => {
    if (url.includes('/course/view.php')) {
      return {
        ok: true,
        status: 200,
        text: async () => `
          <h1>CS &amp; IT 101</h1>
          <li id="section-1" class="section main clearfix">
            <h3 class="sectionname"><span>Week 1 &amp; 2</span></h3>
            <ul class="section img-text">
              <li class="activity assign modtype_assign" id="module-55">
                <a class="aalink" href="https://moodle.custom.edu/mod/assign/view.php?id=55&amp;forceview=1">
                  <span class="instancename">Lab &amp; Quiz</span>
                </a>
                <div class="availabilityinfo">Not available unless: You achieve a required score</div>
              </li>
            </ul>
          </li>
        `,
      };
    }
    if (url.includes('/mod/assign/index.php')) {
      return {
        ok: true,
        status: 200,
        text: async () => `
          <table>
            <tr>
              <td>Week 1</td>
              <td><a class="aalink" href="/mod/assign/view.php?id=88">Lab &amp; Report</a></td>
              <td>Tomorrow</td>
              <td>No attempt</td>
              <td>-</td>
            </tr>
          </table>
        `,
      };
    }
    if (url.includes('/mod/url/view.php')) {
      return {
        ok: true,
        status: 200,
        text: async () => `<h2>Video &amp; Slides</h2><div class="urlworkaround"><a href="https://example.org/watch?v=1&amp;t=30">Open</a></div>`,
      };
    }
    return { ok: true, status: 200, text: async () => '' };
  };

  const course = await client.getCourseContents(10);
  assert.equal(course.title, 'CS & IT 101');
  assert.equal(course.sections[0].name, 'Week 1 & 2');
  assert.equal(course.sections[0].hidden, false);
  assert.equal(course.sections[0].activities[0].name, 'Lab & Quiz');
  assert.equal(course.sections[0].activities[0].link, 'https://moodle.custom.edu/mod/assign/view.php?id=55&forceview=1');

  const assigns = await client.getAssignments(10);
  assert.equal(assigns.length, 1);
  assert.equal(assigns[0].id, 88);
  assert.equal(assigns[0].name, 'Lab & Report');
  assert.equal(assigns[0].link, 'https://moodle.custom.edu/mod/assign/view.php?id=88');

  const urlMod = await client.getUrlDetails(7);
  assert.equal(urlMod.title, 'Video & Slides');
  assert.equal(urlMod.targetUrl, 'https://example.org/watch?v=1&t=30');
});

test('submitAssignment rejects HTTP 200 Moodle HTML errors, unverified status, and failed --final', async () => {
  const client = new MoodleClient({ baseUrl: 'https://elearning.vsu.edu.ph' });
  client.sessionCookie = 'mock-cookie';

  // 1. HTTP 200 alert-danger error on savesubmission rejects
  client.fetchWithAuth = async (url, opts = {}) => {
    if (opts.method === 'POST') {
      return {
        ok: true,
        status: 200,
        text: async () => '<div class="alert alert-danger">Nothing was submitted.</div>',
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => '<form action="/mod/assign/view.php"><input name="sesskey" value="k1" /></form>',
    };
  };
  await assert.rejects(
    client.submitAssignment(101, { onlineText: 'hi' }),
    /Moodle rejected submission: Nothing was submitted/,
  );

  // 2. Post-submission status still "No attempt" rejects instead of claiming verified: true
  client.fetchWithAuth = async (url, opts = {}) => {
    if (opts.method === 'POST') return { ok: true, status: 200, text: async () => 'ok' };
    return {
      ok: true,
      status: 200,
      text: async () => '<form action="/mod/assign/view.php"><input name="sesskey" value="k1" /></form>',
    };
  };
  client.getAssignmentDetails = async () => ({
    id: 101,
    title: 'Lab 1',
    course: 'CS 101',
    status: 'No attempt',
    submittedFiles: [],
    onlineText: null,
  });
  await assert.rejects(
    client.submitAssignment(101, { onlineText: 'hi' }),
    /Submission could not be verified/,
  );

  // 3. --final fails when finalization fails and assignment remains Draft
  client.fetchWithAuth = async (url, opts = {}) => {
    if (url.includes('action=submit')) {
      return { ok: false, status: 500, text: async () => 'error' };
    }
    if (opts.method === 'POST') return { ok: true, status: 200, text: async () => 'ok' };
    return {
      ok: true,
      status: 200,
      text: async () => '<form action="/mod/assign/view.php"><input name="sesskey" value="k1" /></form>',
    };
  };
  client.getAssignmentDetails = async () => ({
    id: 101,
    title: 'Lab 1',
    course: 'CS 101',
    status: 'Draft (not submitted)',
    submittedFiles: [],
    onlineText: 'hi',
  });
  await assert.rejects(
    client.submitAssignment(101, { onlineText: 'hi', final: true }),
    /Failed to load final submission confirmation/,
  );

  // 4. --final returning HTTP 200 on confirm POST while post-check still shows Draft must reject
  client.fetchWithAuth = async (url, opts = {}) => {
    if (url.includes('action=submit')) {
      return { ok: true, status: 200, text: async () => '<form action="savesubmit"><input name="confirm" value="1" /></form>' };
    }
    if (opts.method === 'POST') return { ok: true, status: 200, text: async () => '<html><body>ok</body></html>' };
    return {
      ok: true,
      status: 200,
      text: async () => '<form action="/mod/assign/view.php"><input name="sesskey" value="k1" /></form>',
    };
  };
  client.getAssignmentDetails = async () => ({
    id: 101,
    title: 'Lab 1',
    course: 'CS 101',
    status: 'Draft (not submitted)',
    isSubmitted: true,
    submittedFiles: [],
    onlineText: 'hi',
  });
  await assert.rejects(
    client.submitAssignment(101, { onlineText: 'hi', final: true }),
    /finalization for grading did not complete/,
  );

  // 5. Hidden alert-danger template with &times; button and instructor #intro warning (including nested divs) do NOT false-reject valid submission
  client.fetchWithAuth = async (url, opts = {}) => {
    if (opts.method === 'POST') {
      return {
        ok: true,
        status: 200,
        text: async () => `
          <div id="intro">
            <div class="no-overflow"><p>Read carefully.</p></div>
            <div class="alert alert-danger">No late submissions!</div>
            <p>Topic: invalidsesskey</p>
          </div>
          <div class="alert alert-danger d-none"><button class="close">&times;</button></div>
        `,
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => '<form action="/mod/assign/view.php"><input name="sesskey" value="k1" /></form>',
    };
  };
  client.getAssignmentDetails = async () => ({
    id: 101,
    title: 'Lab 1',
    course: 'CS 101',
    status: 'Submitted for grading',
    isSubmitted: true,
    submittedFiles: [],
    onlineText: 'hi',
  });
  const validRes = await client.submitAssignment(101, { onlineText: 'hi', final: false });
  assert.equal(validRes.success, true);

  // 6. Visible alert-danger carrying aria-hidden="false" or overflow-hidden MUST still reject
  client.fetchWithAuth = async (url, opts = {}) => {
    if (opts.method === 'POST') {
      return {
        ok: true,
        status: 200,
        text: async () => '<div class="alert alert-danger overflow-hidden" aria-hidden="false">File exceeds maximum size.</div>',
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => '<form action="/mod/assign/view.php"><input name="sesskey" value="k1" /></form>',
    };
  };
  await assert.rejects(
    client.submitAssignment(101, { onlineText: 'hi', final: false }),
    /Moodle rejected submission: File exceeds maximum size/,
  );

  // 7. Cookie deletion honors RFC 6265 Max-Age precedence over Expires and trailing whitespace
  assert.equal(
    client.extractCookieFromResponse({
      headers: {
        getSetCookie: () => ['MoodleSession=fresh999; Max-Age=3600 ; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/'],
      },
    }),
    'fresh999',
  );
  assert.equal(
    client.extractCookieFromResponse({
      headers: {
        getSetCookie: () => ['MoodleSession=stale000; Max-Age=0 '],
      },
    }),
    null,
  );
});
