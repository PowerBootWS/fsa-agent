// While a Fourth Class final is open, every study path is closed to that student
// (spec §5): the tutor for every paper, lessons and media, exam-prep tests and
// course quizzes. Goes right after requireAuth, before any entitlement check,
// so the answer is 423 whatever the student is subscribed to.
const { hasOpenFinal, FINAL_ON } = require('../services/course/access');
const { pool } = require('../services/database');

module.exports = async function refuseDuringFinal(req, res, next) {
  try {
    if (await hasOpenFinal(req.user && req.user.id, pool)) return res.status(423).json({ error: FINAL_ON });
    return next();
  } catch (err) {
    console.error('final lockout check failed:', err.message);
    return res.status(500).json({ error: 'Could not check exam status' });
  }
};
