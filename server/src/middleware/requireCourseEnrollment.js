// Fourth Class course gate. Course students may hold no subscription, so
// /api/course is mounted behind requireAuth only and this checks the
// enrollment instead. Fails closed: unknown course 404, not active 403.
const { isCourseCode } = require('../config/fourthClassCourse');
const { getLiveEnrollment } = require('../services/course/enrollments');

function requireCourseEnrollment(getCode, { db } = {}) {
  return async function courseEnrollment(req, res, next) {
    const code = getCode(req);
    if (!isCourseCode(code)) return res.status(404).json({ error: 'Not found' });
    try {
      const enrollment = await getLiveEnrollment(req.user && req.user.id, code, db);
      if (!enrollment || enrollment.status !== 'active') {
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
