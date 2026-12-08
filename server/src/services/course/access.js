// Who may open which Fourth Class course content (lessons, media, tutor).
// Used by requirePaperEntitlement for any C4A/C4B code. Spec §3 (gating), §4 (tutor).
const { courseOfCode } = require('../../config/fourthClassCourse');
const { getLiveEnrollment } = require('./enrollments');
const { loadProgress } = require('./progress');

const SECONDS_PER_QUESTION = 90;
const SUBMIT_GRACE_SECONDS = 120;

const NOT_ENROLLED = 'You are not enrolled in this course.';
const LOCKED = 'This chapter is locked. Pass the previous quiz or unit test first.';
const TUTOR_OFF = 'The tutor is off while a quiz or test is in progress.';

function attemptDeadline(row) {
  const n = Array.isArray(row.item_ids) ? row.item_ids.length : 0;
  return new Date(new Date(row.started_at).getTime() + (n * SECONDS_PER_QUESTION + SUBMIT_GRACE_SECONDS) * 1000);
}

// Unsubmitted and still inside its time limit plus grace. Past that it is closed.
function isOpenAttempt(row, now = new Date()) {
  return !row.submitted_at && now < attemptDeadline(row);
}

async function checkCourseContent(userId, code, { db, now = new Date(), forTutor = false } = {}) {
  const course = courseOfCode(code);
  const enrollment = course && await getLiveEnrollment(userId, course, db);
  if (!enrollment || enrollment.status !== 'active' || !(now < new Date(enrollment.access_expires_at))) {
    return { ok: false, status: 403, error: NOT_ENROLLED };
  }
  const parts = String(code).trim().split('-');
  if (parts.length >= 2) {
    const chapterNum = Number(parts[1]);
    const progress = await loadProgress(enrollment, db, now);
    const chapter = progress.chapters.find(c => c.num === chapterNum);
    if (!chapter) return { ok: false, status: 404, error: 'Not found' };
    if (chapter.state === 'locked') return { ok: false, status: 403, error: LOCKED };
  }
  if (forTutor) {
    // Any of the student's courses: an open C4A test also closes the C4B tutor.
    const { rows } = await db.query(
      `SELECT a.started_at, a.submitted_at, a.item_ids FROM course_attempts a
         JOIN course_enrollments e ON e.id = a.enrollment_id
        WHERE e.user_id = $1 AND a.submitted_at IS NULL`, [userId]);
    if (rows.some(r => isOpenAttempt(r, now))) return { ok: false, status: 423, error: TUTOR_OFF };
  }
  return { ok: true, status: 200, enrollment };
}

module.exports = { checkCourseContent, isOpenAttempt, attemptDeadline, SECONDS_PER_QUESTION, SUBMIT_GRACE_SECONDS };
