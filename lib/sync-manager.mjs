import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { TextDecoder } from 'node:util';
import { asyncPool, expandHome, sanitizePathSegment, resolveContainedPath } from './moodle-client.mjs';

export { expandHome };

const CONFIG_DIR = path.join(os.homedir(), '.config', 'vsuee');
const SNAPSHOTS_DIR = path.join(CONFIG_DIR, 'snapshots');
const LATEST_FILE = path.join(SNAPSHOTS_DIR, 'latest.json');
const PREVIOUS_FILE = path.join(SNAPSHOTS_DIR, 'previous.json');
const MANIFEST_FILE = path.join(SNAPSHOTS_DIR, 'manifest.json');

// Identified course-less events remain visible; legacy anonymous HTML rows
// have unknown scope and stay untouched until a full timeline refresh.
function timelineEventInScope(event, courseId) {
  return !courseId || (event.id != null &&
    (event.courseid == null || Number(event.courseid) === courseId));
}

/**
 * Utility to compute a hash for an object or string
 */
export function hashData(data) {
  const str = typeof data === 'string' ? data : JSON.stringify(data);
  return crypto.createHash('sha256').update(str).digest('hex').slice(0, 16);
}

async function readSnapshotBytes(file) {
  try {
    return await fs.readFile(file);
  } catch (err) {
    if (err.code === 'ENOENT') {
      // readFile also reports ENOENT for a dangling link. Only an absent
      // directory entry is a fresh start.
      try {
        await fs.lstat(file);
      } catch (inspectionError) {
        if (inspectionError.code === 'ENOENT') return null;
      }
    }
    throw new Error(`Unable to read snapshot "${path.basename(file)}". Check access to the snapshot file.`);
  }
}

function parseSnapshotBytes(bytes, file) {
  try {
    // Keep a leading BOM visible to JSON.parse, as before, and reject
    // damaged sequences rather than substituting replacement characters.
    const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const snapshot = JSON.parse(utf8.decode(bytes));
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
      throw new Error('Expected a snapshot object.');
    }
    if (Object.hasOwn(snapshot, 'courses') &&
        (!Array.isArray(snapshot.courses) ||
          snapshot.courses.some(course => !course || typeof course !== 'object' || Array.isArray(course)))) {
      throw new Error('Expected a course inventory array.');
    }
    return snapshot;
  } catch {
    throw new Error(`Invalid snapshot "${path.basename(file)}". Preserve a backup before rebuilding the snapshot.`);
  }
}

function parseOptionalCourseId(courseId) {
  if (courseId === null || courseId === undefined || courseId === '') {
    return null;
  }
  const raw = String(courseId).trim();
  const parsed = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid course ID "${courseId}". Expected a positive integer.`);
  }
  return parsed;
}

const liveRefreshFailures = new WeakMap();

export class SyncManager {
  constructor(options = {}) {
    this.configDir = options.configDir || CONFIG_DIR;
    this.snapshotsDir = options.snapshotsDir || SNAPSHOTS_DIR;
    this.latestFile = path.join(this.snapshotsDir, 'latest.json');
    this.previousFile = path.join(this.snapshotsDir, 'previous.json');
    this.manifestFile = path.join(this.snapshotsDir, 'manifest.json');
  }

  async init() {
    if (!fsSync.existsSync(this.snapshotsDir)) {
      await fs.mkdir(this.snapshotsDir, { recursive: true, mode: 0o700 });
    }
  }

  async getLatestSnapshot() {
    const bytes = await readSnapshotBytes(this.latestFile);
    return bytes === null ? null : parseSnapshotBytes(bytes, this.latestFile);
  }

  async getPreviousSnapshot() {
    const bytes = await readSnapshotBytes(this.previousFile);
    return bytes === null ? null : parseSnapshotBytes(bytes, this.previousFile);
  }

  /**
   * Builds a deep, normalized snapshot of the user's Moodle courses, sections,
   * modules, assignments, and upcoming deadlines.
   */
  getLiveRefreshFailures(snapshot) {
    return liveRefreshFailures.get(snapshot) ?? [];
  }

  async buildSnapshot({ client, classification = 'all', includeHidden = false, courseId = null, baseSnapshot, onProgress = null, requireCompleteCourses = false } = {}) {
    const normalizedCourseId = parseOptionalCourseId(courseId);

    await this.init();

    if (!client) {
      throw new Error('MoodleClient instance is required to build a snapshot.');
    }

    const status = await client.checkStatus();
    if (!status.authenticated) {
      if (status.isNetworkError) {
        throw new Error(`Network error connecting to VSUEE: ${status.reason}`);
      }
      throw new Error('Moodle session is not authenticated. Please run `vsuee login` or check session.');
    }

    const timestamp = new Date().toISOString();
    const effectiveBaseSnapshot = baseSnapshot === undefined ? await this.getLatestSnapshot() : baseSnapshot;

    let coursesToScan = [];

    if (normalizedCourseId !== null) {
      // Single course snapshot
      coursesToScan = [{ id: normalizedCourseId, fullname: `Course ${normalizedCourseId}` }];
    } else {
      if (onProgress) onProgress({ phase: 'courses', message: 'Discovering course catalog...' });
      try {
        coursesToScan = await client.getCourses({ all: true, strict: true });
        if (!Array.isArray(coursesToScan)) throw new Error('Invalid course catalog');
      } catch {
        throw new Error('Unable to fetch the course catalog. Snapshot not updated; please retry.');
      }
    }

    const courseDataList = [];
    const failedCourseIds = new Set();

    for (let i = 0; i < coursesToScan.length; i++) {
      const c = coursesToScan[i];
      const prevCourse = effectiveBaseSnapshot?.courses?.find(x => x.id === c.id);

      // If course is marked hidden, and caller didn't request includeHidden, and not single-course:
      if (normalizedCourseId === null && !includeHidden && c.hidden) {
        if (prevCourse && Array.isArray(prevCourse.sections) && prevCourse.sections.length > 0) {
          const savedCourse = { ...prevCourse };
          delete savedCourse.visibilityUnknown;
          courseDataList.push({
            ...savedCourse,
            hidden: true,
            fullname: c.fullname || prevCourse.fullname,
            shortname: c.shortname || prevCourse.shortname,
            progress: c.progress ?? prevCourse.progress,
            url: c.viewurl || prevCourse.url,
          });
        } else {
          courseDataList.push({
            id: c.id,
            fullname: c.fullname || `Course ${c.id}`,
            shortname: c.shortname || null,
            hidden: true,
            progress: c.progress ?? null,
            url: c.viewurl || `${client.baseUrl}/course/view.php?id=${c.id}`,
            sections: [],
            signature: hashData({ id: c.id, fullname: c.fullname, hidden: true }),
          });
        }
        continue;
      }

      if (onProgress) {
        onProgress({
          phase: 'course_contents',
          current: i + 1,
          total: coursesToScan.length,
          course: c.fullname || c.shortname || `ID ${c.id}`,
          message: `Fetching course ${i + 1}/${coursesToScan.length}: ${c.fullname || c.id}`,
        });
      }

      try {
        const content = await client.getCourseContents(c.id, { includeEmptySections: true });
        const courseTitle = content.title || c.fullname || `Course ${c.id}`;

        const sections = (content.sections || []).map(sec => {
          const activities = (sec.activities || []).map(act => {
            const activitySignature = hashData({
              id: act.id,
              type: act.type,
              name: act.name,
              link: act.link || null,
              hidden: Boolean(act.hidden),
              completed: Boolean(act.completed),
              availability: act.availability || null,
              fileType: act.fileType || null,
              description: act.description || null,
              details: act.details || null,
            });

            return {
              id: act.id,
              type: act.type,
              name: act.name,
              link: act.link || null,
              completed: Boolean(act.completed),
              hidden: Boolean(act.hidden),
              availability: act.availability || null,
              fileType: act.fileType || null,
              description: act.description || null,
              details: act.details || null,
              signature: activitySignature,
            };
          });

          // Hierarchical Merkle signature: hashes section ID, name, status, and activities
          const sectionSignature = hashData({
            id: sec.id || sec.number,
            number: sec.number,
            name: sec.name,
            hidden: Boolean(sec.hidden),
            summary: sec.summary || null,
            activitySignatures: activities.map(a => a.signature),
          });

          return {
            id: sec.id || sec.number,
            number: sec.number,
            name: sec.name,
            hidden: Boolean(sec.hidden),
            summary: sec.summary || null,
            isEmpty: activities.length === 0,
            signature: sectionSignature,
            activities,
          };
        });

        const needsVerifiedVisibility = prevCourse?.hidden === true || prevCourse?.visibilityUnknown === true ||
          (prevCourse && Object.hasOwn(prevCourse, 'fetchError') && !prevCourse.stale);
        const visibilityUnknown = needsVerifiedVisibility && typeof c.hidden !== 'boolean';
        courseDataList.push({
          id: c.id,
          fullname: courseTitle,
          shortname: c.shortname || null,
          ...(visibilityUnknown ? { visibilityUnknown: true } : { hidden: Boolean(c.hidden) }),
          progress: c.progress ?? null,
          url: content.url || `${client.baseUrl}/course/view.php?id=${c.id}`,
          signature: hashData({
            id: c.id,
            fullname: courseTitle,
            hidden: visibilityUnknown ? null : Boolean(c.hidden),
            sectionSignatures: sections.map(s => s.signature),
          }),
          sections,
        });
      } catch (err) {
        if (requireCompleteCourses) {
          throw new Error('Unable to fetch course contents. Snapshot not updated; please retry.');
        }
        failedCourseIds.add(c.id);
        // If course fetch failed (e.g. transient timeout), preserve previous valid snapshot data
        if (prevCourse && Array.isArray(prevCourse.sections) && prevCourse.sections.length > 0) {
          courseDataList.push({
            ...prevCourse,
            stale: true,
            fetchError: err.message,
          });
        } else {
          courseDataList.push({
            id: c.id,
            fullname: c.fullname || `Course ${c.id}`,
            // Keep only affirmative visibility from this refresh's catalog, not saved metadata.
            ...(c.hidden === true ? { hidden: true } : {}),
            fetchError: typeof err?.message === 'string' ? err.message : 'Course refresh failed.',
            sections: [],
          });
        }
      }
    }

    if (onProgress) onProgress({ phase: 'assignments', message: 'Fetching assignments and submission statuses...' });
    let assignments = [];
    try {
      if (normalizedCourseId !== null) {
        assignments = await client.getAssignments(normalizedCourseId, { strict: true });
      } else {
        assignments = await client.getAssignments(null, { strict: true });
      }
      assignments = assignments.map(a => ({
        id: a.id,
        courseid: parseInt(a.courseid, 10),
        coursename: a.coursename || '',
        name: a.name,
        link: a.link,
        duedate: a.duedate,
        submissionStatus: a.submissionStatus,
        grade: a.grade,
        signature: hashData({
          id: a.id,
          name: a.name,
          duedate: a.duedate,
          submissionStatus: a.submissionStatus,
          grade: a.grade,
        }),
      }));
    } catch {
      // Do not turn an unavailable or partial collection into authoritative removals.
      throw new Error('Unable to fetch all assignments. Snapshot not updated; please retry.');
    }

    if (onProgress) onProgress({ phase: 'timeline', message: 'Fetching upcoming timeline deadlines...' });
    const timelineCourseId = normalizedCourseId;
    let timeline = [];
    try {
      timeline = await client.getTimeline(30, { strict: true, ...(timelineCourseId ? { requireStructured: true } : {}) });
      timeline = timeline.map(t => ({
        id: t.id,
        name: t.name,
        activityname: t.activityname,
        coursename: t.coursename,
        courseid: t.courseid ? parseInt(t.courseid, 10) : null,
        timestart: t.timestart,
        formattedtime: t.formattedtime,
        actionurl: t.actionurl,
        overdue: Boolean(t.overdue),
        signature: hashData({
          id: t.id,
          name: t.name,
          timestart: t.timestart,
          formattedtime: t.formattedtime,
        }),
      }));
    } catch {
      throw new Error(timelineCourseId
        ? 'Unable to fetch the timeline with course information. Snapshot not updated; please retry.'
        : 'Unable to fetch the timeline. Snapshot not updated; please retry.');
    }

    if (timelineCourseId) {
      const selected = timeline.filter(event => timelineEventInScope(event, timelineCourseId));
      const selectedIds = new Set(selected.map(event => event.id));
      // Do not acknowledge changes from courses this scoped run cannot report.
      timeline = [
        ...selected,
        ...(effectiveBaseSnapshot?.timeline || []).filter(event =>
          !timelineEventInScope(event, timelineCourseId) && !selectedIds.has(event.id)
        ),
      ];
    }

    // If single course was specified and we have an existing baseline snapshot, merge!
    if (normalizedCourseId !== null && effectiveBaseSnapshot && Array.isArray(effectiveBaseSnapshot.courses)) {
      const cIdNum = normalizedCourseId;
      const updatedCourse = courseDataList[0];

      const mergedCourses = effectiveBaseSnapshot.courses.map(oldC => {
        if (oldC.id === cIdNum) {
          return updatedCourse || oldC;
        }
        return oldC;
      });

      if (!mergedCourses.some(c => c.id === cIdNum) && updatedCourse) {
        mergedCourses.push(updatedCourse);
      }

      // Merge assignments: retain other courses, replace this course
      const mergedAssignments = [
        ...(effectiveBaseSnapshot.assignments || []).filter(a => parseInt(a.courseid, 10) !== cIdNum),
        ...assignments,
      ];

      const mergedModules = mergedCourses.reduce(
        (acc, c) => acc + (c.sections || []).reduce((sAcc, s) => sAcc + (s.activities || []).length, 0),
        0
      );

      const mergedSnapshot = {
        version: 1,
        timestamp,
        user: status.user || effectiveBaseSnapshot.user || { id: null, fullname: 'Student' },
        classification: effectiveBaseSnapshot.classification || classification,
        courseCount: mergedCourses.length,
        totalModules: mergedModules,
        courses: mergedCourses,
        assignments: mergedAssignments,
        timeline,
      };

      mergedSnapshot.signature = hashData({
        courses: mergedCourses.map(c => c.signature),
        assignments: mergedAssignments.map(a => a.signature),
      });

      liveRefreshFailures.set(mergedSnapshot, Object.freeze([...failedCourseIds]));
      return mergedSnapshot;
    }

    const totalModules = courseDataList.reduce(
      (acc, c) => acc + (c.sections || []).reduce((sAcc, s) => sAcc + (s.activities || []).length, 0),
      0
    );

    const snapshot = {
      version: 1,
      timestamp,
      user: status.user || { id: null, fullname: 'Student' },
      classification,
      courseCount: courseDataList.length,
      totalModules,
      courses: courseDataList,
      assignments,
      timeline,
    };

    snapshot.signature = hashData({
      courses: courseDataList.map(c => c.signature),
      assignments: assignments.map(a => a.signature),
    });

    liveRefreshFailures.set(snapshot, Object.freeze([...failedCourseIds]));
    return snapshot;
  }

  /**
   * Compares two snapshots and produces an actionable, structured difference report
   */
  diffSnapshots(oldSnapshot, newSnapshot, options = {}) {
    if (!newSnapshot) {
      throw new Error('New snapshot is required to calculate diff.');
    }

    const filterCourseId = parseOptionalCourseId(options.courseId);
    const unrefreshedCourseCount = new Set((options.liveRefreshFailures ?? []).filter(id => filterCourseId === null || id === filterCourseId)).size;

    if (!oldSnapshot) {
      // Initial snapshot — no baseline to compare against
      const totalActivities = (newSnapshot.courses || []).reduce((acc, c) => {
        return acc + (c.sections || []).reduce((sAcc, s) => sAcc + (s.activities || []).length, 0);
      }, 0);

      return {
        isInitial: true,
        ...(unrefreshedCourseCount ? { unrefreshedCourseCount } : {}),
        hasChanges: false,
        summary: `Baseline snapshot established with ${newSnapshot.courseCount} courses and ${totalActivities} activities.`,
        timestamp: newSnapshot.timestamp,
        changes: {
          coursesAdded: (newSnapshot.courses || []).map(c => ({ id: c.id, fullname: c.fullname })),
          coursesRemoved: [],
          coursesUnhidden: [],
          coursesHidden: [],
          sectionsAdded: [],
          sectionsRemoved: [],
          sectionsUnhidden: [],
          sectionsHidden: [],
          sectionsRenamed: [],
          sectionsSummaryUpdated: [],
          sectionsReordered: [],
          modulesAdded: [],
          modulesRemoved: [],
          modulesUpdated: [],
          modulesUnhidden: [],
          modulesHidden: [],
          assignmentsAdded: [],
          assignmentsRemoved: [],
          deadlinesChanged: [],
          gradesUpdated: [],
          submissionStatusChanged: [],
          timelineAdded: [],
          timelineChanged: [],
          timelineRemoved: [],
        },
      };
    }

    const oldCoursesMap = new Map((oldSnapshot.courses || []).map(c => [c.id, c]));
    const newCoursesMap = new Map((newSnapshot.courses || []).map(c => [c.id, c]));

    const coursesAdded = [];
    const coursesRemoved = [];
    const coursesUnhidden = [];
    const coursesHidden = [];
    const sectionsAdded = [];
    const sectionsRemoved = [];
    const sectionsUnhidden = [];
    const sectionsHidden = [];
    const sectionsRenamed = [];
    const sectionsSummaryUpdated = [];
    const sectionsReordered = [];
    const modulesAdded = [];
    const modulesRemoved = [];
    const modulesUpdated = [];
    const modulesUnhidden = [];
    const modulesHidden = [];

    // 1. Detect course-level additions, removals, and hidden state transitions
    for (const [id, newC] of newCoursesMap.entries()) {
      if (filterCourseId && id !== filterCourseId) continue;
      const oldC = oldCoursesMap.get(id);
      if (!oldC) {
        coursesAdded.push({ id, fullname: newC.fullname, url: newC.url, hidden: Boolean(newC.hidden) });
      } else {
        // A failed content refresh isn't a new visibility observation. A previously
        // saved placeholder can provide a baseline only if its catalog showed hidden.
        const failedPlaceholder = Object.hasOwn(newC, 'fetchError') && !newC.stale;
        const previousVisibilityUnknown = Object.hasOwn(oldC, 'fetchError') && !Object.hasOwn(oldC, 'hidden');
        if (failedPlaceholder || previousVisibilityUnknown || oldC.visibilityUnknown || newC.visibilityUnknown) continue;
        if (oldC.hidden && !newC.hidden) {
          coursesUnhidden.push({ id, fullname: newC.fullname, url: newC.url });
        } else if (!oldC.hidden && newC.hidden) {
          coursesHidden.push({ id, fullname: newC.fullname, url: newC.url });
        }
      }
    }

    for (const [id, oldC] of oldCoursesMap.entries()) {
      if (filterCourseId && id !== filterCourseId) continue;
      if (!newCoursesMap.has(id)) {
        coursesRemoved.push({ id, fullname: oldC.fullname });
      }
    }

    // 2. Detect section and module differences within overlapping courses
    for (const [id, newC] of newCoursesMap.entries()) {
      if (filterCourseId && id !== filterCourseId) continue;
      const oldC = oldCoursesMap.get(id);

      if (!oldC) {
        // All sections and modules in newly added course are considered newly available
        for (const sec of newC.sections || []) {
          sectionsAdded.push({
            courseId: id,
            courseName: newC.fullname,
            sectionNumber: sec.number,
            sectionName: sec.name,
          });
          for (const act of sec.activities || []) {
            modulesAdded.push({
              courseId: id,
              courseName: newC.fullname,
              sectionNumber: sec.number,
              sectionName: sec.name,
              id: act.id,
              type: act.type,
              name: act.name,
              link: act.link,
              fileType: act.fileType,
              hidden: act.hidden,
              description: act.description,
            });
          }
        }
        continue;
      }

      // If new course had a fetch error and zero sections, do NOT treat sections as deleted
      if (newC.fetchError && (!newC.sections || newC.sections.length === 0)) {
        continue;
      }

      // Both snapshots have this course
      const getSecKey = (s) => (s.id !== undefined && s.id !== null ? `id_${s.id}` : `num_${s.number}`);
      const oldSecMap = new Map((oldC.sections || []).map(s => [getSecKey(s), s]));
      const newSecMap = new Map((newC.sections || []).map(s => [getSecKey(s), s]));

      // Check section additions/removals/status/reordering
      for (const [secKey, newSec] of newSecMap.entries()) {
        const oldSec = oldSecMap.get(secKey);
        if (!oldSec) {
          sectionsAdded.push({
            courseId: id,
            courseName: newC.fullname,
            sectionNumber: newSec.number,
            sectionName: newSec.name,
          });
        } else {
          if (oldSec.number !== newSec.number) {
            sectionsReordered.push({
              courseId: id,
              courseName: newC.fullname,
              sectionName: newSec.name,
              oldNumber: oldSec.number,
              newNumber: newSec.number,
            });
          }
          if (oldSec.hidden && !newSec.hidden) {
            sectionsUnhidden.push({
              courseId: id,
              courseName: newC.fullname,
              sectionNumber: newSec.number,
              sectionName: newSec.name,
            });
          } else if (!oldSec.hidden && newSec.hidden) {
            sectionsHidden.push({
              courseId: id,
              courseName: newC.fullname,
              sectionNumber: newSec.number,
              sectionName: newSec.name,
            });
          }
          if (oldSec.name !== newSec.name) {
            sectionsRenamed.push({
              courseId: id,
              courseName: newC.fullname,
              sectionNumber: newSec.number,
              oldName: oldSec.name,
              newName: newSec.name,
            });
          }
          if (oldSec.summary !== newSec.summary && (oldSec.summary || newSec.summary)) {
            sectionsSummaryUpdated.push({
              courseId: id,
              courseName: newC.fullname,
              sectionNumber: newSec.number,
              sectionName: newSec.name,
              oldSummary: oldSec.summary,
              newSummary: newSec.summary,
            });
          }
        }
      }

      for (const [secKey, oldSec] of oldSecMap.entries()) {
        if (!newSecMap.has(secKey)) {
          sectionsRemoved.push({
            courseId: id,
            courseName: newC.fullname,
            sectionNumber: oldSec.number,
            sectionName: oldSec.name,
          });
        }
      }

      // Check module level differences
      const oldActMap = new Map();
      for (const s of oldC.sections || []) {
        for (const a of s.activities || []) {
          oldActMap.set(a.id, { ...a, sectionName: s.name, sectionNumber: s.number });
        }
      }

      const newActMap = new Map();
      for (const s of newC.sections || []) {
        for (const a of s.activities || []) {
          newActMap.set(a.id, { ...a, sectionName: s.name, sectionNumber: s.number });
        }
      }

      for (const [modId, newAct] of newActMap.entries()) {
        const oldAct = oldActMap.get(modId);
        if (!oldAct) {
          modulesAdded.push({
            courseId: id,
            courseName: newC.fullname,
            sectionNumber: newAct.sectionNumber,
            sectionName: newAct.sectionName,
            id: modId,
            type: newAct.type,
            name: newAct.name,
            link: newAct.link,
            fileType: newAct.fileType,
            hidden: newAct.hidden,
            description: newAct.description,
          });
        } else {
          // Check for unhidden / hidden transitions
          if (oldAct.hidden && !newAct.hidden) {
            modulesUnhidden.push({
              courseId: id,
              courseName: newC.fullname,
              sectionNumber: newAct.sectionNumber,
              sectionName: newAct.sectionName,
              id: modId,
              type: newAct.type,
              name: newAct.name,
              link: newAct.link,
              fileType: newAct.fileType,
            });
          } else if (!oldAct.hidden && newAct.hidden) {
            modulesHidden.push({
              courseId: id,
              courseName: newC.fullname,
              sectionNumber: newAct.sectionNumber,
              sectionName: newAct.sectionName,
              id: modId,
              type: newAct.type,
              name: newAct.name,
            });
          }

          // Check for content/signature updates
          const changes = [];
          if (oldAct.name !== newAct.name) {
            changes.push(`Renamed: "${oldAct.name}" → "${newAct.name}"`);
          }
          if (oldAct.link !== newAct.link) {
            changes.push(`Link updated`);
          }
          if (oldAct.fileType !== newAct.fileType) {
            changes.push(`File type: ${oldAct.fileType || 'none'} → ${newAct.fileType || 'none'}`);
          }
          if (oldAct.availability !== newAct.availability) {
            changes.push(`Availability: "${oldAct.availability || 'none'}" → "${newAct.availability || 'none'}"`);
          }
          if (oldAct.description !== newAct.description && (oldAct.description || newAct.description)) {
            changes.push(`Instructions/notes updated`);
          }
          if (oldAct.details !== newAct.details && (oldAct.details || newAct.details)) {
            changes.push(`Resource details: "${oldAct.details || 'none'}" → "${newAct.details || 'none'}"`);
          }
          if (oldAct.sectionNumber !== newAct.sectionNumber) {
            changes.push(`Moved from Section ${oldAct.sectionNumber} ("${oldAct.sectionName}") to Section ${newAct.sectionNumber} ("${newAct.sectionName}")`);
          }
          if (oldAct.completed !== newAct.completed) {
            changes.push(`Completion status: ${oldAct.completed ? 'Completed' : 'Incomplete'} → ${newAct.completed ? 'Completed' : 'Incomplete'}`);
          }
          if (changes.length === 0 && oldAct.signature !== newAct.signature) {
            changes.push(`Content/metadata updated`);
          }

          if (changes.length > 0) {
            modulesUpdated.push({
              courseId: id,
              courseName: newC.fullname,
              sectionNumber: newAct.sectionNumber,
              sectionName: newAct.sectionName,
              id: modId,
              type: newAct.type,
              name: newAct.name,
              link: newAct.link,
              fileType: newAct.fileType,
              changes,
            });
          }
        }
      }

      for (const [modId, oldAct] of oldActMap.entries()) {
        if (!newActMap.has(modId)) {
          modulesRemoved.push({
            courseId: id,
            courseName: newC.fullname,
            sectionNumber: oldAct.sectionNumber,
            sectionName: oldAct.sectionName,
            id: modId,
            type: oldAct.type,
            name: oldAct.name,
          });
        }
      }
    }

    // 3. Detect assignment, grade & deadline changes
    const oldAssignMap = new Map((oldSnapshot.assignments || []).map(a => [a.id, a]));
    const newAssignMap = new Map((newSnapshot.assignments || []).map(a => [a.id, a]));

    const assignmentsAdded = [];
    const assignmentsRemoved = [];
    const deadlinesChanged = [];
    const gradesUpdated = [];
    const submissionStatusChanged = [];

    for (const [assignId, newA] of newAssignMap.entries()) {
      if (filterCourseId && parseInt(newA.courseid, 10) !== filterCourseId) continue;
      const oldA = oldAssignMap.get(assignId);
      if (!oldA) {
        assignmentsAdded.push({
          id: assignId,
          courseId: newA.courseid,
          courseName: newA.coursename,
          name: newA.name,
          duedate: newA.duedate,
          submissionStatus: newA.submissionStatus,
          grade: newA.grade,
          link: newA.link,
        });
      } else {
        if (oldA.duedate !== newA.duedate) {
          deadlinesChanged.push({
            id: assignId,
            courseName: newA.coursename || oldA.coursename,
            name: newA.name,
            oldDate: oldA.duedate,
            newDate: newA.duedate,
            link: newA.link,
          });
        }
        if (oldA.grade !== newA.grade) {
          gradesUpdated.push({
            id: assignId,
            courseName: newA.coursename || oldA.coursename,
            name: newA.name,
            oldGrade: oldA.grade || 'No grade',
            newGrade: newA.grade || 'No grade',
            link: newA.link,
          });
        }
        if (oldA.submissionStatus !== newA.submissionStatus) {
          submissionStatusChanged.push({
            id: assignId,
            courseName: newA.coursename || oldA.coursename,
            name: newA.name,
            oldStatus: oldA.submissionStatus,
            newStatus: newA.submissionStatus,
            grade: newA.grade,
            link: newA.link,
          });
        }
      }
    }

    for (const [assignId, oldA] of oldAssignMap.entries()) {
      if (filterCourseId && parseInt(oldA.courseid, 10) !== filterCourseId) continue;
      if (!newAssignMap.has(assignId)) {
        assignmentsRemoved.push({
          id: assignId,
          courseName: oldA.coursename,
          name: oldA.name,
        });
      }
    }

    // 4. Detect upcoming timeline changes (new quizzes or calendar events)
    const oldTimelineMap = new Map((oldSnapshot.timeline || []).map(t => [t.id, t]));
    const newTimelineMap = new Map((newSnapshot.timeline || []).map(t => [t.id, t]));
    const timelineAdded = [];
    const timelineChanged = [];
    const timelineRemoved = [];

    for (const [tId, newT] of newTimelineMap.entries()) {
      if (!timelineEventInScope(newT, filterCourseId)) continue;
      const oldT = oldTimelineMap.get(tId);
      if (!oldT) {
        timelineAdded.push({
          id: tId,
          name: newT.name,
          coursename: newT.coursename,
          formattedtime: newT.formattedtime,
          timestart: newT.timestart,
          actionurl: newT.actionurl,
        });
      } else if (oldT.formattedtime !== newT.formattedtime || oldT.timestart !== newT.timestart) {
        timelineChanged.push({
          id: tId,
          name: newT.name,
          coursename: newT.coursename,
          oldTime: oldT.formattedtime || oldT.timestart,
          newTime: newT.formattedtime || newT.timestart,
          actionurl: newT.actionurl,
        });
      }
    }

    // Absence only means an event left the fetched timeline, not cancellation.
    for (const [tId, oldT] of oldTimelineMap.entries()) {
      if (!timelineEventInScope(oldT, filterCourseId)) continue;
      if (!newTimelineMap.has(tId)) {
        timelineRemoved.push({
          id: tId,
          name: oldT.name,
          coursename: oldT.coursename,
          formattedtime: oldT.formattedtime,
          timestart: oldT.timestart,
          actionurl: oldT.actionurl,
        });
      }
    }

    const totalChangeCount =
      coursesAdded.length +
      coursesRemoved.length +
      coursesUnhidden.length +
      coursesHidden.length +
      sectionsAdded.length +
      sectionsRemoved.length +
      sectionsUnhidden.length +
      sectionsHidden.length +
      sectionsRenamed.length +
      sectionsSummaryUpdated.length +
      sectionsReordered.length +
      modulesAdded.length +
      modulesRemoved.length +
      modulesUpdated.length +
      modulesUnhidden.length +
      modulesHidden.length +
      assignmentsAdded.length +
      assignmentsRemoved.length +
      deadlinesChanged.length +
      gradesUpdated.length +
      submissionStatusChanged.length +
      timelineAdded.length +
      timelineChanged.length +
      timelineRemoved.length;

    const hasChanges = totalChangeCount > 0;

    return {
      isInitial: false,
      ...(unrefreshedCourseCount ? { unrefreshedCourseCount } : {}),
      hasChanges,
      totalChangeCount,
      oldTimestamp: oldSnapshot.timestamp,
      newTimestamp: newSnapshot.timestamp,
      timeElapsedMs: new Date(newSnapshot.timestamp).getTime() - new Date(oldSnapshot.timestamp).getTime(),
      changes: {
        coursesAdded,
        coursesRemoved,
        coursesUnhidden,
        coursesHidden,
        sectionsAdded,
        sectionsRemoved,
        sectionsUnhidden,
        sectionsHidden,
        sectionsRenamed,
        sectionsSummaryUpdated,
        sectionsReordered,
        modulesAdded,
        modulesRemoved,
        modulesUpdated,
        modulesUnhidden,
        modulesHidden,
        assignmentsAdded,
        assignmentsRemoved,
        deadlinesChanged,
        gradesUpdated,
        submissionStatusChanged,
        timelineAdded,
        timelineChanged,
        timelineRemoved,
      },
    };
  }

  /**
   * Scope only the initial saved inventory for explicit JSON CLI requests.
   */
  scopeInitialSavedCourseDiff(report, snapshot, courseId) {
    const selectedId = parseOptionalCourseId(courseId);
    if (!report.isInitial || selectedId === null) return report;
    // Keep every matching inventory row and its stored ID representation.
    const selected = (snapshot.courses || []).filter(course =>
      course.id === selectedId ||
      (typeof course.id === 'string' && /^\d+$/.test(course.id.trim()) && Number(course.id) === selectedId));
    const activities = selected.reduce((count, course) =>
      count + (course.sections || []).reduce((subtotal, section) => subtotal + (section.activities || []).length, 0), 0);
    return {
      ...report,
      summary: `Baseline snapshot established with ${selected.length} courses and ${activities} activities.`,
      changes: { ...report.changes, coursesAdded: selected.map(({ id, fullname }) => ({ id, fullname })) },
    };
  }

  /**
   * Serialize one read–modify–write operation for a local snapshot directory.
   * The callback must await reads and the supplied save function before returning.
   */
  async withSnapshotWriter(run) {
    await this.init();
    const lock = path.join(this.snapshotsDir, 'snapshot-writer.lock');
    try {
      await fs.mkdir(lock, { mode: 0o700 });
    } catch (err) {
      if (err.code === 'EEXIST') {
        throw new Error('Another snapshot update may be running. Wait for it to finish before retrying.');
      }
      throw new Error('Unable to reserve the snapshot directory for an update.');
    }

    let active = true;
    try {
      return await run(snapshot => {
        if (!active) throw new Error('Snapshot writer is no longer active.');
        return this.#saveSnapshot(snapshot);
      });
    } finally {
      active = false;
      // Only a successful mkdir reaches this release. Never evict a lock
      // left by a different or interrupted process.
      await fs.rmdir(lock).catch(() => {
        process.stderr.write('Could not release the snapshot writer lock. See the snapshot recovery instructions.\n');
      });
    }
  }

  async saveSnapshot(newSnapshot) {
    return this.withSnapshotWriter(save => save(newSnapshot));
  }

  async #saveSnapshot(newSnapshot) {

    const manifest = {
      lastSyncTime: newSnapshot.timestamp,
      user: newSnapshot.user,
      courseCount: newSnapshot.courseCount,
      totalModules: newSnapshot.totalModules,
      courses: (newSnapshot.courses || []).map(c => ({
        id: c.id,
        name: c.fullname,
        sectionsCount: (c.sections || []).length,
        modulesCount: (c.sections || []).reduce((acc, s) => acc + (s.activities || []).length, 0),
      })),
      signature: newSnapshot.signature,
    };
    // Stage all bytes inside the snapshots directory and publish latest last.
    // This protects the read baseline from partial writes; it is not a
    // multi-file transaction or a lock between separate watcher processes.
    const staging = await fs.mkdtemp(path.join(this.snapshotsDir, '.snapshot-'));
    const pending = name => path.join(staging, name);
    try {
      const currentLatest = await readSnapshotBytes(this.latestFile);
      if (currentLatest !== null) parseSnapshotBytes(currentLatest, this.latestFile);

      await fs.writeFile(pending('latest'), JSON.stringify(newSnapshot, null, 2), { mode: 0o600 });
      await fs.writeFile(pending('manifest'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
      if (currentLatest) await fs.writeFile(pending('previous'), currentLatest, { mode: 0o600 });

      await fs.rename(pending('manifest'), this.manifestFile);
      if (currentLatest) await fs.rename(pending('previous'), this.previousFile);
      await fs.rename(pending('latest'), this.latestFile);
    } finally {
      // Best effort: cleanup must not turn a committed save into a reported failure.
      await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Generates a readable, formatted text summary of changes
   */
  formatDiffReport(diffResult, { showUnchanged = false, verbose = false, context = 'sync', savedSnapshots = false, savedCourseScope = null } = {}) {
    if (!diffResult) return 'No diff result provided.';
    const count = diffResult.unrefreshedCourseCount || 0;
    const incomplete = !savedSnapshots && count > 0
      ? `${count} course${count === 1 ? '' : 's'} could not be refreshed. Some data may be stale.`
      : '';

    if (diffResult.isInitial) {
      if (context === 'diff' && savedSnapshots) {
        const latest = captureTime(diffResult.timestamp);
        const stamp = latest ? ` Latest saved capture: ${latest}.` : '';
        return `\nNo previous saved snapshot available. No comparison was made.${stamp} Moodle was not checked.\n`;
      }
      if (context === 'diff') {
        return `\n[VSUEE Diff] No previous snapshot available to compare against.\n${diffResult.summary}${incomplete ? `\n${incomplete}` : ''}\nRun \`vsuee sync\` to record fresh baseline or \`vsuee diff --live\` to compare against live portal.\n`;
      }
      return `\n[VSUEE Sync] Initial baseline snapshot recorded (${diffResult.summary}).${incomplete ? `\n${incomplete}` : ''}\nFuture syncs will compare against this baseline to report newly posted lessons, files, or deadlines.\n`;
    }

    function captureTime(value) {
      if (typeof value !== 'string') return null;
      const date = new Date(value);
      return Number.isFinite(date.getTime()) && date.toISOString() === value ? value : null;
    }

    let uncoveredCourseNotice = '';
    if (context === 'diff' && savedSnapshots && savedCourseScope) {
      const { oldSnapshot, newSnapshot } = savedCourseScope;
      const id = parseOptionalCourseId(savedCourseScope.courseId);
      const includesCourse = snapshot =>
        (snapshot?.courses || []).some(course => course.id === id) ||
        (snapshot?.assignments || []).some(item => parseInt(item.courseid, 10) === id) ||
        (snapshot?.timeline || []).some(event => event.id != null && Number(event.courseid) === id);
      if (id && oldSnapshot && newSnapshot && !includesCourse(oldSnapshot) && !includesCourse(newSnapshot)) {
        uncoveredCourseNotice = `Saved snapshots did not cover course ${id}.`;
      }
    }

    if (!diffResult.hasChanges) {
      if (savedSnapshots) {
        const latest = captureTime(diffResult.newTimestamp);
        const stamp = latest ? ` Latest saved capture: ${latest}.` : '';
        return `\n${uncoveredCourseNotice || 'No changes between saved snapshots.'}${stamp} Moodle was not checked.\n`;
      }

      const elapsedMins = diffResult.timeElapsedMs ? Math.round(diffResult.timeElapsedMs / 60000) : 0;
      const elapsedStr = elapsedMins > 0 ? ` (last checked ${elapsedMins} minute${elapsedMins === 1 ? '' : 's'} ago)` : '';
      if (incomplete) return `\nNo changes in available data. ${incomplete}\n`;
      return `\n✓ Everything is up to date. No changes detected across your courses${elapsedStr}.\n`;
    }

    const { changes } = diffResult;
    const lines = [];

    const elapsedMins = diffResult.timeElapsedMs ? Math.round(diffResult.timeElapsedMs / 60000) : null;
    const timeStr = elapsedMins !== null ? `since ${elapsedMins}m ago` : `since ${diffResult.oldTimestamp}`;

    lines.push('\n======================================================');
    lines.push(` VSUEE COURSE UPDATES — ${diffResult.totalChangeCount} CHANGE(S) DETECTED`);
    if (savedSnapshots) {
      const latest = captureTime(diffResult.newTimestamp);
      const earlier = captureTime(diffResult.oldTimestamp);
      const window = earlier && latest
        ? ` ${earlier} → ${latest}.`
        : latest ? ` Latest saved capture: ${latest}.` : '';
      lines.push(` Saved snapshots.${window} Moodle was not checked.`);
    } else {
      lines.push(` Window: ${timeStr} (${new Date(diffResult.newTimestamp).toLocaleString()})`);
      if (incomplete) lines.push(` ${incomplete}`);
    }
    lines.push('======================================================\n');

    // 1. DEADLINE CHANGES (Highest urgency)
    if (changes.deadlinesChanged.length > 0) {
      lines.push('🚨 DEADLINE / DUE DATE CHANGES:');
      for (const d of changes.deadlinesChanged) {
        const courseStr = d.courseName ? ` [${d.courseName}]` : '';
        lines.push(`  • ${d.name}${courseStr}`);
        lines.push(`    WAS: ${d.oldDate}`);
        lines.push(`    NOW: ${d.newDate}`);
        if (d.link) lines.push(`    URL: ${d.link}`);
      }
      lines.push('');
    }

    if (changes.timelineChanged && changes.timelineChanged.length > 0) {
      lines.push('🚨 CALENDAR EVENT & QUIZ WINDOW TIME CHANGES:');
      for (const t of changes.timelineChanged) {
        const courseStr = t.coursename ? ` [${t.coursename}]` : '';
        lines.push(`  • ${t.name}${courseStr}`);
        lines.push(`    WAS: ${t.oldTime ?? 'Unknown'}`);
        lines.push(`    NOW: ${t.newTime ?? 'Unknown'}`);
        if (t.actionurl) lines.push(`    URL: ${t.actionurl}`);
      }
      lines.push('');
    }

    // 2. NEW ASSIGNMENTS
    if (changes.assignmentsAdded.length > 0) {
      lines.push('📝 NEW ASSIGNMENTS POSTED:');
      for (const a of changes.assignmentsAdded) {
        const courseStr = a.courseName ? ` [${a.courseName}]` : '';
        lines.push(`  • ${a.name}${courseStr}`);
        lines.push(`    Due Date: ${a.duedate || 'No due date'}`);
        if (a.link) lines.push(`    Link:     ${a.link}`);
      }
      lines.push('');
    }

    // 3. GRADE UPDATES
    if (changes.gradesUpdated && changes.gradesUpdated.length > 0) {
      lines.push('📊 NEW GRADES POSTED BY INSTRUCTORS:');
      for (const g of changes.gradesUpdated) {
        const courseStr = g.courseName ? ` [${g.courseName}]` : '';
        lines.push(`  • ${g.name}${courseStr}`);
        lines.push(`    Grade: ${g.oldGrade} → ${g.newGrade}`);
        if (g.link) lines.push(`    Link:  ${g.link}`);
      }
      lines.push('');
    }

    // 4. TIMELINE / CALENDAR EVENTS
    if (changes.timelineAdded && changes.timelineAdded.length > 0) {
      lines.push('⏰ NEW CALENDAR EVENTS & QUIZ WINDOWS:');
      for (const t of changes.timelineAdded) {
        const courseStr = t.coursename ? ` [${t.coursename}]` : '';
        lines.push(`  • ${t.name}${courseStr}`);
        lines.push(`    Time: ${t.formattedtime || t.timestart}`);
        if (t.actionurl) lines.push(`    URL:  ${t.actionurl}`);
      }
      lines.push('');
    }

    if (changes.timelineRemoved && changes.timelineRemoved.length > 0) {
      lines.push('EVENTS NO LONGER IN THE FETCHED TIMELINE:');
      lines.push('  This does not confirm cancellation; events may expire, complete, or leave the result limit.');
      for (const t of changes.timelineRemoved) {
        const courseStr = t.coursename ? ` [${t.coursename}]` : '';
        lines.push(`  • ${t.name}${courseStr}`);
        if (t.actionurl) lines.push(`    URL:  ${t.actionurl}`);
      }
      lines.push('');
    }

    // 5. NEW LESSONS / FILES / ACTIVITIES
    if (changes.modulesAdded.length > 0) {
      lines.push('📢 NEW LESSONS & MATERIALS ADDED:');
      for (const m of changes.modulesAdded) {
        const typeBadge = `[${m.type.toUpperCase()}]`.padEnd(12);
        lines.push(`  • ${typeBadge} ${m.name}`);
        lines.push(`    Course:  ${m.courseName}`);
        lines.push(`    Section: ${m.sectionName}`);
        if (m.fileType) lines.push(`    Format:  ${m.fileType.toUpperCase()}`);
        if (m.description) lines.push(`    Note:    ${m.description}`);
        if (m.link) lines.push(`    Link:    ${m.link}`);
      }
      lines.push('');
    }

    // 6. UNHIDDEN / REVEALED SECTIONS & MODULES
    if (changes.sectionsUnhidden.length > 0 || changes.modulesUnhidden.length > 0) {
      lines.push('👁️ PREVIOUSLY HIDDEN CONTENT REVEALED:');
      for (const s of changes.sectionsUnhidden) {
        lines.push(`  • [SECTION UNHIDDEN] "${s.sectionName}" in ${s.courseName}`);
      }
      for (const m of changes.modulesUnhidden) {
        lines.push(`  • [MODULE UNHIDDEN] [${m.type.toUpperCase()}] "${m.name}" in ${m.courseName} > ${m.sectionName}`);
        if (m.link) lines.push(`    Link: ${m.link}`);
      }
      lines.push('');
    }

    // 7. HIDDEN ITEMS
    if (changes.sectionsHidden.length > 0 || changes.modulesHidden.length > 0) {
      lines.push('🔒 CONTENT HIDDEN BY INSTRUCTORS:');
      for (const s of changes.sectionsHidden) {
        lines.push(`  • [SECTION CONCEALED] "${s.sectionName}" in ${s.courseName}`);
      }
      for (const m of changes.modulesHidden) {
        lines.push(`  • [MODULE CONCEALED] [${m.type.toUpperCase()}] "${m.name}" in ${m.courseName} > ${m.sectionName}`);
      }
      lines.push('');
    }

    // 8. NEW SECTIONS
    if (changes.sectionsAdded.length > 0) {
      lines.push('📂 NEW COURSE SECTIONS / TOPICS ADDED:');
      for (const s of changes.sectionsAdded) {
        lines.push(`  • [Section ${s.sectionNumber}] "${s.sectionName}" in ${s.courseName}`);
      }
      lines.push('');
    }

    // 9. SECTION RENAMED
    if (changes.sectionsRenamed.length > 0) {
      lines.push('✏️ RENAMED SECTIONS:');
      for (const s of changes.sectionsRenamed) {
        lines.push(`  • [Section ${s.sectionNumber} in ${s.courseName}] "${s.oldName}" → "${s.newName}"`);
      }
      lines.push('');
    }

    // 10. SECTION SUMMARY UPDATES
    if (changes.sectionsSummaryUpdated && changes.sectionsSummaryUpdated.length > 0) {
      lines.push('📋 SECTION SUMMARY & ANNOUNCEMENT UPDATES:');
      for (const s of changes.sectionsSummaryUpdated) {
        lines.push(`  • [Section ${s.sectionNumber}: ${s.sectionName} in ${s.courseName}]`);
        if (s.newSummary) {
          lines.push(`    Updated text: ${s.newSummary}`);
        } else {
          lines.push(`    Summary cleared.`);
        }
      }
      lines.push('');
    }

    // 10.5 REORDERED SECTIONS
    if (changes.sectionsReordered && changes.sectionsReordered.length > 0) {
      lines.push('🔀 REORDERED SECTIONS:');
      for (const s of changes.sectionsReordered) {
        lines.push(`  • "${s.sectionName}" in ${s.courseName} (moved: Section ${s.oldNumber} → Section ${s.newNumber})`);
      }
      lines.push('');
    }

    // 11. UPDATED MODULES
    if (changes.modulesUpdated.length > 0) {
      lines.push('🔄 UPDATED LESSONS / FILES / DESCRIPTIONS:');
      for (const m of changes.modulesUpdated) {
        lines.push(`  • [${m.type.toUpperCase()}] ${m.name} [${m.courseName} > ${m.sectionName}]`);
        for (const ch of m.changes) {
          lines.push(`    - ${ch}`);
        }
        if (m.link) lines.push(`    Link: ${m.link}`);
      }
      lines.push('');
    }

    // 12. ENROLLMENT & COURSE STATUS CHANGES
    if (changes.coursesUnhidden && changes.coursesUnhidden.length > 0) {
      lines.push('🎉 COURSES ACTIVATED / UNHIDDEN BY INSTRUCTOR:');
      for (const c of changes.coursesUnhidden) {
        lines.push(`  • [ID: ${c.id}] ${c.fullname}`);
        if (c.url) lines.push(`    URL: ${c.url}`);
      }
      lines.push('');
    }

    if (changes.coursesHidden && changes.coursesHidden.length > 0) {
      lines.push('🔒 COURSES CONCEALED / ARCHIVED:');
      for (const c of changes.coursesHidden) {
        lines.push(`  • [ID: ${c.id}] ${c.fullname}`);
      }
      lines.push('');
    }

    if (changes.coursesAdded.length > 0) {
      lines.push('🎓 NEW COURSE ENROLLMENTS:');
      for (const c of changes.coursesAdded) {
        lines.push(`  • [ID: ${c.id}] ${c.fullname}`);
        if (c.url) lines.push(`    URL: ${c.url}`);
      }
      lines.push('');
    }

    if (changes.coursesRemoved.length > 0) {
      lines.push('⚠️ COURSES UNENROLLED OR REMOVED:');
      for (const c of changes.coursesRemoved) {
        lines.push(`  • [ID: ${c.id}] ${c.fullname}`);
      }
      lines.push('');
    }

    // 13. SUBMISSION STATUS CHANGES
    if (changes.submissionStatusChanged.length > 0) {
      lines.push('📊 SUBMISSION & GRADE UPDATES:');
      for (const s of changes.submissionStatusChanged) {
        lines.push(`  • ${s.name} [${s.courseName}]`);
        lines.push(`    Status: ${s.oldStatus} → ${s.newStatus} | Grade: ${s.grade || '-'}`);
      }
      lines.push('');
    }

    // 14. REMOVED ITEMS
    if (changes.modulesRemoved.length > 0 || changes.assignmentsRemoved.length > 0 || changes.sectionsRemoved.length > 0) {
      lines.push('🗑️ REMOVED ITEMS:');
      for (const s of changes.sectionsRemoved) {
        lines.push(`  • [SECTION REMOVED] "${s.sectionName}" in ${s.courseName}`);
      }
      for (const m of changes.modulesRemoved) {
        lines.push(`  • [MODULE REMOVED] [${m.type.toUpperCase()}] "${m.name}" in ${m.courseName} > ${m.sectionName}`);
      }
      for (const a of changes.assignmentsRemoved) {
        lines.push(`  • [ASSIGNMENT REMOVED] "${a.name}" in ${a.courseName}`);
      }
      lines.push('');
    }

    lines.push('------------------------------------------------------\n');
    return (uncoveredCourseNotice ? `\n${uncoveredCourseNotice}\n` : '') + lines.join('\n');
  }

  /**
   * Automatically download newly added, unhidden, or updated file resources
   */
  async autoDownloadNewMaterials(client, diffResult, destDir = path.join(os.homedir(), 'Downloads', 'VSUEE'), options = {}) {
    if (!diffResult || !diffResult.hasChanges || !diffResult.changes) {
      return { downloaded: 0, files: [] };
    }

    const resolvedDest = expandHome(destDir);
    const { changes } = diffResult;
    const candidates = [];
    const candidatesByUrl = new Map();

    const addCandidate = (item, isUpdate = false) => {
      if ((item.type === 'resource' || item.type === 'folder') && item.link) {
        const existing = candidatesByUrl.get(item.link);
        if (existing) {
          // One file can be both revealed and changed in the same snapshot.
          // Deduplicate its download without dropping the required refresh.
          existing.isUpdate ||= isUpdate;
        } else {
          const candidate = { ...item, isUpdate };
          candidatesByUrl.set(item.link, candidate);
          candidates.push(candidate);
        }
      }
    };

    // 1. Newly added files
    for (const m of changes.modulesAdded || []) {
      addCandidate(m, false);
    }

    // 2. Unhidden files
    for (const m of changes.modulesUnhidden || []) {
      addCandidate(m, false);
    }

    // 3. Updated files (where link, fileType, name, or resource details changed)
    for (const m of changes.modulesUpdated || []) {
      const isFileChange = m.changes.some(c =>
        c.includes('Link updated') ||
        c.includes('File type:') ||
        c.includes('Renamed:') ||
        c.includes('Resource details:')
      );
      if (isFileChange) {
        addCandidate(m, true);
      }
    }

    if (candidates.length === 0) {
      return { downloaded: 0, files: [] };
    }

    const concurrency = Math.max(1, Math.min(16, parseInt(options.concurrency, 10) || 4));
    const downloadedFiles = [];

    const settled = await asyncPool(concurrency, candidates, async (item) => {
      const sanitizedCourse = sanitizePathSegment(item.courseName, `Course_${item.courseId}`);
      const secNum = sanitizePathSegment(item.sectionNumber ?? 0, '0');
      const secName = sanitizePathSegment(item.sectionName, `Section_${secNum}`);
      const sanitizedSecFolder = sanitizePathSegment(`${secNum}_${secName}`, `Section_${secNum}`);
      const sanitizedName = sanitizePathSegment(item.name, `File_${item.id}`);

      const targetPath = resolveContainedPath(resolvedDest, sanitizedCourse, sanitizedSecFolder, sanitizedName);

      try {
        const result = await client.downloadResource(item.link, targetPath, { ...options, force: item.isUpdate || Boolean(options.force) });
        return {
          module: item.name,
          course: item.courseName,
          path: result.savedPath,
          size: result.size,
          skipped: result.skipped || false,
          isUpdate: item.isUpdate,
        };
      } catch (err) {
        return {
          module: item.name,
          course: item.courseName,
          ...(err.code === 'FOLDER_OUTPUT_NAME_COLLISION' ? {
            // Never serialize a client-supplied collision message or its filename.
            error: 'Two folder files share an output name. Save the conflicting files under different names.',
            errorCode: err.code,
            courseId: item.courseId,
            moduleId: item.id,
            committedFileCount: err.committedFileCount,
          } : { error: err.message }),
        };
      }
    }, {
      onStart: options.onStart,
      onProgress: options.onProgress,
    });

    for (const res of settled) {
      if (res.status === 'fulfilled' && res.value) {
        downloadedFiles.push(res.value);
      } else if (res.status === 'rejected') {
        downloadedFiles.push({ module: 'Task error', error: res.reason?.message || String(res.reason) });
      }
    }

    return {
      downloaded: downloadedFiles.filter(f => !f.error && !f.skipped).length,
      files: downloadedFiles,
    };
  }

  /**
   * Deliver desktop notification via macOS osascript, Linux notify-send, or Windows PowerShell
   */
  notifySystem(title, message, options = {}) {
    const execFileFn = options.execFile || execFile;
    const platform = options.platform || process.platform;
    const safeTitle = String(title ?? '');
    const safeMessage = String(message ?? '');

    if (platform === 'darwin') {
      const script = 'on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run';
      execFileFn('osascript', ['-e', script, '--', safeTitle, safeMessage], { shell: false }, () => {
        // fire and forget
      });
    } else if (platform === 'linux') {
      execFileFn('notify-send', ['--', safeTitle, safeMessage], { shell: false }, () => {
        // fire and forget
      });
    } else if (platform === 'win32') {
      const psCmd = "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null; $template = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02); $xml = [xml]$template.GetXml(); $textNodes = $xml.GetElementsByTagName('text'); $textNodes[0].AppendChild($xml.CreateTextNode($env:VSUEE_NOTIFY_TITLE)) > $null; $textNodes[1].AppendChild($xml.CreateTextNode($env:VSUEE_NOTIFY_MESSAGE)) > $null; $toast = [Windows.UI.Notifications.ToastNotification]::new($xml); [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('VSUEE').Show($toast);";
      execFileFn(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', psCmd],
        {
          shell: false,
          env: {
            ...process.env,
            VSUEE_NOTIFY_TITLE: safeTitle,
            VSUEE_NOTIFY_MESSAGE: safeMessage,
          },
        },
        () => {
          // fire and forget
        }
      );
    }
  }
}
