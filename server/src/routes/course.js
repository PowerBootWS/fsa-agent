// Fourth Class course API. Mounted at /api/course behind requireAuth only
// (not requireActiveSubscription): enrollment is checked per course code.
const express = require('express');
const { requireCourseEnrollment } = require('../middleware/requireCourseEnrollment');
const requireAdminUser = require('../middleware/requireAdminUser');
const { pool } = require('../services/database');
const { loadProgress } = require('../services/course/progress');
const { createEnrollment, grantAttempts } = require('../services/course/enrollments');
const { startAttempt, submitAttempt, getAttempt, HttpError } = require('../services/course/attempts');
const forms = require('../services/course/forms');
const finals = require('../services/course/finals');

const router = express.Router();

function sendError(res, err, what) {
  if (err instanceof HttpError) return res.status(err.status).json(err.body);
  console.error(`course ${what} failed:`, err.message);
  return res.status(500).json({ error: `Could not ${what}` });
}

// ── Instructor (ADMIN_EMAILS). Registered before the /:courseCode routes. ──

router.post('/admin/enrollments', requireAdminUser, async (req, res) => {
  const { email, courseCode, intakeDate } = req.body || {};
  try {
    const { rows: [u] } = await pool.query(
      'SELECT id FROM platform_users WHERE lower(email) = lower($1)', [String(email || '').trim()]);
    if (!u) return res.status(404).json({ error: 'No account with that email.' });
    const enrollment = await createEnrollment({ userId: u.id, courseCode, intakeDate, createdBy: req.user.email });
    return res.status(201).json(enrollment);
  } catch (err) {
    if (err.message === 'already enrolled') return res.status(409).json({ error: 'Already enrolled in this course.' });
    if (err.message === 'unknown course' || err.message === 'intakeDate must be YYYY-MM-DD') {
      return res.status(400).json({ error: err.message });
    }
    return sendError(res, err, 'enrol');
  }
});

router.post('/admin/grants', requireAdminUser, async (req, res) => {
  const { enrollmentId, kind, chapterNum, unitNum, extra, reason } = req.body || {};
  if (!String(reason || '').trim()) return res.status(400).json({ error: 'A reason is required.' });
  try {
    const grant = await grantAttempts({
      enrollmentId, kind, chapterNum: chapterNum ?? null, unitNum: unitNum ?? null,
      extra, reason: String(reason).trim(), grantedBy: req.user.email,
    });
    return res.status(201).json(grant);
  } catch (err) {
    // 23514 check / 23502 not-null / 22P02 bad number: a malformed grant.
    if (['23514', '23502', '22P02'].includes(err.code)) return res.status(400).json({ error: 'Invalid grant.' });
    if (err.code === '23503') return res.status(404).json({ error: 'No such enrollment.' });
    return sendError(res, err, 'grant');
  }
});

// Exam forms (spec §5): draft -> frozen -> retired, new versions for changes.
const adminRoute = (what, fn) => [requireAdminUser, async (req, res) => {
  try {
    return await fn(req, res);
  } catch (err) {
    return sendError(res, err, what);
  }
}];

router.get('/admin/forms', ...adminRoute('list forms', async (req, res) =>
  res.json(await forms.listForms(String(req.query.course || '')))));

router.post('/admin/forms', ...adminRoute('create the form', async (req, res) => {
  const { courseCode, kind, unitNum, label, blueprint } = req.body || {};
  const form = await forms.createDraft({ courseCode, kind, unitNum, label, blueprint, createdBy: req.user.email });
  return res.status(201).json(form);
}));

router.get('/admin/forms/:id', ...adminRoute('load the form', async (req, res) =>
  res.json(await forms.getForm(req.params.id, { withKey: true }))));

router.put('/admin/forms/:id/items/:position', ...adminRoute('replace the question', async (req, res) =>
  res.json(await forms.replaceItem(req.params.id, req.params.position, (req.body || {}).itemId))));

router.post('/admin/forms/:id/freeze', ...adminRoute('freeze the form', async (req, res) =>
  res.json(await forms.freezeForm(req.params.id, req.user.email))));

router.post('/admin/forms/:id/retire', ...adminRoute('retire the form', async (req, res) =>
  res.json(await forms.retireForm(req.params.id, req.user.email, (req.body || {}).reason))));

router.post('/admin/forms/:id/versions', ...adminRoute('make a new version', async (req, res) =>
  res.status(201).json(await forms.newVersion(req.params.id, req.user.email, (req.body || {}).changeNote))));

// Final exam: invigilator decisions, sittings, codes.
router.get('/admin/finals', ...adminRoute('load finals', async (req, res) =>
  res.json({ nominations: await finals.listNominations(), sittings: await finals.listSittings({ all: true }) })));

router.post('/admin/invigilators/:id/decision', ...adminRoute('record the decision', async (req, res) => {
  const { approve, note } = req.body || {};
  return res.json(await finals.decideInvigilator(req.params.id, { approve: approve === true, note, by: req.user.email }));
}));

router.post('/admin/sittings/:id/reissue', ...adminRoute('reissue the code', async (req, res) =>
  res.json(await finals.reissueCode(req.params.id, req.user.email))));

router.post('/admin/sittings/:id/decision', ...adminRoute('record the decision', async (req, res) => {
  const { accept, note } = req.body || {};
  return res.json(await finals.decideSitting(req.params.id, { accept: accept === true, note, by: req.user.email }));
}));

// ── Student ──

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

// Work routes: the enrollment must be active and inside its access period.
const requireCurrentEnrollment = [
  requireCourseEnrollment(req => req.params.courseCode),
  (req, res, next) => (new Date() < new Date(req.courseEnrollment.access_expires_at)
    ? next()
    : res.status(403).json({ error: 'You are not enrolled in this course.' })),
];

// ── Final exam (student) ──

const studentRoute = (gate, what, fn) => [...[].concat(gate), async (req, res) => {
  try {
    return await fn(req, res);
  } catch (err) {
    return sendError(res, err, what);
  }
}];
const readEnrollment = requireCourseEnrollment(req => req.params.courseCode, { readOnly: true });

router.get('/:courseCode/final', ...studentRoute(readEnrollment, 'load the final exam', async (req, res) => {
  const e = req.courseEnrollment;
  const progress = await loadProgress(e);
  return res.json({
    courseCode: e.course_code, final: progress.final, grade: progress.grade, active: progress.active,
    invigilators: await finals.listInvigilators(e), sittings: await finals.listSittings({ enrollment: e }),
  });
}));

router.post('/:courseCode/final/invigilators', ...studentRoute(requireCurrentEnrollment, 'nominate the invigilator', async (req, res) =>
  res.status(201).json(await finals.nominateInvigilator(req.courseEnrollment, req.body || {}))));

router.post('/:courseCode/final/sittings', ...studentRoute(requireCurrentEnrollment, 'book the sitting', async (req, res) =>
  res.status(201).json(await finals.bookSitting(req.courseEnrollment, req.body || {}))));

router.post('/:courseCode/final/sittings/:id/cancel', ...studentRoute(requireCurrentEnrollment, 'cancel the sitting', async (req, res) =>
  res.json(await finals.cancelSitting(req.courseEnrollment, req.params.id))));

// The invigilator types the release code on the student's screen.
router.post('/:courseCode/final/start', ...studentRoute(requireCurrentEnrollment, 'start the final exam', async (req, res) => {
  const out = await finals.startFinal(req.courseEnrollment, req.body || {});
  return res.status(out.resumed ? 200 : 201).json(out);
}));

router.post('/:courseCode/attempts', requireCurrentEnrollment, async (req, res) => {
  try {
    const out = await startAttempt(req.courseEnrollment, req.body || {});
    return res.status(out.resumed ? 200 : 201).json(out);
  } catch (err) {
    return sendError(res, err, 'start the attempt');
  }
});

router.get('/:courseCode/attempts/:id', requireCurrentEnrollment, async (req, res) => {
  try {
    return res.json(await getAttempt(req.courseEnrollment, req.params.id));
  } catch (err) {
    return sendError(res, err, 'load the attempt');
  }
});

router.post('/:courseCode/attempts/:id/submit', requireCurrentEnrollment, async (req, res) => {
  try {
    return res.json(await submitAttempt(req.courseEnrollment, req.params.id, (req.body || {}).answers));
  } catch (err) {
    return sendError(res, err, 'submit the attempt');
  }
});

module.exports = router;
