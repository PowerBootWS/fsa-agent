// Fourth Class course enrollments. Separate from `subscriptions`: a course
// student may hold any subscription, or none.
const { pool } = require('../database');
const { ACCESS_MONTHS, isCourseCode } = require('../../config/fourthClassCourse');

// Access ends at 00:00 Alberta time (UTC-6 year-round, no DST) on the same
// calendar date ACCESS_MONTHS after intake.
function accessExpiry(intakeDate) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(intakeDate));
  if (!m) throw new Error('intakeDate must be YYYY-MM-DD');
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 + ACCESS_MONTHS, Number(m[3]), 6));
}

async function createEnrollment({ userId, courseCode, intakeDate, createdBy }, db = pool) {
  if (!isCourseCode(courseCode)) throw new Error('unknown course');
  try {
    const { rows } = await db.query(
      `INSERT INTO course_enrollments (user_id, course_code, status, intake_date, access_expires_at, created_by)
       VALUES ($1, $2, 'active', $3, $4, $5) RETURNING *`,
      [userId, courseCode, intakeDate, accessExpiry(intakeDate), createdBy || null]);
    return rows[0];
  } catch (err) {
    if (err.code === '23505') throw new Error('already enrolled');
    throw err;
  }
}

async function getLiveEnrollment(userId, courseCode, db = pool) {
  if (!userId || !isCourseCode(courseCode)) return null;
  const { rows } = await db.query(
    `SELECT * FROM course_enrollments
      WHERE user_id = $1 AND course_code = $2 AND status IN ('active','applied')`,
    [userId, courseCode]);
  return rows[0] || null;
}

// Most recent enrollment in any status: for read-only views of a student's own
// record after access ends (spec §7 keeps records; expired students may look).
async function getLatestEnrollment(userId, courseCode, db = pool) {
  if (!userId || !isCourseCode(courseCode)) return null;
  const { rows } = await db.query(
    `SELECT * FROM course_enrollments WHERE user_id = $1 AND course_code = $2
      ORDER BY created_at DESC, id DESC LIMIT 1`, [userId, courseCode]);
  return rows[0] || null;
}

// Any course enrollment that currently grants access. Only the status and the
// date matter here; per-code access is checked by services/course/access.js.
async function hasActiveEnrollment(userId, db = pool) {
  if (!userId) return false;
  const { rows } = await db.query(
    `SELECT 1 FROM course_enrollments
      WHERE user_id = $1 AND status = 'active' AND access_expires_at > now() LIMIT 1`, [userId]);
  return rows.length > 0;
}

// Every enrollment a student can see (not withdrawn or merely applied), for /me.
async function listEnrollments(userId, db = pool) {
  if (!userId) return [];
  const { rows } = await db.query(
    `SELECT course_code, status, access_expires_at FROM course_enrollments
      WHERE user_id = $1 AND status IN ('active','expired','completed')
      ORDER BY course_code, created_at DESC`, [userId]);
  return rows.map(r => ({ courseCode: r.course_code, status: r.status, accessExpiresAt: r.access_expires_at }));
}

// Instructor grant of extra attempts on one chapter quiz or unit test (spec §5).
async function grantAttempts({ enrollmentId, kind, chapterNum = null, unitNum = null, extra, reason, grantedBy }, db = pool) {
  const { rows } = await db.query(
    `INSERT INTO course_attempt_grants (enrollment_id, kind, chapter_num, unit_num, extra, granted_by, reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [enrollmentId, kind, chapterNum, unitNum, extra, grantedBy, reason]);
  return rows[0];
}

async function expireDueEnrollments(now = new Date(), db = pool) {
  const { rowCount } = await db.query(
    `UPDATE course_enrollments SET status = 'expired', updated_at = now()
      WHERE status = 'active' AND access_expires_at <= $1`, [now]);
  return rowCount;
}

module.exports = { listEnrollments, grantAttempts, hasActiveEnrollment, createEnrollment, getLiveEnrollment, getLatestEnrollment, expireDueEnrollments, accessExpiry };
