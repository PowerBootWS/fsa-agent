// Fourth Class course chapter quizzes and unit tests: start (or resume), read,
// submit. Spec §5. Correct answers never leave this module: the client gets the
// question text and options, then per-question right/wrong after submitting.
// A started attempt counts as used; one left unsubmitted past its time limit
// plus grace is closed with no score.
const { pool } = require('../database');
const { PASS_PCT } = require('../../config/fourthClassCourse');
const { loadProgress } = require('./progress');
const { isOpenAttempt, attemptLimitSeconds, SUBMIT_GRACE_SECONDS } = require('./access');

const CHAPTER_QUIZ_SIZE = 10;
const KINDS = ['chapter_quiz', 'unit_test'];
// Kinds a student can read and submit through the attempt routes; finals start via finals.startFinal.
const ALL_KINDS = ['chapter_quiz', 'unit_test', 'final'];

class HttpError extends Error {
  constructor(status, body) {
    super(body && body.error);
    this.status = status;
    this.body = body;
  }
}

function shuffle(xs, rng) {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}


function parseTarget({ kind, chapterNum, unitNum } = {}) {
  if (!KINDS.includes(kind)) throw new HttpError(400, { error: 'Unknown assessment.' });
  const n = Number(kind === 'chapter_quiz' ? chapterNum : unitNum);
  if (!Number.isInteger(n) || n < 1) throw new HttpError(400, { error: 'Unknown assessment.' });
  return kind === 'chapter_quiz' ? { kind, chapterNum: n, unitNum: null } : { kind, chapterNum: null, unitNum: n };
}

async function withEnrollmentLock(db, enrollmentId, fn) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    // Serializes start/submit per student, so a double click cannot use two attempts.
    await client.query('SELECT id FROM course_enrollments WHERE id = $1 FOR UPDATE', [enrollmentId]);
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function questionsFor(db, itemIds) {
  const { rows } = await db.query(
    'SELECT id, question_text, options FROM course_items WHERE id = ANY($1::int[])', [itemIds]);
  const byId = new Map(rows.map(r => [r.id, r]));
  return itemIds.map((id, i) => ({ position: i + 1, text: byId.get(id).question_text, options: byId.get(id).options }));
}

async function present(db, row, extra = {}) {
  return {
    attemptId: row.id,
    attemptNo: row.attempt_no,
    kind: row.kind,
    chapterNum: row.chapter_num,
    unitNum: row.unit_num,
    limitSeconds: attemptLimitSeconds(row),
    startedAt: row.started_at,
    questions: await questionsFor(db, row.item_ids || []),
    ...extra,
  };
}

async function pickChapterItems(db, enrollment, target, prior, rng) {
  const { rows } = await db.query(
    `SELECT id FROM course_items WHERE course_code = $1 AND use = 'chapter_quiz' AND chapter_num = $2 AND status = 'approved'`,
    [enrollment.course_code, target.chapterNum]);
  if (!rows.length) throw new HttpError(503, { error: 'This quiz is not ready yet.' });
  const seen = new Set(prior.flatMap(a => a.item_ids || []));
  const ids = rows.map(r => r.id);
  const fresh = shuffle(ids.filter(id => !seen.has(id)), rng);
  const used = shuffle(ids.filter(id => seen.has(id)), rng);
  return { formId: null, itemIds: [...fresh, ...used].slice(0, CHAPTER_QUIZ_SIZE) };
}

// Fixed forms, never shuffled: the k-th unwritten frozen form by label, cycling once all are used.
async function pickUnitForm(db, enrollment, target, prior, attemptNo) {
  const { rows: forms } = await db.query(
    `SELECT id FROM course_forms WHERE course_code = $1 AND kind = 'unit_test' AND unit_num = $2 AND status = 'frozen'
      ORDER BY form_label, version`, [enrollment.course_code, target.unitNum]);
  if (!forms.length) throw new HttpError(503, { error: 'This quiz is not ready yet.' });
  const written = new Set(prior.map(a => a.form_id));
  const form = forms.find(f => !written.has(f.id)) || forms[(attemptNo - 1) % forms.length];
  const { rows } = await db.query(
    'SELECT item_id FROM course_form_items WHERE form_id = $1 ORDER BY position', [form.id]);
  if (!rows.length) throw new HttpError(503, { error: 'This quiz is not ready yet.' });
  return { formId: form.id, itemIds: rows.map(r => r.item_id) };
}

async function startAttempt(enrollment, input, { db = pool, now = new Date(), rng = Math.random } = {}) {
  const target = parseTarget(input);
  return withEnrollmentLock(db, enrollment.id, async client => {
    const { rows: prior } = await client.query(
      `SELECT * FROM course_attempts WHERE enrollment_id = $1 AND kind = $2
          AND chapter_num IS NOT DISTINCT FROM $3 AND unit_num IS NOT DISTINCT FROM $4
        ORDER BY attempt_no`, [enrollment.id, target.kind, target.chapterNum, target.unitNum]);
    const open = prior.find(a => isOpenAttempt(a, now));
    if (open) return present(client, open, { resumed: true });

    const progress = await loadProgress(enrollment, client, now);
    const state = target.kind === 'chapter_quiz'
      ? (progress.chapters.find(c => c.num === target.chapterNum) || {}).state
      : ((progress.units.find(u => u.num === target.unitNum) || {}).test || {}).state;
    if (!state) throw new HttpError(404, { error: 'Not found' });
    if (state !== 'open') throw new HttpError(409, { error: 'This quiz is not open.', state });

    const attemptNo = prior.length + 1;
    const { formId, itemIds } = target.kind === 'chapter_quiz'
      ? await pickChapterItems(client, enrollment, target, prior, rng)
      : await pickUnitForm(client, enrollment, target, prior, attemptNo);
    const { rows: [row] } = await client.query(
      `INSERT INTO course_attempts (enrollment_id, kind, chapter_num, unit_num, attempt_no, form_id, item_ids, started_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [enrollment.id, target.kind, target.chapterNum, target.unitNum, attemptNo, formId, itemIds, now]);
    return present(client, row, { resumed: false });
  });
}

async function ownAttempt(db, enrollment, attemptId, lock = false) {
  const id = Number(attemptId);
  if (!Number.isInteger(id)) throw new HttpError(404, { error: 'Not found' });
  const { rows: [row] } = await db.query(
    `SELECT a.*, CASE WHEN a.kind = 'final' THEN f.time_limit_minutes * 60 END AS limit_seconds
       FROM course_attempts a LEFT JOIN course_forms f ON f.id = a.form_id
      WHERE a.id = $1 AND a.enrollment_id = $2 AND a.kind = ANY($3)${lock ? ' FOR UPDATE OF a' : ''}`,
    [id, enrollment.id, ALL_KINDS]);
  if (!row) throw new HttpError(404, { error: 'Not found' });
  return row;
}

async function resultsFor(db, attemptId) {
  const { rows } = await db.query(
    'SELECT position, correct FROM course_attempt_answers WHERE attempt_id = $1 ORDER BY position', [attemptId]);
  return rows.map(r => ({ position: r.position, correct: r.correct === true }));
}

async function getAttempt(enrollment, attemptId, { db = pool, now = new Date() } = {}) {
  const row = await ownAttempt(db, enrollment, attemptId);
  const submitted = !!row.submitted_at;
  const scorePct = row.score_pct === null ? null : Number(row.score_pct);
  // Final forms are reused across students: never any per-question result.
  // Questions only while the final is open: after it, the reused form must not
  // be readable from home.
  if (row.kind === 'final') {
    if (isOpenAttempt(row, now)) return present(db, row, { submitted, open: true, scorePct, provisional: true });
    return { attemptId: row.id, attemptNo: row.attempt_no, kind: 'final', startedAt: row.started_at, submitted, open: false, scorePct, provisional: true };
  }
  return present(db, row, {
    submitted,
    open: isOpenAttempt(row, now),
    scorePct,
    results: submitted ? await resultsFor(db, row.id) : null,
  });
}

async function submitAttempt(enrollment, attemptId, answers, { db = pool, now = new Date() } = {}) {
  return withEnrollmentLock(db, enrollment.id, async client => {
    const row = await ownAttempt(client, enrollment, attemptId, true);
    if (row.submitted_at) throw new HttpError(409, { error: 'This attempt has already been submitted.' });
    const limitMs = (attemptLimitSeconds(row) + SUBMIT_GRACE_SECONDS) * 1000;
    if (now.getTime() > new Date(row.started_at).getTime() + limitMs) {
      throw new HttpError(410, { error: 'Time is up for this attempt.' });
    }
    const itemIds = row.item_ids || [];
    const { rows: keys } = await client.query(
      'SELECT id, correct_answer FROM course_items WHERE id = ANY($1::int[])', [itemIds]);
    const key = new Map(keys.map(k => [k.id, k.correct_answer]));
    const chosenAt = new Map();
    for (const a of Array.isArray(answers) ? answers : []) {
      if (a && Number.isInteger(a.position) && Number.isInteger(a.chosen) && !chosenAt.has(a.position)) {
        chosenAt.set(a.position, a.chosen);
      }
    }
    const results = itemIds.map((id, i) => {
      const chosen = chosenAt.has(i + 1) ? chosenAt.get(i + 1) : null;
      return { position: i + 1, itemId: id, chosen, correct: chosen !== null && chosen === key.get(id) };
    });
    for (const r of results) {
      await client.query(
        'INSERT INTO course_attempt_answers (attempt_id, position, item_id, chosen, correct) VALUES ($1,$2,$3,$4,$5)',
        [row.id, r.position, r.itemId, r.chosen, r.correct]);
    }
    const right = results.filter(r => r.correct).length;
    const scorePct = itemIds.length ? Math.round((right / itemIds.length) * 10000) / 100 : 0;
    await client.query('UPDATE course_attempts SET submitted_at = $2, score_pct = $3 WHERE id = $1', [row.id, now, scorePct]);
    if (row.kind === 'final') {
      // Provisional until the invigilator's attestation is accepted; no per-question results.
      await client.query(
        `UPDATE course_final_sittings SET status = 'submitted' WHERE attempt_id = $1 AND status = 'in_progress'`, [row.id]);
      return { scorePct, passed: scorePct >= PASS_PCT, provisional: true };
    }
    return { scorePct, passed: scorePct >= PASS_PCT, results: results.map(r => ({ position: r.position, correct: r.correct })) };
  });
}

module.exports = { startAttempt, submitAttempt, getAttempt, HttpError, CHAPTER_QUIZ_SIZE, presentAttempt: present, withEnrollmentLock, shuffle };
