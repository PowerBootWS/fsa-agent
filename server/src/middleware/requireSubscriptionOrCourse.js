// Mount-level gate for the content the Fourth Class course reuses (lesson
// player, tutor, media). Passes an active subscriber exactly as
// requireActiveSubscription does, and a student holding a live course
// enrollment. It decides nothing per paper: every route behind it still runs
// requirePaperEntitlement, which sends course codes to the course's own rules.
const { hasActiveEnrollment } = require('../services/course/enrollments');
const { isAdminEmail } = require('./requireAdminUser');

module.exports = async function requireSubscriptionOrCourse(req, res, next) {
  if (req.user && req.user.subscription_id) return next();
  // Instructors review course content before any student is enrolled. Every
  // route behind this mount still runs requirePaperEntitlement, which admits an
  // instructor to course codes (C4A/C4B) only, never to a subscription paper.
  if (req.user && isAdminEmail(req.user.email)) return next();
  try {
    if (req.user && await hasActiveEnrollment(req.user.id)) return next();
  } catch (err) {
    console.error('course enrollment check failed:', err.message);
    return res.status(500).json({ error: 'Could not check access' });
  }
  return res.status(403).json({ error: 'An active subscription is required to access this content.' });
};
