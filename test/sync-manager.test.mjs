import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SyncManager, hashData, expandHome } from '../lib/sync-manager.mjs';
import { MoodleClient } from '../lib/moodle-client.mjs';

test('hashData generates consistent and deterministic hashes', () => {
  const h1 = hashData({ a: 1, b: 'test' });
  const h2 = hashData({ a: 1, b: 'test' });
  const h3 = hashData({ a: 2, b: 'test' });

  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
  assert.equal(typeof h1, 'string');
  assert.equal(h1.length, 16);
});

test('SyncManager diff: initial baseline snapshot has no changes', () => {
  const sm = new SyncManager();
  const snapshot = {
    timestamp: '2026-09-06T12:00:00Z',
    courseCount: 2,
    courses: [
      { id: 100, fullname: 'Course A', sections: [{ number: 0, name: 'Gen', activities: [{ id: 1 }] }] },
      { id: 200, fullname: 'Course B', sections: [] },
    ],
  };

  const diff = sm.diffSnapshots(null, snapshot);
  assert.equal(diff.isInitial, true);
  assert.equal(diff.hasChanges, false);
  assert.match(diff.summary, /Baseline snapshot established/);
});

test('offline initial scoped JSON limits the baseline inventory', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-scoped-initial-'));
  const snapshots = path.join(home, '.config', 'vsuee', 'snapshots');
  const latestPath = path.join(snapshots, 'latest.json');
  const previousPath = path.join(snapshots, 'previous.json');
  const latest = {
    timestamp: '2026-12-06T00:00:00.000Z',
    courseCount: 4,
    courses: [
      { id: 72, fullname: 'Selected', sections: [{ activities: [{ id: 1 }, { id: 2, courseId: 73 }] }] },
      { id: 73, fullname: 'Other', sections: [{ activities: [{ id: 3, courseId: 72 }] }] },
      { id: '072', fullname: 'Selected duplicate', sections: [{ activities: [{ id: 4 }] }] },
      { id: '074', fullname: 'Stored text ID' },
    ],
    assignments: [],
    timeline: [],
  };
  const bytes = JSON.stringify(latest);
  const cli = new URL('../bin/vsuee.mjs', import.meta.url);
  const client = new URL('../lib/moodle-client.mjs', import.meta.url);
  const env = { HOME: home, USERPROFILE: home };
  for (const key of ['PATH', 'Path', 'SystemRoot', 'ComSpec', 'TEMP', 'TMP', 'TMPDIR']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const run = (args, expectedStatus = 0) => {
    const code = [
      "import assert from 'node:assert/strict';",
      "import net from 'node:net';",
      "import { syncBuiltinESMExports } from 'node:module';",
      'let blockedCalls = 0;',
      "const deny = () => { blockedCalls++; throw Error('Offline fixture prohibits network/auth'); };",
      'net.Socket.prototype.connect = deny;',
      'syncBuiltinESMExports();',
      'globalThis.fetch = deny;',
      'const { MoodleClient } = await import(' + JSON.stringify(client.href) + ');',
      'MoodleClient.prototype.init = deny;',
      'MoodleClient.prototype.ensureAuthenticated = deny;',
      'MoodleClient.prototype.fetchWithAuth = deny;',
      'process.on("exit", () => assert.equal(blockedCalls, 0));',
      'process.argv = ' + JSON.stringify([process.execPath, fileURLToPath(cli), ...args]) + ';',
      'await import(' + JSON.stringify(cli.href) + ');',
    ].join('\n');
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', code], {
      cwd: home, env, encoding: 'utf8', timeout: 10000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null, result.stderr);
    assert.equal(result.status, expectedStatus, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /Offline fixture prohibits|AssertionError/);
    return result;
  };
  const assertCourseError = (args) => {
    const result = run(['diff', ...args], 1);
    assert.equal(result.stdout, '', 'invalid selectors must not emit a saved report');
    const error = JSON.parse(result.stderr);
    assert.equal(error.error, true);
    assert.match(error.message, /Invalid course ID/);
    assert.doesNotMatch(result.stderr, /coursesAdded|Selected|Other|Stored text ID/);
  };
  try {
    await fs.mkdir(snapshots, { recursive: true });
    assertCourseError(['--course=bogus', '--json']); // Argument errors precede snapshot reads.
    await fs.writeFile(latestPath, bytes);
    const unscoped = JSON.parse(run(['diff', '--json']).stdout);
    assert.deepEqual(unscoped, new SyncManager().diffSnapshots(null, latest));
    assert.equal(unscoped.summary, 'Baseline snapshot established with 4 courses and 4 activities.');
    assert.deepEqual(unscoped.changes.coursesAdded.map(course => course.id), [72, 73, '072', '074']);
    for (const [name, args, inventory, activities] of [
      ['selected inventory retains duplicate rows and nested activity counts', ['--course', '72'],
        [{ id: 72, fullname: 'Selected' }, { id: '072', fullname: 'Selected duplicate' }], 3],
      ['positional course preserves text ID', ['74'], [{ id: '074', fullname: 'Stored text ID' }], 0],
      ['equals selector accepts leading zeros', ['--course=074'], [{ id: '074', fullname: 'Stored text ID' }], 0],
      ['absent course returns empty inventory', ['--course', '99'], [], 0],
    ]) {
      await t.test(name, () => {
        const actual = JSON.parse(run(['diff', ...args, '--json']).stdout);
        assert.deepEqual(actual, {
          ...unscoped,
          summary: `Baseline snapshot established with ${inventory.length} courses and ${activities} activities.`,
          changes: { ...unscoped.changes, coursesAdded: inventory },
        });
        assert.equal(actual.isInitial, true);
        assert.equal(actual.hasChanges, false);
      });
    }
    assert.match(run(['diff', '--course', '72']).stdout, /No comparison was made\.[\s\S]*Moodle was not checked/);
    await t.test('invalid explicit course selectors never fall back to an unfiltered or positional report', () => {
      for (const args of [
        ['--json', '--course'], ['--course', '--json'], ['--course', '', '--json'], ['--course=', '--json'],
        ['--course', '-1', '--json'], ['--course=-1', '--json'], ['--course=0', '--json'],
        ['--course', 'bogus', '--json'], ['--course=1e2', '--json'], ['--course=9007199254740992', '--json'],
        ['72', '--course=', '--json'], ['--course', '--json', '72'],
        ['--course=72', '--course', '73', '--json'], ['--course', '72', '--course=', '--json'],
      ]) assertCourseError(args);
    });
    assert.deepEqual(await fs.readdir(snapshots), ['latest.json']);
    assert.equal(await fs.readFile(latestPath, 'utf8'), bytes);

    const previous = { timestamp: '2026-12-05T00:00:00.000Z', courses: [], assignments: [], timeline: [] };
    const previousBytes = JSON.stringify(previous);
    await fs.writeFile(previousPath, previousBytes);
    assertCourseError(['--course', '-1', '--json']);
    const compared = JSON.parse(run(['diff', '--course', '72', '--json']).stdout);
    const expectedComparison = new SyncManager().diffSnapshots(previous, latest, { courseId: 72 });
    assert.deepEqual(compared, JSON.parse(JSON.stringify(expectedComparison)));
    assert.equal(compared.isInitial, false);
    assert.deepEqual(compared.changes.coursesAdded.map(course => course.id), [72]);
    assert.equal(await fs.readFile(latestPath, 'utf8'), bytes);
    assert.equal(await fs.readFile(previousPath, 'utf8'), previousBytes);
    assert.deepEqual((await fs.readdir(snapshots)).sort(), ['latest.json', 'previous.json']);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('SyncManager diff: detects newly added module and unhidden section', () => {
  const sm = new SyncManager();
  const oldSnap = {
    timestamp: '2026-09-05T10:00:00Z',
    courses: [{
      id: 1610,
      fullname: 'CSci 144',
      sections: [
        {
          number: 0,
          name: 'General',
          hidden: false,
          activities: [{ id: 1, type: 'forum', name: 'Announcements', link: 'http://a', hidden: false }]
        },
        {
          number: 1,
          name: 'Midterms',
          hidden: true,
          activities: []
        }
      ]
    }],
    assignments: [],
  };

  const newSnap = {
    timestamp: '2026-09-06T10:00:00Z',
    courses: [{
      id: 1610,
      fullname: 'CSci 144',
      sections: [
        {
          number: 0,
          name: 'General',
          hidden: false,
          activities: [
            { id: 1, type: 'forum', name: 'Announcements', link: 'http://a', hidden: false },
            { id: 2, type: 'resource', name: 'Lecture 1 Slides', link: 'http://b', hidden: false, fileType: 'pdf' }
          ]
        },
        {
          number: 1,
          name: 'Midterms',
          hidden: false,
          activities: []
        }
      ]
    }],
    assignments: [],
  };

  const diff = sm.diffSnapshots(oldSnap, newSnap);
  assert.equal(diff.hasChanges, true);
  assert.equal(diff.totalChangeCount, 2);
  assert.equal(diff.changes.modulesAdded.length, 1);
  assert.equal(diff.changes.modulesAdded[0].name, 'Lecture 1 Slides');
  assert.equal(diff.changes.modulesAdded[0].fileType, 'pdf');
  assert.equal(diff.changes.sectionsUnhidden.length, 1);
  assert.equal(diff.changes.sectionsUnhidden[0].sectionName, 'Midterms');

  const report = sm.formatDiffReport(diff);
  assert.match(report, /NEW LESSONS & MATERIALS ADDED/);
  assert.match(report, /Lecture 1 Slides/);
  assert.match(report, /PREVIOUSLY HIDDEN CONTENT REVEALED/);
  assert.match(report, /Midterms/);
});

test('SyncManager diff: detects deadline change and submission status change', () => {
  const sm = new SyncManager();
  const oldSnap = {
    timestamp: '2026-09-05T10:00:00Z',
    courses: [{ id: 100, fullname: 'Course 1', sections: [] }],
    assignments: [
      {
        id: 501,
        courseid: 100,
        coursename: 'Course 1',
        name: 'Project 1',
        duedate: 'Friday, 12 Sept 2026, 11:59 PM',
        submissionStatus: 'No attempt',
        grade: 'No grade',
      }
    ],
  };

  const newSnap = {
    timestamp: '2026-09-06T10:00:00Z',
    courses: [{ id: 100, fullname: 'Course 1', sections: [] }],
    assignments: [
      {
        id: 501,
        courseid: 100,
        coursename: 'Course 1',
        name: 'Project 1',
        duedate: 'Monday, 15 Sept 2026, 11:59 PM',
        submissionStatus: 'Submitted for grading',
        grade: 'No grade',
      }
    ],
  };

  const diff = sm.diffSnapshots(oldSnap, newSnap);
  assert.equal(diff.hasChanges, true);
  assert.equal(diff.changes.deadlinesChanged.length, 1);
  assert.equal(diff.changes.deadlinesChanged[0].oldDate, 'Friday, 12 Sept 2026, 11:59 PM');
  assert.equal(diff.changes.deadlinesChanged[0].newDate, 'Monday, 15 Sept 2026, 11:59 PM');
  assert.equal(diff.changes.submissionStatusChanged.length, 1);
  assert.equal(diff.changes.submissionStatusChanged[0].newStatus, 'Submitted for grading');

  const report = sm.formatDiffReport(diff);
  assert.match(report, /DEADLINE \/ DUE DATE CHANGES/);
  assert.match(report, /WAS: Friday, 12 Sept/);
  assert.match(report, /NOW: Monday, 15 Sept/);
  assert.match(report, /SUBMISSION & GRADE UPDATES/);
});

test('SyncManager diff: handles course enrollment additions and drops', () => {
  const sm = new SyncManager();
  const oldSnap = {
    timestamp: '2026-09-01T00:00:00Z',
    courses: [{ id: 100, fullname: 'Course Old', sections: [] }],
    assignments: [],
  };

  const newSnap = {
    timestamp: '2026-09-06T00:00:00Z',
    courses: [{ id: 200, fullname: 'Course New', sections: [] }],
    assignments: [],
  };

  const diff = sm.diffSnapshots(oldSnap, newSnap);
  assert.equal(diff.hasChanges, true);
  assert.equal(diff.changes.coursesAdded.length, 1);
  assert.equal(diff.changes.coursesAdded[0].id, 200);
  assert.equal(diff.changes.coursesRemoved.length, 1);
  assert.equal(diff.changes.coursesRemoved[0].id, 100);

  const report = sm.formatDiffReport(diff);
  assert.match(report, /NEW COURSE ENROLLMENTS/);
  assert.match(report, /COURSES UNENROLLED OR REMOVED/);
});

test('SyncManager persistence and rotation', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee_test_'));
  try {
    const sm = new SyncManager({ snapshotsDir: tmpDir });
    await sm.init();

    const snap1 = { timestamp: '2026-09-01T00:00:00Z', courseCount: 1, courses: [], assignments: [] };
    await sm.saveSnapshot(snap1);

    const loaded1 = await sm.getLatestSnapshot();
    assert.equal(loaded1.timestamp, '2026-09-01T00:00:00Z');
    assert.equal(await sm.getPreviousSnapshot(), null);

    // Save snap2 -> snap1 becomes previous
    const snap2 = { timestamp: '2026-09-02T00:00:00Z', courseCount: 2, courses: [], assignments: [] };
    await sm.saveSnapshot(snap2);

    const loadedLatest = await sm.getLatestSnapshot();
    const loadedPrev = await sm.getPreviousSnapshot();
    assert.equal(loadedLatest.timestamp, '2026-09-02T00:00:00Z');
    assert.equal(loadedPrev.timestamp, '2026-09-01T00:00:00Z');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('SyncManager diff: detects section summary, renamed, hidden items, and grade updates', () => {
  const sm = new SyncManager();
  const oldSnap = {
    timestamp: '2026-09-05T00:00:00Z',
    courses: [{
      id: 100,
      fullname: 'CS 101',
      sections: [
        {
          number: 1,
          name: 'Old Topic Name',
          hidden: false,
          summary: 'Old syllabus notes',
          activities: [
            { id: 10, type: 'resource', name: 'File 1', link: 'http://f1', hidden: false, description: 'Read page 1' },
            { id: 11, type: 'quiz', name: 'Quiz 1', link: 'http://q1', hidden: false },
          ]
        },
        {
          number: 2,
          name: 'Topic 2',
          hidden: false,
          summary: '',
          activities: []
        }
      ]
    }],
    assignments: [
      { id: 201, courseid: 100, coursename: 'CS 101', name: 'Lab 1', duedate: 'Sept 10', submissionStatus: 'Submitted', grade: 'No grade' }
    ],
    timeline: [
      { id: 301, name: 'Quiz 1 closes', coursename: 'CS 101', formattedtime: 'Sept 10, 11:59 PM' }
    ]
  };

  const newSnap = {
    timestamp: '2026-09-06T00:00:00Z',
    courses: [{
      id: 100,
      fullname: 'CS 101',
      sections: [
        {
          number: 1,
          name: 'New Topic Name',
          hidden: true, // Concealed section
          summary: 'Updated syllabus notes: Zoom link added',
          activities: [
            { id: 10, type: 'resource', name: 'File 1', link: 'http://f1', hidden: false, description: 'Read pages 1 to 20' }
          ]
        },
        {
          number: 2,
          name: 'Topic 2',
          hidden: false,
          summary: '',
          activities: [
            // Moved Quiz 1 from section 1 to section 2, and hid it
            { id: 11, type: 'quiz', name: 'Quiz 1', link: 'http://q1', hidden: true }
          ]
        }
      ]
    }],
    assignments: [
      // Grade updated without submission status change
      { id: 201, courseid: 100, coursename: 'CS 101', name: 'Lab 1', duedate: 'Sept 10', submissionStatus: 'Submitted', grade: '98/100' }
    ],
    timeline: [
      { id: 301, name: 'Quiz 1 closes', coursename: 'CS 101', formattedtime: 'Sept 10, 11:59 PM' },
      { id: 302, name: 'Midterm Exam Opens', coursename: 'CS 101', formattedtime: 'Sept 15, 8:00 AM' }
    ]
  };

  const diff = sm.diffSnapshots(oldSnap, newSnap);
  assert.equal(diff.hasChanges, true);

  // Check section summary change
  assert.equal(diff.changes.sectionsSummaryUpdated.length, 1);
  assert.equal(diff.changes.sectionsSummaryUpdated[0].newSummary, 'Updated syllabus notes: Zoom link added');

  // Check renamed section
  assert.equal(diff.changes.sectionsRenamed.length, 1);
  assert.equal(diff.changes.sectionsRenamed[0].oldName, 'Old Topic Name');
  assert.equal(diff.changes.sectionsRenamed[0].newName, 'New Topic Name');

  // Check hidden section and hidden module
  assert.equal(diff.changes.sectionsHidden.length, 1);
  assert.equal(diff.changes.modulesHidden.length, 1);
  assert.equal(diff.changes.modulesHidden[0].id, 11);

  // Check module description change
  assert.equal(diff.changes.modulesUpdated.length, 2);
  const file1Update = diff.changes.modulesUpdated.find(m => m.id === 10);
  assert.ok(file1Update.changes.some(c => c.includes('Instructions/notes updated')));

  // Check module section move
  const quiz1Update = diff.changes.modulesUpdated.find(m => m.id === 11);
  assert.ok(quiz1Update.changes.some(c => c.includes('Moved from Section 1')));

  // Check grade update
  assert.equal(diff.changes.gradesUpdated.length, 1);
  assert.equal(diff.changes.gradesUpdated[0].oldGrade, 'No grade');
  assert.equal(diff.changes.gradesUpdated[0].newGrade, '98/100');

  // Check timeline added
  assert.equal(diff.changes.timelineAdded.length, 1);
  assert.equal(diff.changes.timelineAdded[0].name, 'Midterm Exam Opens');

  // Verify formatDiffReport prints all categories
  const report = sm.formatDiffReport(diff);
  assert.match(report, /RENAMED SECTIONS/);
  assert.match(report, /SECTION SUMMARY & ANNOUNCEMENT UPDATES/);
  assert.match(report, /CONTENT HIDDEN BY INSTRUCTORS/);
  assert.match(report, /NEW GRADES POSTED BY INSTRUCTORS/);
  assert.match(report, /NEW CALENDAR EVENTS & QUIZ WINDOWS/);
  assert.match(report, /UPDATED LESSONS \/ FILES \/ DESCRIPTIONS/);
});

test('SyncManager buildSnapshot single-course merges without truncating other courses', async (t) => {
  const snapshotsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-single-course-'));
  t.after(() => fs.rm(snapshotsDir, { recursive: true, force: true }));
  const sm = new SyncManager({ snapshotsDir });

  const mockClient = {
    checkStatus: async () => ({ authenticated: true, user: { id: 1, fullname: 'Student' } }),
    getCourseContents: async (id) => ({
      id,
      title: `Course ${id} Updated`,
      url: `http://c/${id}`,
      sections: [{ number: 1, name: 'T1', activities: [{ id: 99, type: 'resource', name: 'New Slide' }] }]
    }),
    getAssignments: async () => [
      { id: 701, courseid: 200, name: 'Assign 200', duedate: 'D1', submissionStatus: 'S1', grade: 'G1' }
    ],
    getTimeline: async () => [],
    baseUrl: 'https://elearning.vsu.edu.ph',
  };

  const baseSnapshot = {
    version: 1,
    timestamp: '2026-09-01T00:00:00Z',
    courseCount: 3,
    courses: [
      { id: 100, fullname: 'Course 100', sections: [] },
      { id: 200, fullname: 'Course 200', sections: [] },
      { id: 300, fullname: 'Course 300', sections: [] }
    ],
    assignments: [
      { id: 700, courseid: 100, name: 'Assign 100', duedate: 'D0', submissionStatus: 'S0', grade: 'G0' }
    ],
    timeline: []
  };

  // Syncing only course 200 with baseSnapshot should merge, NOT delete courses 100 and 300
  const merged = await sm.buildSnapshot({
    client: mockClient,
    courseId: 200,
    baseSnapshot,
  });

  assert.equal(merged.courseCount, 3);
  assert.deepEqual(merged.courses.map(c => c.id), [100, 200, 300]);
  assert.equal(merged.courses.find(c => c.id === 200).fullname, 'Course 200 Updated');
  // Assignments for course 100 preserved, course 200 assignment added
  assert.equal(merged.assignments.length, 2);
  assert.ok(merged.assignments.some(a => a.courseid === 100));
  assert.ok(merged.assignments.some(a => a.courseid === 200));
});

test('SyncManager autoDownloadNewMaterials collects from unhidden and updated items', async () => {
  const sm = new SyncManager();

  const downloadedUrls = [];
  const mockClient = {
    downloadResource: async (url, targetPath, options) => {
      downloadedUrls.push({ url, targetPath, force: options?.force });
      return { savedPath: targetPath, size: 1234, skipped: false };
    }
  };

  const diffResult = {
    hasChanges: true,
    changes: {
      modulesAdded: [
        { type: 'resource', name: 'Add1.pdf', link: 'http://add1', sectionNumber: 1, sectionName: 'Topic 1', courseName: 'CS1' }
      ],
      modulesUnhidden: [
        { type: 'resource', name: 'Unhide1.pdf', link: 'http://unhide1', sectionNumber: 2, sectionName: 'Topic 2', courseName: 'CS1' }
      ],
      modulesUpdated: [
        {
          type: 'resource',
          name: 'Update1.pptx',
          link: 'http://update1',
          sectionNumber: 1,
          sectionName: 'Topic 1',
          courseName: 'CS1',
          changes: ['Link updated']
        }
      ]
    }
  };

  const summary = await sm.autoDownloadNewMaterials(mockClient, diffResult, '/tmp/vsuee_dl');
  assert.equal(summary.downloaded, 3);
  assert.equal(downloadedUrls.length, 3);

  // Check that update1 was requested with force: true
  const updateReq = downloadedUrls.find(d => d.url === 'http://update1');
  assert.equal(updateReq.force, true);

  // Check consistent directory structure
  assert.match(downloadedUrls[0].targetPath, /1_Topic 1[\/\\]Add1\.pdf/);
  assert.match(downloadedUrls[1].targetPath, /2_Topic 2[\/\\]Unhide1\.pdf/);
});

test('autoDownloadNewMaterials keeps collision details private in sync JSON and preserves partial counts', async () => {
  const sm = new SyncManager();
  const failed = { id: 7, courseId: 45, type: 'folder', name: 'Reports', courseName: 'Sample', link: 'https://example.invalid/folder' };
  const okay = { ...failed, id: 8, type: 'resource', name: 'Other.pdf', link: 'https://example.invalid/other' };
  let calls = 0;
  const client = {
    downloadResource: async (url, dest) => {
      calls++;
      if (url === failed.link) {
        throw Object.assign(new Error('Two folder files save as "private-synthetic-report.pdf".'), {
          code: 'FOLDER_OUTPUT_NAME_COLLISION', committedFileCount: 2,
        });
      }
      assert.equal(url, okay.link);
      return { savedPath: dest, size: 4, skipped: false };
    },
  };
  const summary = await sm.autoDownloadNewMaterials(client, {
    hasChanges: true, changes: { modulesAdded: [failed, okay] },
  }, os.tmpdir());
  assert.equal(calls, 2);
  assert.equal(summary.downloaded, 1, 'a partial folder is not counted as completed');
  const json = JSON.stringify(summary);
  assert.doesNotMatch(json, /private-synthetic-report/);
  assert.deepEqual(JSON.parse(json).files.find(item => item.moduleId === 7), {
    module: 'Reports', course: 'Sample', error: 'Two folder files share an output name. Save the conflicting files under different names.',
    errorCode: 'FOLDER_OUTPUT_NAME_COLLISION', courseId: 45, moduleId: 7, committedFileCount: 2,
  });
  assert.deepEqual(await sm.autoDownloadNewMaterials(client, { hasChanges: false }, os.tmpdir()), {
    downloaded: 0, files: [],
  });
  assert.equal(calls, 2, 'unchanged observations do not retry the collision');
});

test('SyncManager autoDownloadNewMaterials refreshes files revealed and changed together', async (t) => {
  for (const type of ['resource', 'folder']) {
    await t.test(type, async () => {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-refresh-'));
      try {
        const sm = new SyncManager({ snapshotsDir: path.join(tmpDir, 'snapshots') });
        const client = new MoodleClient();
        const link = 'https://example.invalid/lecture.pdf';
        const snapshot = (hidden, details) => ({
          timestamp: '2026-09-01T00:00:00Z',
          courses: [{
            id: 100,
            fullname: 'Test Course',
            sections: [{
              number: 1,
              name: 'Topic',
              activities: [{ id: 10, type, name: 'Lecture.pdf', link, hidden, details }],
            }],
          }],
          assignments: [],
        });
        const diff = sm.diffSnapshots(snapshot(true, 'Original lecture'), snapshot(false, 'Revised lecture'));
        assert.equal(diff.changes.modulesUnhidden.length, 1);
        assert.equal(diff.changes.modulesUpdated.length, 1);

        const targetPath = path.join(tmpDir, 'Test Course', '1_Topic', 'Lecture.pdf');
        await fs.mkdir(path.dirname(targetPath), { recursive: true });
        await fs.writeFile(targetPath, 'old lecture');

        let requests = 0;
        client.fetchWithAuth = async (url) => {
          assert.equal(url, link);
          requests++;
          return new Response('new lecture', {
            headers: { 'content-type': 'application/pdf', 'content-length': '11' },
          });
        };

        const result = await sm.autoDownloadNewMaterials(client, diff, tmpDir);
        assert.equal(requests, 1, 'overlapping change categories must still download once');
        assert.equal(await fs.readFile(targetPath, 'utf8'), 'new lecture');
        assert.equal(result.downloaded, 1);
        assert.equal(result.files.length, 1);
        assert.equal(result.files[0].isUpdate, true);
        assert.equal(result.files[0].skipped, false);
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    });
  }
});

test('SyncManager autoDownloadNewMaterials preserves force and deduplication semantics', async (t) => {
  const item = {
    id: 10, type: 'resource', name: 'Lecture.pdf',
    link: 'https://example.invalid/lecture.pdf',
    courseName: 'Test Course', sectionNumber: 1, sectionName: 'Topic',
  };
  for (const [label, changes, options, expectedUpdate, expectedForce] of [
    ['added and updated', { modulesAdded: [item], modulesUpdated: [{ ...item, changes: ['Link updated'] }] }, {}, true, true],
    ['repeated updates', { modulesUpdated: [{ ...item, changes: ['Link updated'] }, { ...item, changes: ['Renamed: Lecture'] }] }, {}, true, true],
    ['reveal without file update', { modulesUnhidden: [item], modulesUpdated: [{ ...item, changes: ['Completion status: Completed'] }] }, {}, false, false],
    ['explicit force', { modulesUnhidden: [item] }, { force: true }, false, true],
  ]) {
    await t.test(label, async () => {
      const calls = [];
      const client = {
        downloadResource: async (url, targetPath, downloadOptions) => {
          calls.push({ url, force: downloadOptions.force });
          return { savedPath: targetPath, size: 11, skipped: false };
        },
      };
      const sm = new SyncManager();
      const result = await sm.autoDownloadNewMaterials(client, { hasChanges: true, changes }, os.tmpdir(), options);
      assert.deepEqual(calls, [{ url: item.link, force: expectedForce }]);
      assert.equal(result.files.length, 1);
      assert.equal(result.files[0].isUpdate, expectedUpdate);
    });
  }
});

test('SyncManager diff: detects sections reordered via persistent section database IDs', () => {
  const sm = new SyncManager();
  const oldSnap = {
    timestamp: '2026-09-01T00:00:00Z',
    courses: [{
      id: 1610,
      fullname: 'CSci 144',
      sections: [
        { id: 9001, number: 1, name: 'Syllabus', activities: [] },
        { id: 9002, number: 2, name: 'Module 1 Architecture', activities: [] },
      ]
    }],
    assignments: [],
  };

  const newSnap = {
    timestamp: '2026-09-06T00:00:00Z',
    courses: [{
      id: 1610,
      fullname: 'CSci 144',
      sections: [
        // Instructor swapped sections: Module 1 is now section 1, Syllabus is now section 2
        { id: 9002, number: 1, name: 'Module 1 Architecture', activities: [] },
        { id: 9001, number: 2, name: 'Syllabus', activities: [] },
      ]
    }],
    assignments: [],
  };

  const diff = sm.diffSnapshots(oldSnap, newSnap);
  assert.equal(diff.hasChanges, true);
  assert.equal(diff.changes.sectionsReordered.length, 2);

  const reordered1 = diff.changes.sectionsReordered.find(s => s.sectionName === 'Module 1 Architecture');
  assert.equal(reordered1.oldNumber, 2);
  assert.equal(reordered1.newNumber, 1);

  const reordered2 = diff.changes.sectionsReordered.find(s => s.sectionName === 'Syllabus');
  assert.equal(reordered2.oldNumber, 1);
  assert.equal(reordered2.newNumber, 2);

  const report = sm.formatDiffReport(diff);
  assert.match(report, /REORDERED SECTIONS/);
  assert.match(report, /Module 1 Architecture/);
});

test('SyncManager diff: detects coursesUnhidden and coursesHidden transitions', () => {
  const sm = new SyncManager();
  const oldSnap = {
    timestamp: '2026-09-01T00:00:00Z',
    courses: [
      { id: 100, fullname: 'Course A', hidden: true, sections: [] },
      { id: 200, fullname: 'Course B', hidden: false, sections: [] },
    ],
    assignments: [],
  };

  const newSnap = {
    timestamp: '2026-09-06T00:00:00Z',
    courses: [
      // Course A is revealed (unhidden)
      { id: 100, fullname: 'Course A', hidden: false, sections: [] },
      // Course B is archived / hidden
      { id: 200, fullname: 'Course B', hidden: true, sections: [] },
    ],
    assignments: [],
  };

  const diff = sm.diffSnapshots(oldSnap, newSnap);
  assert.equal(diff.hasChanges, true);
  assert.equal(diff.changes.coursesUnhidden.length, 1);
  assert.equal(diff.changes.coursesUnhidden[0].id, 100);
  assert.equal(diff.changes.coursesHidden.length, 1);
  assert.equal(diff.changes.coursesHidden[0].id, 200);

  const report = sm.formatDiffReport(diff);
  assert.match(report, /COURSE CARDS SHOWN IN MY COURSES/);
  assert.match(report, /COURSE CARDS HIDDEN IN MY COURSES/);
  assert.doesNotMatch(report, /ACTIVATED|INSTRUCTOR|ARCHIVED/);
});

test('SyncManager expandHome resolves tilde and preserves non-string and relative values', () => {
  assert.equal(expandHome('~'), os.homedir());
  assert.equal(expandHome('~/test_dir'), path.join(os.homedir(), 'test_dir'));
  assert.equal(expandHome(null), null);
  assert.equal(expandHome(undefined), undefined);
  assert.equal(expandHome(999), 999);
});

test('SyncManager notifySystem handles special characters safely without throwing', () => {
  const sm = new SyncManager();
  // Should not throw even with quotes, backticks, newlines, and unicode
  assert.doesNotThrow(() => {
    sm.notifySystem('VSUEE "Instructor\'s" Notice', 'New update: `File $1 & "quotes"`\nLine 2');
  });
});


function collectionBaseline() {
  return {
    version: 1,
    timestamp: '2026-09-01T00:00:00Z',
    user: { id: 1, fullname: 'Synthetic student' },
    courseCount: 2,
    totalModules: 0,
    courses: [10, 20].map(id => ({ id, fullname: `Synthetic ${id}`, sections: [] })),
    assignments: [10, 20].map((courseid, i) => ({
      id: 51 + i, courseid, name: `Synthetic assignment ${i}`, duedate: 'Tomorrow',
      submissionStatus: 'No attempt', grade: 'No grade',
    })),
    timeline: [{ id: 71, courseid: 10, name: 'Synthetic deadline', formattedtime: 'Tomorrow' }],
  };
}

function collectionClient(base = collectionBaseline()) {
  return {
    baseUrl: 'https://synthetic.invalid',
    checkStatus: async () => ({ authenticated: true, user: base.user }),
    getCourses: async () => base.courses,
    getCourseContents: async id => ({ title: `Synthetic ${id}`, sections: [] }),
    getAssignments: async () => [],
    getTimeline: async () => [],
  };
}

async function withCollectionManager(run) {
  const snapshotsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee_collections_'));
  try {
    await run(new SyncManager({ snapshotsDir }));
  } finally {
    await fs.rm(snapshotsDir, { recursive: true, force: true });
  }
}

test('snapshot writer rejects overlap without taking over a reserved directory', async () => {
  await withCollectionManager(async sm => {
    const initial = collectionBaseline();
    await sm.saveSnapshot(initial);
    const lock = path.join(sm.snapshotsDir, 'snapshot-writer.lock');
    let release;
    const wait = new Promise(resolve => { release = resolve; });
    let notify;
    const ready = new Promise(resolve => { notify = resolve; });
    const update = { ...initial, timestamp: '2026-09-02T00:00:00Z' };
    const first = sm.withSnapshotWriter(async save => {
      notify();
      await wait;
      await save(update);
    });
    try {
      await Promise.race([ready, first]);
      await assert.rejects(sm.withSnapshotWriter(() => assert.fail('Second writer started')), /Another snapshot update/);
      await assert.rejects(sm.saveSnapshot(initial), /Another snapshot update/);
      assert.equal((await sm.getLatestSnapshot()).timestamp, initial.timestamp);
      assert.equal((await fs.stat(lock)).isDirectory(), true);
    } finally {
      release();
      await first;
    }
    assert.equal((await sm.getLatestSnapshot()).timestamp, update.timestamp);
    await assert.rejects(fs.stat(lock), { code: 'ENOENT' });

    await fs.mkdir(lock);
    await assert.rejects(sm.saveSnapshot(initial), /Another snapshot update/);
    assert.equal((await fs.stat(lock)).isDirectory(), true);
    await fs.rmdir(lock);
    await sm.saveSnapshot(initial);
    assert.equal((await sm.getLatestSnapshot()).timestamp, initial.timestamp);
  });
});

test('actual snapshot CLI writers respect an existing lock while local diff remains readable', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-writer-cli-'));
  try {
    const snapshotsDir = path.join(home, '.config', 'vsuee', 'snapshots');
    const sm = new SyncManager({ snapshotsDir });
    await sm.saveSnapshot(collectionBaseline());
    const before = await fs.readFile(sm.latestFile);
    const lock = path.join(snapshotsDir, 'snapshot-writer.lock');
    await fs.mkdir(lock);
    const cliUrl = new URL('../bin/vsuee.mjs', import.meta.url);
    const clientUrl = new URL('../lib/moodle-client.mjs', import.meta.url);
    const run = args => {
      const argv = JSON.stringify([process.execPath, fileURLToPath(cliUrl), ...args]);
      const code = `const { MoodleClient } = await import(${JSON.stringify(clientUrl.href)});
        globalThis.fetch = async () => { throw Error('Fixture forbids network'); };
        MoodleClient.prototype.init = async () => {};
        MoodleClient.prototype.ensureAuthenticated = async () => { throw Error('AUTH reached'); };
        MoodleClient.prototype.checkStatus = async () => { throw Error('STATUS reached'); };
        process.argv = ${argv}; await import(${JSON.stringify(cliUrl.href)});`;
      return spawnSync(process.execPath, ['--input-type=module', '--eval', code],
        { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8', timeout: 10000 });
    };
    for (const args of [['sync', '--json'], ['watch', '--once', '--no-notify'], ['monitor', '--once', '--no-notify']]) {
      const result = run(args);
      assert.equal(result.error, undefined);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Another snapshot update/);
      assert.doesNotMatch(result.stdout + result.stderr, /AUTH reached|STATUS reached|Retrying/);
      assert.deepEqual(await fs.readFile(sm.latestFile), before);
      assert.equal((await fs.stat(lock)).isDirectory(), true);
    }
    const preview = run(['diff', '--json']);
    assert.equal(preview.status, 0, preview.stderr);
    assert.deepEqual(await fs.readFile(sm.latestFile), before);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('stopping a watcher around lock acquisition or collection does not start new work', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-writer-stop-'));
  try {
    const snapshotsDir = path.join(home, '.config', 'vsuee', 'snapshots');
    const sm = new SyncManager({ snapshotsDir });
    await sm.saveSnapshot(collectionBaseline());
    const before = await fs.readFile(sm.latestFile);
    const cliUrl = new URL('../bin/vsuee.mjs', import.meta.url);
    const clientUrl = new URL('../lib/moodle-client.mjs', import.meta.url);
    const managerUrl = new URL('../lib/sync-manager.mjs', import.meta.url);
    for (const command of ['watch', 'monitor']) {
      for (const stage of ['lock', 'collection']) {
        const argv = JSON.stringify([process.execPath, fileURLToPath(cliUrl), command, '--once', '--download-new', '--notify']);
        const code = `const { MoodleClient } = await import(${JSON.stringify(clientUrl.href)});
          const { SyncManager } = await import(${JSON.stringify(managerUrl.href)});
          const { default: fs } = await import('node:fs/promises');
          const mkdir = fs.mkdir;
          fs.mkdir = async (dir, options) => {
            const result = await mkdir(dir, options);
            if (${JSON.stringify(stage)} === 'lock' && String(dir).endsWith('snapshot-writer.lock')) process.emit('SIGTERM');
            return result;
          };
          globalThis.fetch = async () => { throw Error('Fixture forbids network'); };
          MoodleClient.prototype.init = async () => {};
          MoodleClient.prototype.ensureAuthenticated = async () => {
            if (${JSON.stringify(stage)} === 'lock') throw Error('Unexpected auth');
          };
          MoodleClient.prototype.checkStatus = async () => ({ authenticated: true });
          MoodleClient.prototype.getCourses = async () => [];
          MoodleClient.prototype.getAssignments = async () => [];
          MoodleClient.prototype.getTimeline = async () => { process.emit('SIGTERM'); return []; };
          SyncManager.prototype.notifySystem = () => { throw Error('Unexpected notice'); };
          SyncManager.prototype.autoDownloadNewMaterials = async () => { throw Error('Unexpected download'); };
          process.argv = ${argv}; await import(${JSON.stringify(cliUrl.href)});`;
        const result = spawnSync(process.execPath, ['--input-type=module', '--eval', code],
          { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8', timeout: 10000 });
        assert.equal(result.error, undefined);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stderr, '');
        assert.match(result.stdout, /Watcher stopped by user/);
        assert.doesNotMatch(result.stdout, /Change detected/);
        assert.deepEqual(await fs.readFile(sm.latestFile), before);
        await assert.rejects(fs.stat(path.join(snapshotsDir, 'snapshot-writer.lock')), { code: 'ENOENT' });
      }
    }
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('stopping a watcher aborts its pending HTTP operation before releasing the writer', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-writer-abort-'));
  try {
    const cliUrl = new URL('../bin/vsuee.mjs', import.meta.url);
    const clientUrl = new URL('../lib/moodle-client.mjs', import.meta.url);
    for (const command of ['watch', 'monitor']) {
      const argv = JSON.stringify([process.execPath, fileURLToPath(cliUrl), command, '--once', '--no-notify']);
      const code = `const { MoodleClient } = await import(${JSON.stringify(clientUrl.href)});
        MoodleClient.prototype.init = async () => {};
        MoodleClient.prototype.ensureAuthenticated = async function() {
          await this.fetchWithAuth('https://example.invalid/vsuee-offline-abort');
        };
        globalThis.fetch = (_url, { signal } = {}) => new Promise((resolve, reject) => {
          const guard = setTimeout(() => reject(Error('Fixture saw no transport abort')), 500);
          signal?.addEventListener('abort', () => {
            clearTimeout(guard);
            console.log('Synthetic transport aborted');
            reject(signal.reason);
          }, { once: true });
          setImmediate(() => process.emit('SIGTERM'));
        });
        process.argv = ${argv}; await import(${JSON.stringify(cliUrl.href)});`;
      const result = spawnSync(process.execPath, ['--input-type=module', '--eval', code],
        { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8', timeout: 10000 });
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, '');
      assert.match(result.stdout, /Synthetic transport aborted[\s\S]*Watcher stopped by user/);
      const snapshotsDir = path.join(home, '.config', 'vsuee', 'snapshots');
      assert.deepEqual(await fs.readdir(snapshotsDir), []);
    }
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('a failed snapshot commit still reports its error if a watcher stops during it', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-writer-commit-stop-'));
  try {
    const cliUrl = new URL('../bin/vsuee.mjs', import.meta.url);
    const clientUrl = new URL('../lib/moodle-client.mjs', import.meta.url);
    const argv = JSON.stringify([process.execPath, fileURLToPath(cliUrl), 'watch', '--once', '--no-notify']);
    const code = `const { MoodleClient } = await import(${JSON.stringify(clientUrl.href)});
      const { default: fs } = await import('node:fs/promises');
      const { basename } = await import('node:path');
      const rename = fs.rename;
      fs.rename = async (source, dest) => {
        if (basename(dest) === 'latest.json') {
          process.emit('SIGTERM');
          throw Error('Synthetic final rename failed');
        }
        return rename(source, dest);
      };
      globalThis.fetch = async () => { throw Error('Fixture forbids network'); };
      MoodleClient.prototype.init = async () => {};
      MoodleClient.prototype.ensureAuthenticated = async () => {};
      MoodleClient.prototype.checkStatus = async () => ({ authenticated: true });
      MoodleClient.prototype.getCourses = async () => [];
      MoodleClient.prototype.getAssignments = async () => [];
      MoodleClient.prototype.getTimeline = async () => [];
      process.argv = ${argv}; await import(${JSON.stringify(cliUrl.href)});`;
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', code],
      { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8', timeout: 10000 });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Synthetic final rename failed/);
    assert.doesNotMatch(result.stdout + result.stderr, /Initial baseline snapshot saved|Retrying/);
    const snapshotsDir = path.join(home, '.config', 'vsuee', 'snapshots');
    await assert.rejects(fs.stat(path.join(snapshotsDir, 'latest.json')), { code: 'ENOENT' });
    await assert.rejects(fs.stat(path.join(snapshotsDir, 'snapshot-writer.lock')), { code: 'ENOENT' });
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('a failed snapshot read still reports its error if a watcher stops during it', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-writer-commit-stop-'));
  try {
    const cliUrl = new URL('../bin/vsuee.mjs', import.meta.url);
    const clientUrl = new URL('../lib/moodle-client.mjs', import.meta.url);
    const argv = JSON.stringify([process.execPath, fileURLToPath(cliUrl), 'watch', '--once', '--no-notify']);
    const code = `const { MoodleClient } = await import(${JSON.stringify(clientUrl.href)});
      const { SyncManager } = await import(${JSON.stringify(new URL('../lib/sync-manager.mjs', import.meta.url).href)});
      SyncManager.prototype.getLatestSnapshot = async () => {
        process.emit('SIGTERM');
        throw Error('Synthetic latest read failed');
      };
      globalThis.fetch = async () => { throw Error('Fixture forbids network'); };
      MoodleClient.prototype.init = async () => {};
      MoodleClient.prototype.ensureAuthenticated = async () => {};
      MoodleClient.prototype.checkStatus = async () => ({ authenticated: true });
      MoodleClient.prototype.getCourses = async () => [];
      MoodleClient.prototype.getAssignments = async () => [];
      MoodleClient.prototype.getTimeline = async () => [];
      process.argv = ${argv}; await import(${JSON.stringify(cliUrl.href)});`;
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', code],
      { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8', timeout: 10000 });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Synthetic latest read failed/);
    assert.doesNotMatch(result.stdout + result.stderr, /Initial baseline snapshot saved|Retrying/);
    const snapshotsDir = path.join(home, '.config', 'vsuee', 'snapshots');
    await assert.rejects(fs.stat(path.join(snapshotsDir, 'latest.json')), { code: 'ENOENT' });
    await assert.rejects(fs.stat(path.join(snapshotsDir, 'snapshot-writer.lock')), { code: 'ENOENT' });
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('a failed snapshot operation releases its writer reservation', async () => {
  await withCollectionManager(async sm => {
    await assert.rejects(sm.withSnapshotWriter(async () => { throw new Error('Synthetic operation failed'); }),
      /Synthetic operation failed/);
    await sm.saveSnapshot(collectionBaseline());
    assert.deepEqual(await sm.getLatestSnapshot(), collectionBaseline());
  });
});

test('a corrupt latest snapshot is not a fresh start and cannot be silently replaced', async () => {
  await withCollectionManager(async sm => {
    assert.equal(await sm.getLatestSnapshot(), null);
    assert.equal(await sm.getPreviousSnapshot(), null);
    const invalidUtf8 = Buffer.concat([Buffer.from('{"name":"sensitive-fixture-marker'),
      Buffer.from([0xff]), Buffer.from('"}')]);
    for (const raw of ['{"sensitive-fixture-marker":', '', 'null', '[]', '42', invalidUtf8]) {
      await fs.writeFile(sm.latestFile, raw);
      const sanitized = err => /Invalid snapshot.*latest\.json/.test(err.message) &&
        !err.message.includes('sensitive-fixture-marker') && !err.message.includes(sm.snapshotsDir);
      await assert.rejects(sm.getLatestSnapshot(), sanitized);
      await assert.rejects(sm.saveSnapshot(collectionBaseline()), sanitized);
      assert.deepEqual(await fs.readFile(sm.latestFile), Buffer.from(raw));
      assert.deepEqual(await fs.readdir(sm.snapshotsDir), ['latest.json']);
    }
    await fs.unlink(sm.latestFile);
    await sm.saveSnapshot(collectionBaseline());
    assert.deepEqual(await sm.getLatestSnapshot(), collectionBaseline());
  });
});

test('dangling snapshot links are unreadable rather than missing on POSIX', { skip: process.platform === 'win32' }, async () => {
  await withCollectionManager(async sm => {
    const target = path.join(sm.snapshotsDir, 'not-a-snapshot');
    for (const [file, load] of [[sm.latestFile, () => sm.getLatestSnapshot()], [sm.previousFile, () => sm.getPreviousSnapshot()]]) {
      await fs.symlink(target, file);
      const sanitized = err => /Unable to read snapshot/.test(err.message) &&
        err.message.includes(path.basename(file)) && !err.message.includes(target);
      await assert.rejects(load(), sanitized);
      if (file === sm.latestFile) await assert.rejects(sm.saveSnapshot(collectionBaseline()), sanitized);
      assert.equal(await fs.readlink(file), target);
    }
  });
});

test('a malformed historical snapshot cannot masquerade as missing when reading it', async () => {
  await withCollectionManager(async sm => {
    await fs.writeFile(sm.previousFile, 'bad');
    await assert.rejects(sm.getPreviousSnapshot(), /Invalid snapshot.*previous\.json/);
    assert.equal(await fs.readFile(sm.previousFile, 'utf8'), 'bad');
    await fs.unlink(sm.previousFile);
    await fs.mkdir(sm.previousFile);
    await assert.rejects(sm.getPreviousSnapshot(), /Unable to read snapshot.*previous\.json/);
  });
});

test('saved course inventories must be arrays of objects when provided', async () => {
  await withCollectionManager(async sm => {
    const snapshot = collectionBaseline();
    const missing = { ...snapshot };
    delete missing.courses;
    const empty = { ...snapshot, courses: [] };
    for (const [file, name, read] of [
      [sm.latestFile, 'latest.json', () => sm.getLatestSnapshot()],
      [sm.previousFile, 'previous.json', () => sm.getPreviousSnapshot()],
    ]) {
      for (const courses of [null, {}, [null], [[]], [42]]) {
        const raw = JSON.stringify({ ...snapshot, courses, marker: 'private-fixture-marker' });
        await fs.writeFile(file, raw);
        const expected = 'Invalid snapshot "' + name + '". Preserve a backup before rebuilding the snapshot.';
        await assert.rejects(read(), { message: expected });
        if (file === sm.latestFile) await assert.rejects(sm.saveSnapshot(snapshot), { message: expected });
        assert.equal(await fs.readFile(file, 'utf8'), raw);
      }
      for (const allowed of [snapshot, empty, missing]) {
        await fs.writeFile(file, JSON.stringify(allowed));
        assert.deepEqual(await read(), allowed);
      }
    }

    const removal = sm.diffSnapshots(snapshot, empty);
    assert.deepEqual(removal.changes.coursesRemoved.map(course => course.id), snapshot.courses.map(course => course.id));
    assert.equal(sm.diffSnapshots(missing, empty).hasChanges, false);
    assert.deepEqual((await fs.readdir(sm.snapshotsDir)).sort(), ['latest.json', 'previous.json']);
  });
});

test('offline CLI diff reports malformed saved inventory as a JSON error without rewriting snapshots', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-offline-inventory-'));
  try {
    const dir = path.join(home, '.config', 'vsuee', 'snapshots');
    await fs.mkdir(dir, { recursive: true });
    const previous = path.join(dir, 'previous.json');
    const latest = path.join(dir, 'latest.json');
    const snapshot = collectionBaseline();
    const valid = JSON.stringify(snapshot);
    const invalid = JSON.stringify({ ...snapshot, courses: null, marker: 'private-fixture-marker' });
    await fs.writeFile(previous, valid);
    await fs.writeFile(latest, invalid);

    const cli = new URL('../bin/vsuee.mjs', import.meta.url);
    const client = new URL('../lib/moodle-client.mjs', import.meta.url);
    const env = { HOME: home, USERPROFILE: home, VSUEE_SKIP_LIVE: '1' };
    for (const key of ['PATH', 'Path', 'SystemRoot', 'ComSpec', 'TEMP', 'TMP', 'TMPDIR']) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }

    const script = [
      'const refuse = () => { process.stderr.write("Unexpected network or authentication\\n"); throw new Error("Offline fixture"); };',
      'globalThis.fetch = refuse;',
      'const { MoodleClient } = await import(' + JSON.stringify(client.href) + ');',
      'MoodleClient.prototype.init = async () => {};',
      'MoodleClient.prototype.checkStatus = MoodleClient.prototype.ensureAuthenticated = refuse;',
      'process.argv = ' + JSON.stringify([process.execPath, fileURLToPath(cli), 'diff', '--json']) + ';',
      'await import(' + JSON.stringify(cli.href) + ');',
    ].join('\n');

    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
      env, encoding: 'utf8', timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(result.stdout, '');
    assert.deepEqual(JSON.parse(result.stderr), {
      error: true,
      message: 'Invalid snapshot "latest.json". Preserve a backup before rebuilding the snapshot.',
    });
    assert.equal(await fs.readFile(previous, 'utf8'), valid);
    assert.equal(await fs.readFile(latest, 'utf8'), invalid);
    assert.deepEqual((await fs.readdir(dir)).sort(), ['latest.json', 'previous.json']);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('failed snapshot publication leaves the authoritative latest snapshot unchanged', async () => {
  await withCollectionManager(async sm => {
    const base = collectionBaseline();
    await sm.saveSnapshot(base);
    const previousBytes = await fs.readFile(sm.latestFile, 'utf8');
    await fs.unlink(sm.manifestFile);
    await fs.mkdir(sm.manifestFile);
    const proposed = { ...base, timestamp: '2026-09-02T00:00:00Z', courseCount: 0, courses: [] };
    await assert.rejects(sm.saveSnapshot(proposed));
    assert.equal(await fs.readFile(sm.latestFile, 'utf8'), previousBytes);
    assert.deepEqual(await fs.readdir(sm.snapshotsDir).then(items => items.sort()), ['latest.json', 'manifest.json']);
    await fs.rmdir(sm.manifestFile);
    await sm.saveSnapshot(proposed);
    assert.equal(await fs.readFile(sm.previousFile, 'utf8'), previousBytes);
    assert.equal((await sm.getLatestSnapshot()).timestamp, proposed.timestamp);
    assert.equal(JSON.parse(await fs.readFile(sm.manifestFile, 'utf8')).lastSyncTime, proposed.timestamp);
    assert.deepEqual(await fs.readdir(sm.snapshotsDir).then(items => items.sort()), ['latest.json', 'manifest.json', 'previous.json']);
  });
});

test('failed history rotation preserves the latest snapshot and retries without a stale staging directory', async () => {
  await withCollectionManager(async sm => {
    const base = collectionBaseline();
    await sm.saveSnapshot(base);
    const before = await fs.readFile(sm.latestFile, 'utf8');
    await fs.mkdir(sm.previousFile);
    const proposed = { ...base, timestamp: '2026-09-02T00:00:00Z' };
    await assert.rejects(sm.saveSnapshot(proposed));
    assert.equal(await fs.readFile(sm.latestFile, 'utf8'), before);
    assert.equal((await fs.stat(sm.previousFile)).isDirectory(), true);
    assert.equal((await fs.readdir(sm.snapshotsDir)).some(name => name.startsWith('.snapshot-')), false);
    await fs.rmdir(sm.previousFile);
    await sm.saveSnapshot(proposed);
    assert.equal(await fs.readFile(sm.previousFile, 'utf8'), before);
    assert.equal((await sm.getLatestSnapshot()).timestamp, proposed.timestamp);
  });
});

for (const courseId of [null, 10]) {
  for (const collection of ['assignments', 'timeline']) {
    test(`buildSnapshot ${courseId ? 'single-course' : 'full'} ${collection} failure leaves saved snapshots and freshness unchanged`, async () => {
      await withCollectionManager(async sm => {
        const base = collectionBaseline();
        await sm.saveSnapshot({ ...base, timestamp: '2026-08-31T00:00:00Z' });
        await sm.saveSnapshot(base);
        const files = [sm.latestFile, sm.previousFile, sm.manifestFile];
        const before = await Promise.all(files.map(file => fs.readFile(file, 'utf8')));
        const client = collectionClient(base);
        const method = collection === 'assignments' ? 'getAssignments' : 'getTimeline';
        for (const failure of ['reject', 'invalid']) {
          client[method] = async () => {
            if (failure === 'reject') throw new Error('https://synthetic.invalid/?sesskey=synthetic-private-marker');
            return null;
          };
          await assert.rejects(async () => {
            const snapshot = await sm.buildSnapshot({ client, courseId });
            await sm.saveSnapshot(snapshot);
          }, err => {
            assert.match(err.message, /Unable to fetch.*Snapshot not updated; please retry/);
            assert.doesNotMatch(err.message, /synthetic-private-marker|sesskey|https:/);
            return true;
          });
          assert.deepEqual(await Promise.all(files.map(file => fs.readFile(file, 'utf8'))), before);
        }
        assert.deepEqual(base, collectionBaseline());
      });
    });
  }

  test(`buildSnapshot ${courseId ? 'single-course' : 'full'} successful empty collections clear only the intended assignments and all timeline data`, async () => {
    await withCollectionManager(async sm => {
      const base = collectionBaseline();
      const snapshot = await sm.buildSnapshot({ client: collectionClient(base), baseSnapshot: base, courseId });
      assert.deepEqual(snapshot.assignments.map(a => a.id), courseId ? [52] : []);
      assert.deepEqual(snapshot.timeline, []);
      assert.deepEqual(sm.diffSnapshots(base, snapshot).changes.assignmentsRemoved.map(a => a.id), courseId ? [51] : [51, 52]);
      assert.deepEqual(base, collectionBaseline());
    });
  });
}

test('buildSnapshot requests complete collections and preserves successful single-course merges', async () => {
  await withCollectionManager(async sm => {
    const base = collectionBaseline();
    const client = collectionClient(base);
    const calls = [];
    client.getCourses = async options => { calls.push(['courses', options]); return base.courses; };
    client.getAssignments = async (courseId, options) => {
      calls.push(['assignments', courseId, options]);
      return [{ ...base.assignments[0], grade: 'Synthetic updated grade' }];
    };
    client.getTimeline = async (limit, options) => {
      calls.push(['timeline', limit, options]);
      return [{ ...base.timeline[0], formattedtime: 'Later' }];
    };
    await sm.buildSnapshot({ client, baseSnapshot: base });
    assert.deepEqual(calls, [
      ['courses', { all: true, strict: true }],
      ['assignments', null, { strict: true }],
      ['timeline', 30, { strict: true }],
    ]);
    calls.length = 0;
    const snapshot = await sm.buildSnapshot({ client, baseSnapshot: base, courseId: 10 });
    assert.deepEqual(calls, [['assignments', 10, { strict: true }], ['timeline', 30, { strict: true, requireStructured: true }]]);
    assert.deepEqual(snapshot.assignments.map(a => a.id), [52, 51]);
    assert.equal(snapshot.timeline[0].formattedtime, 'Later');
    assert.deepEqual(snapshot.courses.map(c => c.id), [10, 20]);
  });
});

test('buildSnapshot catalog failure is sanitized and stops before assignments', async () => {
  await withCollectionManager(async sm => {
    const client = collectionClient();
    client.getAssignments = async () => assert.fail('Assignments must not run after a failed catalog');
    for (const failure of ['reject', 'invalid']) {
      client.getCourses = async () => {
        if (failure === 'reject') throw new Error('https://synthetic.invalid/?sesskey=synthetic-private-marker');
        return null;
      };
      await assert.rejects(sm.buildSnapshot({ client }), err => {
        assert.equal(err.message, 'Unable to fetch the course catalog. Snapshot not updated; please retry.');
        return true;
      });
    }
    assert.equal(await sm.getLatestSnapshot(), null);
  });
});

test('buildSnapshot initial collection failure creates no baseline; later success recovers cleanly', async () => {
  await withCollectionManager(async sm => {
    const client = collectionClient();
    client.getAssignments = async () => { throw new Error('synthetic unavailable'); };
    await assert.rejects(async () => sm.saveSnapshot(await sm.buildSnapshot({ client })), /Snapshot not updated/);
    assert.equal(await sm.getLatestSnapshot(), null);
    client.getAssignments = async () => [];
    const snapshot = await sm.buildSnapshot({ client });
    assert.equal(sm.diffSnapshots(null, snapshot).isInitial, true);
    await sm.saveSnapshot(snapshot);
    assert.deepEqual((await sm.getLatestSnapshot()).assignments, []);
    assert.deepEqual((await sm.getLatestSnapshot()).timeline, []);
  });
});


test('buildSnapshot rejects real client partial assignments and recovers without false removals', async () => {
  await withCollectionManager(async sm => {
    const base = collectionBaseline();
    await sm.saveSnapshot(base);
    const before = await fs.readFile(sm.latestFile, 'utf8');
    const client = new MoodleClient({ baseUrl: 'https://synthetic.invalid' });
    client.checkStatus = async () => ({ authenticated: true, user: base.user });
    client.getCourses = async () => base.courses;
    client.getCourseContents = async id => ({ title: `Synthetic ${id}`, sections: [] });
    client.getTimeline = async () => [];
    let unavailable = true;
    client.fetchWithAuth = async url => {
      const courseId = Number(new URL(url).searchParams.get('id'));
      if (unavailable && courseId === 20) return { ok: false, status: 503, text: async () => '' };
      const id = courseId === 10 ? 51 : 52;
      return { ok: true, text: async () => `<tr class="assignment"><td>Topic</td><td><a href="https://elearning.vsu.edu.ph/mod/assign/view.php?id=${id}">Synthetic assignment</a></td><td>Tomorrow</td><td>No attempt</td><td>No grade</td></tr>` };
    };
    await assert.rejects(async () => sm.saveSnapshot(await sm.buildSnapshot({ client })), /Unable to fetch all assignments/);
    assert.equal(await fs.readFile(sm.latestFile, 'utf8'), before);
    unavailable = false;
    const snapshot = await sm.buildSnapshot({ client });
    assert.deepEqual(snapshot.assignments.map(a => a.id), [51, 52]);
    assert.deepEqual(sm.diffSnapshots(base, snapshot).changes.assignmentsRemoved, []);
  });
});

test('course sync preserves the last valid snapshot across a malformed timeline timestamp', async () => {
  await withCollectionManager(async sm => {
    const client = collectionClient();
    const valid = 1788753600;
    let timestart = valid;
    client.getTimeline = MoodleClient.prototype.getTimeline;
    client.callAjax = async () => ({
      events: [{ id: 71, course: { id: 10 }, name: 'Synthetic deadline', timestart }],
    });
    const build = () => sm.buildSnapshot({ client, courseId: 10 });
    const baseline = await build();
    assert.equal(baseline.timeline[0].timestart, new Date(valid * 1000).toISOString());
    await sm.saveSnapshot(baseline);
    const before = await fs.readFile(sm.latestFile);

    timestart = 'Unknown';
    await assert.rejects(async () => sm.saveSnapshot(await build()), /Unable to fetch the timeline with course information/);
    assert.deepEqual(await fs.readFile(sm.latestFile), before);

    timestart = valid;
    const recovered = await build();
    assert.deepEqual(sm.diffSnapshots(await sm.getLatestSnapshot(), recovered).changes.timelineChanged, []);
  });
});

test('failed collection fetch does not relabel an existing snapshot under another account', async () => {
  await withCollectionManager(async sm => {
    const base = collectionBaseline();
    await sm.saveSnapshot(base);
    const before = await fs.readFile(sm.latestFile, 'utf8');
    const client = collectionClient(base);
    client.checkStatus = async () => ({ authenticated: true, user: { id: 2, fullname: 'Other synthetic student' } });
    client.getTimeline = async () => { throw new Error('synthetic unavailable'); };
    for (const courseId of [null, 10]) {
      await assert.rejects(async () => sm.saveSnapshot(await sm.buildSnapshot({ client, courseId })), /Unable to fetch the timeline/);
      assert.equal(await fs.readFile(sm.latestFile, 'utf8'), before);
    }
  });
});

// Timeline absence describes the fetched result, not portal cancellation.
const timelineEvent = (id, courseid = 100) => ({ id, courseid, name: `Event ${id}`, coursename: `Course ${courseid}`, timestart: 100, formattedtime: 'Soon', actionurl: `https://example.invalid/event/${id}` });
const timelineSnapshot = (timeline) => ({ timestamp: '2026-10-30T00:00:00Z', courses: [], assignments: [], timeline });

test('timeline disappearance alone is a counted change with non-cancellation wording', () => {
  const sm = new SyncManager();
  const old = timelineSnapshot([timelineEvent(1)]), fresh = timelineSnapshot([]);
  const original = JSON.stringify(old);
  const diff = sm.diffSnapshots(old, fresh);
  assert.equal(diff.hasChanges, true);
  assert.equal(diff.totalChangeCount, 1);
  assert.deepEqual(diff.changes.timelineRemoved.map(t => t.id), [1]);
  const report = sm.formatDiffReport(diff);
  assert.match(report, /NO LONGER IN THE FETCHED TIMELINE/);
  assert.match(report, /does not confirm cancellation/);
  assert.match(report, /Event 1/);
  assert.equal(JSON.stringify(old), original);
});

test('timeline removal filtering mirrors additions and includes global events', () => {
  const sm = new SyncManager();
  const old = timelineSnapshot([timelineEvent(1, 100), timelineEvent(2, 200), timelineEvent(3, null)]);
  assert.deepEqual(sm.diffSnapshots(old, timelineSnapshot([]), { courseId: '100' }).changes.timelineRemoved.map(t => t.id), [1, 3]);
  assert.equal(sm.diffSnapshots(timelineSnapshot([timelineEvent(2, 200)]), timelineSnapshot([]), { courseId: 100 }).hasChanges, false);
});

test('persisted scoped timeline leaves unrelated additions, moves and removals for a full check', async () => {
  const variants = {
    unchanged: (id, course) => [timelineEvent(id, course)],
    moved: (id, course) => [{ ...timelineEvent(id, course), timestart: 200 }],
    removed: () => [],
    added: (id, course) => [timelineEvent(id + 1, course)],
  };
  await withCollectionManager(async sm => {
    for (const [selectedState, selected] of Object.entries(variants)) {
      for (const [otherState, other] of Object.entries(variants)) {
        const base = collectionBaseline();
        // Omit old items for additions. Course-less events preserve existing report behavior.
        base.timeline = [
          timelineEvent(90, null),
          ...(selectedState === 'added' ? [] : [timelineEvent(10, 10)]),
          ...(otherState === 'added' ? [] : [timelineEvent(20, 20)]),
        ];
        const client = collectionClient(base);
        client.getTimeline = async () => [
          ...selected(10, 10), ...other(20, 20), { ...timelineEvent(90, null), timestart: 300 },
        ];
        await sm.saveSnapshot(base);
        const scoped = await sm.buildSnapshot({ client, courseId: '10' });
        const scopedDiff = sm.diffSnapshots(base, scoped, { courseId: 10 });
        assert.ok(scopedDiff.changes.timelineChanged.some(event => event.id === 90));
        assert.deepEqual(scoped.timeline.filter(event => event.courseid === 20),
          base.timeline.filter(event => event.courseid === 20), otherState);
        await sm.saveSnapshot(scoped);
        const latest = await sm.getLatestSnapshot();
        const full = await sm.buildSnapshot({ client });
        const report = sm.diffSnapshots(latest, full).changes;
        assert.deepEqual(report.timelineAdded.map(event => event.id), otherState === 'added' ? [21] : []);
        assert.deepEqual(report.timelineChanged.map(event => event.id), otherState === 'moved' ? [20] : []);
        assert.deepEqual(report.timelineRemoved.map(event => event.id), otherState === 'removed' ? [20] : []);
      }
    }
  });
});

test('scoped timeline leaves a historical anonymous HTML event untouched and unreported', async () => {
  await withCollectionManager(async sm => {
    const base = collectionBaseline();
    const unknown = { courseid: null, name: 'Anonymous HTML event', formattedtime: 'Previously seen' };
    base.timeline = [unknown, timelineEvent(10, 10)];
    const client = collectionClient(base);
    client.getTimeline = async () => [{ ...timelineEvent(10, 10), timestart: 200 }];
    await sm.saveSnapshot(base);
    const scoped = await sm.buildSnapshot({ client, courseId: 10 });
    const report = sm.diffSnapshots(base, scoped, { courseId: 10 }).changes;
    assert.deepEqual(report.timelineRemoved, []);
    assert.deepEqual(report.timelineChanged.map(event => event.id), [10]);
    await sm.saveSnapshot(scoped);
    assert.deepEqual((await sm.getLatestSnapshot()).timeline.find(event => event.id == null), unknown);
  });
});

test('first scoped timeline stores selected and course-less events only', async () => {
  await withCollectionManager(async sm => {
    const client = collectionClient();
    client.getTimeline = async () => [timelineEvent(10, 10), timelineEvent(20, 20), timelineEvent(90, null)];
    const scoped = await sm.buildSnapshot({ client, courseId: 10 });
    assert.deepEqual(scoped.timeline.map(event => event.id), [10, 90]);
  });
});

test('timeline retained, moved, and added events are not removals', () => {
  const sm = new SyncManager();
  const old = timelineSnapshot([timelineEvent(1), timelineEvent(2)]);
  const diff = sm.diffSnapshots(old, timelineSnapshot([timelineEvent(1), {...timelineEvent(2), timestart: 200}, timelineEvent(3)]));
  assert.deepEqual(diff.changes.timelineRemoved, []);
  assert.equal(diff.changes.timelineChanged.length, 1);
  assert.equal(diff.changes.timelineAdded.length, 1);
  assert.equal(diff.totalChangeCount, 2);
});

test('timeline empty, missing, initial and duplicate identities remain compatible', () => {
  const sm = new SyncManager();
  assert.deepEqual(sm.diffSnapshots(null, timelineSnapshot([])).changes.timelineRemoved, []);
  assert.equal(sm.diffSnapshots({courses:[], assignments:[]}, timelineSnapshot([])).hasChanges, false);
  assert.equal(sm.diffSnapshots(timelineSnapshot([timelineEvent(1), timelineEvent(1)]), timelineSnapshot([])).changes.timelineRemoved.length, 1);
  const withoutTime = timelineSnapshot([{id: 1, name: 'Untimed'}]);
  assert.match(sm.formatDiffReport(sm.diffSnapshots(withoutTime, timelineSnapshot([]))), /Untimed/);
});

test('live refresh coverage counts attempted failures, not skipped hidden history', async () => {
  await withCollectionManager(async sm => {
    const base = {...collectionBaseline(), assignments: [], timeline: [], courses: [
      {id:10, fullname:'Fictional hidden', hidden:true, stale:true, fetchError:'old unavailable', sections:[{id:1,number:0,name:'Unit',activities:[]}]},
      {id:20, fullname:'Fictional active', sections:[]},
    ]};
    const client = collectionClient(base);
    const attempts = [];
    client.getCourseContents = async id => {
      attempts.push(id);
      if (id === 10) throw Error('fictional failure');
      return {title:'Fictional active',sections:[]};
    };
    const active = await sm.buildSnapshot({client,baseSnapshot:base,requireCompleteCourses:true});
    assert.deepEqual(attempts,[20]);
    assert.equal(active.courses[0].stale,true);
    assert.deepEqual(sm.getLiveRefreshFailures(active),[]);
    assert.equal(Object.hasOwn(sm.diffSnapshots(base,active,{liveRefreshFailures:sm.getLiveRefreshFailures(active)}),'unrefreshedCourseCount'),false);
    attempts.length=0;
    const all=await sm.buildSnapshot({client,baseSnapshot:base,includeHidden:true});
    assert.deepEqual(attempts,[10,20]);
    assert.deepEqual(sm.getLiveRefreshFailures(all),[10]);
    const report=sm.diffSnapshots(base,all,{liveRefreshFailures:sm.getLiveRefreshFailures(all)});
    assert.equal(report.unrefreshedCourseCount,1);
    assert.match(sm.formatDiffReport(report),/1 course could not be refreshed/);
    assert.doesNotMatch(sm.formatDiffReport(report),/fictional failure|Everything is up to date/);
    assert.equal(Object.hasOwn(sm.diffSnapshots(base,all),'unrefreshedCourseCount'),false);
    assert.match(sm.formatDiffReport(sm.diffSnapshots(base,all),{context:'diff',savedSnapshots:true}),/Moodle was not checked/);
    assert.equal(Object.hasOwn(sm.diffSnapshots(base,all,{courseId:20,liveRefreshFailures:sm.getLiveRefreshFailures(all)}),'unrefreshedCourseCount'),false);
    attempts.length=0;
    const selected=await sm.buildSnapshot({client,baseSnapshot:base,courseId:10});
    assert.deepEqual(attempts,[10]);
    assert.equal(sm.diffSnapshots(base,selected,{courseId:10,liveRefreshFailures:sm.getLiveRefreshFailures(selected)}).unrefreshedCourseCount,1);
    await assert.rejects(sm.buildSnapshot({client,baseSnapshot:base,includeHidden:true,requireCompleteCourses:true}),/Unable to fetch course contents/);
    client.getCourseContents=async()=>{throw {};};
    const fresh=await sm.buildSnapshot({client,baseSnapshot:null,courseId:99});
    assert.deepEqual(sm.getLiveRefreshFailures(fresh),[99]);
    const initial=sm.diffSnapshots(null,fresh,{courseId:99,liveRefreshFailures:sm.getLiveRefreshFailures(fresh)});
    assert.equal(initial.unrefreshedCourseCount,1);
    assert.match(sm.formatDiffReport(initial),/1 course could not be refreshed/);
    assert.deepEqual(sm.getLiveRefreshFailures(JSON.parse(JSON.stringify(fresh))),[]);
  });
});

async function runRefreshCoverageCli({command,initial=false,mixed=false,healthy=false,json=false}) {
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'vsuee-refresh-coverage-'));
  try {
    const sm=new SyncManager({snapshotsDir:path.join(home,'.config','vsuee','snapshots')});
    const baseline={version:1,timestamp:'2026-09-01T00:00:00.000Z',user:{id:1,fullname:'Fictional'},courseCount:2,totalModules:0,courses:[
      {id:100,fullname:'Fictional course A',sections:[{id:1,number:0,name:'Unit',activities:[]}]},
      {id:200,fullname:'Fictional course B',sections:[]},
    ],assignments:[],timeline:[]};
    if(!initial) await sm.saveSnapshot(baseline);
    const before=initial?null:await fs.readFile(sm.latestFile);
    const cli=new URL('../bin/vsuee.mjs',import.meta.url);
    const client=new URL('../lib/moodle-client.mjs',import.meta.url);
    const manager=new URL('../lib/sync-manager.mjs',import.meta.url);
    const watch=command==='watch'||command==='monitor';
    const args=[command,...(command==='diff'?['--live']:[]),...(json?['--json']:[]),...(watch?['--no-notify']:[]),...(mixed?['--download-new','--dest',path.join(home,'fixture-downloads')]:[])];
    const fixtureSections=mixed?[{id:2,number:0,name:'Unit',activities:[
      {id:7,type:'folder',name:'Fixture folder',link:'https://example.invalid/folder'},
      {id:8,type:'resource',name:'Fixture resource',link:'https://example.invalid/resource'},
    ]}]:[];
    const code=[
      "import assert from 'node:assert/strict';",
      "import net from 'node:net';",
      "let requests=0; const deny=()=>{requests++;throw Error('Unexpected fixture network');};",
      "net.Socket.prototype.connect=deny; globalThis.fetch=deny;",
      "const {MoodleClient}=await import("+JSON.stringify(client.href)+");",
      "const {SyncManager}=await import("+JSON.stringify(manager.href)+");",
      "MoodleClient.prototype.init=async()=>{};",
      "MoodleClient.prototype.ensureAuthenticated=async()=>{};",
      "MoodleClient.prototype.checkStatus=async()=>({authenticated:true,user:{id:1,fullname:'Fictional'}});",
      "MoodleClient.prototype.getCourses=async()=>[{id:100,fullname:'Fictional course A'},{id:200,fullname:'Fictional course B'}];",
      "MoodleClient.prototype.getCourseContents=async id=>{if(id===100){if(!"+JSON.stringify(healthy)+")throw Error('fictional-private-marker');return {title:'Fictional course A',sections:[{id:1,number:0,name:'Unit',activities:[]}]};}return {title:'Fictional course B',sections:"+JSON.stringify(fixtureSections)+"};};",
      "MoodleClient.prototype.getAssignments=async()=>[];MoodleClient.prototype.getTimeline=async()=>[];",
      "SyncManager.prototype.notifySystem=()=>{throw Error('Unexpected notification');};",
      "const downloads=[]; MoodleClient.prototype.downloadResource=async (url,target)=>{downloads.push(url);if(url.endsWith('/folder'))throw Object.assign(Error('fictional-private-folder'),{code:'FOLDER_OUTPUT_NAME_COLLISION',committedFileCount:2});return {savedPath:target,size:1,skipped:false};};",
      "process.on('beforeExit',()=>{assert.equal(requests,0);assert.deepEqual(downloads.sort(),"+JSON.stringify(mixed?['https://example.invalid/folder','https://example.invalid/resource']:[])+");});",
      "const log=console.log; console.log=(...parts)=>{log(...parts);if("+JSON.stringify(watch)+" && /No new updates|No changes in available data|Initial baseline snapshot saved|Auto-downloaded 1 new file/.test(parts.join(' ')))process.emit('SIGTERM');};",
      "process.argv="+JSON.stringify([process.execPath,fileURLToPath(cli),...args])+"; await import("+JSON.stringify(cli.href)+");",
    ].join('\n');
    const env={HOME:home,USERPROFILE:home,VSUEE_SKIP_LIVE:'1'};
    for(const key of ['PATH','Path','SystemRoot','ComSpec','TEMP','TMP','TMPDIR'])if(process.env[key]!==undefined)env[key]=process.env[key];
    const result=spawnSync(process.execPath,['--input-type=module','--eval',code],{env,encoding:'utf8',timeout:10000});
    assert.ifError(result.error);assert.equal(result.signal,null,result.stderr);assert.equal(result.status,0,result.stderr);
    assert.doesNotMatch(result.stderr,/fictional-private-|Unexpected fixture network|Unexpected notification|AssertionError/);
    assert.doesNotMatch(result.stdout,/fictional-private-marker/);
    if(!json)assert.doesNotMatch(result.stdout,/fictional-private-/);
    if(watch)assert.match(result.stdout,/Watcher stopped by user/);
    if(initial||mixed)assert.equal((await sm.getLatestSnapshot()).courseCount,2);
    else assert.deepEqual(await fs.readFile(sm.latestFile),before);
    return result;
  } finally {await fs.rm(home,{recursive:true,force:true});}
}

for(const [command,initial,json] of [['watch',false,false],['monitor',true,false],['sync',false,true],['diff',false,true]]){
  test(command+' discloses failed refresh on '+(initial?'initial':'unchanged')+' live data',async()=>{
    const result=await runRefreshCoverageCli({command,initial,json});
    if(json){const report=JSON.parse(result.stdout);assert.equal(report.hasChanges,false);assert.equal(report.unrefreshedCourseCount,1);}
    else {assert.match(result.stdout,/1 course could not be refreshed/);assert.doesNotMatch(result.stdout,/No new updates|Checked 2 courses/);}
  });
}

test('ordinary healthy watcher wording and JSON remain unchanged',async()=>{
  const text=await runRefreshCoverageCli({command:'watch',healthy:true});
  assert.match(text.stdout,/Checked 2 courses \(0 modules\)\. No new updates/);
  assert.doesNotMatch(text.stdout,/could not be refreshed/);
  const json=JSON.parse((await runRefreshCoverageCli({command:'sync',healthy:true,json:true})).stdout);
  assert.equal(json.hasChanges,false);
  assert.equal(Object.hasOwn(json,'unrefreshedCourseCount'),false);
});

test('incomplete course coverage and partial folder transfer are separate, with healthy resource retained',async()=>{
  const text=await runRefreshCoverageCli({command:'sync',mixed:true});
  assert.match(text.stdout,/1 course could not be refreshed/);
  assert.match(text.stdout,/Auto-downloaded 1 new file\(s\)/);
  assert.match(text.stderr,/1 course (?:file|folder)/);
  const json=JSON.parse((await runRefreshCoverageCli({command:'sync',mixed:true,json:true})).stdout);
  assert.equal(json.hasChanges,true);assert.equal(json.unrefreshedCourseCount,1);
  assert.equal(json.autoDownload.downloaded,1);
  const folder=json.autoDownload.files.find(f=>f.module==='Fixture folder');
  const resource=json.autoDownload.files.find(f=>f.module==='Fixture resource');
  assert.equal(folder.error,'Two folder files share an output name. Save the conflicting files under different names.');assert.doesNotMatch(JSON.stringify(json),/fictional-private-folder/);assert.equal(resource.skipped,false);
});

for (const command of ['watch', 'monitor']) {
  test(command + ' repeats partial refresh, notifies only healthy change, and saves readable data', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-recurring-refresh-'));
    try {
      const sm = new SyncManager({ snapshotsDir: path.join(home, '.config', 'vsuee', 'snapshots') });
      const historical = { id: 31, type: 'resource', name: 'Retained fixture', link: 'https://example.invalid/retained' };
      const added = { id: 41, type: 'resource', name: 'New healthy fixture', link: 'https://example.invalid/new' };
      const baseline = { version: 1, timestamp: '2026-09-01T00:00:00.000Z', user: { id: 1, fullname: 'Fictional' }, courseCount: 2, totalModules: 1,
        courses: [
          { id: 100, fullname: 'Fictional failed course', sections: [{ id: 1, number: 0, name: 'Unit', activities: [historical] }] },
          { id: 200, fullname: 'Fictional healthy course', sections: [{ id: 2, number: 0, name: 'Unit', activities: [] }] },
        ], assignments: [], timeline: [] };
      await sm.saveSnapshot(baseline);
      const before = await fs.readFile(sm.latestFile);
      const cli = new URL('../bin/vsuee.mjs', import.meta.url);
      const client = new URL('../lib/moodle-client.mjs', import.meta.url);
      const manager = new URL('../lib/sync-manager.mjs', import.meta.url);

      function run(args) {
        const recurring = args[0] !== 'diff';
        const code = [
          "import { writeSync } from 'node:fs'; import net from 'node:net'; import assert from 'node:assert/strict';",
          "const attempts=[], notifications=[], downloadRequests=[]; let external=0, inits=0, auths=0, catalog=0, statuses=0, assignments=0, timelines=0, downloads=0, transfers=0, saves=0, polls=0;",
          "const deny=()=>{external++;throw Error('Unexpected fixture network');}; globalThis.fetch=deny; net.Socket.prototype.connect=deny;",
          "const {MoodleClient}=await import("+JSON.stringify(client.href)+");",
          "const {SyncManager}=await import("+JSON.stringify(manager.href)+");",
          "MoodleClient.prototype.init=async function(){inits++;this.baseUrl='https://example.invalid';};",
          "MoodleClient.prototype.ensureAuthenticated=async()=>{auths++;};",
          "MoodleClient.prototype.checkStatus=async()=>{statuses++;return {authenticated:true,user:{id:1,fullname:'Fictional'}};};",
          "MoodleClient.prototype.getCourses=async()=>{catalog++;return [{id:100,fullname:'Fictional failed course'},{id:200,fullname:'Fictional healthy course'}];};",
          "MoodleClient.prototype.getCourseContents=async id=>{attempts.push(id); if(id===100)throw Error('fictional-private-refresh'); if(id!==200)throw Error('Unexpected course'); return {title:'Fictional healthy course',sections:[{id:2,number:0,name:'Unit',activities:["+JSON.stringify(added)+"]}]};};",
          "MoodleClient.prototype.getAssignments=async()=>{assignments++;return [];}; MoodleClient.prototype.getTimeline=async()=>{timelines++;return [];};",
          "SyncManager.prototype.notifySystem=(title,message)=>{notifications.push([title,message]);};",
          "SyncManager.prototype.autoDownloadNewMaterials=async(client,report,dest)=>{downloads++; const ids=report.changes.modulesAdded.map(module=>module.id); downloadRequests.push({ids,dest}); assert.equal("+JSON.stringify(args.includes('--download-new'))+",true); assert.equal(report.hasChanges,true); assert.equal(report.unrefreshedCourseCount,1); assert.deepEqual(ids,[41]); assert.equal(dest,"+JSON.stringify(path.join(home,'fixture-downloads'))+"); return {downloaded:1,files:[{module:'New healthy fixture',course:'Fictional healthy course',path:dest+'/synthetic.bin',size:1,skipped:false,isUpdate:false}]};};",
          "MoodleClient.prototype.downloadResource=async()=>{transfers++;throw Error('Unexpected resource transfer');};",
          "const writer=SyncManager.prototype.withSnapshotWriter; SyncManager.prototype.withSnapshotWriter=function(run){return writer.call(this,save=>run(async snapshot=>{const result=await save(snapshot);saves++;return result;}));};",
          "const schedule=globalThis.setTimeout; if("+JSON.stringify(recurring)+")globalThis.setTimeout=(fn,delay,...args)=>{if(delay===60000){polls++;if(polls>1)throw Error('Unexpected third poll');return schedule(fn,0,...args);}return schedule(fn,delay,...args);};",
          "const log=console.log; console.log=(...parts)=>{log(...parts);if("+JSON.stringify(recurring)+" && /No changes in available data/.test(parts.join(' ')))process.emit('SIGTERM');};",
          "process.once('exit',()=>writeSync(2,'\\nREFRESH_WITNESS '+JSON.stringify({attempts,notifications,external,inits,auths,catalog,statuses,assignments,timelines,downloads,transfers,downloadRequests,saves,polls})+'\\n'));",
          "process.argv="+JSON.stringify([process.execPath,fileURLToPath(cli),...args])+"; await import("+JSON.stringify(cli.href)+");",
        ].join('\n');
        const env = { HOME: home, USERPROFILE: home, TMPDIR: home, VSUEE_SKIP_LIVE: '1' };
        for (const key of ['PATH', 'Path', 'SystemRoot', 'ComSpec']) if (process.env[key] !== undefined) env[key] = process.env[key];
        const result = spawnSync(process.execPath, ['--input-type=module', '--eval', code], { cwd: home, env, encoding: 'utf8', timeout: 10000 });
        assert.ifError(result.error);
        assert.equal(result.signal, null, result.stderr);
        assert.equal(result.status, 0, result.stderr);
        const receipts = [...result.stderr.matchAll(/^REFRESH_WITNESS (.+)$/gm)];
        assert.equal(receipts.length, 1, result.stderr);
        assert.equal(result.stderr.replace(/^REFRESH_WITNESS .+$/gm, '').trim(), '');
        assert.doesNotMatch(result.stdout, /fictional-private-refresh|Unexpected fixture network|Unexpected download/);
        return { stdout: result.stdout, receipt: JSON.parse(receipts[0][1]) };
      }

      const fixtureDest = path.join(home, 'fixture-downloads');
      const withDownload = command === 'watch';
      const live = run([command, '--interval=1', '--notify', ...(withDownload ? ['--download-new', '--dest', fixtureDest] : [])]);
      assert.match(live.stdout, /Change detected in course contents!/);
      assert.match(live.stdout, /New healthy fixture/);
      assert.equal((live.stdout.match(/1 course could not be refreshed/g) || []).length, 2);
      assert.match(live.stdout, /No changes in available data/);
      assert.match(live.stdout, /Watcher stopped by user/);
      assert.doesNotMatch(live.stdout, /No new updates|Everything is up to date/);
      if (withDownload) {
        assert.equal((live.stdout.match(/Auto-downloaded 1 new file\(s\)/g) || []).length, 1);
      } else {
        assert.doesNotMatch(live.stdout, /Auto-downloaded/);
      }
      await assert.rejects(fs.stat(fixtureDest), { code: 'ENOENT' });
      assert.deepEqual(live.receipt, {
        attempts: [100, 200, 100, 200], notifications: [['VSUEE Course Update', '1 new update(s) detected in your courses!']],
        external: 0, inits: 1, auths: 2, catalog: 2, statuses: 2, assignments: 2, timelines: 2, downloads: withDownload ? 1 : 0, transfers: 0, downloadRequests: withDownload ? [{ ids: [41], dest: fixtureDest }] : [], saves: 1, polls: 1,
      });
      const latest = await sm.getLatestSnapshot();
      assert.equal(latest.courseCount, 2);
      assert.equal(latest.courses.find(course => course.id === 100).stale, true);
      assert.deepEqual(latest.courses.find(course => course.id === 100).sections, baseline.courses[0].sections);
      assert.deepEqual(latest.courses.find(course => course.id === 200).sections.flatMap(section => section.activities.map(activity => activity.id)), [41]);
      assert.equal(Object.hasOwn(latest, 'unrefreshedCourseCount'), false);
      assert.deepEqual(await fs.readFile(sm.previousFile), before);
      const persisted = await fs.readFile(sm.latestFile);

      const saved = run(['diff', '--json']);
      const report = JSON.parse(saved.stdout);
      assert.equal(report.hasChanges, true);
      assert.deepEqual(report.changes.modulesAdded.map(module => module.id), [41]);
      assert.equal(Object.hasOwn(report, 'unrefreshedCourseCount'), false);
      assert.deepEqual(saved.receipt, {
        attempts: [], notifications: [], external: 0, inits: 0, auths: 0, catalog: 0, statuses: 0, assignments: 0, timelines: 0, downloads: 0, transfers: 0, downloadRequests: [], saves: 0, polls: 0,
      });
      assert.deepEqual(await fs.readFile(sm.latestFile), persisted);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });
}

for (const command of ['sync', 'watch', 'monitor']) {
  for (const failure of command === 'sync' ? [null, 'timeline'] : [null, 'timeline', 'course']) {
    test(`${command} real CLI ${failure ? 'preserves on failed ' + failure + ' fetch' : 'persists timeline-only disappearance and does not repeat'}`, async () => {
      const { spawnSync } = await import('node:child_process');
      const { fileURLToPath } = await import('node:url');
      const home = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-timeline-cli-'));
      try {
        const dir = path.join(home, '.config', 'vsuee', 'snapshots');
        const sm = new SyncManager({snapshotsDir: dir});
        await sm.saveSnapshot(timelineSnapshot([timelineEvent(1)]));
        const before = await fs.readFile(sm.latestFile);
        const preload = path.join(home, 'offline.mjs');
        const clientUrl = new URL('../lib/moodle-client.mjs', import.meta.url).href;
        await fs.writeFile(preload, `import { MoodleClient } from ${JSON.stringify(clientUrl)};\nglobalThis.fetch = async () => { throw new Error('network forbidden'); };\nMoodleClient.prototype.init = async function() {};\nMoodleClient.prototype.checkStatus = async function() { return { authenticated: true }; };\nMoodleClient.prototype.ensureAuthenticated = async function() {};\nMoodleClient.prototype.getCourses = async function() { return ${failure === 'course' ? '[{ id: 100, fullname: "Synthetic course" }]' : '[]'}; };\nMoodleClient.prototype.getCourseContents = async function() { throw new Error('https://example.invalid/synthetic-private-marker'); };\nMoodleClient.prototype.getAssignments = async function() { return []; };\nMoodleClient.prototype.getTimeline = async function() { ${failure === 'timeline' ? "throw new Error('synthetic unavailable');" : 'return [];'} };\n`);
        const cli = fileURLToPath(new URL('../bin/vsuee.mjs', import.meta.url));
        const cliArgs = [command, ...(command === 'sync' ? ['--json'] : ['--once', '--no-notify'])];
        const { pathToFileURL } = await import('node:url');
        const args = ['--input-type=module', '--eval', `await import(${JSON.stringify(pathToFileURL(preload).href)}); process.argv = [process.execPath, ${JSON.stringify(cli)}, ...${JSON.stringify(cliArgs)}]; await import(${JSON.stringify(pathToFileURL(cli).href)});`];
        const run = () => spawnSync(process.execPath, args, {env: {...process.env, HOME: home, USERPROFILE: home, VSUEE_SKIP_LIVE:'1'}, encoding:'utf8', timeout:10000});
        const first = run();
        assert.equal(first.error, undefined);
        if (failure) {
          assert.equal(first.status, 1, 'a failed one-shot check must fail the invoking job');
          assert.match(first.stderr, failure === 'course' ? /Unable to fetch course contents/ : /Unable to fetch the timeline/);
          assert.doesNotMatch(first.stderr, /synthetic-private-marker/);
          assert.doesNotMatch(first.stdout + first.stderr, /Retrying|Next check|No new updates/);
          assert.deepEqual(await fs.readFile(sm.latestFile), before);
          return;
        }
        assert.equal(first.status, 0, first.stderr);
        assert.deepEqual((await sm.getLatestSnapshot()).timeline, []);
        assert.deepEqual((await sm.getPreviousSnapshot()).timeline.map(t=>t.id), [1]);
        const persisted = await fs.readFile(sm.latestFile);
        const second = run();
        assert.equal(second.status, 0, second.stderr);
        assert.deepEqual(await fs.readFile(sm.latestFile), persisted);
        if (command === 'sync') assert.equal(JSON.parse(second.stdout).hasChanges, false);
        else {
          assert.match(second.stdout, /No new updates/);
          assert.doesNotMatch(second.stdout, /Next check|Press Ctrl-C/);
        }
      } finally { await fs.rm(home, {recursive:true, force:true}); }
    });
  }
}
test('watch aliases reject unsafe intervals without authenticating or scheduling', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-interval-'));
  try {
    const clientUrl = new URL('../lib/moodle-client.mjs', import.meta.url).href;
    const cliUrl = new URL('../bin/vsuee.mjs', import.meta.url);
    const setup = `const { MoodleClient } = await import(${JSON.stringify(clientUrl)});
      globalThis.fetch = async () => { throw new Error('Network forbidden'); };
      MoodleClient.prototype.init = async function() {};
      MoodleClient.prototype.ensureAuthenticated = async function() {
        process.stdout.write('AUTH\\n');
        throw new Error('Fixture stops before network');
      };
      globalThis.setTimeout = (_callback, delay) => {
        process.stdout.write('TIMER ' + delay + '\\n');
        process.exit(0);
      };`;
    const run = (alias, args) => {
      const argv = JSON.stringify([process.execPath, fileURLToPath(cliUrl), alias, '--no-notify', ...args]);
      return spawnSync(process.execPath, ['--input-type=module', '--eval',
        `${setup} process.argv = ${argv}; await import(${JSON.stringify(cliUrl.href)});`],
      { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8', timeout: 10000 });
    };
    for (const alias of ['watch', 'monitor']) {
      for (const args of [['--interval'], ['--interval='], ['--interval=1minute'],
        ['--interval=NaN'], ['--interval=Infinity'], ['--interval=0.99'], ['--interval=-1'],
        ['--interval=35792'], ['--interval=1e9']]) {
        const result = run(alias, args);
        assert.equal(result.error, undefined);
        assert.equal(result.status, 1, `${alias} ${args}`);
        assert.match(result.stderr, /--interval must be a number from 1 to 35791 minutes/);
        assert.doesNotMatch(result.stdout, /AUTH|TIMER/);
      }
      for (const args of [['--interval', '--interval=1'], ['--interval=1', '--interval=0'],
        ['--interval=1', '--interval=2']]) {
        const result = run(alias, args);
        assert.equal(result.error, undefined);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /Specify --interval at most once/);
        assert.doesNotMatch(result.stdout, /AUTH|TIMER/);
      }
      for (const [args, expected] of [[[], 900000], [['--interval', '1'], 60000],
        [['--interval=1.5'], 90000], [['--interval=35791'], 2147460000]]) {
        const result = run(alias, args);
        assert.equal(result.error, undefined);
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /^AUTH$/m);
        assert.equal(result.stdout.match(/^TIMER (\d+)$/m)?.[1], String(expected));
      }
    }
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

const manager = new SyncManager();
const event = {
  id: 101, name: 'Quiz window', coursename: 'Synthetic course', courseid: 42,
  timestart: 1792922400, formattedtime: 'Tomorrow, 10:00',
  actionurl: 'https://example.invalid/mod/quiz/view.php?id=101',
};
const snapshot = timeline => ({ timestamp: '2026-10-25T09:00:00Z', courses: [], assignments: [], timeline });

for (const context of ['sync', 'diff', 'watch']) {
  test(`timeline-only reschedule is actionable in ${context} report`, () => {
    const diff = manager.diffSnapshots(snapshot([event]), snapshot([{ ...event,
      timestart: 1792915200, formattedtime: 'Tomorrow, 08:00',
    }]));
    assert.equal(diff.totalChangeCount, 1);
    assert.equal(diff.hasChanges, true);
    const report = manager.formatDiffReport(diff, { context });
    assert.match(report, /Quiz window \[Synthetic course\]/);
    assert.match(report, /WAS: Tomorrow, 10:00/);
    assert.match(report, /NOW: Tomorrow, 08:00/);
    assert.ok(report.includes(event.actionurl));
  });
}

test('timeline reschedule report supports timestamp fallback and missing optional metadata', () => {
  const oldEvent = { id: 102, name: 'Calendar event', timestart: 1000 };
  const diff = manager.diffSnapshots(snapshot([oldEvent]), snapshot([{ ...oldEvent, timestart: 2000 }]));
  const report = manager.formatDiffReport(diff);
  assert.match(report, /Calendar event/);
  assert.match(report, /WAS: 1000/);
  assert.match(report, /NOW: 2000/);
  assert.doesNotMatch(report, /undefined|URL:/);
});

test('unchanged timeline does not emit reschedule section', () => {
  const diff = manager.diffSnapshots(snapshot([event]), snapshot([{ ...event }]));
  assert.equal(diff.hasChanges, false);
  assert.doesNotMatch(manager.formatDiffReport(diff), /CALENDAR EVENT.*CHANGES/);
});

test('legacy diff objects without timelineChanged still format', () => {
  const diff = manager.diffSnapshots(snapshot([]), snapshot([event]));
  delete diff.changes.timelineChanged;
  assert.match(manager.formatDiffReport(diff), /Quiz window/);
});

for (const missingTime of [null, undefined]) {
  test(`timeline report labels ${missingTime} times as unknown`, () => {
    const diff = manager.diffSnapshots(snapshot([event]), snapshot([{ ...event, timestart: 0, formattedtime: missingTime }]));
    diff.changes.timelineChanged[0].oldTime = missingTime;
    const report = manager.formatDiffReport(diff);
    assert.match(report, /WAS: Unknown/);
    assert.match(report, /NOW: 0/);
    assert.doesNotMatch(report, /WAS: null|WAS: undefined/);
  });
}



const loginPages = [
  '<form action="/login/index.php"><input name="logintoken" value="synthetic"></form>',
  '<a href="/login/index.php">Login</a><p>You are not logged in</p>',
];
const courseHtml = name => `<h1>Synthetic course</h1><li id="section-0" class="section"><h3 class="sectionname"><span>General</span></h3><li class="activity resource modtype_resource" id="module-101"><a class="aalink" href="https://example.invalid/resource"><span class="instancename">${name}</span></a></li></li>`;

for (const [index, html] of loginPages.entries()) {
  test(`course contents reject logged-out HTML marker ${index}`, async () => {
    const client = new MoodleClient({baseUrl:'https://example.invalid'});
    client.fetchWithAuth = async () => new Response(html,{status:200});
    await assert.rejects(client.getCourseContents(10), {message:'Session expired while fetching snapshot data.'});
  });

  for (const courseId of [null,10]) {
    test(`snapshot preserves course after login page ${index}, scoped=${Boolean(courseId)}, then recovers`, async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(),'vsuee-course-guard-'));
      try {
        const sm = new SyncManager({snapshotsDir:dir});
        const client = new MoodleClient({baseUrl:'https://example.invalid'});
        client.checkStatus = async () => ({authenticated:true,user:{id:'synthetic'}});
        client.getCourses = async () => [{id:10,fullname:'Synthetic course'}];
        client.getAssignments = async () => [];
        client.getTimeline = async () => [];
        let responseHtml = courseHtml('Original material');
        client.fetchWithAuth = async () => new Response(responseHtml,{status:200});
        const base = await sm.buildSnapshot({client,courseId});
        assert.equal(base.courses[0].sections[0].activities[0].name,'Original material');
        await sm.saveSnapshot(base);
        const baseBytes = await fs.readFile(sm.latestFile,'utf8');
        responseHtml = html;
        const failed = await sm.buildSnapshot({client,courseId});
        assert.equal(await fs.readFile(sm.latestFile,'utf8'),baseBytes);
        assert.equal(failed.courses[0].stale,true);
        assert.equal(failed.courses[0].fetchError,'Session expired while fetching snapshot data.');
        assert.deepEqual(failed.courses[0].sections,base.courses[0].sections);
        const diff = sm.diffSnapshots(base,failed);
        assert.deepEqual(diff.changes.sectionsRemoved,[]);
        assert.deepEqual(diff.changes.modulesRemoved,[]);
        await sm.saveSnapshot(failed);
        responseHtml = courseHtml('Updated material');
        const recovered = await sm.buildSnapshot({client,courseId});
        assert.equal(recovered.courses[0].stale,undefined);
        assert.equal(recovered.courses[0].fetchError,undefined);
        assert.equal(recovered.courses[0].sections[0].activities[0].name,'Updated material');
        assert.equal(sm.diffSnapshots(failed,recovered).changes.modulesUpdated.length,1);
      } finally { await fs.rm(dir,{recursive:true,force:true}); }
    });
  }
}

test('genuinely empty successful course stays empty and HTTP failures still reject', async () => {
  const client = new MoodleClient({baseUrl:'https://example.invalid'});
  client.fetchWithAuth = async () => new Response('<h1>Empty course</h1>',{status:200});
  assert.deepEqual((await client.getCourseContents(10)).sections,[]);
  client.fetchWithAuth = async () => new Response('Unavailable',{status:503});
  await assert.rejects(client.getCourseContents(10),/HTTP 503/);
});

test('autoDownloadNewMaterials contains traversal course, section, and module names inside destDir', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-sync-contain-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const destDir = path.join(root, 'dl');
  const sm = new SyncManager({ snapshotsDir: path.join(root, 'snaps') });

  const recordedPaths = [];
  const mockClient = {
    downloadResource: async (url, targetPath) => {
      recordedPaths.push(targetPath);
      return { savedPath: targetPath, size: 12, skipped: false };
    },
  };

  const summary = await sm.autoDownloadNewMaterials(mockClient, {
    hasChanges: true,
    changes: {
      modulesAdded: [
        {
          id: 1,
          type: 'resource',
          courseId: 9,
          courseName: '..',
          sectionNumber: '..',
          sectionName: '../../etc',
          name: '../../pwn.pdf',
          link: 'https://elearning.vsu.edu.ph/r1',
        },
      ],
      modulesUnhidden: [],
      modulesUpdated: [],
    },
  }, destDir);

  assert.equal(summary.downloaded, 1);
  assert.equal(recordedPaths.length, 1);
  const rel = path.relative(destDir, recordedPaths[0]);
  assert.ok(rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel), `Expected ${recordedPaths[0]} inside ${destDir}`);
});

test('notifySystem passes title and message out-of-band on win32 and darwin without command injection', () => {
  const sm = new SyncManager();
  const maliciousTitle = '$(calc.exe)"; whoami; # " & do shell script "id" & "';
  const maliciousMessage = '`id` $(touch /tmp/pwn) \' " <xml>&';

  // Windows: PowerShell receives constant script and env vars with shell: false
  let winCall = null;
  sm.notifySystem(maliciousTitle, maliciousMessage, {
    platform: 'win32',
    execFile: (file, args, opts) => { winCall = { file, args, opts }; },
  });
  assert.equal(winCall.file, 'powershell');
  assert.equal(winCall.opts.shell, false);
  assert.equal(winCall.opts.env.VSUEE_NOTIFY_TITLE, maliciousTitle);
  assert.equal(winCall.opts.env.VSUEE_NOTIFY_MESSAGE, maliciousMessage);
  const psScript = winCall.args[winCall.args.indexOf('-Command') + 1];
  assert.ok(psScript.includes('$env:VSUEE_NOTIFY_TITLE'));
  assert.ok(psScript.includes('$env:VSUEE_NOTIFY_MESSAGE'));
  assert.equal(psScript.includes('calc.exe'), false);
  assert.equal(psScript.includes('touch /tmp/pwn'), false);

  // macOS: osascript receives constant on run argv script and raw argv entries after --
  let macCall = null;
  sm.notifySystem(maliciousTitle, maliciousMessage, {
    platform: 'darwin',
    execFile: (file, args, opts) => { macCall = { file, args, opts }; },
  });
  assert.equal(macCall.file, 'osascript');
  assert.equal(macCall.opts.shell, false);
  assert.equal(macCall.args[0], '-e');
  assert.ok(macCall.args[1].includes('on run argv'));
  assert.equal(macCall.args[1].includes('do shell script'), false);
  assert.equal(macCall.args[2], '--');
  assert.equal(macCall.args[3], maliciousTitle);
  assert.equal(macCall.args[4], maliciousMessage);

  // Linux: notify-send receives raw args after -- with shell: false
  let linuxCall = null;
  sm.notifySystem(maliciousTitle, maliciousMessage, {
    platform: 'linux',
    execFile: (file, args, opts) => { linuxCall = { file, args, opts }; },
  });
  assert.equal(linuxCall.file, 'notify-send');
  assert.equal(linuxCall.opts.shell, false);
  assert.deepEqual(linuxCall.args, ['--', maliciousTitle, maliciousMessage]);
});

test('sync CLI honors --notify unless --no-notify is passed when changes occur', async (t) => {
  const cli = new URL('../bin/vsuee.mjs', import.meta.url);
  const smMod = new URL('../lib/sync-manager.mjs', import.meta.url);

  const runSync = (home, extraArgs) => {
    const script = `
      import { SyncManager } from ${JSON.stringify(smMod.href)};
      const notified = [];
      SyncManager.prototype.getLatestSnapshot = async () => ({
        timestamp: '2026-01-01T00:00:00Z', courseCount: 1, totalModules: 0,
        courses: [{ id: 10, fullname: 'C1', sections: [{ number: 0, name: 'Gen', activities: [] }] }],
        assignments: [], timeline: [],
      });
      SyncManager.prototype.buildSnapshot = async () => ({
        timestamp: '2026-01-02T00:00:00Z', courseCount: 1, totalModules: 1,
        courses: [{ id: 10, fullname: 'C1', sections: [{ number: 0, name: 'Gen', activities: [{ id: 1, name: 'New.pdf', type: 'resource' }] }] }],
        assignments: [], timeline: [],
      });
      SyncManager.prototype.notifySystem = (title, message) => {
        notified.push({ title, message });
      };
      process.on('beforeExit', () => {
        process.stderr.write('NOTIFIED=' + JSON.stringify(notified));
      });
      process.argv = [process.execPath, ${JSON.stringify(fileURLToPath(cli))}, 'sync', '--json', ...${JSON.stringify(extraArgs)}];
      await import(${JSON.stringify(cli.href)});
    `;
    const res = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
      env: { ...process.env, HOME: home, USERPROFILE: home },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.ifError(res.error);
    assert.equal(res.status, 0, res.stderr);
    const match = res.stderr.match(/NOTIFIED=(\[.*\])/);
    assert.ok(match, `Missing NOTIFIED marker in stderr: ${res.stderr}`);
    return JSON.parse(match[1]);
  };

  const home1 = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-sync-notify-1-'));
  const home2 = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-sync-notify-2-'));
  const home3 = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-sync-notify-3-'));
  t.after(() => Promise.all([
    fs.rm(home1, { recursive: true, force: true }),
    fs.rm(home2, { recursive: true, force: true }),
    fs.rm(home3, { recursive: true, force: true }),
  ]));

  const withNotify = runSync(home1, ['--notify']);
  assert.equal(withNotify.length, 1);
  assert.equal(withNotify[0].title, 'VSUEE Course Update');

  const withNoNotify = runSync(home2, ['--notify', '--no-notify']);
  assert.equal(withNoNotify.length, 0);

  const withoutNotify = runSync(home3, []);
  assert.equal(withoutNotify.length, 0);
});

test('daemon install validates --interval, XML-escapes plist fields, and daemon uninstall succeeds without ReferenceError', async (t) => {
  if (process.platform !== 'darwin') {
    t.skip('vsuee daemon targets macOS LaunchAgents');
    return;
  }

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-daemon-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const stubBin = path.join(root, 'stub-bin');
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(stubBin, { recursive: true });
  const stubLaunchctl = path.join(stubBin, 'launchctl');
  await fs.writeFile(stubLaunchctl, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const cli = fileURLToPath(new URL('../bin/vsuee.mjs', import.meta.url));
  const baseEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PATH: `${stubBin}:/tmp/path&with<xml>"quote'chars:${process.env.PATH || ''}`,
  };

  // 1. Invalid --interval values fail cleanly without writing a plist
  for (const badArgs of [
    ['daemon', 'install', '--interval', 'abc'],
    ['daemon', 'install', '--interval', '0'],
    ['daemon', 'install', '--interval=-5'],
    ['daemon', 'install', '--interval', 'Infinity'],
    ['daemon', 'install', '--interval', '99999999'],
    ['daemon', 'install', '--interval', '5', '--interval', '10'],
  ]) {
    const res = spawnSync(process.execPath, [cli, ...badArgs], {
      env: baseEnv,
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(res.status, 1, `Expected exit 1 for ${badArgs.join(' ')}`);
    assert.match(res.stderr, /--interval/);
  }
  const plistPath = path.join(home, 'Library', 'LaunchAgents', 'edu.vsu.vsuee-watcher.plist');
  await assert.rejects(fs.stat(plistPath), { code: 'ENOENT' });

  // 2. Valid daemon install escapes XML metacharacters in plist
  const weirdDest = path.join(home, 'Files & <Notes> "1" \'2\' dir');
  const installRes = spawnSync(process.execPath, [cli, 'daemon', 'install', '--interval', '10', '--dest', weirdDest], {
    env: baseEnv,
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(installRes.status, 0, installRes.stderr);
  const plistText = await fs.readFile(plistPath, 'utf8');
  assert.ok(plistText.includes('<integer>600</integer>'));
  assert.ok(plistText.includes('Files &amp; &lt;Notes&gt; &quot;1&quot; &apos;2&apos; dir'));
  assert.ok(plistText.includes('/tmp/path&amp;with&lt;xml&gt;&quot;quote&apos;chars'));

  // 3. daemon uninstall removes plist cleanly (no ReferenceError) and is idempotent
  const uninstall1 = spawnSync(process.execPath, [cli, 'daemon', 'uninstall'], {
    env: baseEnv,
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(uninstall1.status, 0, uninstall1.stderr);
  assert.match(uninstall1.stdout, /Daemon plist removed/);
  await assert.rejects(fs.stat(plistPath), { code: 'ENOENT' });

  const uninstall2 = spawnSync(process.execPath, [cli, 'daemon', 'uninstall'], {
    env: baseEnv,
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(uninstall2.status, 0, uninstall2.stderr);
  assert.match(uninstall2.stdout, /Daemon was not installed/);
});

test('SyncManager rejects non-numeric courseId and sync aborts in-flight fetches on SIGINT', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-sync-validate-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const sm = new SyncManager({ snapshotsDir: dir });

  for (const badId of ['abc', '0', '-5', '12.3', '10abc']) {
    await assert.rejects(
      sm.buildSnapshot({ client: { checkStatus: async () => ({ authenticated: true }) }, courseId: badId }),
      /Invalid course ID/,
    );
    assert.throws(
      () => sm.diffSnapshots({ courses: [], assignments: [], timeline: [] }, { courses: [], assignments: [], timeline: [] }, { courseId: badId }),
      /Invalid course ID/,
    );
    assert.throws(
      () => sm.diffSnapshots(null, { courses: [], assignments: [], timeline: [] }, { courseId: badId }),
      /Invalid course ID/,
    );
  }

  // Verify `vsuee sync` wires AbortController signal to MoodleClient and aborts on SIGINT
  const home = path.join(dir, 'home');
  await fs.mkdir(home, { recursive: true });
  const clientUrl = new URL('../lib/moodle-client.mjs', import.meta.url).href;
  const cliUrl = new URL('../bin/vsuee.mjs', import.meta.url).href;
  const script = `
    import { MoodleClient } from ${JSON.stringify(clientUrl)};
    MoodleClient.prototype.init = async function() { this.sessionCookie = 'tok'; };
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts = {}) => {
      if (!opts.signal) throw new Error('MISSING_ABORT_SIGNAL');
      return new Promise((_, reject) => {
        if (opts.signal.aborted) return reject(new Error('ABORTED_IMMEDIATELY'));
        const guard = setTimeout(() => reject(new Error('SIGINT_TIMEOUT')), 2000);
        const trigger = setTimeout(() => process.emit('SIGINT'), 20);
        opts.signal.addEventListener('abort', () => {
          clearTimeout(guard);
          clearTimeout(trigger);
          process.stderr.write('SIGNAL_ABORTED\\n');
          reject(new Error('FETCH_ABORTED_BY_SIGNAL'));
        }, { once: true });
      });
    };
    process.argv = [process.execPath, 'vsuee', 'sync'];
    await import(${JSON.stringify(cliUrl)});
  `;
  const res = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    env: { ...process.env, HOME: home, USERPROFILE: home },
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.ifError(res.error);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /SIGNAL_ABORTED/);
});

test('automatic download failures are visible without printing private details', async (t) => {
  const cliUrl = new URL('../bin/vsuee.mjs', import.meta.url).href;
  const syncUrl = new URL('../lib/sync-manager.mjs', import.meta.url).href;
  const clientUrl = new URL('../lib/moodle-client.mjs', import.meta.url).href;

  const run = (command, files, extra = []) => {
    const summary = { downloaded: files.filter(file => !Object.hasOwn(file, 'error') && !file.skipped).length, files };
    const script = `
      import assert from 'node:assert/strict';
      import { SyncManager } from ${JSON.stringify(syncUrl)};
      import { MoodleClient } from ${JSON.stringify(clientUrl)};
      let requests = 0;
      globalThis.fetch = () => { requests++; throw new Error('Unexpected network access'); };
      MoodleClient.prototype.init = async () => {};
      MoodleClient.prototype.ensureAuthenticated = async () => {};
      let saves = 0;
      let downloads = 0;
      SyncManager.prototype.withSnapshotWriter = async fn => fn(async () => { saves++; });
      SyncManager.prototype.getLatestSnapshot = async () => ({ timestamp: 'before' });
      SyncManager.prototype.buildSnapshot = async () => ({ timestamp: 'after' });
      SyncManager.prototype.diffSnapshots = () => ({ hasChanges: true, totalChangeCount: 1 });
      SyncManager.prototype.formatDiffReport = () => 'Course materials changed.';
      SyncManager.prototype.autoDownloadNewMaterials = async () => {
        downloads++;
        return ${JSON.stringify(summary)};
      };
      process.on('beforeExit', () => {
        assert.equal(saves, 1);
        assert.equal(downloads, 1);
        assert.equal(requests, 0);
      });
      process.argv = [process.execPath, 'vsuee', ...${JSON.stringify([
        command, '--download-new', '--no-notify', ...(command === 'watch' ? ['--once'] : []), ...extra,
      ])}];
      await import(${JSON.stringify(cliUrl)});
    `;
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
      env, encoding: 'utf8', timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result;
  };

  const failed = {
    module: 'fixture-private-name',
    error: 'fixture-private-url',
    path: 'fixture-private-path',
  };
  const success = { module: 'Lecture.pdf', course: 'Sample Course' };
  const skipped = { module: 'Already downloaded.pdf', skipped: true };

  for (const command of ['sync', 'watch']) {
    for (const [label, files, count] of [
      ['all failed', [failed], 1],
      ['mixed results', [success, failed, failed, skipped], 2],
      ['already present', [skipped], 0],
      ['nothing to download', [], 0],
    ]) {
      await t.test(`${command}: ${label}`, () => {
        const result = run(command, files);
        if (count) {
          assert.match(result.stderr, new RegExp(`${count} course file`));
          assert.match(result.stderr, /vsuee download <course-id>/);
        } else {
          assert.doesNotMatch(result.stderr, /did not download/);
        }
        if (label === 'mixed results') {
          assert.match(result.stdout, /Auto-downloaded 1/);
        }
        assert.doesNotMatch(result.stdout + result.stderr, /fixture-private-/);
      });
    }
  }

  const collision = { ...failed, errorCode: 'FOLDER_OUTPUT_NAME_COLLISION', committedFileCount: 2 };
  for (const command of ['sync', 'watch']) {
    await t.test(`${command}: separates a filename collision from transient failures`, () => {
      const onlyCollision = run(command, [collision]);
      assert.match(onlyCollision.stderr, /same name.*save the conflicting files under different names/);
      assert.doesNotMatch(onlyCollision.stderr, /vsuee download <course-id>|fixture-private-/);
      const mixed = run(command, [collision, failed]);
      assert.match(mixed.stderr, /1 course folder could not be downloaded completely/);
      assert.match(mixed.stderr, /1 course file did not download.*vsuee download <course-id>/);
      assert.doesNotMatch(mixed.stderr, /fixture-private-/);
    });
  }

  await t.test('sync JSON is unchanged and has no text warning', () => {
    const result = run('sync', [failed], ['--json']);
    assert.deepEqual(JSON.parse(result.stdout), {
      hasChanges: true, totalChangeCount: 1, autoDownload: { downloaded: 0, files: [failed] },
    });
    assert.doesNotMatch(result.stderr, /did not download/);
  });
});

const savedDiffManager = new SyncManager();
const savedPrevious = { timestamp: '2026-01-01T00:00:00.000Z', courses: [], assignments: [] };
const savedLatest = { ...savedPrevious, timestamp: '2026-01-01T00:15:00.000Z' };
const savedDiffOptions = { context: 'diff', savedSnapshots: true };

test('offline diff describes unchanged saved snapshots without implying a recent portal check', () => {
  const diff = savedDiffManager.diffSnapshots(savedPrevious, savedLatest);
  const json = JSON.stringify(diff);
  assert.equal(diff.hasChanges, false);
  assert.equal(diff.timeElapsedMs, 15 * 60 * 1000);
  assert.equal(
    savedDiffManager.formatDiffReport(diff, savedDiffOptions).trim(),
    'No changes between saved snapshots. Latest saved capture: 2026-01-01T00:15:00.000Z. Moodle was not checked.',
  );
  assert.match(savedDiffManager.formatDiffReport(diff, { context: 'diff' }), /last checked 15 minutes ago/);
  assert.equal(JSON.stringify(diff), json);
});

test('offline diff omits unavailable or invalid capture timestamps', () => {
  for (const timestamp of [undefined, 'not a date', '2026-02-30T00:00:00.000Z']) {
    const diff = savedDiffManager.diffSnapshots(savedPrevious, { ...savedLatest, timestamp });
    assert.equal(
      savedDiffManager.formatDiffReport(diff, savedDiffOptions).trim(),
      'No changes between saved snapshots. Moodle was not checked.',
    );
  }
});

test('offline changes report the actual saved window, not an interval ago', () => {
  const next = { ...savedLatest, courses: [{ id: 7, fullname: 'Demo', sections: [] }] };
  const diff = savedDiffManager.diffSnapshots(savedPrevious, next);
  assert.equal(diff.hasChanges, true);
  const report = savedDiffManager.formatDiffReport(diff, savedDiffOptions);
  assert.match(report, /Saved snapshots\. 2026-01-01T00:00:00\.000Z → 2026-01-01T00:15:00\.000Z\. Moodle was not checked\./);
  assert.doesNotMatch(report, /15m ago/);
  assert.match(savedDiffManager.formatDiffReport(diff, { context: 'diff' }), /Window: since 15m ago/);
});

test('offline snapshot diffs do not initialize the portal session', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-absence-of-session-'));
  const snapshots = path.join(home, '.config', 'vsuee', 'snapshots');
  try {
    await fs.mkdir(snapshots, { recursive: true });
    const cli = new URL('../bin/vsuee.mjs', import.meta.url);
    const client = new URL('../lib/moodle-client.mjs', import.meta.url);
    const previous = JSON.stringify({
      timestamp: '2026-12-05T00:00:00.000Z', courses: [], assignments: [], timeline: [],
    });
    const latest = JSON.stringify({
      timestamp: '2026-12-06T00:00:00.000Z', courses: [], assignments: [], timeline: [],
    });
    await fs.writeFile(path.join(snapshots, 'previous.json'), previous);
    await fs.writeFile(path.join(snapshots, 'latest.json'), latest);
    const env = { HOME: home, USERPROFILE: home };
    for (const key of ['PATH', 'Path', 'SystemRoot', 'ComSpec', 'TEMP', 'TMP', 'TMPDIR']) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    for (const [name, command, args, expectedInit] of [
      ['offline text', 'diff', [], 0],
      ['offline JSON', 'diff', ['--json'], 0],
      ['offline when an equals-form flag is not the literal live flag', 'diff', ['--live=false'], 0],
      ['live diff', 'diff', ['--live'], 1],
      ['live JSON', 'diff', ['--json', '--live'], 1],
      ['literal live after double dash remains live', 'diff', ['--', '--live'], 1],
      ['status retains initialization', 'status', ['--json'], 1],
    ]) {
      await t.test(name, async () => {
        const code = [
          "import assert from 'node:assert/strict';",
          "import net from 'node:net';",
          "import { syncBuiltinESMExports } from 'node:module';",
          'let requests = 0, initCalls = 0;',
          "const deny = async () => { requests++; throw Error('Offline fixture prohibits network/auth'); };",
          'net.Socket.prototype.connect = deny;',
          'syncBuiltinESMExports();',
          'globalThis.fetch = deny;',
          'const { MoodleClient } = await import(' + JSON.stringify(client.href) + ');',
          "MoodleClient.prototype.init = async () => { initCalls++; throw Error('synthetic init failure'); };",
          'MoodleClient.prototype.fetchWithAuth = deny;',
          'MoodleClient.prototype.ensureAuthenticated = deny;',
          'process.on("exit", () => { assert.equal(requests, 0); assert.equal(initCalls, ' + expectedInit + '); });',
          'process.argv = ' + JSON.stringify([process.execPath, fileURLToPath(cli), command, ...args]) + ';',
          'await import(' + JSON.stringify(cli.href) + ');',
        ].join('\n');
        const result = spawnSync(process.execPath, ['--input-type=module', '--eval', code], {
          cwd: home, env, encoding: 'utf8', timeout: 5000,
        });
        assert.ifError(result.error);
        assert.equal(result.signal, null, result.stderr);
        assert.doesNotMatch(result.stderr, /AssertionError/);
        if (expectedInit) {
          assert.equal(result.status, 1, result.stderr);
          assert.match(result.stderr + result.stdout, /Could not initialize the VSUEE config directory/);
        } else {
          assert.equal(result.status, 0, result.stderr + result.stdout);
          if (args.includes('--json')) assert.equal(JSON.parse(result.stdout).hasChanges, false);
          else assert.match(result.stdout, /No changes between saved snapshots\.[\s\S]*Moodle was not checked/);
        }
        assert.equal(await fs.readFile(path.join(snapshots, 'previous.json'), 'utf8'), previous);
        assert.equal(await fs.readFile(path.join(snapshots, 'latest.json'), 'utf8'), latest);
        assert.deepEqual((await fs.readdir(snapshots)).sort(), ['latest.json', 'previous.json']);
      });
    }
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('plain CLI diff uses saved wording and keeps JSON shape without a portal request', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-saved-diff-'));
  try {
    const snapshots = path.join(home, '.config', 'vsuee', 'snapshots');
    await fs.mkdir(snapshots, { recursive: true });
    await Promise.all([
      fs.writeFile(path.join(snapshots, 'previous.json'), JSON.stringify(savedPrevious)),
      fs.writeFile(path.join(snapshots, 'latest.json'), JSON.stringify(savedLatest)),
    ]);

    const cliUrl = new URL('../bin/vsuee.mjs', import.meta.url);
    const clientUrl = new URL('../lib/moodle-client.mjs', import.meta.url);
    const env = { HOME: home, USERPROFILE: home };
    for (const key of ['PATH', 'Path', 'SystemRoot', 'ComSpec', 'TEMP', 'TMP', 'TMPDIR']) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }

    const run = args => {
      const argv = JSON.stringify([process.execPath, fileURLToPath(cliUrl), ...args]);
      const code = `
        import assert from 'node:assert/strict';
        let requests = 0;
        globalThis.fetch = async () => { requests++; throw Error('Fixture forbids network'); };
        const { MoodleClient } = await import(${JSON.stringify(clientUrl.href)});
        MoodleClient.prototype.init = async () => {};
        MoodleClient.prototype.ensureAuthenticated = async () => { throw Error('Unexpected auth'); };
        MoodleClient.prototype.checkStatus = async () => { throw Error('Unexpected status'); };
        process.on('beforeExit', () => assert.equal(requests, 0));
        process.argv = ${argv};
        await import(${JSON.stringify(cliUrl.href)});
      `;
      const result = spawnSync(process.execPath, ['--input-type=module', '--eval', code], {
        env, encoding: 'utf8', timeout: 10000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };

    assert.equal(
      run(['diff']).trim(),
      'No changes between saved snapshots. Latest saved capture: 2026-01-01T00:15:00.000Z. Moodle was not checked.',
    );
    // Pre-change wire result for the same fixture (main 69afa530).
    const expected = {
      isInitial: false,
      hasChanges: false,
      totalChangeCount: 0,
      oldTimestamp: '2026-01-01T00:00:00.000Z',
      newTimestamp: '2026-01-01T00:15:00.000Z',
      timeElapsedMs: 900000,
      changes: {
        coursesAdded: [], coursesRemoved: [], coursesUnhidden: [], coursesHidden: [],
        sectionsAdded: [], sectionsRemoved: [], sectionsUnhidden: [], sectionsHidden: [],
        sectionsRenamed: [], sectionsSummaryUpdated: [], sectionsReordered: [],
        modulesAdded: [], modulesRemoved: [], modulesUpdated: [], modulesUnhidden: [], modulesHidden: [],
        assignmentsAdded: [], assignmentsRemoved: [], deadlinesChanged: [], gradesUpdated: [],
        submissionStatusChanged: [], timelineAdded: [], timelineChanged: [], timelineRemoved: [],
      },
    };
    assert.deepEqual(JSON.parse(run(['diff', '--json'])), expected);
    assert.equal(await fs.readFile(path.join(snapshots, 'previous.json'), 'utf8'), JSON.stringify(savedPrevious));
    assert.equal(await fs.readFile(path.join(snapshots, 'latest.json'), 'utf8'), JSON.stringify(savedLatest));

    await t.test('one saved file does not establish a comparison or mutate the initial JSON contract', async () => {
      const previousPath = path.join(snapshots, 'previous.json');
      const latestPath = path.join(snapshots, 'latest.json');
      await fs.unlink(previousPath);
      const latest = { ...savedLatest, courseCount: 0 };
      const bytes = JSON.stringify(latest);
      await fs.writeFile(latestPath, bytes);
      assert.equal(
        run(['diff']).trim(),
        'No previous saved snapshot available. No comparison was made. Latest saved capture: 2026-01-01T00:15:00.000Z. Moodle was not checked.',
      );
      assert.deepEqual(JSON.parse(run(['diff', '--json'])), {
        isInitial: true,
        hasChanges: false,
        summary: 'Baseline snapshot established with 0 courses and 0 activities.',
        timestamp: '2026-01-01T00:15:00.000Z',
        changes: expected.changes,
      });
      assert.equal(await fs.readFile(latestPath, 'utf8'), bytes);
      assert.deepEqual(await fs.readdir(snapshots), ['latest.json']);

      const invalid = JSON.stringify({ ...latest, timestamp: '2026-02-30T00:00:00.000Z' });
      await fs.writeFile(latestPath, invalid);
      assert.equal(
        run(['diff']).trim(),
        'No previous saved snapshot available. No comparison was made. Moodle was not checked.',
      );
      assert.equal(await fs.readFile(latestPath, 'utf8'), invalid);
      assert.deepEqual(await fs.readdir(snapshots), ['latest.json']);
    });
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('offline CLI course coverage limits its no-change claim to captured data', async (t) => {
  const earlier = '2026-12-05T00:00:00.000Z';
  const later = '2026-12-06T00:00:00.000Z';
  const captured = { id: 42, fullname: 'Fictional Records', sections: [] };
  const selected = { id: 99, fullname: 'Fictional Biology', sections: [] };
  const snapshot = (timestamp, overrides = {}) => ({
    timestamp, courses: [captured], assignments: [], timeline: [], ...overrides,
  });
  const unchanged = /^No changes between saved snapshots\./;
  const missing = /^Saved snapshots did not cover course 99\./;
  const assignment = { id: 44, courseid: '99', name: 'Assignment-only', duedate: '2026-12-10' };
  const knownEvent = { id: 45, courseid: '99', name: 'Course event', time: 123456 };
  const generalEvent = { id: 46, name: 'General meeting', time: 123457 };
  const previous = snapshot(earlier);
  const latest = snapshot(later);
  const cases = [
    ['absent from both', previous, latest, ['--course', '99'], missing],
    ['covered and unchanged', previous, latest, ['--course', '42'], unchanged],
    ['added', previous, snapshot(later, { courses: [captured, selected] }), ['--course', '99'], /Fictional Biology/],
    ['removed', snapshot(earlier, { courses: [captured, selected] }), latest, ['--course', '99'], /Fictional Biology/],
    ['no prior snapshot', null, latest, ['--course', '99'], /No comparison was made\./],
    ['covered by assignment', snapshot(earlier, { assignments: [assignment] }), snapshot(later, { assignments: [assignment] }), ['--course', '99'], unchanged],
    ['covered by course event', snapshot(earlier, { timeline: [knownEvent] }), snapshot(later, { timeline: [knownEvent] }), ['--course', '99'], unchanged],
    ['general event remains visible', previous, snapshot(later, { timeline: [generalEvent] }), ['--course', '99'], /did not cover course 99\.[\s\S]*General meeting/],
    ['no course filter', previous, latest, [], unchanged],
  ];
  for (const [name, before, after, options, expected] of cases) {
    await t.test(name, async () => {
      const home = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-offline-coverage-'));
      try {
        const snapshots = path.join(home, '.config', 'vsuee', 'snapshots');
        await fs.mkdir(snapshots, { recursive: true });
        const latestPath = path.join(snapshots, 'latest.json');
        const previousPath = path.join(snapshots, 'previous.json');
        await fs.writeFile(latestPath, JSON.stringify(after));
        if (before) await fs.writeFile(previousPath, JSON.stringify(before));
        const cli = new URL('../bin/vsuee.mjs', import.meta.url);
        const client = new URL('../lib/moodle-client.mjs', import.meta.url);
        const env = { HOME: home, USERPROFILE: home };
        for (const key of ['PATH', 'Path', 'SystemRoot', 'ComSpec', 'TEMP', 'TMP', 'TMPDIR']) {
          if (process.env[key] !== undefined) env[key] = process.env[key];
        }
        const run = (args) => {
          const code = [
            "import assert from 'node:assert/strict';",
            'let requests = 0;',
            "const deny = async () => { requests++; throw Error('Fixture forbids portal access'); };",
            'globalThis.fetch = deny;',
            'const { MoodleClient } = await import(' + JSON.stringify(client.href) + ');',
            'MoodleClient.prototype.init = async () => {};',
            'MoodleClient.prototype.fetchWithAuth = deny;',
            'MoodleClient.prototype.ensureAuthenticated = deny;',
            "process.on('beforeExit', () => assert.equal(requests, 0));",
            'process.argv = ' + JSON.stringify([process.execPath, fileURLToPath(cli), 'diff', ...args]) + ';',
            'await import(' + JSON.stringify(cli.href) + ');',
          ].join('\n');
          const result = spawnSync(process.execPath, ['--input-type=module', '--eval', code], {
            cwd: home, env, encoding: 'utf8', timeout: 5000,
          });
          assert.ifError(result.error);
          assert.equal(result.status, 0, result.stderr);
          return result.stdout;
        };
        const report = run(options).trim();
        const json = JSON.parse(run([...options, '--json']));
        const reference = new SyncManager().diffSnapshots(before, after, { courseId: options[1] });
        if (name === 'no prior snapshot') {
          // Scoped offline JSON omits unrelated rows from the initial inventory.
          reference.summary = 'Baseline snapshot established with 0 courses and 0 activities.';
          reference.changes.coursesAdded = [];
        }
        assert.deepEqual(json, JSON.parse(JSON.stringify(reference)));
        assert.equal(await fs.readFile(latestPath, 'utf8'), JSON.stringify(after));
        if (before) assert.equal(await fs.readFile(previousPath, 'utf8'), JSON.stringify(before));
        else await assert.rejects(fs.access(previousPath), { code: 'ENOENT' });
        assert.match(report, expected);
        assert.match(report, /2026-12-06T00:00:00\.000Z/);
        assert.match(report, /Moodle was not checked\./);
        if (name !== 'absent from both' && name !== 'general event remains visible') assert.doesNotMatch(report, missing);
        if (name === 'added') assert.equal(json.changes.coursesAdded[0]?.id, 99);
        if (name === 'removed') assert.equal(json.changes.coursesRemoved[0]?.id, 99);
      } finally {
        await fs.rm(home, { recursive: true, force: true });
      }
    });
  }
});

test('hidden course refresh: reports a visibility change only after a successful observation', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-130-visibility-'));
  try {
    const sm = new SyncManager({configDir: dir, snapshotsDir: path.join(dir, 'snapshots')});
    const saved = {id: 42, fullname: 'Saved title', hidden: true, signature: 'saved-empty', progress: 42, sections: []};
    const baseSnapshot = {user: {id: '7'}, courses: [saved], assignments: [], timeline: []};
    let userId = '7';
    let hidden = true;
    let fail = true;
    let attempts = 0;
    const client = {
      baseUrl: 'https://moodle.invalid',
      checkStatus: async () => ({authenticated: true, user: {id: userId}}),
      getCourses: async () => [{id: 42, fullname: 'Current title', hidden, progress: 1}],
      getCourseContents: async () => {
        attempts++;
        if (fail) throw new Error('fictional timeout');
        return {title: 'Current title', sections: []};
      },
      getAssignments: async () => [],
      getTimeline: async () => [],
    };
    const options = {client, baseSnapshot, includeHidden: true};
    const report = (previous, next) => sm.diffSnapshots(previous, next, {liveRefreshFailures: sm.getLiveRefreshFailures(next)});
    for (const id of ['7', '8', null]) {
      userId = id;
      const next = await sm.buildSnapshot(options);
      const change = report(baseSnapshot, next);
      assert.deepEqual(change.changes.coursesUnhidden, []);
      assert.equal(change.hasChanges, false);
      assert.equal(change.unrefreshedCourseCount, 1);
      assert.deepEqual(next.courses[0], {id: 42, fullname: 'Current title', hidden: true, fetchError: 'fictional timeout', sections: []});
    }
    assert.equal(attempts, 3);

    await assert.rejects(sm.buildSnapshot({...options, requireCompleteCourses: true}), /Unable to fetch course contents/);
    const skipped = await sm.buildSnapshot({...options, includeHidden: false});
    assert.equal(skipped.courses[0].hidden, true);
    assert.equal(report(baseSnapshot, skipped).unrefreshedCourseCount, undefined);

    const withoutHistory = await sm.buildSnapshot({...options, baseSnapshot: null});
    const repeated = await sm.buildSnapshot({...options, baseSnapshot: withoutHistory});
    assert.deepEqual(repeated.courses[0], withoutHistory.courses[0]);
    assert.equal(report(withoutHistory, repeated).hasChanges, false);

    const nonempty = {...baseSnapshot, courses: [{...saved, sections: [{id: 1, activities: []}]}]};
    const stale = await sm.buildSnapshot({...options, baseSnapshot: nonempty});
    assert.equal(stale.courses[0].stale, true);
    assert.deepEqual(stale.courses[0].sections, nonempty.courses[0].sections);
    assert.equal(report(nonempty, stale).hasChanges, false);

    fail = false;
    userId = '7';
    const unchanged = await sm.buildSnapshot(options);
    assert.equal(report(baseSnapshot, unchanged).hasChanges, false);
    hidden = false;
    const unhidden = await sm.buildSnapshot(options);
    const change = report(baseSnapshot, unhidden);
    assert.deepEqual(change.changes.coursesUnhidden.map(course => course.id), [42]);
    assert.equal(change.totalChangeCount, 1);
    assert.equal(change.unrefreshedCourseCount, undefined);
  } finally {
    await fs.rm(dir, {recursive: true, force: true});
  }
});

test('hidden course refresh: preserves catalog visibility through a mixed save and message-less failure', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-130-serialized-'));
  try {
    const sm = new SyncManager({configDir: dir, snapshotsDir: path.join(dir, 'snapshots')});
    const baseSnapshot = {courses: [{id: 42, fullname: 'Saved title', hidden: true, progress: 42, signature: 'saved-empty', sections: []}], assignments: [], timeline: []};
    let fail = true;
    let hidden = true;
    const client = {
      baseUrl: 'https://moodle.invalid',
      checkStatus: async () => ({authenticated: true}),
      getCourses: async () => [{id: 42, fullname: 'Catalog title', hidden}, {id: 55, fullname: 'Other course', hidden: false}],
      getCourseContents: async id => {
        if (id === 42 && fail) throw {};
        return {title: id === 42 ? 'Catalog title' : 'Other course', sections: []};
      },
      getAssignments: async () => [],
      getTimeline: async () => [],
    };
    const options = {client, baseSnapshot, includeHidden: true};
    const first = await sm.buildSnapshot(options);
    assert.equal(sm.diffSnapshots(baseSnapshot, first, {liveRefreshFailures: sm.getLiveRefreshFailures(first)}).unrefreshedCourseCount, 1);
    const saved = JSON.parse(JSON.stringify(first));
    const savedDiff = sm.diffSnapshots(baseSnapshot, saved);
    assert.equal(savedDiff.totalChangeCount, 1);
    assert.deepEqual(savedDiff.changes.coursesAdded.map(course => course.id), [55]);
    assert.deepEqual(savedDiff.changes.coursesUnhidden, []);
    assert.equal(saved.courses[0].hidden, true);
    assert.equal(saved.courses[0].fetchError, 'Course refresh failed.');
    assert.equal(saved.courses[0].progress, undefined);
    assert.equal(saved.courses[0].signature, undefined);

    fail = false;
    const stillHidden = await sm.buildSnapshot({...options, baseSnapshot: saved});
    assert.equal(sm.diffSnapshots(saved, stillHidden).hasChanges, false);

    const scoped = await sm.buildSnapshot({...options, baseSnapshot: saved, courseId: 42});
    assert.equal(scoped.courses[0].hidden, undefined);
    assert.equal(scoped.courses[0].visibilityUnknown, true);
    assert.deepEqual(sm.diffSnapshots(saved, scoped, {courseId: 42}).changes.coursesUnhidden, []);
    const scopedReloaded = JSON.parse(JSON.stringify(scoped));
    const verifiedAgain = await sm.buildSnapshot({...options, baseSnapshot: scopedReloaded});
    assert.deepEqual(sm.diffSnapshots(scopedReloaded, verifiedAgain).changes.coursesHidden, []);

    const catalogWithoutVisibility = {...client, getCourses: async () => [{id: 42, fullname: 'Catalog title'}, {id: 55, fullname: 'Other course', hidden: false}]};
    const fallback = await sm.buildSnapshot({...options, client: catalogWithoutVisibility, baseSnapshot: saved});
    assert.equal(fallback.courses[0].visibilityUnknown, true);
    assert.deepEqual(sm.diffSnapshots(saved, fallback).changes.coursesUnhidden, []);
    hidden = false;
    const nowVisible = await sm.buildSnapshot({...options, baseSnapshot: saved});
    assert.deepEqual(sm.diffSnapshots(saved, nowVisible).changes.coursesUnhidden.map(course => course.id), [42]);

    fail = true;
    const unknown = JSON.parse(JSON.stringify(await sm.buildSnapshot(options)));
    assert.equal(unknown.courses[0].hidden, undefined);
    assert.deepEqual(sm.diffSnapshots(baseSnapshot, unknown).changes.coursesUnhidden, []);
    fail = false;
    hidden = true;
    const recoveredFromUnknown = await sm.buildSnapshot({...options, baseSnapshot: unknown});
    assert.deepEqual(sm.diffSnapshots(unknown, recoveredFromUnknown).changes.coursesHidden, []);
  } finally {
    await fs.rm(dir, {recursive: true, force: true});
  }
});

test('hidden course refresh: affirmative catalog visibility supersedes a saved unknown marker', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-130-observed-'));
  try {
    const sm = new SyncManager({configDir: dir, snapshotsDir: path.join(dir, 'snapshots')});
    let hidden = true;
    const client = {
      baseUrl: 'https://moodle.invalid',
      checkStatus: async () => ({authenticated: true}),
      getCourses: async () => [{id: 42, fullname: 'Catalog title', hidden}, {id: 66, fullname: 'New sibling', hidden: false}],
      getCourseContents: async id => ({title: id === 42 ? 'Catalog title' : 'New sibling', sections: [{id: 1, name: 'Unit', activities: []}]}),
      getAssignments: async () => [],
      getTimeline: async () => [],
    };
    const baseSnapshot = {courses: [{id: 42, fullname: 'Catalog title', visibilityUnknown: true, sections: [{id: 1, activities: []}]}], assignments: [], timeline: []};
    const skipped = await sm.buildSnapshot({client, baseSnapshot});
    assert.deepEqual(sm.diffSnapshots(baseSnapshot, skipped).changes.coursesAdded.map(course => course.id), [66]);
    assert.equal(skipped.courses[0].hidden, true);
    assert.equal(skipped.courses[0].visibilityUnknown, undefined);
    const saved = JSON.parse(JSON.stringify(skipped));
    const scoped = await sm.buildSnapshot({client, baseSnapshot: saved, courseId: 42});
    assert.equal(scoped.courses[0].visibilityUnknown, true);
    assert.deepEqual(sm.diffSnapshots(saved, scoped, {courseId: 42}).changes.coursesUnhidden, []);
    const fallbackCatalog = {...client, getCourses: async () => [{id: 42, fullname: 'Catalog title'}]};
    const fallback = await sm.buildSnapshot({client: fallbackCatalog, baseSnapshot: saved});
    assert.equal(fallback.courses[0].visibilityUnknown, true);
    assert.deepEqual(sm.diffSnapshots(saved, fallback).changes.coursesUnhidden, []);
    hidden = false;
    const observed = await sm.buildSnapshot({client, baseSnapshot: saved});
    assert.deepEqual(sm.diffSnapshots(saved, observed).changes.coursesUnhidden.map(course => course.id), [42]);
  } finally {
    await fs.rm(dir, {recursive: true, force: true});
  }
});
