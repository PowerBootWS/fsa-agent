// Fourth Class course gate. Course students may hold no subscription, so
// /api/course is mounted behind requireAuth only and this checks the
// enrollment instead. Fails closed: unknown course 404, not active 403.
const { isCourseCode } = require('../config/fourthClassCourse');
const { getLiveEnrollment, getLatestEnrollment } = require('../services/course/enrollments');

// { readOnly: true } also admits a student whose enrollment has expired or
// completed, so they can see their own record. Never use it on a route that
// starts or submits work.
const READ_STATUSES = ['active', 'expired', 'completed'];

function requireCourseEnrollment(getCode, { db, readOnly = false } = {}) {
  return async function courseEnrollment(req, res, next) {
    const code = getCode(req);
    if (!isCourseCode(code)) return res.status(404).json({ error: 'Not found' });
    try {
      const userId = req.user && req.user.id;
      const enrollment = readOnly
        ? await getLatestEnrollment(userId, code, db)
        : await getLiveEnrollment(userId, code, db);
      const ok = enrollment && (readOnly ? READ_STATUSES.includes(enrollment.status) : enrollment.status === 'active');
      if (!ok) {
        return res.status(403).json({ error: 'You are not enrolled in this course.' });
      }
      req.courseEnrollment = enrollment;
      return next();
    } catch (err) {
      console.error('course enrollment check failed:', err.message);
      return res.status(500).json({ error: 'Could not check access' });
    }
  };
}

module.exports = { requireCourseEnrollment };
