import assert from 'node:assert/strict';

export function installSubmissionFixture(target, mode) {
  const ids = mode === 'healthy' ? [1, 2, 3] : mode === 'failed' ? [4, 5, 6, 7] : [1, 2, 3, 4, 5, 6, 7];
  const inspected = [];
  const forbidden = [];
  target.getAssignments = async course => {
    if (String(course) !== '42') throw Error('Unexpected fixture course');
    return ids.map(id => ({ id, name: 'Fixture ' + id, coursename: 'Fictional course' }));
  };
  target.getSubmissionStatus = async id => {
    inspected.push(id);
    if (!ids.includes(id)) throw Error('Unexpected fixture assignment');
    if (id === 4) throw Error('fictional-private-marker');
    if (id === 5) throw Error('');
    if (id === 6) throw null;
    if (id === 7) throw 'fictional-private-nonerror';
    return {
      course: 'Fictional course', status: id === 1 ? 'Submitted' : 'Not submitted',
      isSubmitted: id === 1, gradingStatus: id === 1 ? 'Graded' : 'Not graded',
      isGraded: id === 1, grade: id === 1 ? '1/1' : null,
      dueDate: 'Fictional date', openedDate: null, timeRemaining: 'Fictional time',
      isOverdue: id === 3, submittedFiles: [], onlineText: '', feedbackComments: '',
      rubricAttachments: [], rubric: null, url: 'https://example.invalid/fixture',
    };
  };
  for (const method of ['submitAssignment', 'downloadAssignmentRubrics', 'downloadSubmissionFiles', 'downloadResource']) {
    target[method] = async () => {
      forbidden.push(method);
      throw Error('Unexpected submission or download');
    };
  }
  return { ids, inspected, forbidden };
}

export function assertSubmissionReport(report, mode) {
  const healthy = mode !== 'failed';
  const failed = mode !== 'healthy';
  const ids = [...(healthy ? [1, 2, 3] : []), ...(failed ? [4, 5, 6, 7] : [])];
  assert.equal(String(report.courseId), '42');
  assert.equal(report.total, ids.length);
  assert.equal(report.unavailable, failed ? 4 : 0);
  assert.equal(report.submitted, healthy ? 1 : 0);
  assert.equal(report.graded, healthy ? 1 : 0);
  assert.equal(report.overdue, healthy ? 1 : 0);
  assert.deepEqual(report.submissions.map(row => row.id), ids);
  for (const row of report.submissions) {
    if (row.id <= 3) {
      assert.equal(Object.hasOwn(row, 'error'), false);
      assert.equal(row.isSubmitted, row.id === 1);
      assert.equal(row.isGraded, row.id === 1);
      assert.equal(row.isOverdue, row.id === 3);
      continue;
    }
    assert.deepEqual(Object.keys(row).sort(), ['error', 'id', 'name']);
    assert.equal(row.error, row.id === 4 ? 'fictional-private-marker' : row.id === 5 ? '' : 'Submission status inspection failed');
  }
}
