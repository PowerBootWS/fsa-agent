// Fourth Class course API. Mounted at /api/course behind requireAuth only
// (not requireActiveSubscription): enrollment is checked per course code.
const express = require('express');
const { requireCourseEnrollment } = require('../middleware/requireCourseEnrollment');
const { loadProgress } = require('../services/course/progress');

const router = express.Router();

router.get('/:courseCode/progress', requireCourseEnrollment(req => req.params.courseCode, { readOnly: true }), async (req, res) => {
  try {
    const e = req.courseEnrollment;
    const progress = await loadProgress(e);
    res.json({ courseCode: e.course_code, status: e.status, accessExpiresAt: e.access_expires_at, progress });
  } catch (err) {
    console.error('course progress failed:', err.message);
    res.status(500).json({ error: 'Could not load progress' });
  }
});

module.exports = router;
