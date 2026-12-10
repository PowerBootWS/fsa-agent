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
const FINAL_ON = 'Course content is closed during your final exam.';

// Time limit of an attempt row: a final carries its form's limit (limit_seconds,
// joined from course_forms); quizzes and unit tests allow 90 s per question.
function attemptLimitSeconds(row) {
  if (row.limit_seconds !== undefined && row.limit_seconds !== null) return Number(row.limit_seconds);
  const n = Array.isArray(row.item_ids) ? row.item_ids.length : 0;
  return n * SECONDS_PER_QUESTION;
}

function attemptDeadline(row) {
  return new Date(new Date(row.started_at).getTime() + (attemptLimitSeconds(row) + SUBMIT_GRACE_SECONDS) * 1000);
}

// Every unsubmitted attempt of the user, across all their courses, with its limit.
async function unsubmittedAttempts(userId, db) {
  const { rows } = await db.query(
    `SELECT a.id, a.kind, a.started_at, a.submitted_at, a.item_ids,
            CASE WHEN a.kind = 'final' THEN f.time_limit_minutes * 60 END AS limit_seconds
       FROM course_attempts a
       JOIN course_enrollments e ON e.id = a.enrollment_id
       LEFT JOIN course_forms f ON f.id = a.form_id
      WHERE e.user_id = $1 AND a.submitted_at IS NULL`, [userId]);
  return rows;
}

// True while the user is writing a final: everything course-side and the tutor close.
async function openFinalAttemptId(userId, db, now = new Date()) {
  if (!userId) return null;
  const rows = await unsubmittedAttempts(userId, db);
  const open = rows.find(r => r.kind === 'final' && isOpenAttempt(r, now));
  return open ? open.id : null;
}

async function hasOpenFinal(userId, db, now = new Date()) {
  return (await openFinalAttemptId(userId, db, now)) !== null;
}

// Unsubmitted and still inside its time limit plus grace. Past that it is closed.
function isOpenAttempt(row, now = new Date()) {
  return !row.submitted_at && now < attemptDeadline(row);
}

async function checkCourseContent(userId, code, { db, now = new Date(), forTutor = false, instructor = false } = {}) {
  const course = courseOfCode(code);
  if (course && await hasOpenFinal(userId, db, now)) return { ok: false, status: 423, error: FINAL_ON };
  if (course && instructor) {
    // Instructor preview: no enrollment and no gating, so content can be
    // reviewed before quizzes exist. The tutor-off rule still holds.
    if (forTutor) {
      const rows = await unsubmittedAttempts(userId, db);
      if (rows.some(r => isOpenAttempt(r, now))) return { ok: false, status: 423, error: TUTOR_OFF };
    }
    return { ok: true, status: 200, enrollment: null, preview: true };
  }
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
    const rows = await unsubmittedAttempts(userId, db);
    if (rows.some(r => isOpenAttempt(r, now))) return { ok: false, status: 423, error: TUTOR_OFF };
  }
  return { ok: true, status: 200, enrollment };
}

module.exports = { checkCourseContent, isOpenAttempt, attemptDeadline, attemptLimitSeconds, hasOpenFinal, openFinalAttemptId, FINAL_ON, SECONDS_PER_QUESTION, SUBMIT_GRACE_SECONDS };
